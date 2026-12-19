// SPDX-License-Identifier: LGPL-3.0-only
// Same-page anchor handling for rendered markdown surfaces (ServerViewer and
// Note.vue's preview). A browser-native fragment click pushes a history
// entry vue-router never sees, and the next pop reinterprets the stack
// (issue #5: BACK after an anchor "enters edit mode" instead of returning
// to the origin page). Intercept: bare anchors scroll without entering
// history; app fragments stay first-class router entries; cross-page links
// are untouched.
import { parseFragment } from "./fragment.js";
import { appRelativeUrl, readPathPrefix } from "./pathPrefix.js";

export function classifyAnchorClick(href, currentHref, isHeadingLink = false) {
  const url = new URL(href, currentHref);
  const current = new URL(currentHref);
  if (url.origin !== current.origin || url.pathname !== current.pathname || url.search !== current.search) {
    return "cross-page";
  }
  if (isHeadingLink) return "same-page-anchor";
  return parseFragment(url.hash).mode ? "app-fragment" : "same-page-anchor";
}

export async function handleAnchorClick(event) {
  const a = event.target.closest("a[href]");
  if (!a) return;
  const href = a.getAttribute("href");
  const currentHref = location.href;
  const cls = classifyAnchorClick(href, currentHref, a.hasAttribute("data-heading-link"));
  if (cls === "cross-page") return;
  const targetRoute = appRelativeUrl(href, currentHref, readPathPrefix());
  if (targetRoute === null) return;
  event.preventDefault();
  if (cls === "app-fragment") {
    // Keep router loading lazy: its view imports also consume this module.
    const { default: router } = await import("./router.js");
    await router.push(targetRoute);
    return;
  }
  const url = new URL(href, currentHref);
  const id = decodeURIComponent(url.hash.slice(1));
  const target = document.getElementById(id) ||
    document.querySelector(`a[name="${CSS.escape(id)}"]`);
  target?.scrollIntoView();
}
