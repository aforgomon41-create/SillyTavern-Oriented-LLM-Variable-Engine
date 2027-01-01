/**
 * 绑定选择（无界面）：识别卡自带的变量框架，读取新聊天的绑定偏好，并给可选的“自定义结构选择门”提供自动选择。
 * 需要询问时仍可通过会话管理器的 choose(key) 编程选择，默认优先自动绑定。
 */
import type { SolveSessionManager } from './sessions.js';

export type Framework = 'solve' | 'mvu' | 'era';
export const FRAMEWORK_NAME: Record<Framework, string> = { solve: 'SOLVE', mvu: 'MVU', era: 'ERA' };
export interface Detection {
  /** The card's own variable framework; undefined = none found. */
  framework?: Framework;
  /** Why we think so, one line each (shown to the player). */
  evidence: string[];
  /** The card's own SOLVE structure. */
  structure?: { label: string; version?: string };
}

// ── detection (pure) ──

/** What the detector reads: the card, its main world book, the chat's variables and messages. */
export interface CardSnapshot {
  greeting: string;
  /** Tavern Helper character scripts (data.extensions.tavern_helper.scripts, or the older TavernHelper_scripts). */
  scripts: { name: string; content: string }[];
  /** Entries of the card's world book (comment + content). */
  entries: { comment: string; content: string }[];
  /** Chat variables (Tavern Helper's chat scope). */
  chatVariables: Record<string, unknown>;
  /** Text of the chat's messages, in order. */
  messages: string[];
}
const RULES: { framework: Framework; test: (s: CardSnapshot) => string[] }[] = [
  { framework: 'solve', test: s => [
    ...s.entries.filter(e => /^\[SOLVE:/iu.test(e.comment.trim())).slice(0, 3).map(e => `角色世界书条目「${e.comment.trim()}」`),
    ...s.scripts.filter(x => /\bSOLVE\s*\.\s*(?:register|registerWorldInfo|use)\s*\(/u.test(x.content)).map(x => `角色脚本「${x.name}」注册了 SOLVE 结构`),
  ] },
  { framework: 'mvu', test: s => [
    ...s.entries.filter(e => /\[initvar\]/iu.test(e.comment)).slice(0, 2).map(e => `角色世界书条目「${e.comment.trim()}」（MVU 变量初始化）`),
    ...(/<initvar>/iu.test(s.greeting) ? ['开场白里有 <initvar> 初始化块'] : []),
    ...s.entries.filter(e => /\[mvu_(?:update|plot)\]/iu.test(e.comment)).slice(0, 1).map(e => `角色世界书条目「${e.comment.trim()}」`),
    ...s.scripts.filter(x => /MagVarUpdate|\bmvu\b/iu.test(x.name + '\n' + x.content)).map(x => `角色脚本「${x.name}」加载了 MVU`),
  ] },
  { framework: 'era', test: s => [
    ...(/<VariableInsert>/u.test(s.greeting) ? ['开场白里有 <VariableInsert> 初始化块'] : []),
    ...s.scripts.filter(x => /ERA变量框架|EfficientRollback|\bERA\b/u.test(x.name + '\n' + x.content)).map(x => `角色脚本「${x.name}」加载了 ERA`),
    ...('ERAMetaData' in s.chatVariables || 'SelectedMks' in s.chatVariables ? ['聊天变量里有 ERA 的记录（ERAMetaData）'] : []),
    ...(s.messages.some(m => /<era_data>/u.test(m)) ? ['消息里有 ERA 的消息密钥（<era_data>）'] : []),
  ] },
];
/**
 * The card's own framework. A card's own SOLVE structure wins (the author meant SOLVE to run);
 * otherwise MVU before ERA. Only the card's own things count, not global scripts or books the player turned on.
 */
export function detectFrameworks(s: CardSnapshot): Detection {
  for (const rule of RULES) {
    const evidence = rule.test(s);
    if (evidence.length) return { framework: rule.framework, evidence };
  }
  return { evidence: [] };
}

/** What the card brings (its greeting, scripts, world book, the chat's variables): read once per chat. */
export async function cardSnapshot(scope: any): Promise<CardSnapshot | undefined> {
  const ctx = scope.SillyTavern?.getContext?.();
  const ch = ctx?.characters?.[ctx.characterId];
  if (!ch) return undefined;
  const ext = ch.data?.extensions ?? {};
  const rawScripts: unknown = ext.tavern_helper?.scripts ?? ext.TavernHelper_scripts ?? (Array.isArray(ext.tavern_helper) ? Object.fromEntries(ext.tavern_helper).scripts : undefined) ?? [];
  const scripts = (Array.isArray(rawScripts) ? rawScripts : []).flatMap((x: any) => x?.type === 'folder' && Array.isArray(x.value) ? x.value : [x?.value ?? x])
    .filter((x: any) => x && typeof x === 'object').map((x: any) => ({ name: String(x.name ?? ''), content: String(x.content ?? '') }));
  let entries: CardSnapshot['entries'] = [];
  const book = ext.world || ch.data?.character_book?.name;
  if (book && ctx.loadWorldInfo) {
    try { const data = await ctx.loadWorldInfo(book); entries = Object.values(data?.entries ?? {}).map((e: any) => ({ comment: String(e?.comment ?? ''), content: String(e?.content ?? '') })); } catch { entries = []; }
  } else if (Array.isArray(ch.data?.character_book?.entries)) {
    entries = ch.data.character_book.entries.map((e: any) => ({ comment: String(e?.comment ?? e?.name ?? ''), content: String(e?.content ?? '') }));
  }
  return { greeting: String(ch.first_mes ?? ''), scripts, entries, chatVariables: ctx.chatMetadata?.variables ?? {}, messages: (ctx.chat ?? []).map((m: any) => String(m?.mes ?? '')) };
}

// ── binding preference (no UI) ──

export const GATE = 'solve.gate.v1';
export interface GatePrefs {
  /** Custom structure id to prefer when the card does not bring its own; empty = no preferred global structure. */
  defaultStructure: string;
  /** Chats without SOLVE yet: bind at once (default) or leave SOLVE off. Ask is kept for programmatic callers only. */
  whenNone: 'ask' | 'use' | 'skip';
}
export const GATE_DEFAULTS: GatePrefs = { defaultStructure: '', whenNone: 'use' };

/** Read this browser's binding preferences. Old official defaults and the removed dialog's “ask” become auto-bind. */
export function readGatePrefs(scope: any): GatePrefs {
  let saved: Partial<GatePrefs> = {};
  try { saved = JSON.parse(scope.localStorage?.getItem(GATE) ?? 'null') ?? {}; } catch { saved = {}; }
  const legacyOfficial = saved.defaultStructure === 'official' || saved.defaultStructure === 'solve-official';
  const defaultStructure = typeof saved.defaultStructure === 'string' && !legacyOfficial ? saved.defaultStructure : '';
  const whenNone = saved.whenNone === 'skip' ? 'skip' : 'use';
  return { ...GATE_DEFAULTS, defaultStructure, whenNone };
}

/** Save binding preferences (kept for callers that expose custom structure settings). */
export function writeGatePrefs(scope: any, prefs: Partial<GatePrefs>): void {
  try { scope.localStorage?.setItem(GATE, JSON.stringify({ ...readGatePrefs(scope), ...prefs })); } catch { /* private mode */ }
}

export interface GateCandidate { key: string; id: string; label: string; version: string; fingerprint: string; own: boolean }

/** Which candidate to bind without asking: the card's own structure, then an explicitly preferred custom structure. */
export function pickAuto(candidates: GateCandidate[], prefs: GatePrefs = GATE_DEFAULTS): string | undefined {
  const own = candidates.find(c => c.own);
  if (own) return own.key;
  const preferred = prefs.defaultStructure ? candidates.find(c => c.id === prefs.defaultStructure) : undefined;
  return preferred?.key;
}

/**
 * Hook this browser's binding preferences into an optional custom structure gate. With no prompt UI left,
 * “use” binds automatically; “skip” keeps unbound chats off. Returns the preferences that were applied.
 */
export function installGate(scope: any, sessions: Pick<SolveSessionManager, 'setGate' | 'candidates' | 'scope'>): GatePrefs {
  const prefs = readGatePrefs(scope);
  if (prefs.whenNone === 'skip') {
    sessions.setGate({ skip: true });
  } else {
    sessions.setGate({ auto: () => {
      const candidates = sessions.candidates();
      const current = readGatePrefs(scope);
      if (current.whenNone !== 'use') return undefined;
      return pickAuto(candidates, current)
        ?? (sessions.scope === 'all-chats' && !current.defaultStructure ? candidates[0]?.key : undefined);
    } });
  }
  return prefs;
}
