// SPDX-License-Identifier: LGPL-3.0-only
import { ref } from "vue";
import { bindVaultTransport } from "../../api.js";
import { createIdentityAppSession } from "../../appSession.js";
import { accountProjection } from "./account-projection.js";

/** Real session and vault transport, with just the wire replaced by the test. */
export function browseIdentity({ loadNotes = async () => [], rewrite = async () => {}, mode = "root" } = {}) {
  const original = accountProjection(), projection = ref(original);
  let token = "original";
  const tokens = {
    getStoredToken: () => token,
    storeToken(next) { token = next; },
  };
  const session = createIdentityAppSession({
    config: () => projection.value, setConfig: value => { projection.value = value; },
    tokens, stopRuntime() {}, applyBrand() {},
    http: {
      async get(path, { params, headers }) {
        if (path === "config") throw new Error("configuration unavailable");
        if (path !== "search") throw new Error(`Unexpected browse read: ${path}`);
        return { data: await loadNotes(params, headers) };
      },
      async request({ method, url, params, headers }) {
        if (method !== "post" || url !== "files/rewrite-refs") {
          throw new Error(`Unexpected browse write: ${method} ${url}`);
        }
        return { data: await rewrite(params, headers) };
      },
    },
  });
  session.adopt(original);

  function target() {
    const { vaultId: id } = session.snapshot();
    return { id, name: mode === "root" ? "globnotes" : id, layout: { mode, revision: 0 } };
  }
  function bind() {
    return bindVaultTransport(() => {
      const captured = target();
      return session.transport.bindVault(captured, () => target().id === captured.id);
    });
  }
  return { session, projection, target, bind,
    retire: () => session.acceptToken("replacement", false),
    renew: (next = {}) => session.adopt({ ...accountProjection(), ...next }),
    close: () => session.dispose() };
}
