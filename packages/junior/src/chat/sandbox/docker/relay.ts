import os from "node:os";
import {
  DockerApiError,
  dockerJson,
  dockerRequest,
} from "@/chat/sandbox/docker/api";
import {
  createLeafKey,
  issueLeafCertificate,
  type EgressCa,
} from "@/chat/sandbox/docker/certificates";
import {
  egressRelayName,
  type SandboxContainer,
} from "@/chat/sandbox/docker/container";
import { ensureRuntimeImage } from "@/chat/sandbox/docker/runtime-image";
import { DOCKER_SANDBOX_LABEL } from "@/chat/sandbox/docker/settings";
import { packTar } from "@/chat/sandbox/docker/tar";
import { SANDBOX_RUNTIME } from "@/chat/sandbox/snapshot/runtime";
import type { AppContext } from "@/app/context-types";

// Module overview: the egress relay for sandboxes that cannot reach the proxy
// through their network gateway.
//
// On Docker Desktop and OrbStack, the daemon runs in a Linux VM. A sandbox
// cannot reach a proxy on the host through its network gateway. Through
// `host.docker.internal`, the host sees every connection come from one VM
// address. So the proxy cannot tell sandboxes apart by source address.
//
// When Junior itself runs in a container, the gateway is the Docker host, not
// the Junior container that listens.
//
// A relay container joins the sandbox's own network. For a containerized
// Junior process it also joins that process's network. It accepts connections
// only from the sandbox's address. The relay sends each connection to the proxy over TLS with a
// client certificate for the sandbox's container id. The egress CA signs that
// certificate, and the key stays in the relay container. The proxy accepts
// only connections with a valid client certificate, so a sandbox cannot use
// another sandbox's identity.

/** Host name of the Docker host as seen from a container. */
export const RELAY_PROXY_HOST = "host.docker.internal";
const RELAY_PORT = 15080;
const RELAY_DIR = "/run/junior-relay";
/** Label with the proxy port that the relay sends to. */
const TARGET_LABEL = "dev.junior.sandbox.relay-target";
/** Label with the sandbox address and proxy host that the relay connects. */
const ROUTE_LABEL = "dev.junior.sandbox.relay-route";

interface RelayInspect {
  Id: string;
  State: { Running: boolean };
  Config: { Labels: Record<string, string> };
  NetworkSettings: { Networks: Record<string, { IPAddress: string }> };
}

/**
 * Return whether sandboxes reach the proxy through a relay.
 *
 * On Linux, the Docker daemon runs on this host, and the sandbox network
 * gateway is a host address. Other systems run the daemon in a VM. A
 * containerized Junior process needs a relay on its own Docker network.
 */
export function usesEgressRelay(app: Pick<AppContext, "config">): boolean {
  return (
    process.platform !== "linux" ||
    app.config.sandbox.docker.relayNetwork !== undefined
  );
}

/** Return the address where a relay reaches this process's proxy. */
async function relayProxyAddress(
  app: Pick<AppContext, "config">,
): Promise<string> {
  const network = app.config.sandbox.docker.relayNetwork;
  if (!network) return "host-gateway";
  // Docker sets a container's host name to its id by default.
  const self = await dockerJson<RelayInspect>(app, {
    path: `/containers/${encodeURIComponent(os.hostname())}/json`,
  });
  const address = self.NetworkSettings.Networks[network]?.IPAddress;
  if (!address) {
    throw new Error(
      `The Junior container is not connected to Docker network ${network}`,
    );
  }
  return address;
}

async function inspectRelay(
  app: Pick<AppContext, "config">,
  name: string,
): Promise<RelayInspect | undefined> {
  try {
    return await dockerJson<RelayInspect>(app, {
      path: `/containers/${encodeURIComponent(name)}/json`,
    });
  } catch (error) {
    if (error instanceof DockerApiError && error.statusCode === 404) {
      return undefined;
    }
    throw error;
  }
}

function relayAddress(container: SandboxContainer, relay: RelayInspect) {
  const ip = relay.NetworkSettings.Networks[container.name]?.IPAddress;
  if (!ip) throw new Error(`Egress relay of ${container.name} has no address`);
  return `${ip}:${RELAY_PORT}`;
}

function relayFiles(ca: EgressCa, container: SandboxContainer): Buffer {
  const key = createLeafKey();
  const files = {
    "client.pem": issueLeafCertificate(ca, container.id, key),
    "client-key.pem": key.export({ type: "pkcs8", format: "pem" }).toString(),
    "ca.pem": ca.certPem,
  };
  return packTar(
    Object.entries(files).map(([file, content]) => ({
      path: `${RELAY_DIR.slice(1)}/${file}`,
      content: Buffer.from(content),
      mode: 0o600,
      uid: 0,
      gid: 0,
    })),
  );
}

/**
 * Start the egress relay of one sandbox, or reuse it, and return the address
 * that the sandbox's redirect rules send traffic to.
 *
 * A relay sends to one proxy port. When another process applies the policy,
 * this replaces the relay so that it sends to that process's proxy. It also
 * replaces a relay whose sandbox or proxy address changed.
 */
export async function ensureEgressRelay(
  app: Pick<AppContext, "config">,
  container: SandboxContainer,
  ca: EgressCa,
  proxyPort: number,
): Promise<string> {
  const name = egressRelayName(container.name);
  const network = app.config.sandbox.docker.relayNetwork;
  const proxyAddress = await relayProxyAddress(app);
  const route = `${container.ip}>${proxyAddress}`;
  const existing = await inspectRelay(app, name);
  if (
    existing?.State.Running &&
    existing.Config.Labels[TARGET_LABEL] === String(proxyPort) &&
    existing.Config.Labels[ROUTE_LABEL] === route
  ) {
    return relayAddress(container, existing);
  }
  if (existing) {
    await dockerRequest(app, {
      method: "DELETE",
      path: `/containers/${existing.Id}`,
      query: { force: true },
    });
  }
  const created = await dockerJson<{ Id: string }>(app, {
    method: "POST",
    path: "/containers/create",
    query: { name },
    body: {
      Image: await ensureRuntimeImage(app, SANDBOX_RUNTIME),
      Cmd: [
        "socat",
        `TCP-LISTEN:${RELAY_PORT},fork,reuseaddr,range=${container.ip}/32`,
        `OPENSSL:${RELAY_PROXY_HOST}:${proxyPort},cert=${RELAY_DIR}/client.pem,key=${RELAY_DIR}/client-key.pem,cafile=${RELAY_DIR}/ca.pem`,
      ],
      User: "root",
      // The network prune removes a relay whose sandbox is gone.
      Labels: {
        [DOCKER_SANDBOX_LABEL]: `relay:${container.name}`,
        [TARGET_LABEL]: String(proxyPort),
        [ROUTE_LABEL]: route,
      },
      HostConfig: {
        NetworkMode: container.name,
        ExtraHosts: [`${RELAY_PROXY_HOST}:${proxyAddress}`],
        // A relay on two networks must not route packets between them.
        Sysctls: { "net.ipv4.ip_forward": "0" },
      },
    },
  });
  if (network) {
    await dockerRequest(app, {
      method: "POST",
      path: `/networks/${encodeURIComponent(network)}/connect`,
      body: { Container: created.Id },
    });
  }
  await dockerRequest(app, {
    method: "PUT",
    path: `/containers/${created.Id}/archive`,
    query: { path: "/" },
    body: relayFiles(ca, container),
  });
  await dockerRequest(app, {
    method: "POST",
    path: `/containers/${created.Id}/start`,
  });
  const started = await inspectRelay(app, created.Id);
  if (!started?.State.Running) {
    throw new Error(`Egress relay of ${container.name} did not start`);
  }
  return relayAddress(container, started);
}
