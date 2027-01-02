// SPDX-License-Identifier: LGPL-3.0-only

/** The one owner of the link to a vault's plugin styles (every enabled plugin's
 * styles.css, combined at /_/plugins.css). The catalog says when they changed;
 * the old ones stay until the new ones are loaded, so nothing flashes. */

import { createUuid } from "../shared/uuid.ts";

/** What the combined styles are made of: the enabled plugins and their code, in order. */
export const pluginStylesKey = plugins =>
  JSON.stringify(plugins.filter(plugin => plugin.enabled).map(plugin => [plugin.id, plugin.sourceGeneration ?? null]));

/** A browser also reports an error when only something the styles import (a font
 * from the internet) can't be reached. The styles themselves are there then. */
function stylesArrived(link) {
  try { return link.sheet.cssRules.length > 0; } catch { return false; }
}

export function createPluginStyles() {
  let owner = null, url, shown = null, loading = null;
  // The link mounted by open() holds what the first catalog after it says.
  let unnamed = false;

  function cancel() { loading?.link.remove(); loading = null; }

  function settle(entry, arrived) {
    if (loading !== entry) return;
    if (!arrived) { cancel(); return; }
    shown?.link.remove();
    shown = entry; loading = null;
  }

  function load(key, version) {
    cancel();
    const link = document.createElement("link"), entry = { key, link };
    link.rel = "stylesheet";
    link.href = url(version);
    link.addEventListener("load", () => settle(entry, true));
    link.addEventListener("error", () => settle(entry, stylesArrived(link)));
    loading = entry;
    // Beside the old link: the order among the page's other styles stays.
    if (shown) shown.link.after(link);
    else document.head.append(link);
  }

  function close() {
    cancel();
    shown?.link.remove();
    shown = null; owner = null;
  }

  return Object.freeze({
    /** `styleUrl(version)`: the address, without a version for the first link.
     * The same owner again (a page that was hidden) keeps its styles. */
    open(nextOwner, styleUrl) {
      if (owner === nextOwner) { unnamed = false; return; }
      close();
      owner = nextOwner; url = styleUrl; unnamed = true;
      load();
    },
    update(plugins) {
      if (owner === null) return;
      const key = pluginStylesKey(plugins), first = loading ?? shown;
      if (unnamed && first) first.key = key;
      unnamed = false;
      if (loading?.key === key) return;
      if (shown?.key === key) cancel();
      else load(key, createUuid());
    },
    close,
  });
}
