// SPDX-License-Identifier: LGPL-3.0-only
import {
  type Context,
  HttpError,
  type PathfinderRequest,
} from "@pathfinder/pathfinder";
import {
  queryVault,
  stripInstancePrefix,
  vaultLayout,
  vaultLocation,
  vaultUrls,
} from "../../shared/vault_urls.ts";
import { identityTokenScope } from "../../shared/identity_token.ts";
import { InstanceAuthority } from "../auth/authority.ts";
import { AdmissionRefusal } from "../auth/admission_refusal.ts";
import { deliveryJson, targetNotFound } from "../auth/http_policy.ts";
import { createInstanceAuth } from "../auth/middleware.ts";
import type { Principal } from "../auth/sessions.ts";
import type { InstanceIdentity } from "../auth/instance.ts";
import { identityStatus } from "../auth/projection.ts";
import { VaultAccess } from "../auth/access.ts";
import { readRequestJson } from "../auth/request_json.ts";
import { parseVaultCreation, type VaultCreation } from "./creation.ts";
import type { AccountProvisioning } from "../auth/provisioning.ts";
import type { VaultRegistry } from "./registry.ts";
import type { createVaultServiceRegistry, VaultServices } from "./services.ts";
import {
  createMcpEndpoint,
  identityMcpCaller,
  type McpEndpoint,
  type McpEndpointAdapters,
} from "../mcp/endpoint.ts";
import { createMcpVault } from "../mcp/vault.ts";
import { isInstalledSourceFingerprint } from "../plugins/installed_source.ts";

type Provisioning = Pick<
  AccountProvisioning,
  "createAndAdd" | "reviewResponse"
>;
type Entry = ReturnType<VaultRegistry["snapshot"]>["active"][number];
type Instance = Pick<
  InstanceIdentity,
  "sessions" | "lifetime" | "account" | "bootstrap"
>;
type Services = Pick<
  ReturnType<typeof createVaultServiceRegistry>,
  "activeBundle" | "status"
>;

export { targetNotFound } from "../auth/http_policy.ts";

/** Pure prefix rewriting is shared with the old transport. Keep the origin and
 * query and never resolve an input path as a relative authority/hostname. */
export function stripRequestPrefix(request: Request, prefix: string) {
  if (!prefix) return request;
  const url = new URL(request.url);
  const local = stripInstancePrefix(url.pathname, prefix);
  if (!local) return null;
  return new Request(`${url.origin}${local}${url.search}`, request);
}

export function createVaultRoutes(options: {
  registry: Pick<VaultRegistry, "snapshot">;
  services: Services;
  instance: Instance;
  prefix: string;
  release: { version: string | null; revision: string | null };
  shell(): Response;
  /** Step 5/8 supplies the instance journal workflow for this exact access owner. */
  provisioning?(access: VaultAccess): Provisioning;
  creation?: VaultCreation;
}) {
  const { registry, services, instance, prefix, release, shell, provisioning } =
    options;
  const { sessions, lifetime } = instance;
  const cookieName = identityTokenScope(prefix).cookieName;
  const auth = createInstanceAuth({
    sessions,
    lifetime: () => lifetime,
    cookieName,
    vault: () => null,
  });
  const authority = new InstanceAuthority(sessions, () => null, lifetime);
  function snapshot() {
    const { active, revision } = registry.snapshot();
    const layout = vaultLayout(active.map(({ record }) => record), revision);
    return { active, layout };
  }
  const layout = () => snapshot().layout;
  function targetName(request: Request, required: boolean) {
    const target = queryVault(
      new URL(request.url).searchParams,
      layout(),
      required,
    );
    if (target.kind === "malformed") {
      throw new HttpError(400, "Malformed vault target.");
    }
    if (target.kind === "target") return target.name;
    if (required) throw new HttpError(400, "A vault target is required.");
    return null;
  }
  function visible(
    entry: Entry,
    principal: Principal,
    bundle: VaultServices | undefined,
  ) {
    if (!entry.acl || (!bundle && principal.kind === "guest")) {
      return null;
    }
    const level = authority.vaultVisibility(principal, entry.acl);
    return level === "none" ? null : level;
  }
  async function vaultPrincipal(request: Request) {
    if (instance.bootstrap.status().setupRequired) {
      throw new AdmissionRefusal("setup_required");
    }
    const principal = await auth.principal(request);
    if (principal.kind === "account" && principal.passwordChangeRequired) {
      throw new AdmissionRefusal("password_change_required");
    }
    return principal;
  }
  async function bind(
    request: Request,
    name: string,
    options?: { receipt?: boolean },
  ) {
    return await bindPrincipal(
      name,
      await vaultPrincipal(request),
      options,
    );
  }
  async function bindQuery(
    request: Request,
    { required, receipt }: { required: boolean; receipt?: boolean },
  ) {
    if (!required && !new URL(request.url).searchParams.has("vault")) {
      return null;
    }
    const principal = await vaultPrincipal(request);
    const name = targetName(request, required);
    return name ? bindPrincipal(name, principal, { receipt }) : null;
  }
  function bindPrincipal(
    name: string,
    principal: Principal,
    { receipt = false }: { receipt?: boolean } = {},
  ) {
    const admitted = snapshot();
    const entry = admitted.active.find(({ record }) => record.name === name);
    const bundle = entry && services.activeBundle(entry.record.id);
    if (!entry) throw targetNotFound();
    const { id } = entry.record;
    const current = snapshot();
    const currentEntry = current.active.find(({ record }) => record.id === id);
    // The request holds the exact registry entry and service from admission.
    if (
      currentEntry?.record !== entry.record ||
      current.layout.mode !== admitted.layout.mode ||
      services.activeBundle(id) !== bundle
    ) throw targetNotFound();
    const level = visible(currentEntry, principal, bundle);
    if (
      !(receipt && bundle && principal.kind === "account" &&
        !principal.passwordChangeRequired) && !level
    ) throw targetNotFound();
    if (!bundle) {
      throw new HttpError(
        503,
        `Vault unavailable: ${
          services.status(id)?.state === "unavailable"
            ? "storage or services unavailable"
            : "services not active"
        }.`,
        { "Cache-Control": "no-store" },
      );
    }
    const composition = bundle.identity;
    if (
      composition.vault.id !== id || composition.vault.acl !== currentEntry.acl
    ) {
      throw new Error("Registry and vault service owners disagree.");
    }
    const assertBound = () => {
      if (services.activeBundle(id) !== bundle) throw targetNotFound();
    };
    const selectedAuth = createInstanceAuth({
      sessions,
      cookieName,
      lifetime: () => composition.authority.lifetime,
      principalSource: auth.principal,
      vault: () =>
        services.activeBundle(id) === bundle ? composition.vault : null,
    });
    const access = new VaultAccess(composition.authority, composition.vault);
    return Object.freeze({
      principal,
      bundle,
      auth: selectedAuth,
      access,
      assertBound,
      requireExactReceipt: () => {
        assertBound();
        return !visible(currentEntry, principal, bundle);
      },
      urls: vaultUrls(prefix, admitted.layout, name),
      provisioning: () => {
        if (!provisioning) {
          if (!visible(currentEntry, principal, bundle)) throw targetNotFound();
          throw new HttpError(503, "Account provisioning is unavailable.");
        }
        return provisioning(access);
      },
    });
  }
  async function list(request: Request) {
    const lease = await auth.instanceLease(request, "readInstance");
    return deliveryJson(() => {
      const { active, layout } = snapshot();
      lease.assertCurrent();
      const vaults = active.flatMap((entry) => {
        const { id, name } = entry.record;
        const bundle = services.activeBundle(id);
        if (!visible(entry, lease.principal, bundle)) return [];
        const capabilities = bundle?.identity.authority
          .capabilities(lease.principal);
        return [{
          id,
          name,
          status: bundle ? "active" : "unavailable",
          capabilities: {
            canRead: capabilities?.canRead ?? false,
            canEdit: capabilities?.canEdit ?? false,
            canManageVault: capabilities?.canManageVault ?? false,
          },
        }];
      });
      const { canCreateVault } = authority.capabilities(lease.principal, null);
      lease.assertCurrent();
      return { layout, vaults, canCreateVault };
    });
  }
  async function create(
    request: Request,
    body: { text(): Promise<string> } = request,
  ) {
    const lease = await auth.instanceLease(request, "createVault");
    lease.assertCurrent();
    if (!options.creation) {
      throw new HttpError(503, "Vault creation is unavailable.");
    }
    const input = parseVaultCreation(await readRequestJson(body));
    const outcome = await options.creation.execute(
      input,
      lease,
      request.signal,
    );
    return deliveryJson(outcome.read, {
      status: outcome.body.status === "adoption_required" ? 409 : 200,
    });
  }
  async function status(request: Request) {
    const admission = await auth.statusAdmission(request);
    return new Response(
      admission.lease.body(admission.lease.prepare({
        ...identityStatus({
          sessions,
          setupStatus: () => instance.bootstrap.status(),
          release,
        }, admission),
        layout: layout(),
      })),
      {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        },
      },
    );
  }
  return Object.freeze({
    layout,
    targetName,
    bind,
    bindQuery,
    list,
    create,
    status,
    instance,
    auth,
    shell,
    release,
    locate: (request: Request) =>
      vaultLocation(new URL(request.url), "", layout()),
  });
}

export type VaultRoutes = ReturnType<typeof createVaultRoutes>;
export type VaultRequestContext = Awaited<ReturnType<VaultRoutes["bind"]>>;

/** Pathfinder registers HEAD only where explicitly discovered. Reuse the GET
 * asset handler and its admission/response fence under the prepared transport.
 * Leave method policy (notably plugin proxy and MCP) to their real handlers. */
export function withVaultAssetHead<Info>(
  routes: VaultRoutes,
  handle: (request: Request, info: Info) => Response | PromiseLike<Response>,
) {
  return async (request: Request, info: Info): Promise<Response> => {
    if (request.method !== "HEAD") return await handle(request, info);
    const target = routes.locate(request);
    if (
      target.kind !== "vault" && !(target.kind === "app" &&
        /^\/_\/(?:api\/files\/|brand\/|plugins\/|plugins\.css$|assets\/)/.test(
          target.path,
        ))
    ) {
      return await handle(request, info);
    }
    const response = await handle(
      new Request(request, { method: "GET" }),
      info,
    );
    // The protected source has one owner and may not delay returning HEAD.
    response.body?.cancel().catch(() => {});
    return new Response(null, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

export function createVaultMcpEndpoint(
  routes: VaultRoutes,
  adapters: Pick<McpEndpointAdapters, "version" | "rateLimiter">,
) {
  return createMcpEndpoint({
    ...adapters,
    async target(request) {
      const bound = (await routes.bindQuery(request, { required: true }))!;
      return {
        vault: createMcpVault(bound.bundle),
        writable: () => bound.bundle.lifecycle.writable(),
        callerAccess: identityMcpCaller(bound.auth),
      };
    },
  });
}

declare module "@pathfinder/pathfinder" {
  interface State {
    vaultRoutes?: VaultRoutes;
    vaultMcp?: McpEndpoint | null;
    vaultRequest?: VaultRequestContext;
  }
}

export function preparedRoutes(context?: Context): VaultRoutes | undefined {
  return context?.state?.vaultRoutes;
}

export function preparedMcp(context: Context): McpEndpoint | null {
  return context.state.vaultMcp ?? null;
}

export function requireVaultRoutes(context?: Context): VaultRoutes {
  const routes = preparedRoutes(context);
  if (!routes) throw new Error("Request has no instance vault routes.");
  return routes;
}

/** Used by discovered endpoints after middleware has bound the target. */
export function requireVaultRequest(context: Context): VaultRequestContext {
  const bound = context.state.vaultRequest;
  if (!bound) throw new Error("Vault operation has no bound request context.");
  return bound;
}

export type { VaultServices };

export function pluginAssetFingerprint(
  request: PathfinderRequest,
  context?: Context,
) {
  if (!preparedRoutes(context)) return undefined;
  const versions = request.query.getAll("v");
  const fingerprint = versions[0];
  if (versions.length !== 1 || !isInstalledSourceFingerprint(fingerprint)) {
    throw targetNotFound();
  }
  return fingerprint;
}
