import { jsonrepair } from 'jsonrepair';
import { assertJson, canonical, fail } from './json.js';
import { OPERATORS } from './engine.js';
import type { Action, Batch, Commit } from './types.js';

const TAGS = ['solve_operate', 'solve_mutual_operate'] as const;
export function parseOperations(text: string): Batch {
  if (text.length > 1_000_000) fail('OPERATIONS_TOO_LARGE', '指令块超过 1 MB');
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { try { parsed = JSON.parse(jsonrepair(text)); } catch { fail('INVALID_JSON', '操作 JSON 无法解析'); } }
  assertJson(parsed);
  function check(batch: unknown, depth: number): void {
    if (depth > 8) fail('GROUP_DEPTH', '原子组最多嵌套 8 层');
    const objects = Array.isArray(batch) ? batch : [batch];
    for (const object of objects) {
      if (!object || typeof object !== 'object' || Array.isArray(object)) fail('INVALID_BATCH', '操作必须为对象或有序对象数组');
      if (Object.keys(object).some(k => !OPERATORS.includes(k as any))) fail('UNKNOWN_OPERATOR', '未知算子');
      if (Object.hasOwn(object, '$group')) {
        const g = (object as any).$group;
        if (!Array.isArray(g) || !g.length) fail('INVALID_GROUP', '$group 必须是非空操作数组');
        check(g, depth + 1);
      }
    }
  }
  check(parsed, 0);
  return parsed as Batch;
}
export function extractBlocks(text: string): { model?: Batch; mutual?: Batch } {
  const raw = extractRawBlocks(text);
  return { ...(raw.model ? { model: parseOperations(raw.model) } : {}), ...(raw.mutual ? { mutual: parseOperations(raw.mutual) } : {}) };
}
export function extractRawBlocks(text: string): { model?: string; mutual?: string } {
  const out: { model?: string; mutual?: string } = {};
  for (const tag of TAGS) {
    const opens = [...text.matchAll(new RegExp(`<${tag}>`, 'gu'))];
    const closes = [...text.matchAll(new RegExp(`</${tag}>`, 'gu'))];
    if (!opens.length && !closes.length) continue;
    if (opens.length !== 1 || closes.length !== 1 || opens[0]!.index! >= closes[0]!.index!) fail('INCOMPLETE_BLOCK', `${tag} 必须完整且唯一`);
    const body = text.slice(opens[0]!.index! + tag.length + 2, closes[0]!.index!);
    if (/<\/?solve_(?:mutual_)?operate>/u.test(body)) fail('NESTED_BLOCK', '操作块不能嵌套');
    out[tag === 'solve_operate' ? 'model' : 'mutual'] = body;
  }
  return out;
}
function replaceBlocks(text: string, onBlock: (mutual: boolean, body: string) => string): string {
  // Linear indexOf scan avoids O(n^2) regex backtracking on repeated unclosed tags.
  let out = '', cursor = 0;
  for (;;) {
    const a = text.indexOf('<solve_operate>', cursor), b = text.indexOf('<solve_mutual_operate>', cursor);
    const start = a < 0 ? b : b < 0 ? a : Math.min(a, b);
    if (start < 0) return out + text.slice(cursor);
    const mutual = start === b;
    const open = mutual ? '<solve_mutual_operate>' : '<solve_operate>';
    const close = mutual ? '</solve_mutual_operate>' : '</solve_operate>';
    const end = text.indexOf(close, start + open.length);
    if (end < 0) return out + text.slice(cursor);
    out += text.slice(cursor, start) + onBlock(mutual, text.slice(start + open.length, end));
    cursor = end + close.length;
  }
}
/**
 * Display form of a reply: operation blocks hidden, including one still being streamed (no closing tag yet) and a
 * tag cut in half at the end of a stream. Display only: what is executed always needs complete blocks.
 */
export function hideBlocks(text: string): string {
  return stripBlocks(text).replace(/<solve_(?:mutual_)?operate>[\s\S]*$/u, '').replace(/<(?:s(?:o(?:l(?:v(?:e(?:_[a-z_]*)?)?)?)?)?)?$/u, '').trimEnd();
}
export function stripBlocks(text: string): string {
  // Complete blocks only: an incomplete streaming block must not be treated as executable.
  return replaceBlocks(text, () => '').trimEnd();
}

/**
 * Prompt form of a message: model operation blocks are dropped; a player block becomes one line telling the model
 * what the player did in the status bar (the `narrate` of each action), or nothing when the actions were silent.
 */
export function promptText(text: string): string {
  return replaceBlocks(text, (mutual, body) => {
    if (!mutual) return '';
    let notes: string[] = [];
    try {
      const actions = JSON.parse(body) as { authorInputs?: { narrate?: unknown } }[];
      notes = (Array.isArray(actions) ? actions : []).map(a => a?.authorInputs?.narrate).filter((n): n is string => typeof n === 'string' && !!n.trim()).map(n => n.trim());
    } catch { notes = []; }
    return notes.length ? `\n\n（玩家在状态栏中：${notes.join('；')}）` : '';
  }).trimEnd();
}

/** Whether `text`'s operation blocks still match what `commit` archived (prose-only edits return true). */
export function operationsMatchCommit(text: string, commit: Pick<Commit, 'actions'>): boolean {
  let raw: { model?: string; mutual?: string };
  try { raw = extractRawBlocks(text); } catch { return false; }
  const modelAction = commit.actions.find(a => a.source === 'model');
  const hasOps = (ops: unknown) => Array.isArray(ops) ? ops.length > 0 : Boolean(ops && typeof ops === 'object' && Object.keys(ops).length > 0);
  if (raw.model) {
    let ops: Batch;
    try { ops = parseOperations(raw.model); } catch { return false; }
    if (!modelAction || modelAction.kind !== 'operations' || canonical(ops) !== canonical(modelAction.operations)) return false;
  } else if (modelAction && modelAction.kind === 'operations' && hasOps(modelAction.operations)) {
    return false;
  }
  const userActions = commit.actions.filter(a => a.source === 'user');
  if (raw.mutual) {
    if (!userActions.length) return false;
    let parsed: unknown;
    try { parsed = JSON.parse(raw.mutual); } catch { return false; }
    if (!Array.isArray(parsed)) return false;
    const isActionArray = parsed.every(v => v && typeof v === 'object' && ('kind' in v || 'actionId' in v));
    if (isActionArray) {
      if (canonical(parsed) !== canonical(userActions)) return false;
    } else {
      const legacyOps = userActions.filter((a): a is Extract<Action, { kind: 'operations' }> => a.kind === 'operations').map(a => a.operations);
      if (canonical(parsed) !== canonical(legacyOps)) return false;
    }
  } else if (userActions.length > 0) {
    return false;
  }
  return true;
}
