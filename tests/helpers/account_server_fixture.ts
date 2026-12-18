// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { dirname } from "@std/path";
import { bootServer, type TestServer } from "./boot.ts";
import type { FixtureScope } from "./fixture_scope.ts";
import { admitLayout, fixtureLayout } from "./fixture_layout.ts";
import { identityPaths } from "../../server/auth/bootstrap.ts";

export const initialNote = "# Victim\n";
export const hiddenVault = {
  status: 404,
  body: { detail: "Not Found" },
};
export const restrictedAccount = {
  status: 403,
  body: {
    code: "password_change_required",
    detail: "password_change_required",
  },
};
export const refusedSignIn = {
  status: 401,
  body: {
    code: "credentials_refused",
    detail: "Invalid authentication credentials.",
  },
};
export const offlineRecovery =
  "Identity state requires offline operator recovery or explicit migration; public setup is unavailable.";

export async function accountServerFixture(
  scope: FixtureScope,
  prepare?: (root: string) => void,
) {
  const layout = await fixtureLayout(scope, {});
  const paths = identityPaths({ env: layout.environment, overlayPath: null });
  const note = `${layout.vault}/Victim.md`;
  await admitLayout(layout, scope, async () => {
    prepare?.(dirname(layout.instance));
    await Deno.writeTextFile(note, initialNote);
  });
  const open = async (
    inputs: Record<string, unknown> = {},
    denoArgs?: string[],
  ) =>
    (await scope.acquire(
      () => bootServer(inputs, { layout, denoArgs }),
      (server) => server.close(),
    )).value;
  return {
    layout,
    paths,
    open,
    note,
    accountFile: `${paths.instance}/accounts.json`,
    signingFile: `${paths.instance}/sessions.json`,
    accessFile: `${paths.vault}/access.json`,
    journalFile: `${paths.instance}/identity-transaction.json`,
  };
}

export async function request(
  server: TestServer,
  route: string,
  token?: string,
  method = "GET",
  body?: unknown,
) {
  const response = await fetch(`${server.baseUrl}/_/api/${route}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

export function login(
  server: TestServer,
  username: string,
  password: string,
  totp?: string,
) {
  return request(server, "token", undefined, "POST", {
    username,
    password,
    ...(totp === undefined ? {} : { totp }),
  });
}

export async function saveNote(
  server: TestServer,
  token: string | undefined,
  baseContent: string,
  newContent: string,
) {
  return await request(server, "notes/Victim", token, "PATCH", {
    baseContent,
    newContent,
  });
}

export async function completePassword(
  server: TestServer,
  token: string,
  currentPassword: string,
  newPassword: string,
  updateId: string,
) {
  const own = await request(server, "account", token);
  assertEquals(own.status, 200);
  const result = await request(server, "account", token, "PATCH", {
    revision: own.body.credentialRevision,
    updateId,
    currentPassword,
    newPassword,
  });
  assertEquals([result.status, result.body.requiresLogin], [200, true]);
  assertEquals(await request(server, "auth-check", token), refusedSignIn);
}

export async function optionalBytes(filename: string): Promise<string | null> {
  try {
    return await Deno.readTextFile(filename);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  }
}
