// SPDX-License-Identifier: LGPL-3.0-only
import { computed, nextTick, watch } from 'vue';

/** After a step with a plugin version: the pressed button may be gone with it.
 * Then the focus goes to that plugin's row, or to the notice of the page. */
export function useStepFocus({ reviewing, rows, stepNotice, focusRow, focusNotice }) {
  // The plugin whose step ended or is unknown now.
  const ended = computed(() => reviewing() ? null : rows().find(row => row.unknown || row.notice)?.id ?? (stepNotice() ? '' : null));
  watch([reviewing, ended], async ([open]) => {
    if (open || ended.value === null) return;
    // The dialog first gives the focus back to the pressed button, if it is still there.
    await nextTick(); await nextTick();
    if (document.activeElement && document.activeElement !== document.body) return;
    if (ended.value) focusRow(ended.value); else focusNotice();
  }, { flush:'post' });
}
