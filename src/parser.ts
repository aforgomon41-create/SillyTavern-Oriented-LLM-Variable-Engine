import { jsonrepair } from 'jsonrepair';
import { assertJson, canonical, fail } from './json.js';
import { OPERATORS } from './engine.js';
import type { Action, Batch, Commit } from './types.js';

export interface NamespaceBlockTags {
  model: string;
  mutual?: string;
}

export const DEFAULT_BLOCK_TAGS: Readonly<Required<NamespaceBlockTags>> = Object.freeze({
  model: 'solve_operate',
  mutual: 'solve_mutual_operate',
});

const BLOCK_TAG_PATTERN = /^[a-z][a-z0-9_]{1,47}$/u;

export function validateBlockTags(tags: NamespaceBlockTags): NamespaceBlockTags {
  if (!tags || typeof tags.model !== 'string' || !BLOCK_TAG_PATTERN.test(tags.model)) {
    fail('INVALID_BLOCK_TAG', `模型指令块标签无效：${String(tags?.model ?? '')}`);
  }
  if (tags.mutual !== undefined) {
    if (typeof tags.mutual !== 'string' || !BLOCK_TAG_PATTERN.test(tags.mutual)) {
      fail('INVALID_BLOCK_TAG', `玩家互操作块标签无效：${String(tags.mutual)}`);
    }
    if (tags.mutual === tags.model) {
      fail('INVALID_BLOCK_TAG', `模型与玩家指令块标签不能相同：${tags.model}`);
    }
  }
  return tags.mutual === undefined ? { model: tags.model } : { model: tags.model, mutual: tags.mutual };
}

function tagList(blockTags: NamespaceBlockTags = DEFAULT_BLOCK_TAGS): Array<{ kind: 'model' | 'mutual'; tag: string }> {
  const validated = blockTags === DEFAULT_BLOCK_TAGS ? DEFAULT_BLOCK_TAGS : validateBlockTags(blockTags);
  return validated.mutual
    ? [{ kind: 'model', tag: validated.model }, { kind: 'mutual', tag: validated.mutual }]
    : [{ kind: 'model', tag: validated.model }];
}
const MAX_OPERATION_LENGTH = 1_000_000;
export function parseOperations(text: string): Batch {
  if (text.length > MAX_OPERATION_LENGTH) fail('OPERATIONS_TOO_LARGE', '指令块超过 1 MB');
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
export function extractBlocks(text: string, blockTags: NamespaceBlockTags = DEFAULT_BLOCK_TAGS): { model?: Batch; mutual?: Batch } {
  const raw = extractRawBlocks(text, blockTags);
  return { ...(raw.model ? { model: parseOperations(raw.model) } : {}), ...(raw.mutual ? { mutual: parseOperations(raw.mutual) } : {}) };
}
/** Preserve a single block verbatim. Multiple model blocks represent one ordered JSON batch. */
export function extractRawBlocks(text: string, blockTags: NamespaceBlockTags = DEFAULT_BLOCK_TAGS): { model?: string; mutual?: string } {
  const entries = tagList(blockTags);
  const tags = new RegExp(`<(/?)(${entries.map(e => e.tag).join('|')})>`, 'gu');
  const models: string[] = [];
  let open: { tag: string; start: number } | undefined;
  let mutual: string | undefined;
  for (const match of text.matchAll(tags)) {
    const tag = match[2]!;
    if (!match[1]) {
      if (open) fail('NESTED_BLOCK', `${tag} 操作块不能嵌套`);
      open = { tag, start: match.index! + match[0].length };
      continue;
    }
    if (open?.tag !== tag) fail('INCOMPLETE_BLOCK', `${tag} 标签不匹配`);
    const body = text.slice(open.start, match.index);
    if (tag === blockTags.model) models.push(body);
    else {
      if (mutual !== undefined) fail('INCOMPLETE_BLOCK', `${tag} 必须完整且唯一`);
      mutual = body;
    }
    open = undefined;
  }
  if (open) fail('INCOMPLETE_BLOCK', `${open.tag} 必须完整闭合`);
  let model = models[0];
  if (models.length > 1) {
    if (models.reduce((size, body) => size + body.length, 0) > MAX_OPERATION_LENGTH) {
      fail('OPERATIONS_TOO_LARGE', '模型指令块合计超过 1 MB');
    }
    // Validate each block before flattening only its outer array. Keep $group intact.
    model = JSON.stringify(models.flatMap(body => parseOperations(body)));
  }
  return { ...(model !== undefined ? { model } : {}), ...(mutual !== undefined ? { mutual } : {}) };
}
function replaceBlocks(text: string, onBlock: (mutual: boolean, body: string) => string, blockTags: NamespaceBlockTags = DEFAULT_BLOCK_TAGS): string {
  // Linear indexOf scan avoids O(n^2) regex backtracking on repeated unclosed tags.
  const entries = tagList(blockTags);
  const modelOpen = `<${entries[0]!.tag}>`, modelClose = `</${entries[0]!.tag}>`;
  const mutualOpen = entries[1] ? `<${entries[1].tag}>` : undefined;
  const mutualClose = entries[1] ? `</${entries[1].tag}>` : undefined;
  let out = '', cursor = 0;
  for (;;) {
    const a = text.indexOf(modelOpen, cursor);
    const b = mutualOpen ? text.indexOf(mutualOpen, cursor) : -1;
    const start = a < 0 ? b : b < 0 ? a : Math.min(a, b);
    if (start < 0) return out + text.slice(cursor);
    const mutual = start === b;
    const open = mutual ? mutualOpen! : modelOpen;
    const close = mutual ? mutualClose! : modelClose;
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
export function hideBlocks(text: string, blockTags: NamespaceBlockTags = DEFAULT_BLOCK_TAGS): string {
  const entries = tagList(blockTags);
  const opens = entries.map(e => `<${e.tag}>`);
  let out = stripBlocks(text, blockTags);
  let unclosed = -1;
  for (const open of opens) {
    const idx = out.indexOf(open);
    if (idx >= 0 && (unclosed < 0 || idx < unclosed)) unclosed = idx;
  }
  if (unclosed >= 0) out = out.slice(0, unclosed);
  const lastLt = out.lastIndexOf('<');
  if (lastLt >= 0) {
    const tail = out.slice(lastLt);
    if (opens.some(open => open.startsWith(tail))) out = out.slice(0, lastLt);
  }
  return out.trimEnd();
}
export function stripBlocks(text: string, blockTags: NamespaceBlockTags = DEFAULT_BLOCK_TAGS): string {
  // Complete blocks only: an incomplete streaming block must not be treated as executable.
  return replaceBlocks(text, () => '', blockTags).trimEnd();
}

/**
 * Prompt form of a message: model operation blocks are dropped; a player block becomes one line telling the model
 * what the player did in the status bar (the `narrate` of each action), or nothing when the actions were silent.
 */
export function promptText(text: string, blockTags: NamespaceBlockTags = DEFAULT_BLOCK_TAGS): string {
  return replaceBlocks(text, (mutual, body) => {
    if (!mutual) return '';
    let notes: string[] = [];
    try {
      const actions = JSON.parse(body) as { authorInputs?: { narrate?: unknown } }[];
      notes = (Array.isArray(actions) ? actions : []).map(a => a?.authorInputs?.narrate).filter((n): n is string => typeof n === 'string' && !!n.trim()).map(n => n.trim());
    } catch { notes = []; }
    return notes.length ? `\n\n（玩家在状态栏中：${notes.join('；')}）` : '';
  }, blockTags).trimEnd();
}

/** Whether `text`'s operation blocks still match what `commit` archived (prose-only edits return true). */
export function operationsMatchCommit(text: string, commit: Pick<Commit, 'actions'>, blockTags: NamespaceBlockTags = DEFAULT_BLOCK_TAGS): boolean {
  let raw: { model?: string; mutual?: string };
  try { raw = extractRawBlocks(text, blockTags); } catch { return false; }
  const modelAction = commit.actions.find(a => a.source === 'model');
  const hasOps = (ops: unknown) => Array.isArray(ops) ? ops.length > 0 : Boolean(ops && typeof ops === 'object' && Object.keys(ops).length > 0);
  if (raw.model) {
    let ops: Batch;
    try { ops = parseOperations(raw.model); } catch { return false; }
    if (!modelAction || modelAction.kind !== 'operations' || canonical(ops) !== canonical(modelAction.operations)) return false;
  } else if (modelAction && modelAction.kind === 'operations' && hasOps(modelAction.operations)) {
    return false;
  }
  if (!blockTags.mutual) return true;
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
