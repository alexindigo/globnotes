// SPDX-License-Identifier: LGPL-3.0-only
import { parseAllowedHosts } from "../host_admission.ts";

export type Value = string | number | boolean | string[];
export interface Tree {
  [key: string]: Value | Tree;
}
export interface Leaf {
  type: "string" | "integer" | "number" | "boolean" | "list";
  valid?: (value: Value) => boolean;
}
export interface Schema {
  [key: string]: Leaf | Schema;
}
const positiveInteger: Leaf = { type: "integer", valid: (v) => Number(v) > 0 };
const nonnegative: Leaf = { type: "number", valid: (v) => Number(v) >= 0 };
export const isPluginSourceId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z0-9][a-z0-9_-]*$/.test(value);
/** Checked as written: URL parsing would repair or drop the parts refused here. */
export const isPluginSourceAddress = (value: unknown): value is string =>
  typeof value === "string" &&
  /^https?:\/\/[^\s/?#@\\]+(?:\/[^\s?#\\]*)?$/i.test(value) &&
  URL.canParse(value);

/** Types and constraints only. Every baseline value belongs to shipped TOML. */
export const INSTANCE_SCHEMA: Schema = {
  server: {
    host: { type: "string", valid: (v) => String(v).length > 0 },
    port: {
      type: "integer",
      valid: (v) => Number(v) >= 0 && Number(v) <= 65535,
    },
    pathprefix: {
      type: "string",
      valid: (v) =>
        v === "" || (String(v).startsWith("/") && !String(v).endsWith("/")),
    },
    allowedhosts: {
      type: "list",
      valid: (v) => {
        if ((v as string[]).some((entry) => entry.trim() === "")) return false;
        try {
          const hosts = parseAllowedHosts((v as string[]).join(","));
          return (v as string[]).length === 0 || hosts !== null;
        } catch {
          return false;
        }
      },
    },
  },
  vaults: {
    basepath: { type: "string", valid: (v) => String(v).trim().length > 0 },
    // Shipped template only, never an operator setting or an actual declaration.
    entrydefaults: { path: { type: "string" }, admin: { type: "string" } },
    entries: {},
  },
  metadata: { path: { type: "string" } },
  index: {
    batchsize: positiveInteger,
    batchdelay: nonnegative,
    scancachettl: nonnegative,
  },
  hub: { scaninterval: { type: "number", valid: (v) => Number(v) > 0 } },
  plugins: {
    renderworkers: positiveInteger,
    allowedsources: {
      type: "list",
      valid: (v) => {
        const ids = Array.from(v as string[]);
        return ids.every(isPluginSourceId) && new Set(ids).size === ids.length;
      },
    },
    sources: {},
  },
  sessions: { expirydays: positiveInteger },
  accounts: {
    first: { login: { type: "string" }, password: { type: "string" } },
  },
  log: {
    level: {
      type: "string",
      valid: (v) => ["DEBUG", "INFO", "WARNING", "ERROR"].includes(String(v)),
    },
  },
  mcp: {
    enabled: { type: "boolean" },
    ratelimit: { type: "integer", valid: (v) => Number(v) >= 0 },
  },
};

export interface InstanceConfig {
  server: {
    host: string;
    port: number;
    pathprefix: string;
    allowedhosts: string[];
  };
  vaults: {
    basepath: string;
    entrydefaults: VaultDeclaration;
    entries: Record<string, VaultDeclaration>;
  };
  metadata: { path: string };
  index: { batchsize: number; batchdelay: number; scancachettl: number };
  hub: { scaninterval: number };
  plugins: {
    renderworkers: number;
    allowedsources: string[];
    sources: Record<string, PluginSourceDeclaration>;
  };
  sessions: { expirydays: number };
  accounts: { first: { login: string; password: string } };
  log: { level: string };
  mcp: { enabled: boolean; ratelimit: number };
}

export interface PluginSourceDeclaration {
  url: string;
}
export interface VaultDeclaration {
  path: string;
  admin: string;
}
export interface VaultConfig {
  brand: { name: string; accent: string };
  quickaccess: {
    hide: boolean;
    title: string;
    term: string;
    sort: string;
    limit: number;
  };
  plugins: { autoenable: boolean; autoupdate: boolean; settings: string };
}
export const DECLARATION_SCHEMA: Schema = {
  path: { type: "string", valid: (v) => String(v).trim().length > 0 },
  admin: { type: "string" },
};
export const PLUGIN_SOURCE_SCHEMA: Schema = {
  url: { type: "string", valid: isPluginSourceAddress },
};
export const VAULT_SCHEMA: Schema = {
  brand: {
    name: { type: "string" },
    accent: {
      type: "string",
      valid: (v) => v === "" || /^#[0-9a-fA-F]{6}$/.test(String(v)),
    },
  },
  quickaccess: {
    hide: { type: "boolean" },
    title: { type: "string" },
    term: { type: "string" },
    sort: {
      type: "string",
      valid: (v) => ["score", "title", "lastModified"].includes(String(v)),
    },
    limit: { type: "integer", valid: (v) => Number(v) >= 0 },
  },
  // Address/page/field validation remains owned by the installed plugin schemas.
  plugins: {
    autoenable: { type: "boolean" },
    autoupdate: { type: "boolean" },
    settings: { type: "string" },
  },
};
