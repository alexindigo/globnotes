// SPDX-License-Identifier: LGPL-3.0-only
// Backend metadata admission only; the driver's output-page budget is separate.
export const MAX_METADATA_ENTRIES = 1000;
export const MAX_METADATA_BYTES = 1024 * 1024;
const encoder = new TextEncoder();

export function validateMetadataPage(entries, invalid) {
  if (
    entries.length > MAX_METADATA_ENTRIES ||
    encoder.encode(JSON.stringify(entries)).length > MAX_METADATA_BYTES
  ) throw invalid("Oversized remote metadata page");
}

/** Retain response order and return the next un-emitted offset. */
export function metadataPage(pending, offset, invalid) {
  const entries = [];
  let bytes = 2; // JSON array brackets, including an empty page.
  while (offset < pending.length && entries.length < MAX_METADATA_ENTRIES) {
    const entry = pending[offset];
    const size = encoder.encode(JSON.stringify([entry])).length - 2;
    if (size + 2 > MAX_METADATA_BYTES) {
      throw invalid("Oversized remote metadata page");
    }
    const nextBytes = bytes + size + (entries.length ? 1 : 0);
    if (nextBytes > MAX_METADATA_BYTES) break;
    entries.push(entry);
    bytes = nextBytes;
    offset++;
  }
  return { entries, offset };
}
