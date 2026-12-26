// SPDX-License-Identifier: LGPL-3.0-only

/** A captured context can be narrowed to a resource, a request slot, or a
 * capability. No consumer can widen it or capture replacement authority. */
export function bindContext(parent, ...targets) {
  const values = targets.map(read => read());
  const current = () => targets.every((read, i) => Object.is(read(), values[i])) && parent();
  return Object.freeze(Object.assign(current, {
    bind: (...reads) => bindContext(current, ...reads),
    assert() { if (!current()) throw retiredContext(); },
  }));
}

/** The one error for a request whose session, account or vault is gone. Pages
 * show an error's own message, so this has to be a sentence for people. */
export function retiredContext() {
  return Object.assign(new Error("Your session changed before this finished. Please try again."), { staleIdentity: true, clientScopeRetired: true });
}

/** The app owns one projection and credential lifetime. A credential-scoped
 * config read may start without a live projection; normal transport may not.
 * Transition contexts stay current while their own projection is installed. */
export function createSessionContext({ key = () => undefined, tokens, isOpen = () => true } = {}) {
  let projection = 0, credential = 0, disposed = false;
  const captureEpoch = () => bindContext(() => !disposed && isOpen(), () => credential);
  function captureCredential() {
    const captureStorage = tokens?.capture?.();
    const ownsEpoch = captureEpoch();
    return bindContext(() => ownsEpoch() && (captureStorage?.() ?? true), () => tokens?.getStoredToken());
  }
  const captureTransition = () => captureCredential().bind(() => projection);
  const capture = () => captureTransition().bind(key);
  function transport(recovery) {
    const session = key(), token = tokens?.getStoredToken();
    const current = recovery ? captureCredential() : capture();
    if (!current() || !recovery && session == null) throw retiredContext();
    return { token, current };
  }
  return Object.freeze({ capture, captureTransition, captureCredential, transport,
    advanceProjection() { projection++; return captureTransition(); },
    // This marker survives this transition's own storage write but not another
    // transition or retirement that reenters from a storage callback.
    advanceCredential() { credential++; return captureEpoch().bind(() => projection); },
    get generation() { return projection; },
    get disposed() { return disposed; },
    dispose() { disposed = true; },
  });
}
