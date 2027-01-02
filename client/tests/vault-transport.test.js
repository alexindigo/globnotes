// @vitest-environment jsdom
import { expect, it } from "vitest";
import { createIdentityApi } from "../api.js";

it("binds every read/write and poll before dispatch, but leaves identity requests unqualified", async () => {
  const events = [], entered = Promise.withResolvers(), release = Promise.withResolvers();
  const target = { id: "A", name: "globnotes", layout: { mode: "root", revision: 1 } };
  let active = "A";
  const io = createIdentityApi({ prefix: "/prefix", sessionKey: () => active,
    tokens: { getStoredToken: () => "fixture-token" },
    http: {
      get(path, options) {
        events.push([path, options.params, options.headers.Authorization]);
        if (path === "search" && options.params.vault === "globnotes") { entered.resolve(); return release.promise; }
        return { data: options.params?.vault ?? "instance" };
      },
      request({ method, url, data, params }) { events.push([method, url, data, params]); return { data: "recorded" }; },
    },
    fetch(url, { headers }) {
      events.push([url, headers.authorization]);
      return Promise.resolve(new Response(JSON.stringify({ entries: [], next: 5 }), { headers: { "content-type": "application/json" } }));
    },
  });
  const a = io.bindVault(target, () => active === "A");
  target.name = "not_a"; target.layout.revision++;
  const aResult = a.read("search", { params: { folder: "same", vault: "wrong" } });
  const aRejected = expect(aResult).rejects.toMatchObject({ clientScopeRetired: true });
  await entered.promise;
  active = "B";
  const b = io.bindVault({ id: "B", name: "family", layout: { mode: "named", revision: 2 } }, () => active === "B");
  expect(await b.read("search", { params: { folder: "same" } })).toBe("family");
  expect(await b.write("put", "plugin-host/one/settings/main", { value: "B" })).toBe("recorded");
  expect(await io.getStatus()).toBe("instance");
  const close = await b.openVaultChanges({ since: 2, poll: true, onEvent: event => events.push(event) });
  await close();
  release.resolve({ data: "A-late" });
  await aRejected;
  expect(a.target).toEqual({ id: "A", name: "globnotes", layout: { mode: "root", revision: 1 } });
  expect([b.pluginUrl("one", "app.js", 7, "nonce"), b.brandUrl("logo.svg", 1), b.fileUrl("a b/a#b.png")]).toEqual([
    "/prefix/_/plugins/one/app.js?v=7&activation=nonce&vault=family", "/prefix/_/brand/logo.svg?v=1&vault=family",
    "/prefix/_/api/files/a%20b/a%23b.png?vault=family",
  ]);
  expect([b.stylesUrl(), b.stylesUrl("2")]).toEqual(["/prefix/_/plugins.css?vault=family", "/prefix/_/plugins.css?v=2&vault=family"]);
  expect(events).toEqual([
    ["search", { folder: "same", vault: "globnotes" }, "Bearer fixture-token"],
    ["search", { folder: "same", vault: "family" }, "Bearer fixture-token"],
    ["put", "plugin-host/one/settings/main", { value: "B" }, { vault: "family" }],
    ["auth-check", undefined, "Bearer fixture-token"],
    ["/prefix/_/api/changes?since=2&poll=1&vault=family", "Bearer fixture-token"],
    { event: "cursor", data: { next: 5 } },
  ]);
});
