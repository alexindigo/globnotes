// SPDX-License-Identifier: LGPL-3.0-only
import { renderBuffer } from "./api.js";
import { renderWithPlugins } from "./noteRendering.js";

function renderPreview(getBuffer, isCurrent, getPath) {
  // Read the retained buffer and its path together after plugin discovery.
  return renderWithPlugins(disabled => {
    const buffer = getBuffer(), path = getPath();
    return path ? renderBuffer(buffer, disabled, path) : renderBuffer(buffer, disabled);
  }, { isCurrent });
}

/** Debounced render of the unsaved buffer. Vue glue consumes snapshots only. */
export function createNotePreview({
  getPath = () => "",
  render = (getBuffer, isCurrent) => renderPreview(getBuffer, isCurrent, getPath),
  delay = 400,
  changed = () => {},
} = {}) {
  let timer = null;
  let html = "";
  let disposed = false;
  let generation = 0;
  const state = () => Object.freeze({ html });

  function schedule({ isActive, getBuffer }) {
    if (disposed || !isActive()) return;
    if (timer != null) clearTimeout(timer);
    const owner = generation;
    const isCurrent = () => !disposed && owner === generation;
    timer = setTimeout(async () => {
      timer = null;
      if (!isCurrent() || !isActive()) return;
      try {
        const rendered = await render(getBuffer, isCurrent);
        if (!isCurrent()) return;
        html = rendered;
      } catch {
        if (!isCurrent()) return;
        html = '<p class="render-error">Preview render failed.</p>';
      }
      changed(state());
    }, delay);
  }

  function cancel() {
    generation++;
    if (timer != null) clearTimeout(timer);
    timer = null;
  }
  function dispose() {
    disposed = true;
    cancel();
  }

  return { state, schedule, cancel, dispose };
}
