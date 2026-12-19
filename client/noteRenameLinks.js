// SPDX-License-Identifier: LGPL-3.0-only
import { getNote, getNotes, updateNote } from "./api.js";
import { rewriteRenamedLinks } from "./links.js";
import { bindContext } from "./sessionContext.js";

/** Best-effort vault rewrites after a successful rename. links.js stays pure;
 * live ownership is checked on both sides of each asynchronous read. */
export function createNoteRenameLinks({
  ownsPath,
  updated = () => {},
  failed = error => console.error("link update failed", error),
  search = getNotes,
  read = getNote,
  update = updateNote,
}) {
  async function updateRenamedLinks(oldPath, newPath, authority = () => true, vault) {
    const current = bindContext(() => authority() && (!vault || vault.current()));
    const vaultArgs = vault ? [vault] : [];
    try {
      current.assert();
      const results = await search(oldPath, undefined, undefined, undefined, true, ...(vault ? [undefined, vault] : []));
      current.assert();
      const candidates = results
        .map(result => result.path)
        .filter(path => path !== oldPath && path !== newPath);
      let count = 0;
      for (const path of candidates) {
        current.assert();
        if (ownsPath(path)) continue;
        current.assert();
        const other = await read(path, ...vaultArgs);
        current.assert();
        const content = rewriteRenamedLinks(other.content, oldPath, newPath, path);
        if (content !== other.content) {
          if (ownsPath(path)) continue;
          // Based on the text just read; a note changed since is left alone
          // and the traversal goes on with the next note.
          try {
            current.assert();
            await update(path, path, content, "none", other.content, "refuse", ...vaultArgs);
            current.assert();
          } catch (error) {
            current.assert();
            if (error?.response?.data?.code === "base_stale") continue;
            throw error;
          }
          count++;
        }
      }
      current.assert();
      if (count > 0) updated(count);
    } catch (error) {
      // The rename already succeeded. Preserve the original best-effort boundary:
      // one failed candidate stops this traversal without failing the save.
      if (error?.clientScopeRetired || !current()) return;
      failed(error);
    }
  }

  return { updateRenamedLinks };
}
