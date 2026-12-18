// SPDX-License-Identifier: LGPL-3.0-only
import type { Context, PathfinderRequest } from "@pathfinder/pathfinder";
import { identityHttp } from "@server/auth/http_policy.ts";
import { requireVaultRoutes } from "@server/vaults/routes.ts";

export const operation = "createVault";
export default identityHttp((request: PathfinderRequest, context: Context) =>
  requireVaultRoutes(context).create(request._raw)
);
