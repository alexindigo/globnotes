// SPDX-License-Identifier: LGPL-3.0-only
import type { InstanceConfig, VaultConfig } from "./schema.ts";
import { freeze, type LoadResult } from "./loader.ts";

export interface NotesSettings {
  scanCacheTtlMs: number;
}
export interface IndexSettings {
  batchSize: number;
  batchDelayMs: number;
}
export interface HubSettings {
  scanIntervalMs: number;
}
export interface SessionSettings {
  expirySeconds: number;
}

/** A switch of the vault's plugin policy that the operator stated. */
export interface PolicyPin {
  value: boolean;
  source: "toml" | "environment";
}
export interface PluginSettings {
  renderWorkers: number;
  autoEnable: boolean;
  autoEnablePin?: PolicyPin;
  autoUpdate: boolean;
  autoUpdatePin?: PolicyPin;
  addressed: { raw: string; source: "toml" | "environment" };
}

/** The shipped value is a baseline below the saved policy, not a pin. */
function policyPin(
  { config, provenance }: LoadResult<VaultConfig>,
  name: "autoenable" | "autoupdate",
): PolicyPin | undefined {
  const { layer } = provenance[`plugins.${name}`];
  return layer === "defaults" ? undefined : {
    value: config.plugins[name],
    source: layer === "env" ? "environment" : "toml",
  };
}

/** Saved plugin policy remains separate from explicit operator configuration. */
export function pluginSettings(
  instance: InstanceConfig,
  vault: LoadResult<VaultConfig>,
): PluginSettings {
  const autoEnablePin = policyPin(vault, "autoenable");
  const autoUpdatePin = policyPin(vault, "autoupdate");
  return freeze({
    renderWorkers: instance.plugins.renderworkers,
    autoEnable: vault.config.plugins.autoenable,
    ...(autoEnablePin ? { autoEnablePin } : {}),
    autoUpdate: vault.config.plugins.autoupdate,
    ...(autoUpdatePin ? { autoUpdatePin } : {}),
    addressed: {
      raw: vault.config.plugins.settings,
      source: vault.provenance["plugins.settings"].layer === "env"
        ? "environment"
        : "toml",
    },
  });
}

/** The official source has no address yet, and is shipped as allowed. */
export function allowedSourcesWithoutAddress(
  { allowedsources, sources }: Pick<
    InstanceConfig["plugins"],
    "allowedsources" | "sources"
  >,
): string[] {
  return allowedsources.filter((id) =>
    id !== "official" && !Object.hasOwn(sources, id)
  );
}

/** Unit conversion belongs here, never in each consumer or its hot path. */
export function serviceSettings(instance: InstanceConfig) {
  return freeze({
    notes: { scanCacheTtlMs: instance.index.scancachettl * 1000 },
    index: {
      batchSize: instance.index.batchsize,
      batchDelayMs: instance.index.batchdelay * 1000,
    },
    hub: { scanIntervalMs: instance.hub.scaninterval * 1000 },
    sessions: { expirySeconds: instance.sessions.expirydays * 86_400 },
  });
}
