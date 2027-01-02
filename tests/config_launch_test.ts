// SPDX-License-Identifier: LGPL-3.0-only
import { directoryNames } from "./helpers/directory_names.ts";
import {
  assert,
  assertEquals,
  assertFalse,
  assertRejects,
  assertThrows,
} from "@std/assert";
import { parse, stringify } from "@std/toml";
import { fromFileUrl } from "@std/path";
import {
  ConfigError,
  loadInstanceConfig,
  vaultDefaultsPath,
} from "../server/config/loader.ts";
import { launchProjection } from "../server/config/cli.ts";
import { singleVaultBindings } from "../server/config/single_vault.ts";
import { VaultRootError } from "../server/vaults/layout.ts";
import { command, DENO } from "./helpers/process.ts";
const ROOT = fromFileUrl(new URL("../", import.meta.url));

Deno.test("config launch: incomplete defaults retain aggregate diagnostics at the scope binding", async () => {
  const root = await Deno.makeTempDir({ prefix: "config-binding-defaults-" });
  try {
    const defaults = parse(
      await Deno.readTextFile(`${ROOT}/defaults/globnotes.toml`),
    );
    delete (defaults.vaults as Record<string, unknown>).basepath;
    delete (defaults.log as Record<string, unknown>).level;
    const file = `${root}/defaults.toml`;
    await Deno.writeTextFile(file, stringify(defaults));
    const error = assertThrows(
      () =>
        loadInstanceConfig({
          defaultsPath: file,
          overlayPath: null,
          env: { GLOBNOTES__LOG_LEVEL: "INFO" },
          vaults: singleVaultBindings,
        }),
      ConfigError,
    );
    assert(error.message.includes("vaults.basepath"));
    assert(error.message.includes("log.level"));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

async function fixture(
  run: (root: string, env: Record<string, string>) => Promise<void>,
) {
  const root = await Deno.makeTempDir({ prefix: "config-launch-" });
  try {
    const notes = `${root}/vault's ; $(unrequested)`;
    await Deno.mkdir(notes);
    const file = `${root}/operator.toml`;
    await Deno.writeTextFile(
      file,
      stringify({
        server: {
          host: "::",
          port: 18765,
          pathprefix: "/notes",
          allowedhosts: ["globnotes.test:18765"],
        },
        vaults: {
          basepath: `${root}/base`,
          entries: { globnotes: { path: notes } },
        },
        metadata: { path: `${root}/metadata` },
      }),
    );
    await run(root, { GLOBNOTES_CONFIG: file });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}
function cli(env: Record<string, string>) {
  return command(DENO, {
    cwd: ROOT,
    args: [
      "run",
      "--cached-only",
      "--allow-read",
      "--allow-env",
      "server/config/cli.ts",
      "--shell",
    ],
    env,
    stdout: "piped",
    stderr: "piped",
  }).output();
}
Deno.test("config launch: real CLI emits only allowlisted safely quoted values and no startup files", () =>
  fixture(async (root, env) => {
    const result = await cli(env);
    assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
    const projection = new TextDecoder().decode(result.stdout);
    assertEquals(
      projection.trim().split("\n").map((row) => row.split("=")[0]),
      [
        "LAUNCH_BASE",
        "LAUNCH_NOTES",
        "LAUNCH_INSTANCE_METADATA",
        "LAUNCH_VAULT_METADATA_DIRS",
        "LAUNCH_HOST",
        "LAUNCH_PORT",
        "LAUNCH_PREFIX",
        "LAUNCH_HEALTH_HOST",
      ],
    );
    const shell = await command("sh", {
      args: [
        "-c",
        `${projection}\nprintf '%s\\n' "$LAUNCH_BASE" "$LAUNCH_NOTES" "$LAUNCH_INSTANCE_METADATA" "$LAUNCH_VAULT_METADATA_DIRS" "$LAUNCH_HOST" "$LAUNCH_PORT" "$LAUNCH_PREFIX" "$LAUNCH_HEALTH_HOST"`,
      ],
      env,
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(shell.code, 0);
    assertEquals(new TextDecoder().decode(shell.stdout).trim().split("\n"), [
      `${root}/base`,
      `${root}/vault's ; $(unrequested)`,
      `${root}/metadata/_`,
      "",
      "::",
      "18765",
      "/notes",
      "globnotes.test:18765",
    ]);
    assertFalse(
      await Deno.stat(`${root}/metadata`).then(() => true).catch(() => false),
    );
    assertFalse(projection.includes("GLOBNOTES_"));
  }));
Deno.test("config launch: CLI projects the instance-prefixed metadata override", () =>
  fixture(async (root, env) => {
    const metadata = `${root}/env-metadata`;
    const result = await cli({ ...env, GLOBNOTES__METADATA_PATH: metadata });
    assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
    const projection = new TextDecoder().decode(result.stdout);
    assert(
      projection.includes("LAUNCH_VAULT_METADATA_DIRS=''"),
    );
    assert(projection.includes(`LAUNCH_INSTANCE_METADATA='${metadata}/_'`));
    assertFalse(await Deno.stat(metadata).then(() => true).catch(() => false));
  }));
Deno.test("config launch: actual health script consumes instance-prefixed metadata and TOML port prefix IPv6 wildcard and Host header", () =>
  fixture(async (root, env) => {
    await Deno.mkdir(`${root}/bin`);
    await Deno.writeTextFile(
      `${root}/bin/wget`,
      '#!/bin/sh\nprintf "%s\\n" "$@" > "$FIXTURE_REQUEST"\n',
    );
    await Deno.chmod(`${root}/bin/wget`, 0o755);
    const result = await command("sh", {
      cwd: ROOT,
      args: ["healthcheck.sh"],
      env: {
        ...env,
        GLOBNOTES__METADATA_PATH: `${root}/env-metadata`,
        PATH: `${root}/bin:${Deno.env.get("PATH")}`,
        FIXTURE_REQUEST: `${root}/request.txt`,
      },
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
    const args = await Deno.readTextFile(`${root}/request.txt`);
    assert(args.includes("http://[::1]:18765/notes/_/api/health"));
    assert(args.includes("Host: globnotes.test:18765"));
  }));
Deno.test("config launch: invalid launcher configuration stops before mkdir/chown/exec effects without values", () =>
  fixture(async (root, env) => {
    const invalid = {
      ...env,
      GLOBNOTES__INDEX_BATCHSIZE: "SECRET-INVALID",
      GLOBNOTES_UNKNOWN: "SECRET-INVALID",
    };
    const result = await command("sh", {
      cwd: ROOT,
      args: ["entrypoint.sh"],
      env: invalid,
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert(result.code !== 0);
    const output = new TextDecoder().decode(result.stdout) +
      new TextDecoder().decode(result.stderr);
    assert(output.includes("index.batchsize"));
    assert(output.includes("GLOBNOTES_UNKNOWN"));
    assertFalse(output.includes("SECRET-INVALID"));
    assertFalse(
      await Deno.stat(`${root}/metadata`).then(() => true).catch(() => false),
    );
    assertEquals(directoryNames(`${root}/vault's ; $(unrequested)`), []);
  }));

Deno.test("config launch: pins are checked for their form only, whatever plugin code or policy the vault has", () =>
  fixture((root, env) => {
    const mark = `${root}/metadata/_/plugins/globnotes-mark`;
    Deno.mkdirSync(mark, { recursive: true });
    Deno.writeTextFileSync(
      `${mark}/manifest.json`,
      JSON.stringify({
        id: "globnotes-mark",
        settings: [{
          id: "options",
          label: "Options",
          renderer: { kind: "declarative-v1", version: 1 },
          fields: [{ key: "color", label: "Color", type: "text", default: "" }],
        }],
      }),
    );
    const state = `${root}/metadata/globnotes`;
    Deno.mkdirSync(state, { recursive: true });
    const accepted = JSON.stringify({
      accepted: { shared: { fingerprint: "a".repeat(64), guards: [] } },
    });
    const launch = (pins: string) =>
      launchProjection({ ...env, GLOBNOTES_GLOBNOTES_PLUGINS_SETTINGS: pins })
        .LAUNCH_PORT;
    for (const policy of [accepted, "{corrupt"]) {
      Deno.writeTextFileSync(`${state}/plugins.json`, policy);
      assertEquals(
        launch(JSON.stringify({
          shared: { options: { message: "pinned" } },
          "globnotes-mark": { options: { color: "red" } },
        })),
        "18765",
      );
    }
    for (const malformed of ["[]", "SECRET", '{"a/b":{}}']) {
      const error = assertThrows(() => launch(malformed), Error);
      assert(error.message.includes("plugins.settings"));
      assertFalse(error.message.includes("SECRET"));
    }
    return Promise.resolve();
  }));

Deno.test("config launch: prepare rejects metadata inside an absent declared vault without creating the vault", () =>
  fixture(async (root, env) => {
    const notes = `${root}/not-mounted`;
    assertThrows(
      () =>
        launchProjection({
          ...env,
          GLOBNOTES_WORK_PATH: notes,
          GLOBNOTES__METADATA_PATH: `${notes}/.globnotes`,
        }, true),
      VaultRootError,
      "Conflicting or changed vault filesystem roots.",
    );
    await assertRejects(() => Deno.lstat(notes), Deno.errors.NotFound);
  }));

Deno.test("config launch: unreadable notes leave only that declared vault unavailable", async () => {
  const root = await Deno.makeTempDir({ prefix: "config-launch-unreadable-" });
  const locked = `${root}/locked`, available = `${root}/available`;
  const lockedOverlay = `${locked}/.globnotes/config.toml`;
  const availableOverlay = `${available}/.globnotes/config.toml`;
  const env = {
    GLOBNOTES_CONFIG: `${root}/instance.toml`,
    GLOBNOTES__VAULTS_BASEPATH: root,
    GLOBNOTES_LOCKED_PATH: locked,
    GLOBNOTES_AVAILABLE_PATH: available,
  };
  try {
    await Deno.writeTextFile(env.GLOBNOTES_CONFIG, "");
    await Deno.mkdir(`${locked}/.globnotes`, { recursive: true });
    await Deno.mkdir(`${available}/.globnotes`, { recursive: true });
    await Deno.writeTextFile(lockedOverlay, '[brand]\nname = "Locked"\n');
    await Deno.writeTextFile(availableOverlay, '[brand]\nname = "Available"\n');
    await Deno.chmod(locked, 0o000);
    try {
      await assertRejects(
        () => Deno.readTextFile(lockedOverlay),
        Deno.errors.PermissionDenied,
      );
      const loaded = loadInstanceConfig({ env });
      assertEquals(loaded.config.vaults.entries.locked.path, locked);
      assertEquals(loaded.vaults.locked.loaded, [vaultDefaultsPath]);
      assertEquals(loaded.vaults.available.config.brand.name, "Available");
      const projection = launchProjection(env, true);
      assertEquals(projection.LAUNCH_NOTES, available);
      assertEquals(
        projection.LAUNCH_VAULT_METADATA_DIRS,
        `'${available}/.globnotes'`,
      );

      await Deno.writeTextFile(availableOverlay, "[brand");
      assertThrows(
        () => launchProjection(env),
        ConfigError,
        `config: ${availableOverlay}: invalid TOML (values withheld)`,
      );
      await Deno.chmod(availableOverlay, 0o000);
      assertThrows(
        () => loadInstanceConfig({ env }),
        ConfigError,
        `config: ${availableOverlay}: cannot read configuration file`,
      );
    } finally {
      await Deno.chmod(locked, 0o700);
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("config launch: recursive metadata ownership skips an alias introduced after prepare that contains notes", async () => {
  const root = await Deno.makeTempDir({ prefix: "config-launch-ownership-" });
  try {
    const notes = `${root}/notes`;
    await Deno.mkdir(notes);
    await Deno.writeTextFile(`${notes}/Note.md`, "unchanged notes\n");
    await Deno.mkdir(`${root}/bin`);
    for (
      const [name, script] of Object.entries({
        id:
          '#!/bin/sh\nif [ ! -L "$FIXTURE_INSTANCE" ]; then\n  rmdir "$FIXTURE_INSTANCE" && ln -s "$FIXTURE_ROOT" "$FIXTURE_INSTANCE" || exit 1\nfi\necho 0\n',
        chown: '#!/bin/sh\nprintf "%s\\n" "$@" >> "$FIXTURE_CHOWN"\n',
        executor: "#!/bin/sh\nexit 0\n",
      })
    ) {
      await Deno.writeTextFile(`${root}/bin/${name}`, script);
      await Deno.chmod(`${root}/bin/${name}`, 0o755);
    }
    const result = await command("sh", {
      cwd: ROOT,
      args: ["entrypoint.sh"],
      stdout: "piped",
      stderr: "piped",
      env: {
        GLOBNOTES_GLOBNOTES_PATH: notes,
        GLOBNOTES__METADATA_PATH: `${root}/metadata`,
        PATH: `${root}/bin:${Deno.env.get("PATH")}`,
        PUID: "1000",
        PGID: "1000",
        EXEC_TOOL: `${root}/bin/executor`,
        FIXTURE_CHOWN: `${root}/chown.log`,
        FIXTURE_INSTANCE: `${root}/metadata/_`,
        FIXTURE_ROOT: root,
      },
    }).output();
    assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
    assertEquals(
      await Deno.readTextFile(`${root}/chown.log`),
      `-R\n1000:1000\n${root}/metadata/globnotes\n`,
    );
    assertEquals(
      await Deno.readTextFile(`${notes}/Note.md`),
      "unchanged notes\n",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
