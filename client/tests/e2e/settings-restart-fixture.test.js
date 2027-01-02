import { afterEach, beforeEach, expect, it } from "vitest";
import { done, pending, waitUntil } from "../../../tests/helpers/wait.ts";
import { createSettingsRestartFixture } from "./settings-restart-fixture.mjs";
import { bindAddress } from "./http-origin.mjs";

const PROXY_LOG = "proxy-replies.jsonl";
let directory, closers;
beforeEach(async () => { directory = await Deno.makeTempDir({ prefix: "restart-fixture-" }); closers = []; });
afterEach(async () => {
  for (const close of closers.reverse()) await close();
  await Deno.remove(directory, { recursive: true });
});

/** A server whose replies the test holds. Ending its process closes its connections. */
function heldServer(pid) {
  const listener = Deno.listen({ hostname: bindAddress(), port: 0 }), connections = [];
  let gone = 0, requests = 0;
  const accepting = (async () => {
    for await (const connection of listener) {
      connections.push(connection);
      (async () => { const buffer = new Uint8Array(4096); if (await connection.read(buffer) !== null) requests++; while (await connection.read(buffer) !== null); gone++; })().catch(() => { gone++; });
    }
  })().catch(() => {});
  const end = () => { for (const connection of connections) { try { connection.close(); } catch { /* already closed */ } } };
  const server = { pid, baseUrl: `http://${bindAddress()}:${listener.addr.port}`, output: { stdout: `out ${pid}\n`, stderr: `err ${pid}\n` },
    async close() { try { listener.close(); } catch { /* closed before */ } end(); await accepting; } };
  closers.push(server.close);
  return { server, end, asked: count => reach(() => requests >= count, "the server is asked"), left: () => reach(() => gone > 0, "the connection ended"),
    reply: text => connections.at(-1).write(answer(text)), replyAll: text => Promise.all(connections.map(connection => connection.write(answer(text)))) };
}
const answer = text => new TextEncoder().encode(`HTTP/1.1 200 OK\r\ncontent-length: ${text.length}\r\n\r\n${text}`);
const reach = (condition, label) => waitUntil(() => condition() ? done() : pending({ label }), { label, intervalMs: 5 });
const records = () => Deno.readTextFileSync(`${directory}/${PROXY_LOG}`).split("\n").filter(Boolean).map(line => JSON.parse(line));
function fixture(initialServer, launch, options) {
  const owned = createSettingsRestartFixture({ initialServer, launch, directory, ...options });
  closers.push(owned.close);
  return owned;
}

it("passes a held reply on once the server sends it, and makes none up", async () => {
  const held = heldServer(1), proxy = fixture(held.server);
  const asking = fetch(`${proxy.baseUrl}/note`);
  await held.asked(1); await held.reply("late");
  const response = await asking;
  expect([response.status, await response.text(), records()]).toEqual([200, "late", []]);
});

it("ends a request with its server process and records only method, path and reason", async () => {
  const held = heldServer(1), proxy = fixture(held.server);
  const asking = fetch(`${proxy.baseUrl}/note?token=secret`, { method: "POST", headers: { authorization: "Bearer secret" }, body: "secret body" });
  await held.asked(1); held.end();
  const response = await asking;
  expect([response.status, (await response.json()).detail]).toEqual([503, "Owned backend transport unavailable"]);
  expect(records()).toEqual([{ method: "POST", path: "/note", reason: "the server ended the request" }]);
  expect(Deno.readTextFileSync(`${directory}/${PROXY_LOG}`)).not.toContain("secret");
});

it("ends the server's request when the browser goes away", async () => {
  const held = heldServer(1), proxy = fixture(held.server), browser = new AbortController();
  const asking = fetch(`${proxy.baseUrl}/note`, { signal: browser.signal }).catch(error => error.name);
  await held.asked(1); browser.abort();
  expect(await asking).toBe("AbortError");
  await held.left();
  await reach(() => records().length > 0, "the record");
  expect(records()).toEqual([{ method: "GET", path: "/note", reason: "the browser went away" }]);
});

it("answers 503 while no server runs and keeps the output of every server", async () => {
  const first = heldServer(1), second = heldServer(2);
  const answers = [];
  const proxy = fixture(first.server, async () => {
    const response = await fetch(`${proxy.baseUrl}/note`);
    answers.push([response.status, await response.json()]);
    return second.server;
  });
  const restarted = await proxy.restart();
  expect(answers).toEqual([[503, { detail: "Owned restart in progress" }]]);
  expect(restarted).toEqual({ oldPid: 1, newPid: 2, browserOrigin: proxy.baseUrl });
  await proxy.close();
  expect(records()).toEqual([{ method: "GET", path: "/note", reason: "no server is running" }]);
  expect([1, 2].map(count => Deno.readTextFileSync(`${directory}/backend-output-${count}.log`)))
    .toEqual(["out 1\n\n--- stderr\nerr 1\n", "out 2\n\n--- stderr\nerr 2\n"]);
});

it("holdRequests: a request cut off by the restart, and one during it, are asked again at the next server", async () => {
  const first = heldServer(1), second = heldServer(2), asking = [];
  const ask = path => asking.push(fetch(`${proxy.baseUrl}${path}`, { method: "POST", body: "text" }).then(async response => [response.status, await response.text()]));
  const proxy = fixture(first.server, async () => { ask("/during"); await reach(() => proxy.heldRequests === 2, "both requests wait"); return second.server; }, { holdRequests: true });
  ask("/before"); await first.asked(1);
  await proxy.restart(); await second.asked(2); await second.replyAll("next");
  expect([await Promise.all(asking), records()]).toEqual([[[200, "next"], [200, "next"]], []]);
});

it("ends a held request when the fixture closes", async () => {
  const held = heldServer(1), proxy = fixture(held.server);
  const asking = fetch(`${proxy.baseUrl}/note`).then(response => response.body?.cancel(), () => {});
  await held.asked(1);
  await proxy.close(); await asking; await held.left();
  expect(records()).toEqual([{ method: "GET", path: "/note", reason: "the fixture was closed" }]);
});
