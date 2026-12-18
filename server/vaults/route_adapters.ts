// SPDX-License-Identifier: LGPL-3.0-only
import type { Context } from "@pathfinder/pathfinder";
import { HttpError } from "@pathfinder/pathfinder";
import { routeFixture } from "../state.ts";
import { preparedRoutes, requireVaultRequest } from "./routes.ts";

// Direct handler tests can install a fixture with initState. A composed
// Pathfinder request must use its bound bundle and never this fixture.
function fixtureAuth() {
  const { identity } = routeFixture();
  if (!identity) throw new HttpError(503, "Accounts are unavailable.");
  identity.lifetime.assertCurrent();
  return identity.composition.auth;
}

export const routeServices = (context?: Context) =>
  context && preparedRoutes(context)
    ? requireVaultRequest(context).bundle
    : routeFixture();

/** Mutation routes capture only the existing guarded note writer. */
export const routeNoteOperations = (context?: Context) =>
  routeServices(context).operations;

export const routeAuth = (context?: Context) =>
  context && preparedRoutes(context)
    ? requireVaultRequest(context).auth
    : fixtureAuth();

export const routeComposition = (context?: Context) =>
  context && preparedRoutes(context)
    ? requireVaultRequest(context).bundle.identity
    : routeFixture().identity!.composition;

export const routeAccess = (context?: Context) =>
  context && preparedRoutes(context)
    ? requireVaultRequest(context).access
    : routeFixture().identity!.access;

export const routeProvisioning = (context?: Context) =>
  context && preparedRoutes(context)
    ? requireVaultRequest(context).provisioning()
    : routeFixture().identity!.provisioning;

export const routeInstance = (context?: Context) =>
  preparedRoutes(context)?.instance ?? routeFixture().identity!;

export const instanceRouteAuth = (context?: Context) =>
  preparedRoutes(context)?.auth ?? fixtureAuth();
