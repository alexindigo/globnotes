// SPDX-License-Identifier: LGPL-3.0-only
import { shallowRef, watch } from "vue";

/** One controller per owner (an account in a vault). Work that is still open
 * stays with its owner while another one is current, and is there on return.
 * `create` receives `isCurrent`: a controller that is not current gets no
 * session, because requests always go to the vault on screen. */
export function createOwnerControllers({ ownerKey, create }) {
  const owners = new Map(), current = shallowRef(null);
  let disposed = false;
  function leave(entry) {
    entry.controller.deactivate?.();
    if (entry.controller.retains()) return;
    owners.delete(entry.key);
    entry.controller.dispose();
  }
  function enter(key) {
    const previous = current.value;
    if (!owners.has(key)) owners.set(key, { key, controller: create(() => !disposed && ownerKey() === key) });
    current.value = owners.get(key);
    if (previous && previous !== current.value) leave(previous);
  }
  enter(ownerKey());
  const stop = watch(ownerKey, enter, { flush: "sync" });
  return {
    get current() { return current.value.controller; },
    dispose() {
      if (disposed) return;
      disposed = true; stop();
      for (const { controller } of owners.values()) controller.dispose();
      owners.clear();
    },
  };
}
