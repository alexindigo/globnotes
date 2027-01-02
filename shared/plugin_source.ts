// SPDX-License-Identifier: LGPL-3.0-only
/** What people see of a plugin source: its ID with a capital first letter. The
 * ID itself goes over the wire. */
export const sourceName = (id: string): string =>
  id.slice(0, 1).toUpperCase() + id.slice(1);
