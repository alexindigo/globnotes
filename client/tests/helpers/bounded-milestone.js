// SPDX-License-Identifier: LGPL-3.0-only

// Contain a broken Vitest fixture inside its own try/finally, before the
// runner's outer deadline. This does not retry the operation or its milestone.
export async function boundedMilestone(promise, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Missing fixture milestone: ${label}`)), 2000);
    })]);
  } finally { clearTimeout(timer); }
}
