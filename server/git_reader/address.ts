// SPDX-License-Identifier: LGPL-3.0-only
/** Which addresses may be read, and where a redirect may lead. */

import { GitReaderError } from "./contract.ts";

/** gitprotocol-http, "Smart Clients": exactly this one query parameter. */
const DISCOVERY = "/info/refs?service=git-upload-pack";

/** Accepts a plain http(s) repository address, without trailing slashes. */
export function repositoryAddress(text: string): URL {
  let url: URL;
  try {
    url = new URL(text);
  } catch (cause) {
    throw new GitReaderError("address", "this is not a web address", { cause });
  }
  if (!isWeb(url)) {
    throw new GitReaderError("address", "only http and https can be read");
  }
  // Never repeat the address in a message: it may hold a password.
  if (url.username || url.password) {
    throw new GitReaderError("address", "the address holds a user or password");
  }
  // Look at the text, because `search` and `hash` are "" for a bare "?" or "#".
  if (url.href.includes("?") || url.href.includes("#")) {
    throw new GitReaderError("address", "the address has a query or fragment");
  }
  return new URL(withoutTrailingSlashes(url.href));
}

export function discoveryUrl(address: URL): URL {
  return new URL(withoutTrailingSlashes(address.href) + DISCOVERY);
}

export function uploadPackUrl(address: URL): URL {
  return new URL(withoutTrailingSlashes(address.href) + "/git-upload-pack");
}

/**
 * The repository address a redirect of `from`'s discovery request leads to.
 * Like git, this needs the target to end the same way as the request: only
 * then is it known which part of it is the repository.
 */
export function redirectTarget(from: URL, location: string): URL {
  let target: URL;
  try {
    target = new URL(location, discoveryUrl(from));
  } catch (cause) {
    throw refused("to something that is not a web address", { cause });
  }
  if (!isWeb(target)) throw refused("away from http and https");
  if (target.username || target.password) {
    throw refused("to an address with a user or password");
  }
  if (from.protocol === "https:" && target.protocol === "http:") {
    throw refused("from https to http");
  }
  if (!isSameServer(from, target)) throw refused("to another server");
  if (!target.href.endsWith(DISCOVERY)) {
    throw refused("to something that is not a repository address");
  }
  const repository = target.href.slice(0, -DISCOVERY.length);
  if (repository.includes("?") || repository.includes("#")) {
    throw refused("to something that is not a repository address");
  }
  return repositoryAddress(repository);
}

function isWeb(url: URL): boolean {
  return url.protocol === "http:" || url.protocol === "https:";
}

/** Same host and port, or the usual move from http to https. */
function isSameServer(from: URL, target: URL): boolean {
  if (from.hostname !== target.hostname) return false;
  if (portOf(from) === portOf(target)) return true;
  return from.protocol === "http:" && target.protocol === "https:" &&
    from.port === "" && target.port === "";
}

/** `port` is "" for the default port of the protocol. */
function portOf(url: URL): string {
  return url.port || (url.protocol === "https:" ? "443" : "80");
}

/** A loop, because /\/+$/ takes quadratic time on a long run of slashes. */
function withoutTrailingSlashes(text: string): string {
  let end = text.length;
  while (text[end - 1] === "/") end--;
  return text.slice(0, end);
}

function refused(where: string, options?: ErrorOptions): GitReaderError {
  return new GitReaderError(
    "redirect",
    `the server redirects ${where}`,
    options,
  );
}
