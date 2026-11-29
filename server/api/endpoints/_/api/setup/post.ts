// SPDX-License-Identifier: LGPL-3.0-only
import type { PathfinderRequest } from "@pathfinder/pathfinder";
import { bootstrapHandlers } from "@server/auth/bootstrap.ts";
import { identityHttp } from "@server/auth/http_policy.ts";
import { state } from "@server/state.ts";

export const operation = "public";
export default identityHttp(async (request: PathfinderRequest) => {
  const { identity } = state;
  const response = await bootstrapHandlers(identity!.bootstrap).post(
    request._raw,
  );
  response.headers.set("cache-control", "no-store");
  return response;
});
