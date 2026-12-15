// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "readVault";

import type { Context, PathfinderRequest } from "@pathfinder/pathfinder";
import { type createInstanceAuth } from "@server/auth/middleware.ts";
import { routeAuth, routeServices } from "@server/vaults/route_adapters.ts";
import { createHttpPolicy } from "@server/auth/http_policy.ts";
import { deliverAdmissionRefusals } from "@server/auth/admission_refusal.ts";
import { renderResponse } from "@server/render/response.ts";

export function createIdentityRender(
  auth: ReturnType<typeof createInstanceAuth>,
  context?: Context,
) {
  const policy = createHttpPolicy(auth);
  return async (request: PathfinderRequest) => {
    return await policy.read(request._raw, "readVault", async (lease) => {
      const urls = context?.state.vaultRequest?.urls;
      const vault = urls &&
        {
          urls,
          plugins: routeServices(context).plugins,
          path: request.query.get("path") ?? "",
        };
      const content = await request.body.text();
      lease.assertCurrent();
      return await renderResponse(content, request.query, lease.viewer, vault);
    });
  };
}

/** POST /_/api/render — render an unsaved markdown buffer through the
 * plugin pipeline (markdown-it + sandboxed worker plugins). The Preview
 * tab's data source: the rendered HTML must reflect the editor's buffer,
 * not the stored note. Body = raw markdown (text/markdown). Optional `path`
 * supplies the vault-relative note path for links; untitled buffers use the
 * vault root. Other query flags match GET: `disabled` (comma-separated plugin ids, from the
 * client's localStorage plugin switches) and `lineNumbers=true`. */
export default deliverAdmissionRefusals(
  function (request: PathfinderRequest, context?: Context): Promise<Response> {
    return createIdentityRender(routeAuth(context), context)(request);
  },
);
