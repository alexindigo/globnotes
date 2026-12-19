// SPDX-License-Identifier: LGPL-3.0-only

// The host owns the complete span; rendered children retain inline formatting.

export function getSelectors() {
  return [{
    node: "inline_span",
    language: "==",
    span: { open: "==", close: "==", multiline: false, allowEmpty: false },
  }];
}

export function parseNode(node) {
  return { parts: ["<mark>" + node.childrenHtml + "</mark>"] };
}

export function onSync() {}
