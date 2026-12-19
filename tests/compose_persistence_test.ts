// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertMatch } from "@std/assert";
import { join } from "@std/path";
import { parse } from "yaml";
import { loadInstanceConfig } from "../server/config/loader.ts";
import { instanceMetadataPath } from "../server/config/paths.ts";

/** Match writable, sourced short-form mounts at a directory boundary. */
function coveringMounts(root: string, mounts: string[]): string[] {
  return mounts.filter((mount) => {
    const [source, target, options = ""] = mount.split(":");
    if (!source || !target || options.split(",").includes("ro")) return false;
    return root === target || root.startsWith(`${target}/`);
  });
}

Deno.test("compose persistence: mount coverage excludes siblings, anonymous and read-only mounts", () => {
  assertEquals(
    coveringMounts("/state/instance", [
      "state:/state",
      "instance:/state/instance",
      "sibling:/state/inst",
      "child:/state/instance/child",
      "/state/instance",
      "readonly:/state/instance:ro",
      "readonly-options:/state/instance:ro,z",
      "./state:/state:rw",
    ]),
    ["state:/state", "instance:/state/instance", "./state:/state:rw"],
  );
});

// Check the shipped configuration contract without recreating a container.
Deno.test("compose persistence: the host bind covers instance metadata and UI-created vaults", async () => {
  const compose = parse(
    await Deno.readTextFile(new URL("../docker-compose.yml", import.meta.url)),
  );
  const dockerfile = await Deno.readTextFile(
    new URL("../Dockerfile", import.meta.url),
  );
  const service = compose.services.globnotes;
  const { config } = loadInstanceConfig({
    overlayPath: null,
    env: service.environment,
  });
  const base = config.vaults.basepath;
  const metadata = instanceMetadataPath(base, config.metadata.path);
  const createdVault = join(base, "work");

  assertEquals(base, "/data");
  assertEquals(config.metadata.path, "");
  assertEquals(metadata, "/data/.globnotes");
  assertEquals(createdVault, "/data/work");
  assertMatch(dockerfile, /^VOLUME[ \t]+\/data[ \t]*$/m);
  assertEquals(service.volumes, ["./vaults:/data"]);
  for (const path of [base, metadata, createdVault]) {
    assertEquals(coveringMounts(path, service.volumes), ["./vaults:/data"]);
  }
});
