// SPDX-License-Identifier: LGPL-3.0-only

/** Navigations that only bring the address of the open page up to date. There
 * are exactly two: the part after `#` changes, or the editor publishes the
 * address of the note it just saved. They show nothing that isn't on screen,
 * so the live session admits them and the server is not asked. */

const saved = new WeakMap();

/** Only what follows `#` differs, on the page that is open. */
export function onlyFragmentDiffers(to, from) {
  return from?.name != null && to.name === from.name && to.hash !== from.hash &&
    to.fullPath.split("#", 1)[0] === from.fullPath.split("#", 1)[0];
}

/** The note on screen was saved as `path`, and `fullPath` is its address now.
 * Good for one navigation, while `current` holds. Returns the withdrawal. */
export function announceSavedAddress(router, { fullPath, path }, current) {
  const announcement = { fullPath, path, current };
  saved.set(router, announcement);
  return () => { if (saved.get(router) === announcement) saved.delete(router); };
}

/** Null, or an update with the `path` of the saved note if it is that kind.
 * Uses up a matching announcement. */
export function takeAddressUpdate(router, to, from) {
  const announcement = saved.get(router);
  if (announcement?.fullPath === to.fullPath) {
    saved.delete(router);
    if (announcement.current()) return { path: announcement.path };
  }
  return onlyFragmentDiffers(to, from) ? {} : null;
}
