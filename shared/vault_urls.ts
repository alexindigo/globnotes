// SPDX-License-Identifier: LGPL-3.0-only

export const isVaultName = (name: string): boolean =>
  /^[a-z][a-z0-9_]*$/.test(name);

export type VaultLayout = Readonly<{
  mode: "root" | "named";
  revision: number;
}>;

/** Use all active registrations, not the subset the caller can see. */
export function vaultLayout(
  registrations: readonly { name: string }[],
  revision: number,
): VaultLayout {
  return Object.freeze({
    mode: registrations.length === 1 && registrations[0].name === "globnotes"
      ? "root"
      : "named",
    revision,
  });
}

export function stripInstancePrefix(pathname: string, prefix: string) {
  if (pathname === prefix) return "/";
  return pathname.startsWith(prefix + "/")
    ? pathname.slice(prefix.length)
    : null;
}

export function encodeVaultPath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

export function decodeVaultPath(path: string): string | null {
  try {
    const segments = path.split("/").map(decodeURIComponent);
    if (
      segments.some((segment) =>
        segment.includes("\0") || segment.includes("/") ||
        segment.includes("\\") || segment.startsWith(".")
      )
    ) return null;
    return segments.join("/");
  } catch (error) {
    if (error instanceof URIError) return null;
    throw error;
  }
}

type Target =
  | Readonly<{ kind: "target"; name: string }>
  | Readonly<{ kind: "missing" | "malformed" }>;

export function queryVault(
  query: URLSearchParams,
  layout: VaultLayout,
  implicit = true,
): Target {
  const values = query.getAll("vault");
  if (!values.length) {
    return implicit && layout.mode === "root"
      ? { kind: "target", name: "globnotes" }
      : { kind: "missing" };
  }
  return values.length === 1 && isVaultName(values[0])
    ? { kind: "target", name: values[0] }
    : { kind: "malformed" };
}

export type VaultLocation =
  | { kind: "picker" | "invalid" }
  | { kind: "app"; path: string; target: Target }
  | { kind: "vault"; name: string; path: string };

/** Takes encoded URL pathname, never a router's already-decoded params. */
export function vaultLocation(
  url: Pick<URL, "pathname" | "searchParams">,
  prefix: string,
  layout: VaultLayout,
): VaultLocation {
  const local = stripInstancePrefix(url.pathname, prefix);
  if (!local) return { kind: "invalid" };
  if (local === "/" && layout.mode === "named") return { kind: "picker" };
  const [encodedHead, ...tail] = local.slice(1).split("/");
  const head = decodeVaultPath(encodedHead);
  if (head === "_") {
    return {
      kind: "app",
      path: local,
      target: queryVault(url.searchParams, layout),
    };
  }
  if (head === null || layout.mode === "named" && !isVaultName(head)) {
    return { kind: "invalid" };
  }
  const path = decodeVaultPath(
    layout.mode === "root" ? local.slice(1) : tail.join("/"),
  );
  return path === null ? { kind: "invalid" } : {
    kind: "vault",
    name: layout.mode === "root" ? "globnotes" : head,
    path,
  };
}

/** The only target-aware URL writer; input paths and query values are decoded. */
export function vaultUrls(prefix: string, layout: VaultLayout, name: string) {
  if (!isVaultName(name) || layout.mode === "root" && name !== "globnotes") {
    throw new TypeError("Invalid vault URL target.");
  }
  const notesBase = layout.mode === "root" ? prefix : `${prefix}/${name}`;
  function app(path: string, query?: URLSearchParams, fragment?: string) {
    const params = new URLSearchParams(query);
    params.delete("vault");
    if (layout.mode === "named") params.set("vault", name);
    const search = params.toString();
    return `${prefix}/_/${encodeVaultPath(path)}${search ? `?${search}` : ""}${
      hash(fragment)
    }`;
  }
  function note(path = "", fragment?: string, query?: URLSearchParams) {
    const search = query?.toString();
    return `${notesBase}/${encodeVaultPath(path)}${search ? `?${search}` : ""}${
      hash(fragment)
    }`;
  }
  return Object.freeze({
    note,
    app,
    api: (path: string, query?: URLSearchParams) => app(`api/${path}`, query),
    mcp: () => app("mcp"),
    brand: (path: string) => app(`brand/${path}`),
    plugin: (id: string, file: string, fingerprint: string) =>
      app(`plugins/${id}/${file}`, new URLSearchParams({ v: fingerprint })),
    /** Resolve Markdown destinations inside the vault, not the instance. */
    markdown(destination: string, fromPath = ""): string {
      if (!destination || /^(?:#|\/\/|[a-z][a-z0-9+.-]*:)/i.test(destination)) {
        return destination;
      }
      const root = "http://vault.invalid";
      const url = new URL(destination, `${root}/${encodeVaultPath(fromPath)}`);
      if (url.origin !== root) return destination;
      const path = decodeVaultPath(url.pathname.slice(1));
      if (path === null || path.split("/", 1)[0] === "_") return destination;
      if (!notesBase) return destination;
      return `${notesBase}/${encodeVaultPath(path)}${url.search}${url.hash}`;
    },
  });
}

function hash(fragment: string | undefined) {
  return fragment ? `#${encodeURIComponent(fragment)}` : "";
}
