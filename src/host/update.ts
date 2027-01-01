/**
 * 变量更新偏好: who writes <solve_operate> and what the prompt injection sends (saved on this device only).
 * Kept separate from the removed status-bar settings page; the controller and the operator read the same key.
 */
import { INJECT_DEFAULTS, normalizeInjectPrefs, type InjectPrefs } from './inject.js';
import { PREFS_REV, UPDATE_PREFS, readOperatorPrefs, type OperatorPrefs } from './operator.js';
export { UPDATE_PREFS } from './operator.js';

export type UpdateMode = 'in-band' | 'out-of-band';
export interface UpdatePrefs extends OperatorPrefs {
  /** 随正文输出: what SOLVE injects into the story model's prompt. */
  inject: InjectPrefs;
  /** Saved sets of connection + request settings. */
  saved?: ApiSet[];
  /** Settings version (operator.ts PREFS_REV). */
  rev?: number;
}
/** A saved set: where to send the request and how. */
export type ApiSet = { id: string; name: string } & Pick<UpdatePrefs, 'source' | 'profileId' | 'api' | 'format' | 'history' | 'preset' | 'retries' | 'timeout'>;

export const UPDATE_DEFAULTS: UpdatePrefs = {
  source: 'same', api: { url: '', key: '', model: '', temperature: 1, maxTokens: 65536 },
  format: 'toon', history: 4, preset: 'builtin', auto: true, minLength: 0, trigger: '', retries: 1, timeout: 60,
  notify: { working: true, failed: true },
  inject: INJECT_DEFAULTS,
};

/** Read this device's update preferences, migrating old API defaults and filling in missing injection items. */
export function readUpdatePrefs(scope: any): UpdatePrefs {
  let saved: any = {};
  try { saved = JSON.parse(scope.localStorage?.getItem(UPDATE_PREFS) ?? 'null') ?? {}; } catch { saved = {}; }
  const operator = readOperatorPrefs(scope);
  return {
    ...operator,
    inject: normalizeInjectPrefs(saved.inject),
    ...(Array.isArray(saved.saved) ? { saved: saved.saved as ApiSet[] } : {}),
    rev: PREFS_REV,
  };
}

/** Save the whole preference object under the key the controller and the operator already read. */
export function writeUpdatePrefs(scope: any, prefs: UpdatePrefs): void {
  try {
    scope.localStorage?.setItem(UPDATE_PREFS, JSON.stringify({ ...prefs, inject: normalizeInjectPrefs(prefs.inject), rev: prefs.rev ?? PREFS_REV }));
  } catch { /* private mode: keep the defaults for this page */ }
}

/** Merge a patch into the saved preferences and return the result. */
export function patchUpdatePrefs(scope: any, patch: Partial<UpdatePrefs>): UpdatePrefs {
  const current = readUpdatePrefs(scope);
  const inject = patch.inject
    ? normalizeInjectPrefs({
      ...current.inject, ...patch.inject,
      items: Object.fromEntries(Object.entries(current.inject.items).map(([key, item]) => [key, { ...item, ...(patch.inject?.items as any)?.[key] }])),
    })
    : current.inject;
  const next: UpdatePrefs = {
    ...current,
    ...patch,
    api: patch.api ? { ...current.api, ...patch.api } : current.api,
    notify: patch.notify ? { ...current.notify, ...patch.notify } : current.notify,
    inject,
    rev: PREFS_REV,
  };
  writeUpdatePrefs(scope, next);
  return next;
}
