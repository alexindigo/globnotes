// SPDX-License-Identifier: LGPL-3.0-only
import type { Middleware } from "@pathfinder/pathfinder";
import type { McpEndpoint } from "@server/mcp/endpoint.ts";
import type { VaultRoutes } from "@server/vaults/routes.ts";

export default ((_request, context) => {
  const { vaultRoutes, vaultMcp } = context.app as {
    vaultRoutes?: VaultRoutes;
    vaultMcp?: McpEndpoint | null;
  };
  context.state.vaultRoutes = vaultRoutes;
  context.state.vaultMcp = vaultMcp;
}) satisfies Middleware;
