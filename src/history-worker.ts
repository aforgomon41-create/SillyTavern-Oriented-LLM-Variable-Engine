import { materializePath } from './history-restore.js';
import type { LogicalState } from './types.js';

self.onmessage = async ({ data: { path, start, anchor, parent } }) => {
  let previous: LogicalState | undefined;
  try {
    const state = await materializePath(path, start, anchor, parent ? value => { previous = structuredClone(value); } : undefined);
    self.postMessage({ state, parent: previous });
  } catch {
    // The caller verifies locally to surface the original typed error.
    self.postMessage({ failed: true });
  }
};
