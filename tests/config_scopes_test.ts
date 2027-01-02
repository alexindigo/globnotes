// SPDX-License-Identifier: LGPL-3.0-only
import { directoryNames } from "./helpers/directory_names.ts";
import {
  assert,
  assertEquals,
  assertFalse,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import {
  ConfigError,
  loadInstanceConfig,
  loadVaultConfig,
  vaultDefaultsPath,
} from "../server/config/loader.ts";
import { vaultConfigPath } from "../server/config/paths.ts";

function fixture(run: (root: string) => void): void {
  const root = Deno.makeTempDirSync({ prefix: "config-scopes-" });
  try {
    run(root);
  } finally {
    Deno.removeSync(root, { recursive: true });
  }
}

Deno.test("config scopes: TOML and env declarations merge by name and leaf without touching paths", () =>
  fixture((root) => {
    const file = `${root}/instance.toml`;
    Deno.writeTextFileSync(
      file,
      `[vaults.entries.my_notes]\npath="${root}/notes"\nadmin="alex"\n[vaults.entries.brand]\npath="${root}/brand"\n`,
    );
    const before = directoryNames(root);
    const result = loadInstanceConfig({
      overlayPath: file,
      env: {
        GLOBNOTES_MY__NOTES_ADMIN: "other",
        GLOBNOTES_MY__NOTES_BRAND_NAME: "Family",
        GLOBNOTES_WEIRD____VAULT_PATH: `${root}/elsewhere`,
        GLOBNOTES_WEIRD____VAULT_PLUGINS_AUTOENABLE: "false",
        GLOBNOTES_WEIRD____VAULT_PLUGINS_AUTOUPDATE: "true",
      },
    });
    assertEquals(result.config.vaults.entries.my_notes, {
      path: `${root}/notes`,
      admin: "other",
    });
    assertEquals(result.config.vaults.entries.brand.admin, "");
    assertEquals(result.config.vaults.entries.weird__vault.admin, "");
    assertEquals(result.vaults.my_notes.config.brand.name, "Family");
    assertEquals(result.vaults.weird__vault.config.plugins.autoenable, false);
    assertEquals(
      [result.vaults.weird__vault, result.vaults.my_notes].map((vault) => [
        vault.config.plugins.autoupdate,
        vault.provenance["plugins.autoupdate"].layer,
      ]),
      [[true, "env"], [false, "defaults"]],
    );
    assertEquals(
      result.provenance["vaults.entries.my_notes.admin"].source,
      "GLOBNOTES_MY__NOTES_ADMIN",
    );
    assertEquals(directoryNames(root), before);
    assert(Object.isFrozen(result.config.vaults.entries));
  }));

Deno.test("config scopes: instance metadata env is isolated from vault declarations", () =>
  fixture((root) => {
    const env = { GLOBNOTES__METADATA_PATH: `${root}/state` };
    const alone = loadInstanceConfig({ overlayPath: null, env });
    assertEquals(alone.config.metadata.path, `${root}/state`);
    assertEquals(alone.config.vaults.entries, {});
    assertEquals(alone.vaults, {});
    const together = loadInstanceConfig({
      overlayPath: null,
      env: { ...env, GLOBNOTES_FAMILY_PATH: `${root}/notes` },
    });
    assertEquals(together.config.metadata.path, `${root}/state`);
    assertEquals(Object.keys(together.config.vaults.entries), ["family"]);
    assertEquals(together.config.vaults.entries.family.path, `${root}/notes`);
    assertEquals(Object.keys(together.vaults), ["family"]);
  }));

Deno.test("config scopes: empty TOML declaration reaches required-path validation", () =>
  fixture((root) => {
    const file = `${root}/instance.toml`;
    Deno.writeTextFileSync(file, "[vaults.entries.family]\n");
    const error = assertThrows(
      () => loadInstanceConfig({ overlayPath: file, env: {} }),
      ConfigError,
    );
    assertStringIncludes(error.message, "vaults.entries.family.path");
    assertStringIncludes(
      error.message,
      "declared vault requires a nonempty path",
    );
    const resolved = loadInstanceConfig({
      overlayPath: file,
      env: { GLOBNOTES_FAMILY_PATH: `${root}/notes` },
    });
    assertEquals(resolved.config.vaults.entries.family, {
      path: `${root}/notes`,
      admin: "",
    });
  }));

Deno.test("config scopes: saved registry bindings coexist with declarations without becoming declarations", () =>
  fixture((root) => {
    const result = loadInstanceConfig({
      overlayPath: null,
      env: {
        GLOBNOTES_FAMILY_PATH: `${root}/external`,
        GLOBNOTES_SAVED_BRAND_NAME: "Saved",
      },
      vaults: { saved: { path: `${root}/saved` } },
    });
    assertEquals(Object.keys(result.config.vaults.entries), ["family"]);
    assertEquals(Object.keys(result.vaults).sort(), ["family", "saved"]);
    assertEquals(result.vaults.saved.config.brand.name, "Saved");
    assertEquals(result.config.vaults.entries.family.admin, "");
  }));

Deno.test("config scopes: default vault settings then saved TOML then env including empty clears", () =>
  fixture((root) => {
    const file = `${root}/vault.toml`;
    Deno.writeTextFileSync(
      file,
      '[brand]\nname="Saved"\naccent="#123456"\n[quickaccess]\nlimit=9\n',
    );
    const result = loadVaultConfig("my_notes", file, {
      GLOBNOTES_MY__NOTES_BRAND_NAME: "",
      GLOBNOTES_MY__NOTES_QUICKACCESS_HIDE: "true",
    });
    assertEquals(result.config.brand, { name: "", accent: "#123456" });
    assertEquals(result.config.quickaccess.limit, 9);
    assertEquals(result.config.quickaccess.hide, true);
    assertEquals(result.config.plugins.settings, "{}");
    assertEquals(result.provenance["brand.name"].layer, "env");
    assertEquals(result.provenance["brand.accent"].layer, "toml");
    assertEquals(result.provenance["plugins.autoenable"].pinned, false);
    assertEquals(result.provenance["plugins.autoupdate"].pinned, false);
  }));

Deno.test("config scopes: validate available declared overlays and aggregate errors", () =>
  fixture((root) => {
    for (const name of ["first", "second"]) {
      const file = vaultConfigPath(`${root}/${name}`, `${root}/metadata`, name);
      Deno.mkdirSync(`${root}/${name}`);
      Deno.mkdirSync(`${root}/metadata/${name}`, { recursive: true });
      Deno.writeTextFileSync(
        file,
        name === "first"
          ? '[quickaccess]\nlimit="SECRET_VALUE"'
          : '[unknown]\nkey="SECRET_VALUE"',
      );
    }
    const error = assertThrows(
      () =>
        loadInstanceConfig({
          overlayPath: null,
          env: {
            GLOBNOTES__METADATA_PATH: `${root}/metadata`,
            GLOBNOTES_FIRST_PATH: `${root}/first`,
            GLOBNOTES_SECOND_PATH: `${root}/second`,
          },
        }),
      ConfigError,
    );
    for (
      const text of [
        "first/config.toml",
        "second/config.toml",
        "quickaccess.limit",
        "GLOBNOTES_SECOND_UNKNOWN",
      ]
    ) assertStringIncludes(error.message, text);
    assertFalse(error.message.includes("SECRET_VALUE"));
  }));

Deno.test("config scopes: supplied names do not discover adjacent folders or grant an admin", () =>
  fixture((root) => {
    Deno.mkdirSync(`${root}/arbitrary`);
    const result = loadInstanceConfig({
      overlayPath: null,
      env: { GLOBNOTES__VAULTS_BASEPATH: root },
    });
    assertEquals(result.config.vaults.entries, {});
    assertEquals(result.vaults, {});
    assertEquals(directoryNames(root), ["arbitrary"]);
  }));

Deno.test("config scopes: invalid names declarations fields and obsolete aliases fail", () =>
  fixture((root) => {
    for (
      const env of [
        { GLOBNOTES_FAMILY_ADMIN: "alex" },
        { GLOBNOTES_FAMILY_PATH: "" },
        { GLOBNOTES_MY_NOTES_PATH: `${root}/notes` },
        { GLOBNOTES_FAMILY_INDEX: `${root}/state` },
        { GLOBNOTES__VAULTS_ENTRYDEFAULTS_ADMIN: "alex" },
        { GLOBNOTES_ORPHAN_BRAND_NAME: "not declared" },
        {
          GLOBNOTES_FAMILY_PATH: `${root}/notes`,
          GLOBNOTES_FAMILY_AUTH_TYPE: "none",
        },
      ] as Record<string, string>[]
    ) {
      assertThrows(
        () => loadInstanceConfig({ overlayPath: null, env }),
        ConfigError,
      );
    }
    const file = `${root}/instance.toml`;
    for (
      const text of [
        '[vaults.entries._]\npath="/notes"',
        '[vaults.entries.Bad]\npath="/notes"',
        '[vaults.entries.family]\npath="/notes"\nindex="/state"',
        '[vaults.entrydefaults]\nadmin="alex"',
        "[vaults]\nentries=3",
      ]
    ) {
      Deno.writeTextFileSync(file, text);
      assertThrows(
        () => loadInstanceConfig({ overlayPath: file, env: {} }),
        ConfigError,
      );
    }
  }));

Deno.test("config scopes: unreadable vault overlay is not absence and original bytes survive", () =>
  fixture((root) => {
    const file = `${root}/vault.toml`, text = '[brand]\nname="Private"';
    Deno.writeTextFileSync(file, text);
    Deno.chmodSync(file, 0o000);
    try {
      assertThrows(() => loadVaultConfig("family", file, {}), ConfigError);
    } finally {
      Deno.chmodSync(file, 0o600);
    }
    assertEquals(Deno.readTextFileSync(file), text);
  }));

Deno.test("config scopes: incomplete vault defaults fail even with an env value", () =>
  fixture((root) => {
    const file = `${root}/defaults.toml`;
    Deno.writeTextFileSync(
      file,
      Deno.readTextFileSync(vaultDefaultsPath).replace('settings = "{}"', ""),
    );
    const error = assertThrows(
      () =>
        loadVaultConfig("family", null, {
          GLOBNOTES_FAMILY_PLUGINS_SETTINGS: "{}",
        }, file),
      ConfigError,
    );
    assertStringIncludes(
      error.message,
      "plugins.settings (GLOBNOTES_FAMILY_PLUGINS_SETTINGS): missing default leaf",
    );
  }));

Deno.test("config scopes: addressed plugin JSON stays opaque to the leaf merge", () => {
  const json = '{"plugin":{"page":{"field":"secret"}}}';
  const result = loadVaultConfig("family", null, {
    GLOBNOTES_FAMILY_PLUGINS_SETTINGS: json,
  });
  assertEquals(result.config.plugins.settings, json);
  assertEquals(
    result.provenance["plugins.settings"].source,
    "GLOBNOTES_FAMILY_PLUGINS_SETTINGS",
  );
});

Deno.test("config scopes: prototype property names remain isolated vault names", () =>
  fixture((root) => {
    const result = loadInstanceConfig({
      overlayPath: null,
      env: {
        GLOBNOTES_CONSTRUCTOR_PATH: `${root}/constructor`,
        GLOBNOTES_CONSTRUCTOR_BRAND_NAME: "Isolated",
      },
    });
    assertEquals(Object.keys(result.config.vaults.entries), ["constructor"]);
    const name: string = "constructor";
    assertEquals(result.vaults[name].config.brand.name, "Isolated");
    assertEquals(
      Object.hasOwn(Object, "GLOBNOTES_CONSTRUCTOR_BRAND_NAME"),
      false,
    );
  }));

Deno.test("config scopes: instance and vault failures are collected in one report", () =>
  fixture((root) => {
    const file = `${root}/vault.toml`;
    Deno.writeTextFileSync(file, "[quickaccess]\nlimit=-1");
    const error = assertThrows(
      () =>
        loadInstanceConfig({
          overlayPath: null,
          env: {
            GLOBNOTES__MCP_ENABLED: "invalid",
            GLOBNOTES_FAMILY_BRAND_ACCENT: "secret",
          },
          vaults: { family: { path: `${root}/family`, overlayPath: file } },
        }),
      ConfigError,
    );
    for (
      const key of [
        "GLOBNOTES__MCP_ENABLED",
        "GLOBNOTES_FAMILY_BRAND_ACCENT",
        "quickaccess.limit",
      ]
    ) assertStringIncludes(error.message, key);
    assertFalse(error.message.includes("secret"));
  }));

function sourcesFrom(root: string, toml: string, env = {}) {
  const file = `${root}/instance.toml`;
  Deno.writeTextFileSync(file, toml);
  return loadInstanceConfig({ overlayPath: file, env });
}

Deno.test("plugin sources: none are configured by default", () => {
  const result = loadInstanceConfig({ overlayPath: null, env: {} });
  assertEquals(result.config.plugins.sources, {});
  assert(Object.isFrozen(result.config.plugins.sources));
});

Deno.test("plugin sources: file and environment addresses merge by ID and the environment wins", () =>
  fixture((root) => {
    const result = sourcesFrom(
      root,
      '[plugins.sources.homelab]\nurl="http://git.home/me/plugins.git"\n' +
        '[plugins.sources.home-lab]\nurl="https://git.home:8443/plugins"\n' +
        '[plugins.sources.my_lab]\nurl="http://old.home/plugins"\n',
      {
        GLOBNOTES__PLUGINS_SOURCES_MY__LAB_URL: "http://new.home/plugins",
        GLOBNOTES__PLUGINS_SOURCES_CONSTRUCTOR_URL: "http://[::1]:3000/p.git",
      },
    );
    assertEquals(result.config.plugins.sources, {
      homelab: { url: "http://git.home/me/plugins.git" },
      "home-lab": { url: "https://git.home:8443/plugins" },
      my_lab: { url: "http://new.home/plugins" },
      constructor: { url: "http://[::1]:3000/p.git" },
    });
    assertEquals(result.config.plugins.allowedsources, ["official"]);
    assertEquals(result.provenance["plugins.sources.homelab.url"], {
      layer: "toml",
      source: `${root}/instance.toml`,
      pinned: true,
    });
    assertEquals(result.provenance["plugins.sources.my_lab.url"], {
      layer: "env",
      source: "GLOBNOTES__PLUGINS_SOURCES_MY__LAB_URL",
      pinned: true,
    });
    assertEquals(result.config.vaults.entries, {});
  }));

Deno.test("plugin sources: an invalid address is refused from the file and the environment without printing it", () =>
  fixture((root) => {
    for (
      const url of [
        "",
        " ",
        "git.home/plugins",
        "/srv/plugins",
        "file:///srv/plugins",
        "ssh://git.home/plugins",
        "git@git.home:me/plugins",
        "http:git.home/plugins",
        "http:///plugins",
        "http://git.home:99999/plugins",
        "http://SECRET@git.home/plugins",
        "http://user:SECRET@git.home/plugins",
        "http://@git.home/plugins",
        "http://git.home/plugins?token=SECRET",
        "http://git.home/plugins?",
        "http://git.home/plugins#SECRET",
        "http://git.home/plugins#",
        " http://git.home/plugins",
        "http://git.home/plug ins",
        "http://git.home/plugins\\SECRET",
      ]
    ) {
      const problem =
        "plugins.sources.lab.url (GLOBNOTES__PLUGINS_SOURCES_LAB_URL): expected valid string";
      const inFile = assertThrows(
        () =>
          sourcesFrom(
            root,
            `[plugins.sources.lab]\nurl=${JSON.stringify(url)}\n`,
          ),
        ConfigError,
        problem,
      );
      const inEnvironment = assertThrows(
        () =>
          loadInstanceConfig({
            overlayPath: null,
            env: { GLOBNOTES__PLUGINS_SOURCES_LAB_URL: url },
          }),
        ConfigError,
        problem,
      );
      for (const error of [inFile, inEnvironment]) {
        assertEquals(error.problems.length, 1, url);
        assertFalse(error.message.includes("SECRET"));
      }
    }
  }));

Deno.test("plugin sources: unknown keys, invalid IDs and wrong shapes are configuration errors", () =>
  fixture((root) => {
    const url = 'url="http://git.home/plugins"\n';
    for (
      const [toml, problem] of [
        [
          `[plugins.sources.lab]\n${url}branch="main"\n`,
          "plugins.sources.lab.branch",
        ],
        [`[plugins.sources.Lab]\n${url}`, "invalid plugin source ID"],
        [`[plugins.sources._lab]\n${url}`, "invalid plugin source ID"],
        [`[plugins.sources."a.b"]\n${url}`, "invalid plugin source ID"],
        [
          '[plugins.sources]\nlab="http://git.home/plugins"\n',
          "plugins.sources.lab",
        ],
        ["[plugins]\nsources=3\n", "plugins.sources"],
        ["[plugins.sources.lab]\nurl=3\n", "plugins.sources.lab.url"],
      ]
    ) {
      assertThrows(() => sourcesFrom(root, toml), ConfigError, problem);
    }
    for (
      const [variable, problem] of [
        ["GLOBNOTES__PLUGINS_SOURCES_LAB_BRANCH", "unknown key"],
        ["GLOBNOTES__PLUGINS_SOURCES_LAB", "unknown key"],
        ["GLOBNOTES__PLUGINS_SOURCES", "unknown key"],
        ["GLOBNOTES__PLUGINS_SOURCES__URL", "unknown key"],
        ["GLOBNOTES__PLUGINS_SOURCES_MY_LAB_URL", "invalid plugin source ID"],
        ["GLOBNOTES__PLUGINS_SOURCES_HOME-LAB_URL", "invalid plugin source ID"],
        ["GLOBNOTES__PLUGINS_SOURCES_lab_URL", "invalid plugin source ID"],
      ]
    ) {
      const error = assertThrows(
        () =>
          sourcesFrom(root, `[plugins.sources.home-lab]\n${url}`, {
            [variable]: "http://git.home/plugins",
          }),
        ConfigError,
        problem,
      );
      assertEquals(error.problems.length, 1, variable);
      assertStringIncludes(error.message, variable);
    }
  }));

Deno.test("plugin sources: a section without an address is not an address and not an error", () =>
  fixture((root) => {
    const result = sourcesFrom(root, "[plugins.sources.lab]\n");
    assertEquals(result.config.plugins.sources, {});
  }));
