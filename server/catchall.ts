// SPDX-License-Identifier: LGPL-3.0-only

/**
 * Root catch-all: /_/ static assets, vault files and note pages.
 *
 * Mirrors the Python server's `app.mount("/_", StaticFiles(client/dist))`
 * plus `catchall_router.get("/{path:path}")`. Registered via
 * Router.setFallback — it runs outside the middleware chain, so note
 * pages stay public while vault files authenticate explicitly
 * (Python: `require_auth(request)` inside catch_all).
 */

import * as path from "@std/path";
import { file_not_found, invalid_file_path } from "./api_messages.ts";
import { FileNotFoundError, ValueError } from "./files/file_serving.ts";
import { guessType } from "./files/mimetypes.ts";
import {
  type Context,
  HttpError,
  type PathfinderRequest,
} from "@pathfinder/pathfinder";
import type { InstanceAuth } from "./auth/http_policy.ts";
import type { FileServing } from "./files/file_serving.ts";
import { servedFileResponse } from "./files/response.ts";
import {
  requireVaultRoutes,
  targetNotFound,
  type VaultRoutes,
} from "./vaults/routes.ts";

// cwd-relative, same as the Python server's "client/dist/index.html".
const DIST_DIR = path.resolve("client", "dist");
const INDEX_HTML = path.join(DIST_DIR, "index.html");

export function serveIndex(): Response {
  try {
    return new Response(Deno.readTextFileSync(INDEX_HTML), {
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  } catch {
    // Client not built yet (dev checkout) — nothing honest to serve.
    throw new HttpError(404, "Not Found");
  }
}

export function serveAppShell(
  _request?: PathfinderRequest,
  context?: Context,
): Response {
  return requireVaultRoutes(context).shell();
}

/** Serve one built client asset (Python: the /_/ StaticFiles mount). */
function serveStatic(rel: string): Response {
  const resolved = path.resolve(DIST_DIR, rel);
  if (
    resolved !== DIST_DIR &&
    !resolved.startsWith(DIST_DIR + path.SEPARATOR)
  ) {
    throw new HttpError(404, "Not Found");
  }
  let body: Uint8Array;
  try {
    body = Deno.readFileSync(resolved);
  } catch {
    throw new HttpError(404, "Not Found");
  }
  return new Response(body as BodyInit, {
    headers: {
      "content-type": guessType(resolved) ?? "application/octet-stream",
    },
  });
}

function isDocumentNavigation(headers: Headers): boolean {
  const mode = headers.get("sec-fetch-mode");
  const destination = headers.get("sec-fetch-dest");
  if (mode !== null || destination !== null) {
    return mode === "navigate" || destination === "document";
  }
  return (headers.get("accept") ?? "").split(",").some((item) => {
    const [type, ...params] = item.trim().toLowerCase().split(";");
    return type.trim() === "text/html" &&
      !params.some((parameter) => /^\s*q\s*=\s*0(?:\.0*)?\s*$/.test(parameter));
  });
}

function negotiated(response: Response): Response {
  response.headers.append("vary", "Sec-Fetch-Mode, Sec-Fetch-Dest, Accept");
  return response;
}

function neutralVaultDocument(routes: VaultRoutes): Response {
  const response = routes.shell();
  response.headers.set("cache-control", "no-store");
  return negotiated(response);
}

type CatchAllAdapters = {
  auth: InstanceAuth;
  files: FileServing;
  shell?: () => Response;
  noStore?: boolean;
};

export async function catchAll(
  request: PathfinderRequest,
  adapters: CatchAllAdapters,
): Promise<Response> {
  // Static client assets live under /_/ before anything vault-space.
  if (request.path === "/_" || request.path.startsWith("/_/")) {
    const rel = request.path === "/_" ? "" : request.path.slice(3);
    if (!rel || rel.includes("..")) {
      throw new HttpError(404, "Not Found");
    }
    return serveStatic(rel);
  }

  // Vault-space URL → decode (Python's {path:path} converter unquotes).
  let vaultPath: string;
  try {
    vaultPath = request.path.split("/").filter(Boolean)
      .map(decodeURIComponent).join("/");
  } catch {
    throw new HttpError(404, "Not Found");
  }
  const segments = vaultPath.split("/").filter(Boolean);

  // Machinery and hidden paths are never served from the vault space.
  if (segments[0] === "_" || segments.some((s) => s.startsWith("."))) {
    throw new HttpError(404, "Not Found");
  }

  // Navigation gets a generic shell, not an answer about any vault path.
  // Every file fetch is admitted before resolving or probing the target.
  if (isDocumentNavigation(request.headers)) {
    return negotiated((adapters.shell ?? serveIndex)());
  }
  return await serveVaultFile(request, vaultPath, adapters);
}

async function serveVaultFile(
  request: PathfinderRequest,
  vaultPath: string,
  adapters: CatchAllAdapters,
) {
  const lease = await adapters.auth.readLease(request._raw);
  try {
    const response = servedFileResponse(
      adapters.files.get(vaultPath, lease.assertCurrent),
      request._raw,
      lease,
    );
    if (adapters.noStore) response.headers.set("cache-control", "no-store");
    return negotiated(response);
  } catch (error) {
    if (error instanceof FileNotFoundError) {
      throw new HttpError(404, file_not_found);
    }
    if (error instanceof ValueError) {
      throw new HttpError(400, invalid_file_path);
    }
    throw error;
  }
}

/** Uses the same admitted file response as the original direct adapter. */
export async function vaultCatchAll(
  request: PathfinderRequest,
  routes: VaultRoutes,
) {
  const target = routes.locate(request._raw);
  if (target.kind === "app") {
    // Known pages are discovered endpoints. An API miss is never an SPA page.
    const local = target.path.slice(3);
    if (
      !local || local.includes("..") ||
      /^(?:api|mcp|brand|plugins)(?:\/|$)/.test(local)
    ) throw targetNotFound();
    return serveStatic(local);
  }
  if (target.kind === "picker") return neutralVaultDocument(routes);
  if (target.kind !== "vault") throw targetNotFound();
  const segments = target.path.split("/");
  if (
    segments[0] === "_" ||
    segments.some((segment) => segment.startsWith("."))
  ) {
    throw targetNotFound();
  }
  // The document contains no vault data. Its client can open setup or sign-in
  // without discovering whether the requested vault or note exists.
  if (isDocumentNavigation(request.headers)) {
    if (segments[0].startsWith("_")) throw targetNotFound();
    return neutralVaultDocument(routes);
  }
  const { auth, bundle } = await routes.bind(request._raw, target.name);
  return await serveVaultFile(request, target.path, {
    auth,
    files: bundle.files,
    noStore: true,
  });
}

export function createIdentityCatchAll(
  auth: InstanceAuth,
  files: FileServing,
  shell?: () => Response,
) {
  return (request: PathfinderRequest) =>
    catchAll(request, { auth, files, shell });
}
