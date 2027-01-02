import * as constants from "./constants.js";

import { Note, SearchResult } from "./classes.js";

import axios from "axios";
import { getStoredToken } from "./tokenStorage.js";
import { getToastOptions } from "./helpers.js";
import router from "./router.js";
import { readPathPrefix } from "./pathPrefix.js";
import { CHANGE_STREAM_STALL_MS } from "../shared/vault_changes.ts";
import { hasUnsavedWork } from "./sessionActions.js";
import { requestReauthentication } from "./reauthentication.js";
import { createOperationOwner } from "./operationOwner.js";
import { bindContext, createSessionContext, retiredContext } from "./sessionContext.js";
import { isVaultName, vaultUrls } from "../shared/vault_urls.ts";

const pathPrefix = readPathPrefix();

const legacyApi = axios.create({ baseURL: `${pathPrefix}/_/api` });
let activeVaultPort;
/** Inject only at cutover. A mounted multi-vault app with no selection has
 * no target transport, rather than inheriting the legacy adapter. */
export function bindVaultTransport(read) {
  activeVaultPort = read;
  return () => { if (activeVaultPort === read) activeVaultPort = undefined; };
}
export function captureVaultTransport() {
  if (!activeVaultPort) return undefined;
  const bound = activeVaultPort();
  if (!bound) throw retiredContext();
  return bound;
}
export function captureVaultResult() {
  if (!activeVaultPort) return () => true;
  const scope = activeVaultPort();
  return scope?.captureResult() ?? (() => false);
}

export function brandAssetUrl(file, revision, prefix = pathPrefix) {
  if (activeVaultPort) return activeVaultPort()?.brandUrl(file, revision) ?? null;
  return `${prefix}/_/brand/${file}${revision === undefined ? "" : `?v=${encodeURIComponent(revision)}`}`;
}

export function fileAssetUrl(path, prefix = pathPrefix) {
  if (activeVaultPort) return captureVaultTransport().fileUrl(path);
  return targetStreamUrl(prefix, `files/${encodeVaultFile(path)}`);
}

const api = Object.freeze(Object.fromEntries(["get", "post", "patch", "put", "delete"].map(method => [method,
  (...args) => (captureVaultTransport()?.http ?? legacyApi)[method](...args),
])));

/** Prepared instance transport. Capture credentials before preparation/queueing;
 * callers own their final UI delivery separately from the original wire. */
export function createIdentityApi({ tokens, sessionKey, context = createSessionContext({ key: sessionKey, tokens }), prefix = pathPrefix,
  http = axios.create({ baseURL: `${prefix}/_/api` }), fetch: request = fetch,
  onAuthorityFailure = () => {} } = {}) {
  const get = http.get?.bind(http), post = http.post?.bind(http), send = http.request?.bind(http);
  async function exchange(kind, path, data, options = {}, recovery = false, scope, raw = false) {
    const { current: credential, token } = context.transport(recovery);
    const current = bindContext(() => credential() && (!scope || scope.current()));
    if (!current()) throw retiredContext();
    let result;
    const owner = createOperationOwner({ owner: Object.freeze({}),
      prepare() {
        const prepared = { ...options, ...(scope && { params: targetParams(scope, options.params) }), headers: { ...(options.headers ?? {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}) } };
        return { value: prepared };
      },
      dispatch: prepared => kind === "read" ? get(path, prepared) : send({ ...prepared, method: kind, url: path, data }),
      channels: { failure: { deliver: error => onAuthorityFailure(error, current) } },
      completion: { prepare: response => ({ value: raw ? response : response.data }), deliver: value => { result = value; } },
    });
    const operation = owner.operation(kind === "read" ? "live" : "outcome", current);
    try {
      const response = await owner.dispatch(operation, path);
      if (!owner.complete(operation, response.value)) throw retiredContext();
    } catch (error) {
      if (!recovery && [401, 403].includes(error.response?.status ?? error.status)) owner.deliver(operation, "failure", error);
      throw error;
    } finally { (await owner.dispose()).throwIfFailed(); }
    if (kind === "read" && !current()) throw retiredContext();
    return result;
  }
  async function stream(open, options, scope) {
    const { current: credential, token } = context.transport(false);
    const current = bindContext(() => credential() && (!scope || scope.current()));
    const owner = createOperationOwner({ owner: Object.freeze({}),
      prepare: value => ({ value: { ...value } }),
      dispatch: (value, delivery) => open({ ...value, request, readToken: () => token, basePrefix: prefix, isCurrent: current,
        target: scope?.target,
        onEvent: event => delivery.deliver("event", event), onClose: reason => delivery.deliver("close", reason) }),
      release: close => close?.(),
      // EOF and body faults belong to the reconnect owner.
      channels: { event: { deliver: value => options.onEvent?.(value) }, close: { deliver: value => options.onClose?.(value) },
        failure: { deliver: error => onAuthorityFailure(error, current) } },
    });
    const operation = owner.operation("live", current);
    try { await owner.dispatch(operation, options); }
    catch (error) {
      if ([401, 403].includes(error.response?.status ?? error.status)) owner.deliver(operation, "failure", error);
      (await owner.dispose()).throwIfFailed(error);
    }
    return async () => { (await owner.dispose()).throwIfFailed(); };
  }
  function bindVault(target, current, { candidate = false } = {}) {
    const scope = Object.freeze({ target: captureVaultTarget(target), current });
    const urls = vaultUrls(prefix, scope.target.layout, scope.target.name);
    const run = (method, path, data, options, raw) =>
      exchange(method, vaultApiPath(path), data, options, false, scope, raw);
    const http = Object.freeze({
      get: (path, options) => run("read", path, undefined, options, true),
      post: (path, data, options) => run("post", path, data, options, true),
      put: (path, data, options) => run("put", path, data, options, true),
      patch: (path, data, options) => run("patch", path, data, options, true),
      delete: (path, options = {}) => run("delete", path, options.data, options, true),
    });
    return Object.freeze({ target: scope.target, current, http,
      captureResult() {
        const projection = context.capture();
        return bindContext(() => current() && projection());
      },
      read: (path, options) => run("read", path, undefined, options),
      write: (method, path, data, options) => run(method, path, data, options),
      getConfig: options => exchange("read", "config", undefined, options, candidate, scope),
      openPluginHostEvents: options => stream(openPluginHostEvents, options, scope),
      openVaultChanges: options => stream(openVaultChanges, options, scope),
      pluginUrl: (id, file, generation, nonce) => urls.app(`plugins/${id}/${file}`,
        new URLSearchParams({ v: generation, ...(nonce === undefined ? {} : { activation: nonce }) })),
      stylesUrl: version => urls.app("plugins.css", version === undefined ? undefined : new URLSearchParams({ v: version })),
      brandUrl: (file, revision) => urls.app(`brand/${file}`, revision === undefined ? undefined : new URLSearchParams({ v: revision })),
      fileUrl: path => targetStreamUrl(prefix, `files/${encodeVaultFile(path)}`, undefined, scope.target),
    });
  }
  return Object.freeze({ read: (path, options) => exchange("read", path, undefined, options),
    write: (method, path, data, options) => exchange(method, path, data, options),
    getConfig: options => exchange("read", "config", undefined, options, true),
    getStatus: options => exchange("read", "auth-check", undefined, options, true),
    getVaults: options => exchange("read", "vaults", undefined, options, true),
    postVault: (data, options) => exchange("post", "vaults", data, options, true),
    bindVault,
    async getToken(username, password, totp) {
      const { current } = context.transport(true);
      const token = (await post("token", { username, password, ...(totp ? { totp } : {}) })).data.access_token;
      if (!current()) throw retiredContext();
      return token;
    },
    openPluginHostEvents: options => stream(openPluginHostEvents, options),
    openVaultChanges: options => stream(openVaultChanges, options),
  });
}

export function captureVaultTarget({ id, name, layout }) {
  if (typeof id !== "string" || !id || typeof name !== "string" || !isVaultName(name) ||
      !["root", "named"].includes(layout?.mode) || !Number.isSafeInteger(layout.revision) || layout.revision < 0 ||
      layout.mode === "root" && name !== "globnotes") throw new TypeError("Invalid vault target.");
  return Object.freeze({ id, name, layout: Object.freeze({ mode: layout.mode, revision: layout.revision }) });
}

/** One reader per mounted editor; no module-scope vault data. The legacy
 * transport keeps its cookie-only read until the coordinated cutover. */
export function createEditorPluginReaders({ vault, current, request = fetch, prefix = pathPrefix }) {
  const live = () => current() && (!vault || vault.current());
  async function readTags() {
    if (!live()) return [];
    const result = await Promise.resolve().then(async () => {
      if (!live()) return [];
      if (vault) return await vault.read("tags");
      const response = await request(`${prefix}/_/api/tags`);
      return response.ok ? await response.json() : [];
    }).catch(() => []);
    return live() && Array.isArray(result) ? result.slice() : [];
  }
  return Object.freeze({ readTags });
}

export function editorPluginModuleUrl(id, generation, vault, prefix = pathPrefix) {
  if (vault) return vault.pluginUrl(id, "client.js", generation);
  const version = generation === undefined ? "" : `?v=${encodeURIComponent(generation)}`;
  return `${prefix}/_/plugins/${encodeURIComponent(id)}/client.js${version}`;
}

export function applicationPluginModuleUrl(id, sourceGeneration, activation, vault, prefix = pathPrefix) {
  return vault ? vault.pluginUrl(id, "app.js", sourceGeneration, activation)
    : `${prefix}/_/plugins/${encodeURIComponent(id)}/app.js?v=${encodeURIComponent(activation)}`;
}

function vaultApiPath(path) {
  // Bound transport accepts an already encoded relative endpoint, never a
  // network destination. Keep all query construction separate from its path.
  if (typeof path !== "string" || !/^[a-z][a-z0-9-]*(?:\/[^/?#\\]*)*$/.test(path) ||
      path.split("/").some(part => /^\.{1,2}$/.test(decodeURIComponent(part)))) throw new TypeError("Invalid vault endpoint.");
  return path;
}

function targetParams(scope, input) {
  const params = input instanceof URLSearchParams ? new URLSearchParams(input) : { ...input };
  // Explicit even in root mode: an old write/retry may reach the server after
  // a layout change. Config is optional-target even in root mode.
  if (params instanceof URLSearchParams) params.set("vault", scope.target.name);
  else params.vault = scope.target.name;
  return params;
}

const encodeVaultFile = path => path.split("/").map(encodeURIComponent).join("/");
function targetStreamUrl(prefix, path, query, target) {
  const params = new URLSearchParams(query);
  if (target) params.set("vault", target.name);
  const search = params.toString();
  return `${prefix}/_/api/${path}${search ? `?${search}` : ""}`;
}

// The request's existing controller owns the forwarding listener too. Unlike
// AbortSignal.any this works on the configured Vite baseline browsers.
function followRequestSignal(controller, signal) {
  if (signal?.aborted) controller.abort(signal.reason);
  else signal?.addEventListener("abort", () => controller.abort(signal.reason), { once: true, signal: controller.signal });
  return controller.signal;
}

// A refused response must not join an unrelated tee peer. Request retirement
// fences callbacks; observe cancellation without claiming that peer has ended.
function cancelResponseBody(response) {
  response.body?.cancel().catch(() => {});
}

legacyApi.interceptors.request.use(
  // If the request is not for the token endpoint, add the token to the headers.
  function (config) {
    if (config.url !== "token") {
      const token = getStoredToken();
      if (token) {
        config.headers.Authorization = `Bearer ${token}`;
      }
    }
    return config;
  },
  function (error) {
    return Promise.reject(error);
  },
);

export { operationError } from "./operationErrors.js";

export function apiErrorHandler(error, toast) {
  if (error.response?.status === 401) {
    if (hasUnsavedWork()) {
      requestReauthentication();
      return;
    }
    // Browser plugin contributions die with the credential; reconnect
    // requires fresh authorization.
    import("./pluginRuntime.js").then((m) => m.stopPluginRuntime());
    const redirectPath = router.currentRoute.value.fullPath;
    router.push({
      name: "login",
      query: { [constants.params.redirect]: redirectPath },
    });
  } else {
    console.error(error);
    toast.add(
      getToastOptions(
        "Unknown error communicating with the server. Please try again.",
        "Unknown Error",
        "error",
      ),
    );
  }
}

export async function getConfig() {
  try {
    const response = await api.get("config");
    return response.data;
  } catch (response) {
    return Promise.reject(response);
  }
}

// Prepared account transports do not use the legacy live-token interceptor.
// Controllers pass the credential captured by the original form at dispatch.
const accountApi = axios.create({ baseURL: `${pathPrefix}/_/api` });
const accountHeaders = ({ token = getStoredToken() } = {}) => ({ headers: token ? { Authorization: `Bearer ${token}` } : {} });
export const getOwnAccount = async options => (await accountApi.get("account", accountHeaders(options))).data;
export const patchOwnAccount = async (data, options) => (await accountApi.patch("account", data, accountHeaders(options))).data;
export const postAccountTotpEnrolment = async options => (await accountApi.post("account/totp-enrolment", undefined, accountHeaders(options))).data;
export const getSetupStatus = async () => (await accountApi.get("setup")).data;
export const postIdentitySetup = async data => (await accountApi.post("setup", data)).data;
export const postIdentitySetupEnrolment = async username => (await accountApi.post("setup/totp-enrolment", { username })).data;
const accessHttp = options => options?.vault?.http ?? captureVaultTransport()?.http ?? accountApi;
export const getIdentityAccess = async options => (await accessHttp(options).get("access", accountHeaders(options))).data;
export const putIdentityAccess = async (data, options) => (await accessHttp(options).put("access", data, accountHeaders(options))).data;
export async function getIdentityAccessOutcome(updateId, options) {
  const { data } = await accessHttp(options).get("auth-check", { ...accountHeaders(options), params: { accessUpdateId: updateId } });
  if (typeof data?.matched !== "boolean") throw Error("Missing access outcome.");
  return data;
}
export const postIdentityAccount = async (data, options) => (await accessHttp(options).post("accounts", data, accountHeaders(options))).data;
export async function getIdentityAccountOutcome(operationId, options) {
  const { data, headers } = await accessHttp(options).get("accounts", { ...accountHeaders(options), params: { operationId } });
  return { ...data, settled: headers["globnotes-creation-settled"] === "true" };
}

export async function getConflicts() { return (await api.get("conflicts")).data; }
export async function getConflict(id, vault) {
  return (await (vault?.http ?? api).get(`conflicts/${encodeURIComponent(id)}`)).data;
}
export async function resolveConflict(id, request, vault) {
  return (await (vault?.http ?? api).post(`conflicts/${encodeURIComponent(id)}/resolve`, request)).data;
}

const driverRoute = id => `drivers/${encodeURIComponent(id)}`;
export async function getDrivers() { return (await api.get("drivers")).data; }
export async function postDriver(request) { return (await api.post("drivers", request)).data; }
export async function putDriver(id, request) { return (await api.put(driverRoute(id), request)).data; }
export async function deleteDriver(id, request) { return (await api.delete(driverRoute(id), { data: request })).data; }
export async function putDriverSecret(id, key, request) { return (await api.put(`${driverRoute(id)}/secrets/${encodeURIComponent(key)}`, request)).data; }
export async function deleteDriverSecret(id, key, request) { return (await api.delete(`${driverRoute(id)}/secrets/${encodeURIComponent(key)}`, { data: request })).data; }
export async function syncDriver(id, request) { return (await api.post(`${driverRoute(id)}/sync`, request)).data; }
export async function decideDriver(id, request) { return (await api.post(`${driverRoute(id)}/decisions`, request)).data; }

export async function getNotes(term, sort, order, limit, nested, folder, vault) {
  try {
    const response = await (vault?.http ?? api).get("search", {
      params: {
        term: term,
        sort: sort,
        order: order,
        limit: limit,
        nested: nested,
        folder: folder,
      },
    });
    return response.data.map((note) => new SearchResult(note));
  } catch (response) {
    return Promise.reject(response);
  }
}

/** A committed receipt is not a readable note and must reach the FIFO intact. */
export function noteWriteResult(data) {
  return data?.committed === true ? data : new Note(data);
}

export async function createNote(path, content, vault) {
  try {
    const response = await (vault?.http ?? api).post("notes", {
      path: path,
      content: content,
    });
    return noteWriteResult(response.data);
  } catch (response) {
    return Promise.reject(response);
  }
}

export async function getNote(path, vault) {
  try {
    const response = await (vault?.http ?? api).get(`notes/${encodeURIComponent(path)}`);
    return new Note(response.data);
  } catch (response) {
    return Promise.reject(response);
  }
}

// Server-rendered markdown (markdown-it + plugin pipeline). Returns raw
// HTML — axios must not try to JSON-parse it. `disabled` carries the
// client's localStorage plugin switches.
export async function getRenderedHtml(
  path,
  disabled = [],
  lineNumbers = false,
) {
  try {
    const params = {};
    if (disabled.length) params.disabled = disabled.join(",");
    if (lineNumbers) params.lineNumbers = "true";
    const response = await api.get(`render/${encodeURIComponent(path)}`, {
      params,
      transformResponse: (data) => data,
    });
    return response.data;
  } catch (response) {
    return Promise.reject(response);
  }
}

/** Render an unsaved markdown buffer through the full pipeline (plugins
 * active, disabled switches honored) — the Preview tab's data source. */
export async function renderBuffer(markdown, disabled = [], notePath = "") {
  const params = {};
  if (disabled.length) params.disabled = disabled.join(",");
  if (notePath) params.path = notePath;
  const response = await api.post("render", markdown, {
    params,
    headers: { "content-type": "text/markdown" },
    transformResponse: (data) => data,
  });
  return response.data;
}

export async function getPlugins() {
  const { plugins } = await getPluginHostCatalog();
  return plugins.filter(plugin => plugin.enabled).map(({ id, name, version, client, sourceGeneration }) => ({
    id, name, version, client, ...(sourceGeneration === undefined ? {} : { sourceGeneration }),
  }));
}

/** `baseContent`: the text this update is based on (required by the server);
 * `onStale`: "copy" (default, keep both) or "refuse". */
export async function updateNote(path, newPath, newContent, fileRefs = "none", baseContent, onStale, vault) {
  try {
    const response = await (vault?.http ?? api).patch(
      `notes/${encodeURIComponent(path)}`,
      {
        newPath: newPath,
        newContent: newContent,
        ...(baseContent === undefined ? {} : { baseContent }),
        ...(onStale === undefined ? {} : { onStale }),
      },
      { params: { file_refs: fileRefs } },
    );
    return noteWriteResult(response.data);
  } catch (response) {
    return Promise.reject(response);
  }
}

export async function previewRename(path, newPath, vault) {
  // This endpoint previews references in the persisted note, not a queued
  // unsaved snapshot. An error is not evidence that no references exist.
  const response = await (vault?.http ?? api).get("rename-preview", {
    params: { path: path, new_path: newPath },
  });
  return response.data;
}

export async function rewriteRefs(oldPath, newPath) {
  await api.post("files/rewrite-refs", null, {
    params: { old_path: oldPath, new_path: newPath },
  });
}

/** `version`: the note's version as loaded; a changed note is not deleted. */
export async function deleteNote(path, version) {
  try {
    await api.delete(`notes/${encodeURIComponent(path)}`, {
      params: { base_version: version },
    });
  } catch (response) {
    return Promise.reject(response);
  }
}

export async function getTags() {
  try {
    const response = await api.get("tags");
    return response.data;
  } catch (response) {
    return Promise.reject(response);
  }
}

export async function getIndexStatus() {
  try {
    const response = await api.get("index-status");
    return response.data;
  } catch (_) {
    return { syncing: false, initial: false, done: 0, total: 0 };
  }
}

export async function getTree(path = "") {
  const response = await api.get("tree", { params: { path } });
  return response.data;
}

export async function getNoteIndex() {
  try {
    const response = await api.get("note-index");
    return response.data;
  } catch (response) {
    return Promise.reject(response);
  }
}

export async function uploadFile(file, directory) {
  try {
    const formData = new FormData();
    formData.append("file", file);
    formData.append("directory", directory || "");
    const response = await api.post("files", formData, {
      headers: {
        "Content-Type": "multipart/form-data",
      },
    });
    return response.data;
  } catch (response) {
    return Promise.reject(response);
  }
}

export async function postBrand(formData) {
  try {
    const response = await api.post("brand", formData, {
      headers: {
        "Content-Type": "multipart/form-data",
      },
    });
    return response.data;
  } catch (response) {
    return Promise.reject(response);
  }
}

// --- Plugin host control API (vault-owned plugin platform) ---------------
// The legacy getPlugins() listing stays for editor loaders; these wrappers
// talk to the authoritative /_/api/plugin-host namespace.

export async function getPluginHostCatalog() {
  try {
    const response = await api.get("plugin-host");
    return response.data;
  } catch (response) {
    return Promise.reject(response);
  }
}

export async function putPluginEnabled(id, enabled, policy) {
  try {
    const response = await api.put(
      `plugin-host/${encodeURIComponent(id)}/enabled`,
      { enabled, revision: policy.revision, signature: policy.signature },
    );
    return response.data;
  } catch (response) {
    return Promise.reject(response);
  }
}

/** `setting` is `{ autoEnable }` or `{ autoUpdate }`. */
export async function putPluginPolicy(setting, policy) {
  try {
    const response = await api.put("plugin-host/policy", {
      ...setting,
      revision: policy.revision,
      signature: policy.signature,
    });
    return response.data;
  } catch (response) {
    return Promise.reject(response);
  }
}

/** What a source offers this vault. `signal` ends the request. */
export async function postPluginBrowse(source, { signal } = {}) {
  return (await api.post("plugin-sources/browse", { source }, { signal })).data;
}
/** What a plugin version may do here. `signal` ends the request. */
export async function postPluginReview(version, { signal } = {}) {
  return (await api.post("plugin-sources/review", version, { signal })).data;
}
export async function postPluginInstall(request) {
  return (await api.post("plugin-sources/install", request)).data;
}
export async function postPluginAccept(request) {
  return (await api.post("plugin-sources/accept", request)).data;
}

export async function getPluginSettings(id, page) {
  try {
    const response = await api.get(
      `plugin-host/${encodeURIComponent(id)}/settings/${encodeURIComponent(page)}`,
    );
    return response.data;
  } catch (response) {
    return Promise.reject(response);
  }
}

export async function putPluginSettings(id, page, values, revision, sourceKey) {
  try {
    const response = await api.put(
      `plugin-host/${encodeURIComponent(id)}/settings/${encodeURIComponent(page)}`,
      { values, revision, ...(sourceKey === undefined ? {} : { sourceKey }) },
    );
    return response.data;
  } catch (response) {
    return Promise.reject(response);
  }
}

/** One host-owned server-Worker consent projection, separate from settings/data. */
export async function getPluginPermissions(id) {
  return (await api.get(`plugin-host/${encodeURIComponent(id)}/permissions`)).data;
}
export async function putPluginPermissions(id, controls) {
  return (await api.put(`plugin-host/${encodeURIComponent(id)}/permissions`, controls)).data;
}
export async function getPluginPermissionRequests() {
  return (await api.get("plugin-host/permission-requests")).data;
}
export async function decidePluginPermissionRequest(id, requestId, controls) {
  return (await api.post(`plugin-host/${encodeURIComponent(id)}/permission-requests/${encodeURIComponent(requestId)}/decision`, controls)).data;
}

/** Invoke a registered server command; resolves with the command's actual
 * result value (not merely admission). */
export async function invokePluginCommand(id, command, payload = {}) {
  try {
    const response = await api.post(
      `plugin-host/${encodeURIComponent(id)}/commands/${encodeURIComponent(command)}`,
      payload,
    );
    if (response.data?.code === "plugin_outcome_unknown") throw Error(response.data.detail);
    return response.data.result;
  } catch (response) {
    return Promise.reject(response);
  }
}

/** Authenticated invalidation stream (SSE over fetch). onEvent receives
 * {event, data}; onClose fires on stream end (policy-change close, auth
 * failure) so the caller can reconnect with fresh authorization. Returns a
 * close function. Carries only IDs/revisions/status — never private data. */
export async function openPluginHostEvents({ onEvent, onClose, signal, request = fetch,
  readToken = getStoredToken, basePrefix = pathPrefix, isCurrent = () => true, target }) {
  const controller = new AbortController();
  const requestSignal = followRequestSignal(controller, signal);
  const token = readToken();
  const response = await request(targetStreamUrl(basePrefix, "plugin-host/events", undefined, target), {
    headers: token
      ? { authorization: `Bearer ${token}` }
      : {},
    signal: requestSignal,
  }).catch(error => { controller.abort(); throw error; });
  if (!isCurrent()) { controller.abort(); cancelResponseBody(response); return () => { controller.abort(); }; }
  if (!response.ok || !response.body) {
    controller.abort();
    cancelResponseBody(response);
    const error = new Error(`plugin events stream failed: ${response.status}`);
    error.status = response.status;
    throw error;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index;
        while ((index = buffer.indexOf("\n\n")) >= 0) {
          const chunk = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const event = /event: (.+)/.exec(chunk)?.[1]?.trim();
          const data = /data: (.+)/.exec(chunk)?.[1];
          if (event && !requestSignal.aborted && isCurrent()) {
            onEvent({ event, data: data ? JSON.parse(data) : null });
          }
        }
      }
      if (!requestSignal.aborted && isCurrent()) onClose?.("ended");
    } catch (e) {
      if (!requestSignal.aborted && isCurrent()) {
        onClose?.(e instanceof Error ? e.message : "error");
      }
    } finally { controller.abort(); }
  })();
  return () => {
    controller.abort();
    reader.cancel().catch(() => undefined);
  };
}

/** Fetch-based SSE carries bearer authority on ordinary HTTP. A request that
 * receives no bytes for CHANGE_STREAM_STALL_MS (several server heartbeats)
 * has stalled, e.g. a half-open TCP connection or a buffering proxy: it is
 * aborted and reported as a failure (rejection before a response, onClose
 * after), so the owner reconnects through its backoff (vaultChanges.js). */
export async function openVaultChanges({ since = 0, poll = false, onEvent, onClose, signal, stallMs = CHANGE_STREAM_STALL_MS,
  request = fetch, readToken = getStoredToken, basePrefix = pathPrefix, isCurrent = () => true, target }) {
  const controller = new AbortController();
  const requestSignal = followRequestSignal(controller, signal);
  let stalled = null, watchdog, reader = null;
  const settle = () => { clearTimeout(watchdog); watchdog = undefined; };
  const stall = () => {
    if (requestSignal.aborted) return;
    stalled = Object.assign(new Error(`Vault changes stalled: no data for ${stallMs} ms`), { stalled: true });
    controller.abort(stalled);
    reader?.cancel(stalled).catch(() => {});
  };
  // Every received chunk (events and heartbeat comments alike) proves life.
  const alive = () => { settle(); if (!requestSignal.aborted) watchdog = setTimeout(stall, stallMs); };
  // Abandoned by its owner (or stalled): the watchdog has nothing left to watch.
  requestSignal.addEventListener("abort", settle, { once: true });
  alive();
  let response, packet;
  // The one way a change response body is read, stream or poll: chunk by
  // chunk, each chunk re-arming the watchdog, so a large poll on a slow link
  // that is still making progress is never mistaken for a stall.
  const read = async () => {
    const result = await reader.read();
    if (!result.done) alive();
    return result;
  };
  const readJson = async () => {
    // Without a body reader there are no chunks to observe; only then the
    // whole-body read, still bounded by the watchdog.
    if (!response.body?.getReader) return await response.json();
    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    for (;;) {
      const { value, done } = await read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    if (stalled) throw stalled;
    return JSON.parse(text + decoder.decode());
  };
  try {
    const headers = { accept: poll ? "application/json" : "text/event-stream" };
    const token = readToken();
    if (token) headers.authorization = `Bearer ${token}`;
    response = await request(targetStreamUrl(basePrefix, "changes", { since, ...(poll ? { poll: 1 } : {}) }, target), { headers, signal: requestSignal });
    if (!isCurrent()) { settle(); controller.abort(); cancelResponseBody(response); return () => { controller.abort(); }; }
    if (!response.ok) {
      controller.abort(); cancelResponseBody(response);
      throw Object.assign(new Error(`Vault changes failed: ${response.status}`), { status: response.status });
    }
    if (!response.headers.get("content-type")?.includes("text/event-stream")) packet = await readJson();
  } catch (error) {
    settle();
    controller.abort();
    throw stalled ?? error;
  }
  if (packet) {
    settle();
    let timer;
    const deliver = value => { if (!requestSignal.aborted && isCurrent()) onEvent(value); };
    if (!requestSignal.aborted && isCurrent()) {
      if (packet.gap) deliver({ event: "reset", data: { next: packet.next } });
      else for (const entry of packet.entries) deliver({ event: "change", data: entry });
      deliver({ event: "cursor", data: { next: packet.next } });
      if (packet.conflictRevision !== undefined) deliver({ event: "conflicts", data: { revision: packet.conflictRevision } });
      if (packet.driverRevision !== undefined) deliver({ event: "drivers", data: { revision: packet.driverRevision } });
      if (!requestSignal.aborted && isCurrent()) timer = setTimeout(() => { if (!requestSignal.aborted && isCurrent()) onClose?.("poll"); controller.abort(); }, 1000);
    }
    return () => { clearTimeout(timer); controller.abort(); };
  }
  if (!response.body?.getReader) {
    settle();
    cancelResponseBody(response);
    return openVaultChanges({ since, poll: true, onEvent, onClose, signal: requestSignal, stallMs, request, readToken, basePrefix, isCurrent, target });
  }
  reader = response.body.getReader();
  const decoder = new TextDecoder();
  alive();
  (async () => {
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary;
        while ((boundary = buffer.indexOf("\n\n")) >= 0) {
          const chunk = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
          const event = /^event: (.+)$/m.exec(chunk)?.[1];
          const data = /^data: (.+)$/m.exec(chunk)?.[1];
          if (event && data && !requestSignal.aborted && isCurrent()) onEvent({ event, data: JSON.parse(data) });
        }
      }
      settle();
      if (!isCurrent()) return;
      if (stalled) onClose?.(stalled);
      else if (!requestSignal.aborted) onClose?.("ended");
    } catch (error) {
      settle();
      if (!isCurrent()) return;
      if (stalled) onClose?.(stalled);
      else if (!requestSignal.aborted) onClose?.(error);
    } finally { controller.abort(); }
  })();
  return () => { settle(); controller.abort(); reader.cancel().catch(() => {}); };
}
