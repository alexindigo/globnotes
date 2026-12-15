// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "public";

/**
 * GET /_/brand/:file* — serve the vault's brand files
 * (<vault>/.globnotes/brand/<file>) for pre-login branding. When no
 * custom site.webmanifest exists, one is generated from the brand
 * config so the manifest always reflects the branding.
 */

import * as path from "@std/path";
import { brandDirPath, generateWebManifest } from "@server/brand.ts";
import { guessType } from "@server/files/mimetypes.ts";
import {
  type Context,
  HttpError,
  type PathfinderRequest,
} from "@pathfinder/pathfinder";
import { routeServices } from "@server/vaults/route_adapters.ts";

export const vaultTarget = "brand";

const MANIFEST_NAME = "site.webmanifest";

export default function (
  request: PathfinderRequest<{ file: string }>,
  context?: Context,
): Response {
  const rel = request.params.file;
  if (!rel || rel.includes("..")) {
    throw new HttpError(404, "Not Found");
  }
  const { config } = routeServices(context);
  const bound = context?.state.vaultRequest;
  const dir = brandDirPath(config.statePath);
  const resolved = path.resolve(dir, rel);
  if (resolved !== dir && !resolved.startsWith(dir + path.SEPARATOR)) {
    throw new HttpError(404, "Not Found");
  }

  let body: Uint8Array;
  try {
    if (
      bound &&
      !Deno.realPathSync(resolved).startsWith(
        path.join(Deno.realPathSync(config.statePath), "brand") +
          path.SEPARATOR,
      )
    ) {
      throw new HttpError(404, "Not Found");
    }
    body = Deno.readFileSync(resolved);
  } catch (error) {
    if (bound && !(error instanceof Deno.errors.NotFound)) throw error;
    if (rel === MANIFEST_NAME) {
      return new Response(generateWebManifest(config, bound?.urls), {
        headers: { "content-type": "application/manifest+json" },
      });
    }
    throw new HttpError(404, "Not Found");
  }
  return new Response(body as BodyInit, {
    headers: {
      "content-type": guessType(rel) ?? "application/octet-stream",
    },
  });
}
