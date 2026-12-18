// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertMatch, assertRejects } from "@std/assert";
import { bootServer } from "./helpers/boot.ts";
import { fixtureLayout } from "./helpers/fixture_layout.ts";
import { publicScenario, setupScenario } from "./helpers/fixture_scenarios.ts";
import { fixtureTest } from "./helpers/fixture_coordination.ts";

for (const mode of ["edit", "setup", "view"] as const) {
  Deno.test(`session startup: typed expiry supports ${mode}`, async () => {
    const server = await bootServer({
      fixtureScenario: mode === "setup"
        ? setupScenario()
        : publicScenario(mode),
      GLOBNOTES__SESSIONS_EXPIRYDAYS: "3",
    });
    try {
      const query = mode === "setup" ? "" : "?vault=globnotes";
      const response = await fetch(`${server.baseUrl}/_/api/config${query}`);
      assertEquals(response.status, 200);
      const config = await response.json();
      assertEquals(config.setupRequired, mode === "setup");
      assertEquals(config.principal.kind, "guest");
      assertEquals(config.capabilities.canRead, mode !== "setup");
      assertEquals(config.capabilities.canEdit, mode === "edit");
    } finally {
      await server.close();
    }
  });
  fixtureTest(
    `session startup: cutover validates typed expiry even in ${mode}`,
    async (scope) => {
      // Identity seeding reads the layout's valid configuration; only the
      // spawned server sees the deliberately invalid environment override.
      const layout = await fixtureLayout(scope, {});
      const error = await assertRejects(
        () =>
          scope.acquire(() =>
            bootServer({
              fixtureScenario: mode === "setup"
                ? setupScenario()
                : publicScenario(mode),
              GLOBNOTES__SESSIONS_EXPIRYDAYS: "not-an-integer",
            }, { layout }), (server) => server.close()),
        Error,
        "server exited before it was healthy",
      );
      assertMatch(
        error.message,
        /^server exited before it was healthy \(pid \d+, exit code 1\)\. stderr:\n/,
      );
      assertMatch(
        error.message,
        /sessions\.expirydays.*GLOBNOTES__SESSIONS_EXPIRYDAYS/,
      );
    },
  );
}
