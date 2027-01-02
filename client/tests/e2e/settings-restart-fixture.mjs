// SPDX-License-Identifier: LGPL-3.0-only
// Stable owned browser origin across backend restarts; existing launcher unchanged.
import { bindAddress, httpOrigin } from "./http-origin.mjs";

const unavailable = body => new Response(JSON.stringify(body), { status: 503, headers: { "content-type": "application/json" } });

/** A proxied request has no time limit. It ends when the browser goes away, the
 * server process it went to ends, or the fixture closes. The case's artifact
 * folder keeps every reply the proxy makes up itself, in order (proxy-replies.jsonl:
 * no query, headers or body), and the output of every server (backend-output-N.log).
 * `holdRequests`: what gets no answer because of a restart is asked again at the
 * next server, instead of a made-up reply. */
export function createSettingsRestartFixture({ initialServer, launch, directory, holdRequests = false }) {
  let backend = initialServer;
  let launches = 1;
  let restarting = null;
  let closed = false;
  let held = 0;
  const shutdown = new AbortController();
  const replies = `${directory}/proxy-replies.jsonl`;
  Deno.writeTextFileSync(replies, "", { createNew: true });
  function makeUpReply(request, url, reason, body) {
    Deno.writeTextFileSync(replies, JSON.stringify({ method: request.method, path: url.pathname, reason }) + "\n", { append: true });
    return unavailable(body);
  }
  async function stopBackend(server, count) {
    try { await server.close(); }
    finally {
      const { stdout, stderr } = server.output ?? server.logs;
      await Deno.writeTextFile(`${directory}/backend-output-${count}.log`, `${stdout}\n--- stderr\n${stderr}`, { createNew: true });
    }
  }
  const proxy = Deno.serve({ hostname: bindAddress(), port: 0, onListen() {}, signal: shutdown.signal }, async (request, info) => {
    const url = new URL(request.url), body = ["GET", "HEAD"].includes(request.method) ? undefined : await request.arrayBuffer();
    let answer = await forward(request, url, body, info);
    if (holdRequests && restarting && answer.reason) {
      held++;
      try { await restarting; } finally { held--; }
      answer = await forward(request, url, body, info);
    }
    return answer.reason ? makeUpReply(request, url, answer.reason, answer.body) : answer.response;
  });
  /** The server's `response`, or the `reason` why there is none. */
  async function forward(request, url, body, info) {
    const current = backend;
    if (!current) return { reason: "no server is running", body: { detail: "Owned restart in progress" } };
    const headers = new Headers(request.headers); headers.delete("host"); headers.delete("content-length");
    // Deno reports a browser that leaves before the reply only on request.signal,
    // and one that leaves during the reply's body only on info.completed.
    const browserGone = new AbortController(), leave = () => browserGone.abort();
    request.signal.addEventListener("abort", leave, { once: true });
    info.completed.catch(leave);
    try {
      const response = await fetch(`${current.baseUrl}${url.pathname}${url.search}`, {
        method: request.method, headers, body, redirect: "manual", signal: AbortSignal.any([shutdown.signal, browserGone.signal]),
      });
      return { response: new Response(response.body, { status: response.status, headers: response.headers }) };
    } catch (error) {
      const reason = shutdown.signal.aborted ? "the fixture was closed" : browserGone.signal.aborted ? "the browser went away" : "the server ended the request";
      return { reason, body: { detail: "Owned backend transport unavailable", cause: error.name } };
    } finally { request.signal.removeEventListener("abort", leave); }
  }
  return {
    baseUrl: httpOrigin(proxy.addr.port),
    get pid() { return backend?.pid; },
    /** How many requests wait for the next server now. */
    get heldRequests() { return held; },
    async restart() {
      if (closed) throw Error("Owned restart fixture is closed");
      if (restarting) return restarting;
      restarting = (async () => {
        const old = backend; backend = null;
        await stopBackend(old, launches);
        const next = await launch(++launches);
        backend = next;
        await Deno.writeTextFile(`${directory}/backend-restart-${launches}.json`, JSON.stringify({ oldPid: old.pid, newPid: next.pid, backendUrl: next.baseUrl, browserOrigin: this.baseUrl }, null, 2), { createNew: true });
        return { oldPid: old.pid, newPid: next.pid, browserOrigin: this.baseUrl };
      })().finally(() => { restarting = null; });
      return restarting;
    },
    async close() {
      if (closed) return;
      closed = true;
      shutdown.abort();
      let timer;
      try { await Promise.race([proxy.finished, new Promise((_, reject) => { timer=setTimeout(()=>reject(Error("Owned restart proxy closure deadline")),5000); })]); }
      finally { clearTimeout(timer); }
      if (backend) await stopBackend(backend, launches);
    },
  };
}
