// SPDX-License-Identifier: LGPL-3.0-only

// The host recognizes complete %%comments%% across inline token boundaries.

export function getSelectors() {
  return [{
    node: "inline_span",
    language: "%%",
    span: { open: "%%", close: "%%", multiline: true, allowEmpty: true },
  }];
}

export function parseNode() {
  return { parts: [] };
}

export function onSync() {}
