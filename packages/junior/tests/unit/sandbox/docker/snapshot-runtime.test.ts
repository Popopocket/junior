import { describe, expect, it } from "vitest";
import { GLOBAL_RUNTIME_DEPENDENCIES } from "@/chat/sandbox/runtime-dependencies";
import { create } from "@/chat/sandbox/snapshot/profile";
import { useAppContext } from "../../../fixtures/app-context";
import { pluginRuntime } from "../../../fixtures/plugin-runtime";

const declared = pluginRuntime({
  runtimeDependencies: [
    { type: "system", package: "gh" },
    { type: "npm", package: "vercel", version: "latest" },
  ],
  runtimePostinstall: [{ cmd: "agent-browser", args: ["install"] }],
});
const testApp = useAppContext({
  ...declared,
  env: { JUNIOR_SANDBOX_PROVIDER: "docker" },
});
const fullRuntimeApp = useAppContext({
  ...declared,
  env: {
    JUNIOR_SANDBOX_PROVIDER: "docker",
    JUNIOR_DOCKER_SANDBOX_FULL_RUNTIME: "1",
  },
});

describe("Docker snapshot runtime dependencies", () => {
  it("installs only the declared base packages and no postinstall commands", () => {
    const profile = create(testApp(), "node22");
    // Docker sandboxes keep only their small base, which leaves out Docker.
    expect(profile?.dependencies).toEqual([
      ...GLOBAL_RUNTIME_DEPENDENCIES.filter(
        (dependency) =>
          !("package" in dependency) || dependency.package !== "docker",
      ),
      { type: "system", package: "gh" },
    ]);
    expect(profile?.postinstall).toEqual([]);
    expect(profile?.floating).toBe(false);
  });

  it("installs every declared dependency for the full runtime", () => {
    const profile = create(fullRuntimeApp(), "node22");
    expect(profile?.dependencies).toContainEqual({
      type: "npm",
      package: "vercel",
      version: "latest",
    });
    expect(profile?.postinstall).toContainEqual({
      cmd: "agent-browser",
      args: ["install"],
    });
    expect(profile?.hash).not.toBe(create(testApp(), "node22")?.hash);
  });
});
