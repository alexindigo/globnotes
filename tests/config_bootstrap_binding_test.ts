// SPDX-License-Identifier: LGPL-3.0-only
import { directoryNames } from "./helpers/directory_names.ts";
import { assertEquals } from "@std/assert";
import { bootServer } from "./helpers/boot.ts";
import { createUuid } from "../shared/uuid.ts";

/** Fresh metadata preparation must not look like out-of-band configuration edits. */
Deno.test("config bootstrap: first branding save after fresh setup retains valid parent binding", async () => {
  const root = await Deno.makeTempDir({ prefix: "config-bootstrap-binding-" });
  const vault = `${root}/globnotes`;
  await Deno.mkdir(vault);
  const server = await bootServer({ GLOBNOTES_GLOBNOTES_PATH: vault });
  try {
    const setup = await fetch(`${server.baseUrl}/_/api/setup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: "alice",
        password: "password",
        everybody: "edit",
        updateId: createUuid(),
      }),
    });
    assertEquals(setup.status, 200);
    const { access_token } = await setup.json();
    const form = new FormData();
    form.append("name", "First saved brand");
    const response = await fetch(`${server.baseUrl}/_/api/brand`, {
      method: "POST",
      headers: { authorization: `Bearer ${access_token}` },
      body: form,
    });
    const body = await response.json();
    const config = await fetch(`${server.baseUrl}/_/api/config?vault=globnotes`)
      .then(
        (response) => response.json(),
      );
    console.log(JSON.stringify({
      retainedBootstrapFixture: root,
      setupStatus: setup.status,
      brandStatus: response.status,
      body,
      brandConsumer: config.brand,
      metadataEntries: directoryNames(`${vault}/.globnotes`),
    }));
    assertEquals(response.status, 200);
    assertEquals(config.brand.name, "First saved brand");
  } finally {
    await server.close();
  }
});
