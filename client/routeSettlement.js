// SPDX-License-Identifier: LGPL-3.0-only

const internal = new WeakMap();

/** The note URL owner may publish its original acknowledgement while a
 * departure waits. It does not borrow the waiting route's admission. */
export function publishNoteRoute(router, path, push, bindOrigin) {
  const dispatch = internal.get(router);
  return dispatch ? dispatch(path, push, bindOrigin) : router[push ? "push" : "replace"](path);
}

/** One adapter in front of Vue Router's history listener. A pop has already
 * travelled when the listener runs; first recover the outgoing physical entry,
 * then settle there, then replay the exact traversal. Never emulate it by push
 * or replace. Vue Router still validates and commits the replay normally. */
export function createRouteSettlement(history, check) {
  let transition, listener, router;
  const position = () => history.state.position;
  function cancel(to, from) {
    return Object.assign(new Error("Navigation cancelled during departure settlement."), {
      departureCancelled: true, to, from,
    });
  }
  const confirmed = (entry, at) => position() === at && transition === entry;
  function clearTransition() {
    const entry = transition;
    transition = null;
    entry?.restore?.resolve();
  }

  async function settlePop(entry) {
    entry.phase = "settling";
    const restore = entry.restore;
    entry.restore = null;
    if (restore) {
      restore.resolve();
      // Let the original save integrate before replay can replace its route.
      // Its publisher retains responsibility for any integration error.
      await restore.publication.catch(() => {});
      if (!confirmed(entry, entry.origin) || entry.phase !== "settling") return;
    }
    if (entry.obsolete) { clearTransition(); return; }
    let accepted = false;
    try { accepted = await entry.settle(); }
    catch { accepted = false; }
    if (!confirmed(entry, entry.origin)) return;
    if (!accepted || entry.obsolete) { clearTransition(); return; }
    entry.phase = "replay";
    history.go(entry.delta);
  }
  function pop(to, from, info) {
    const arrived = position();
    if (transition?.kind === "pop") {
      const entry = transition;
      if (entry.phase === "replay" && arrived === entry.destination && to === entry.to && info.delta === entry.delta) {
        clearTransition();
        return listener(to, from, info);
      }
      if (arrived === entry.origin) {
        if (entry.phase === "restore") {
          if (to !== entry.from) clearTransition();
          else void settlePop(entry).catch(() => {});
        }
        return;
      }
      entry.obsolete = true;
      entry.phase = "restore";
      if (Number.isInteger(arrived)) history.go(entry.origin - arrived);
      return;
    }
    const settle = check(router.resolve(to), router.currentRoute.value, arrived);
    if (!settle || !info.delta || !Number.isInteger(arrived)) return listener(to, from, info);
    const entry = { kind: "pop", phase: "restore", settle, to, from, delta: info.delta, destination: arrived, origin: arrived - info.delta };
    transition = entry;
    history.go(-info.delta);
  }
  const adapter = {
    get location() { return history.location; },
    get state() { return history.state; },
    base: history.base, createHref: history.createHref,
    push: (...args) => history.push(...args), replace: (...args) => history.replace(...args), go: (...args) => history.go(...args),
    listen(next) {
      listener = next;
      const stop = history.listen(pop);
      return () => { stop(); listener = null; clearTransition(); };
    },
    destroy() { listener = null; clearTransition(); history.destroy(); },
  };
  function bind(owner) {
    router = owner;
    const push = router.push.bind(router), replace = router.replace.bind(router);
    internal.set(router, (path, add, bindOrigin) => {
      const entry = transition;
      if (entry?.kind !== "pop") return (add ? push : replace)(path);
      // Do not insert a caret entry during a departure; it would invalidate
      // the witnessed forward/back delta. Save acknowledgements replace.
      if (add) return;
      if (!bindOrigin) return confirmed(entry, entry.origin) ? replace(path) : undefined;
      const atOrigin = () => confirmed(entry, entry.origin) && entry.phase !== "restore";
      async function publishAtOrigin() {
        if (!bindOrigin(atOrigin)) return;
        const failure = await replace(path);
        if (!failure && atOrigin()) entry.from = history.location;
        return failure;
      }
      if (entry.phase !== "restore") return publishAtOrigin();
      const restore = entry.restore ??= {};
      restore.ready ??= new Promise(resolve => { restore.resolve = resolve; });
      restore.publication = restore.ready.then(publishAtOrigin);
      return restore.publication;
    });
    async function dispatch(target, send) {
      const before = router.currentRoute.value, to = router.resolve(target);
      const settle = check(to, before);
      if (!settle && !transition) return send(target);
      // Do not send a synthetic route through note guards merely to fabricate
      // a Vue Router failure. Callers also check whether their route landed.
      if (transition) return cancel(to, before);
      const entry = { kind: "push" };
      transition = entry;
      try { if (await settle() && transition === entry) return await send(target); return cancel(to, before); }
      finally { if (transition === entry) transition = null; }
    }
    router.push = target => dispatch(target, push);
    router.replace = target => dispatch(target, replace);
  }
  return { history: adapter, bind };
}
