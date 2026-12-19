// SPDX-License-Identifier: LGPL-3.0-only
import { reactive } from "vue";
import { createIdentityApi } from "../../api.js";
import { createSessionContext } from "../../sessionContext.js";
import { accountProjection } from "./account-projection.js";

/** Real identity transport; only HTTP and authentication presentation are fake. */
export function conflictIdentity({ get, request, authenticate = async () => false, captureAuthentication,
  remembered = true, projection = accountProjection() } = {}) {
  const state = reactive({ live: "initial", projection, token: "first-token" });
  const key = () => state.live;
  const tokens = { getStoredToken: () => state.token, isCurrentTokenStored: () => remembered };
  const context = createSessionContext({ key, tokens });
  const transport = createIdentityApi({ tokens, sessionKey: key, context, http: { get, request },
    onAuthorityFailure: retire });
  function retire() { context.advanceProjection(); state.live = null; }
  function renew(next = state.projection) {
    context.advanceCredential(); state.token = "renewed-token"; state.projection = next; state.live = "renewed";
  }
  const session = { key, capture: context.capture, snapshot: () => state.projection, tokens,
    requestReauthentication: authenticate, captureReauthentication: captureAuthentication ?? (() => authenticate),
    captureVault() {
      const id = state.projection.vaultId;
      if (!id) return null;
      return transport.bindVault({ id, name: id, layout: { mode: "named", revision: 1 } }, () => state.projection.vaultId === id);
    },
    transport };
  return { state, session, retire, renew };
}
