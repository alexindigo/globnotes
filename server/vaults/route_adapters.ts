// SPDX-License-Identifier: LGPL-3.0-only
import type { Context } from "@pathfinder/pathfinder";
import { activeAuth } from "../auth/middleware.ts";
import { state } from "../state.ts";
import { preparedRoutes, requireVaultRequest } from "./routes.ts";

/** The only compatibility bridge. Delete its legacy branches at cutover. */
export const routeServices = (context?: Context) =>
  context && preparedRoutes(context)
    ? requireVaultRequest(context).bundle
    : state;

/** Mutation routes capture only the existing guarded note writer. */
export const routeNoteOperations = (context?: Context) =>
  routeServices(context).operations;

export const routeAuth = (context?: Context) =>
  context && preparedRoutes(context)
    ? requireVaultRequest(context).auth
    : activeAuth();

export const routeComposition = (context?: Context) =>
  context && preparedRoutes(context)
    ? requireVaultRequest(context).bundle.identity
    : state.identity!.composition;

export const routeAccess = (context?: Context) =>
  context && preparedRoutes(context)
    ? requireVaultRequest(context).access
    : state.identity!.access;

export const routeProvisioning = (context?: Context) =>
  context && preparedRoutes(context)
    ? requireVaultRequest(context).provisioning()
    : state.identity!.provisioning;

export const routeInstance = (context?: Context) =>
  preparedRoutes(context)?.instance ?? state.identity!;

export const instanceRouteAuth = (context?: Context) =>
  preparedRoutes(context)?.auth ?? activeAuth();
