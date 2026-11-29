// SPDX-License-Identifier: LGPL-3.0-only

/** Observe the persisted namespace without allocating storage or authority. */
export const identityScratch = (root: string, owner = root) =>
  `${root}/.identity-scratch/${
    Deno.readTextFileSync(`${owner}/.identity-scratch/owner`)
  }`;

export const isIdentityCandidate = (file: unknown, root: string) => {
  const prefix = `${root}/.identity-scratch/`, name = String(file);
  return name.startsWith(prefix) &&
    /^[0-9a-f-]{36}\/\.config-[0-9a-f-]{36}$/.test(name.slice(prefix.length));
};
