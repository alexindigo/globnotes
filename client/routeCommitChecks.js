// SPDX-License-Identifier: LGPL-3.0-only

const owners = new WeakMap();

// Vue Router returns a failure value, rather than throwing, for aborted,
// cancelled and duplicated navigations. Those never authorize route effects.
export const navigationCommitted = failure => !failure;

/** Vue Router snapshots the beforeResolve guards in registration order. Keep
 * the synchronous commit check at the tail, including when another owner
 * adds a waiting guard. A route's checks belong to its normalized destination
 * object, not to a URL that another navigation could resolve to. */
export function stageRouteCommitCheck(router, to, current) {
  if (!router.beforeResolve) return;
  let stages = owners.get(router);
  if (!stages) {
    stages = new WeakMap();
    owners.set(router, stages);
    const check = to => stages.get(to)?.every(current => current()) ?? true;
    const register = router.beforeResolve.bind(router);
    let removeCheck = register(check);
    router.beforeResolve = guard => {
      const remove = register(guard);
      removeCheck();
      removeCheck = register(check);
      return remove;
    };
  }
  const checks = stages.get(to);
  if (checks) checks.push(current);
  else stages.set(to, [current]);
}
