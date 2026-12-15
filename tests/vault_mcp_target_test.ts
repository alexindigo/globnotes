// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { vaultRoutingFixture } from "./helpers/vault_routing.ts";

Deno.test("prepared MCP binds the transport target before tools and shares its quota across vaults", () =>
  vaultRoutingFixture(async (f) => {
    const call = (
      target: string,
      headers: Record<string, string> = {},
      args = { path: "same" },
    ) =>
      f.fetch(`/_/mcp${target}`, {
        method: "POST",
        headers: {
          ...f.auth,
          ...headers,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "globnotes_get_note", arguments: args },
        }),
      });
    assertEquals(
      (await call("?vault=beta", { origin: "http://other.test" })).status,
      403,
    );
    assertEquals(
      (await call("?vault=beta", { host: "other.test" })).status,
      421,
    );
    assertEquals((await call("")).status, 400);
    assertEquals((await call("?vault=alpha&vault=beta")).status, 400);
    assertEquals((await call("?vault=missing")).status, 404);
    assertEquals((await call("?vault=workshop")).status, 503);
    for (const target of ["alpha", "beta", "alpha"]) {
      const response = await call(`?vault=${target}`);
      const value = await response.json();
      assertEquals([response.status, value.result.structuredContent.content], [
        200,
        `${target} text`,
      ]);
    }
    const limited = await call("?vault=beta");
    assertEquals(limited.status, 429);
    await limited.body?.cancel();
  }));
