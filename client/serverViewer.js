// SPDX-License-Identifier: LGPL-3.0-only
import { getRenderedHtml } from "./api.js";
import { subscribe as subscribeToBus, TOPICS } from "./bus/index.js";
import { renderWithPlugins } from "./noteRendering.js";
import { viewLineNumbers } from "./pluginSettings.js";
import { createReadRetry } from "./readRetry.js";

const renderSavedNote = (title, isCurrent) => renderWithPlugins(
  disabled => getRenderedHtml(title, disabled, viewLineNumbers.value),
  { isCurrent },
);

/** Owns saved-note render requests; the surface owns DOM presentation only.
 * `rendered` may return a promise for its asynchronous enhancements (diagrams
 * laid out after the HTML lands). `busy` reports true from a render's request
 * until those enhancements settle, so the surface can mark itself aria-busy
 * while its content and layout are still changing.
 * A render whose reply was lost is asked for again until it succeeds or is
 * refused: `retrying` is called once for that series, `failed` when it is over. */
export function createServerViewer({
  getContext,
  setHtml,
  rendered,
  failed,
  retrying = () => {},
  busy = () => {},
  render = renderSavedNote,
  subscribe = subscribeToBus,
  reportError = (...args) => console.error(...args),
  lifetime,
}) {
  // The latest render and its repeated tries. A newer render replaces it.
  let series = null;
  const retry = createReadRetry(renderAgain, { lifetime });
  // A response belongs to one series, title and mounted surface only.
  function ownsSurface(own) {
    const current = getContext();
    return series === own && current.root === own.root && current.title === own.title;
  }
  // The one busy owner: busy is true exactly while the latest request is
  // unfinished. Every way a request ends (early return, fenced or failed
  // response, settled enhancements) goes through finish(); a request that a
  // newer one superseded never touches busy.
  const finish = own => {
    if (series === own) busy(false);
  };

  async function renderNote() {
    const { root, title } = getContext();
    const own = series = { root, title, waiting: false };
    retry.reset();
    if (!title || !root) {
      finish(own);
      return;
    }
    await request(own);
  }

  function renderAgain() {
    const own = series;
    if (ownsSurface(own)) request(own).catch(error => reportError("Note render failed", error));
  }

  function requestFailed(own, error) {
    const again = retry.failed(error);
    if (!own.waiting) reportError("Note render failed", error);
    if (!again) failed(error);
    else if (!own.waiting) retrying();
    own.waiting = again;
  }

  async function request(own) {
    const isCurrent = () => ownsSurface(own);
    busy(true);
    try {
      try {
        const html = await render(own.title, isCurrent);
        if (!isCurrent()) return;
        setHtml(html);
      } catch (error) {
        if (isCurrent()) requestFailed(own, error);
        return;
      }
      await rendered(isCurrent);
    } finally {
      finish(own);
    }
  }

  const unsubscribers = [
    subscribe(TOPICS.PLUGIN_TOGGLE, renderNote),
    subscribe(TOPICS.PLUGIN_AUTO_ENABLE, renderNote),
    subscribe(TOPICS.PLUGIN_RENDER_RETURN, renderNote),
    subscribe(TOPICS.THEME_CHANGE, renderNote),
  ];

  function dispose() {
    series = null;
    busy(false);
    retry.dispose();
    for (const unsubscribe of unsubscribers) unsubscribe();
  }

  return { renderNote, dispose };
}
