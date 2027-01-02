// SPDX-License-Identifier: LGPL-3.0-only
import {
  type Context,
  HttpError,
  type PathfinderRequest,
} from "@pathfinder/pathfinder";
import {
  committedJson,
  committedWithPrivateJson,
} from "../../auth/http_policy.ts";
import {
  codedReply,
  controlFailure,
  readControlJson,
} from "../../control_json.ts";
import { state } from "../../state.ts";
import { routeAuth, routeServices } from "../../vaults/route_adapters.ts";
import { preparedRoutes, requireVaultRequest } from "../../vaults/routes.ts";
import { PeerRevisionConflict } from "./peers.ts";
import type { DriverSupervisor } from "./supervisor.ts";

/** All instance controls capture authority before acquiring a bounded body. */
export async function driverControl(
  request: PathfinderRequest,
  effect: (
    owner: DriverSupervisor,
    body: unknown,
    guard: () => void,
  ) => Promise<
    { id: string; removed: boolean } | {
      id: string;
      revision: number;
      secrets?: unknown;
    }
  >,
  context: Context | undefined,
): Promise<Response> {
  try {
    const guard = await routeAuth(context).settingsWriteGuard(request._raw);
    const owner = routeServices(context).drivers;
    const bound = context && preparedRoutes(context)
      ? requireVaultRequest(context)
      : null;
    if (!owner) throw new HttpError(503, "Sync is unavailable");
    const body = await readControlJson(request._raw, "Sync controls");
    const outcome = await effect(owner, body, () => {
      guard();
      if (bound) bound.assertBound();
      else if (state.drivers !== owner) throw new PeerRevisionConflict();
    });
    const init = { headers: { "cache-control": "no-store" } };
    return "revision" in outcome && "secrets" in outcome
      ? committedWithPrivateJson(context?.state.identityLease, outcome, {
        id: outcome.id,
        revision: outcome.revision,
      }, init)
      : committedJson(outcome, init);
  } catch (error) {
    if (error instanceof PeerRevisionConflict) {
      return codedReply(error.status, {
        code: error.code,
        detail: error.message,
      });
    }
    if (error instanceof TypeError || error instanceof SyntaxError) {
      return controlFailure(new HttpError(400, "Invalid sync controls"));
    }
    return controlFailure(error);
  }
}
