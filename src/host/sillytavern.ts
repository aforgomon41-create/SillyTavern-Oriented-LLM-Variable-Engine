import { matchesChatResponse } from './chat-response.js';
import { textDigest } from './slot-bindings.js';
import { canonical, clone, fail, hash, id } from '../json.js';
import { commitsByOwner, headKey } from '../history.js';
import { PerformanceTrace, measure, measureSync } from '../performance.js';
import { VerifiedHistory } from '../verified-history.js';
import type { Archive, ArchiveAdapter, Binding, Commit, LogicalState, SaveDraft } from '../types.js';
import { activeVariableView, applyMessageVariableViews, variableViews, writeMessageVariableViews } from './variables.js';
import { readFloor, readGeneses, storeGeneses } from './storage.js';
import { readToken, storeToken } from './storage-tokens.js';
import { stripBindings, expandPointers } from './storage-pointers.js';
import { engineRequest } from './fetch-origin.js';
import { DEFAULT_BLOCK_TAGS, operationsMatchCommit, type NamespaceBlockTags } from '../parser.js';
import { assertDefinitionSnapshotUnchanged } from '../definition-snapshot.js';
import { describeError } from '../diagnostics.js';
import type { ReadableStorage } from './storage.js';

export const kernelWriteLockKey = (fileName: string): string => `solve-kernel:${fileName}`;

export interface AdapterOptions {
  storageVersion?: 3 | 4;
  storageKey?: string;
  blockTags?: NamespaceBlockTags | false;
}

export interface SwipeArchive {
  messageId?: string;
  swipeId?: string;
  nativeIndex?: number;
  headId?: string;
  commits?: Record<string, Commit>;
}
export interface HostMessage {
  mes: string;
  is_user?: boolean;
  is_system?: boolean;
  name?: string;
  swipe_id?: number;
  swipes?: string[];
  swipe_info?: { extra?: Record<string, any>; [key: string]: any }[];
  extra?: Record<string, any>;
  [key: string]: any;
}
export interface HostContext {
  chatId: string;
  characterId: string | number;
  groupId: string | null;
  characters: Record<string, any> | any[];
  chat: HostMessage[];
  chatMetadata: Record<string, any>;
  getRequestHeaders(): Record<string, string>;
  saveChat?(): Promise<void>;
  updateMessageBlock?(index: number, message: unknown): void;
  updateChatMetadata?(metadata: Record<string, any>, reset?: boolean): void;
  macros?: { registry: any };
  messageFormatter?: { addHook(fn: (text: string, ctx: any) => string, options: any): void; removeHook?(fn: unknown): void };
  eventSource?: { on(name: string, fn: (...args: any[]) => unknown): void; makeLast?(name: string, fn: (...args: any[]) => unknown): void; removeListener(name: string, fn: (...args: any[]) => unknown): void };
  eventTypes?: Record<string, string>;
  ConnectionManagerRequestService?: { sendRequest(...args: any[]): Promise<any> };
  substituteParams?(content: string, options?: Record<string, unknown>): string;
}
interface ChatHeader { chat_metadata: Record<string, any>; user_name?: string; character_name?: string }
type ChatFile = [ChatHeader, ...HostMessage[]];
interface ChatProbe { expected?: ChatFile; previous?: string; matched?: string }
type HeaderArchive = Omit<Archive, 'commits'>;

/** The sole greeting can lose its last record when the player deletes a
 * swipe. Require an exact one-slot deletion of previously saved choices. */
function isGreetingSwipeRemoval(previous: HostMessage, next: HostMessage, key: string): boolean {
  const before = previous.swipes, after = next.swipes;
  if (!before || !after?.length || before.length !== after.length + 1 || next.is_user || next.is_system ||
      next.mes !== after[next.swipe_id ?? 0]) return false;
  return before.some((_, removed) => {
    const pointer = previous.swipe_info?.[removed]?.extra?.[key] ??
      (removed === (previous.swipe_id ?? 0) ? previous.extra?.[key] : undefined);
    return Boolean(pointer?.headId || pointer?.ref || previous.variables?.[removed]?.[key]?.commit) && after.every((text, i) => {
      const prior = i < removed ? i : i + 1;
      const saved = previous.swipe_info?.[prior]?.extra?.[key];
      return text === before[prior] && !saved?.headId && !saved?.ref && !previous.variables?.[prior]?.[key]?.commit;
    });
  });
}

/** Keep ancestors of surviving revisions when a native deletion removes their original carrier. */
export function preserveOrphanAncestors(archive: Archive, messages: HostMessage[], storageKey = 'solve', affectedHeads?: Set<string>): boolean {
  const extras = messages.flatMap(m => [m.extra, ...(m.swipe_info ?? []).map(s => s?.extra)]).filter(e => e?.[storageKey]);
  const owners = new Set(extras.map(e => headKey(e![storageKey])));
  const grouped = commitsByOwner(archive), nearest = new Map<string, string | null>(), orphanNext = new Map<string, string | null>();
  // Memoize only within this call. Each reachable parent edge is checked once;
  // orphan records themselves are still copied to every required carrier.
  const firstOrphan = (start: string): string | null => {
    const path: Commit[] = [], seen = new Set<string>(); let cursor: string | null = start;
    while (cursor && !nearest.has(cursor)) {
      if (seen.has(cursor)) fail('HISTORY_CYCLE', '历史父链循环'); seen.add(cursor);
      const commit: Commit | undefined = archive.commits[cursor]; if (!commit) break;
      path.push(commit); cursor = commit.parentId;
    }
    let orphan = cursor ? nearest.get(cursor) ?? null : null;
    for (const commit of path.reverse()) {
      if (!owners.has(headKey(commit.binding))) { orphanNext.set(commit.id, orphan); orphan = commit.id; }
      nearest.set(commit.id, orphan);
    }
    return nearest.get(start) ?? null;
  };
  let selectedGap = false;
  for (const extra of extras) {
    const saved = extra![storageKey] as SwipeArchive;
    if (!saved.messageId || !saved.swipeId) continue;
    const records = saved.commits ??= {};
    const starts = new Set([...Object.keys(records), ...(grouped.get(headKey({ messageId: saved.messageId, swipeId: saved.swipeId })) ?? []).map(commit => commit.id), ...(saved.headId ? [saved.headId] : [])]);
    const carried = new Set<string>();
    for (const start of starts) {
      let cursor = firstOrphan(start);
      if (cursor && start === saved.headId) { selectedGap = true; affectedHeads?.add(start); }
      while (cursor && !carried.has(cursor)) {
        Object.defineProperty(extra!, storageKey, { enumerable: true });
        carried.add(cursor); records[cursor] = clone(archive.commits[cursor]!); cursor = orphanNext.get(cursor) ?? null;
      }
    }
  }
  return selectedGap;
}

export function archiveFromChat(header: Record<string, any>, messages: HostMessage[], storageKey = 'solve', live = false): Archive | undefined {
  if (!header[storageKey]) return undefined;
  const { storage, slots, ...base } = clone(header[storageKey]) as HeaderArchive & { storage?: ReadableStorage; slots?: [number, number, number] };
  if (header[storageKey].version === '0.5-slots') {
    if (!storage || storage.version === 2 || (slots !== undefined && (!Array.isArray(slots) || slots.length !== 3 ||
        !slots.every(n => Number.isSafeInteger(n) && n >= 0)))) fail('ARCHIVE_INVALID', '候选槽存档头无效');
    base.version = '0.5';
  }
  if (base.version !== '0.5' || !base.sessionId || !base.geneses || (!base.heads && storage?.version !== 3 && storage?.version !== 4)) fail('ARCHIVE_INVALID', `聊天中的 ${storageKey} 元数据无效`);
  if (storage && ![2, 3, 4].includes(storage.version)) fail('STORAGE_VERSION', '不支持此楼层存储版本，请更新SOLVE');
  if (storage?.version === 3 || storage?.version === 4) {
    // Detach pointers for read-only inspection. Slot realignment uses a separate array.
    if (!live) messages = messages.map(m => ({ ...m, extra: { ...m.extra },
      swipe_info: m.swipe_info?.map(info => ({ ...info, extra: { ...info?.extra } })) }));
    expandPointers(messages, storageKey, storage, header[storageKey].version === '0.5-slots');
    base.geneses = readGeneses(base.geneses, base.definitionHash); base.heads = {};
  }
  const archive: Archive = { ...base, commits: {}, heads: {} };
  const owners = new Set<string>();
  for (const message of messages) {
    const extras = [message.extra, ...(message.swipe_info ?? []).map(info => info?.extra)];
    for (const extra of extras) {
      const saved: SwipeArchive | undefined = extra?.[storageKey];
      if (!saved) continue;
      if (saved.messageId && saved.swipeId) owners.add(headKey({ messageId: saved.messageId, swipeId: saved.swipeId }));
      if ((storage?.version === 3 || storage?.version === 4) && saved.headId && saved.messageId && saved.swipeId)
        base.heads[headKey({ messageId: saved.messageId, swipeId: saved.swipeId })] = saved.headId;
      for (const [commitId, commit] of Object.entries(saved.commits ?? {})) {
        if (archive.commits[commitId] && canonical(archive.commits[commitId]) !== canonical(commit)) fail('COMMIT_COLLISION', '同一提交ID存在不同内容');
        archive.commits[commitId] = clone(commit);
      }
    }
    if (storage && !message.is_user && !message.is_system) {
      const selected = message.swipe_id ?? 0;
      const count = Math.max(message.swipes?.length ?? 1, message.swipe_info?.length ?? 0, message.variables?.length ?? 0, selected + 1);
      for (let index = 0; index < count; index++) {
        const floor = message.variables?.[index]?.[storageKey];
        const saved: SwipeArchive | undefined = index === selected ? message.extra?.[storageKey] : message.swipe_info?.[index]?.extra?.[storageKey];
        if (!saved?.headId || saved.nativeIndex !== index) continue;
        if (floor?.version !== storage.version) {
          if (index !== selected) continue;
          fail('STORAGE_MISSING', '楼层正式记录缺少或已丢失，无法从读取副本恢复');
        }
        if ((floor.version === 3 || floor.version === 4 ? readToken(floor.commit?.id) : floor.commit?.id) !== saved.headId || !saved.messageId || !saved.swipeId) {
          if (index !== selected) continue;
          fail('STORAGE_HEAD_MISMATCH', '楼层正式记录与回复指针不一致');
        }
        for (const commit of readFloor(floor, { messageId: saved.messageId, swipeId: saved.swipeId }, storage)) {
          if (archive.commits[commit.id] && canonical(archive.commits[commit.id]) !== canonical(commit)) fail('COMMIT_COLLISION', '同一提交ID存在不同内容');
          archive.commits[commit.id] = commit;
        }
      }
    }
  }
  // A deleted tail/branch or a changed swipe count can leave a stale snapshot.
  // At an unchanged last saved location, a lost active commit is not a new swipe.
  const snapshot = header.variables?.[storageKey]?.headId;
  if (header[storageKey].version === '0.5-slots' && slots && snapshot && !archive.commits[snapshot]) {
    const row = messages[slots[0]];
    if (row && (row.swipes?.length ?? 1) === slots[1] && !row.variables?.[row.swipe_id ?? 0]?.[storageKey] &&
        storage && storage.version !== 2 && storage.hashes[slots[2]] &&
        readToken(storage.hashes[slots[2]]!) === textDigest(row.mes))
      fail('STORAGE_MISSING', '当前快照对应的正式记录缺少或已丢失');
  }
  // Branch files may carry stale metadata heads for messages beyond the branch point.
  for (const [key, value] of Object.entries(base.heads)) if (archive.commits[value] && owners.has(key)) archive.heads[key] = value;
  return archive;
}
/** Why writing `next` would lose something in `disk` (a record it lacks or holds differently, another opening or structure); undefined when nothing is lost. */
function covers(next: Archive | undefined, disk: Archive | undefined, ours: ReadonlySet<string> = new Set(), changedHeads?: ReadonlySet<string>): string | undefined {
  if (!disk || !Object.keys(disk.commits).length) return undefined;
  if (!next || next.sessionId !== disk.sessionId || next.definitionHash !== disk.definitionHash
    || canonical(next.authoring ?? null) !== canonical(disk.authoring ?? null)
    || Object.entries(disk.geneses).some(([gid, g]) => canonical(next.geneses[gid] ?? null) !== canonical(g))) return '聊天的开局或结构不同';
  // A record this page itself wrote in an earlier, half-finished attempt is superseded, not someone else's.
  const foreign = Object.entries(disk.commits).filter(([cid, c]) => canonical(next.commits[cid] ?? null) !== canonical(c)
    && !(ours.has(cid) && !next.commits[cid])).length;
  if (foreign) return `有 ${foreign} 条变量记录这里没有`;
  const headMismatch = Object.entries(disk.heads).filter(([k, headId]) => !changedHeads?.has(k) && Boolean(next.commits[headId]) && next.heads[k] !== headId).length;
  return headMismatch ? `有 ${headMismatch} 个分支头已在别处切换` : undefined;
}
export class SillyTavern119Adapter implements ArchiveAdapter {
  private readonly targets = new WeakMap<Binding, number>();
  private generation = id('generation');
  private baseline?: string | null;
  // Only one confirmed response tag and its archive identity. Never retain a second chat.
  private confirmed?: { tag: string; hash: string; authoring: string };
  private verifiedHead?: string;
  hasVerifiedHead(id: string): boolean { return this.verifiedHead === id; }
  private nativeBaseline?: string | null;
  private deletionSeen = false;
  readonly storageKey: string;
  readonly blockTags: NamespaceBlockTags | false;
  /** Told when a save went ahead although the disk had changed since the last known state (nothing on disk was lost). */
  onNotice?: (code: string, message: string) => void;
  /** Told when a native save was allowed through in degraded mode because floor storage was missing/corrupted. */
  onDegraded?: (code: string, message: string) => void;
  onNativeConfirmed?: (verified?: Archive) => void;
  /** Commits this page has sent to disk (even if the save was not confirmed). */
  private written = new Set<string>();
  markDeletion(): void { this.deletionSeen = true; }
  resetBaseline(value: string | null | undefined = undefined): void {
    this.confirmed = undefined; this.verifiedHead = undefined;
    this.baseline = value;
    this.nativeBaseline = value;
  }
  readonly storageVersion: 3 | 4;
  constructor(private context: () => HostContext, private fetcher: typeof fetch = fetch,
    private lock: <T>(name: string, fn: () => Promise<T>) => Promise<T> = async (_name, fn) => fn(), readonly performance = new PerformanceTrace(),
    private history = new VerifiedHistory({}, performance), adapterOptions: AdapterOptions = {}) {
    this.storageVersion = adapterOptions.storageVersion ?? 3;
    if (![3, 4].includes(this.storageVersion)) fail('STORAGE_VERSION', '写入格式只支持 3 或 4');
    this.storageKey = adapterOptions.storageKey ?? 'solve';
    this.blockTags = adapterOptions.blockTags === undefined ? DEFAULT_BLOCK_TAGS : adapterOptions.blockTags;
  }
  private ctx(): HostContext {
    const ctx = this.context();
    if (ctx.groupId != null) fail('GROUP_CHAT_UNSUPPORTED', 'SOLVE首版只支持单角色聊天');
    if (!ctx.chatId || ctx.characterId === undefined || !(ctx.characters as Record<string, any>)[String(ctx.characterId)]) fail('NO_CHAT', '请先打开单角色聊天');
    return ctx;
  }
  async verifyVersion(): Promise<string> {
    try {
      const response = await this.fetcher('/version');
      if (!response.ok) return 'unknown';
      const version = String((await response.json())?.pkgVersion ?? 'unknown');
      const m = /^(\d+)\.(\d+)/u.exec(version);
      if (m && (Number(m[1]) < 1 || (Number(m[1]) === 1 && Number(m[2]) < 18))) {
        this.onNotice?.('HOST_VERSION_WARN', `当前 SillyTavern 版本为 ${version}，建议使用 1.18+（将以兼容模式继续运行）`);
      }
      return version;
    } catch { return 'unknown'; }
  }
  invalidate(): void { this.generation = id('generation'); }
  /** Only history boundaries hydrate a whole chat. Ordinary callers resolve one row. */
  private hydrate(ctx: HostContext, messages: HostMessage[]): void {
    const storage = ctx.chatMetadata[this.storageKey]?.storage;
    if (storage?.version === 3 || storage?.version === 4) expandPointers(messages, this.storageKey, storage, ctx.chatMetadata[this.storageKey].version === '0.5-slots');
  }
  /** Existing replies already have an owner. Expand pointers once for the full replay. */
  replayTargets(start: number): { index: number; binding: Binding }[] {
    const ctx = this.ctx(), key = this.storageKey;
    this.hydrate(ctx, ctx.chat);
    const targets: { index: number; binding: Binding }[] = [];
    const seen = new Set<string>();
    for (const [index, m] of ctx.chat.entries()) {
      const saved = m.extra?.[key];
      if (!saved?.headId || m.is_user || m.is_system) continue;
      if (index >= start) {
        if (!saved.messageId || !saved.swipeId || seen.has(saved.messageId) || saved.nativeIndex !== (m.swipe_id ?? 0)) {
          fail('STALE_BINDING', `楼层 ${index} 的回复归属不明确`);
        }
        targets.push({ index, binding: { chatId: ctx.chatId, messageId: saved.messageId, swipeId: saved.swipeId, generationToken: this.generation } });
      }
      seen.add(saved.messageId);
    }
    return targets;
  }
  binding(index = this.ctx().chat.length - 1): Binding {
    const ctx = this.ctx(), message = ctx.chat[index];
    if (!message) fail('MESSAGE_NOT_FOUND', '当前消息不存在');
    if (message.is_user || message.is_system) fail('NOT_ASSISTANT_MESSAGE', 'SOLVE 操作只能绑定角色回复，不能写入用户或系统消息');
    this.hydrate(ctx, [message]);
    const key = this.storageKey;
    const extra = message.extra ??= {};
    let saved = extra[key] as SwipeArchive | undefined;
    let messageId = saved?.messageId ?? message.swipe_info?.find(s => s?.extra?.[key]?.messageId)?.extra?.[key]?.messageId;
    if (messageId) {
      for (let i = 0; i < index; i++) {
        if (ctx.chat[i]?.extra?.[key]?.messageId === messageId) { messageId = undefined; break; }
      }
    }
    messageId ??= id('message');
    const nativeIndex = message.swipe_id ?? 0;
    const info = message.swipe_info?.[nativeIndex];
    const infoSaved = info?.extra?.[key] as SwipeArchive | undefined;
    let swipeId = infoSaved?.nativeIndex === nativeIndex ? infoSaved.swipeId : saved?.nativeIndex === nativeIndex ? saved.swipeId : undefined;
    if (!swipeId || message.swipe_info?.some((s, i) => i !== nativeIndex && s?.extra?.[key]?.swipeId === swipeId)) swipeId = id('swipe');
    const binding = { chatId: ctx.chatId, messageId, swipeId, generationToken: this.generation };
    this.targets.set(binding, index);
    if (saved && saved.messageId === messageId && saved.swipeId === swipeId && saved.nativeIndex === nativeIndex && (!infoSaved?.headId || saved.headId === infoSaved.headId)) {
      return binding;
    }
    delete extra[key]; // Newly bound, not yet persisted: survive cloning the save draft.
    extra[key] = { ...saved, messageId, swipeId, nativeIndex, ...(saved?.headId ? { headId: saved.headId } : {}) };
    delete extra[key].ref; delete extra[key].index;
    // A fresh overswipe must not inherit the previous reply's selected head.
    if (saved?.messageId !== messageId || saved?.swipeId !== swipeId) delete extra[key].headId;
    return binding;
  }
  assertCurrent(binding: Binding): void { this.currentMessage(binding); }
  currentMessage(binding: Binding): HostMessage {
    const ctx = this.ctx(), key = this.storageKey;
    if (ctx.chatId !== binding.chatId || (binding.generationToken && binding.generationToken !== this.generation)) fail('STALE_BINDING', '请求已不属于当前聊天或生成任务');
    const index = this.targets.get(binding);
    const target = ctx.chat[index ?? ctx.chat.length - 1];
    const message = target?.extra?.[key]?.messageId === binding.messageId ? target :
      ctx.chat.find(m => m.extra?.[key]?.messageId === binding.messageId);
    if (!message || message.extra?.[key]?.swipeId !== binding.swipeId || message.extra?.[key]?.nativeIndex !== (message.swipe_id ?? 0)) fail('STALE_BINDING', '消息或Swipe已经切换');
    return message;
  }
  loadMemory(): Archive | undefined {
    const ctx = this.ctx();
    return archiveFromChat(ctx.chatMetadata, ctx.chat, this.storageKey, true);
  }
  private async request(path: string, body: unknown): Promise<Response> {
    const ctx = this.ctx();
    const options = { method: 'POST', headers: { ...ctx.getRequestHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify(body), [engineRequest]: true };
    const response = await this.fetcher(path, options);
    if (!response.ok) fail('HOST_SAVE_FAILED', `酒馆请求失败（${response.status}）：${path}`);
    return response;
  }
  private async post(path: string, body: unknown): Promise<any> {
    return (await this.request(path, body)).json();
  }
  private address(): Record<string, string> {
    const ctx = this.ctx(), character = (ctx.characters as Record<string, any>)[String(ctx.characterId)];
    return { file_name: ctx.chatId, avatar_url: character.avatar, ch_name: character.name };
  }
  async readFile(probe?: ChatProbe): Promise<ChatFile | undefined> {
    const response = await this.request('/api/chats/get', this.address());
    const tag = response.headers?.get('etag');
    // The host still reads the file. Stop consuming the body only if the
    // server identified the exact bytes we have already validated locally.
    if (probe && tag && (probe.previous === tag || (probe.expected && await matchesChatResponse(response, probe.expected)))) {
      probe.matched = tag;
      void response.body?.cancel().catch(() => undefined);
      return probe.expected;
    }
    const data = await response.json();
    if (!Array.isArray(data) || !data.length) return undefined;
    return data as ChatFile;
  }
  /** Current-format chats are already available in the host. Keep the disk
   * conflict check on writes, and fall back to disk for missing/legacy data. */
  async loadForStart(): Promise<Archive | undefined> {
    if (![3, 4].includes(this.ctx().chatMetadata[this.storageKey]?.storage?.version)) return this.load();
    const archive = this.loadMemory();
    if (!archive) return this.load();
    this.resetBaseline(await hash(archive));
    return archive;
  }
  async load(inspect?: (metadata: HostContext['chatMetadata']) => void): Promise<Archive | undefined> {
    const file = await this.readFile();
    if (file) inspect?.(file[0].chat_metadata ?? {});
    const ctx = this.ctx();
    this.hydrate(ctx, ctx.chat);
    const archive = file ? archiveFromChat(file[0].chat_metadata ?? {}, file.slice(1) as HostMessage[], this.storageKey) : undefined;
    this.baseline = archive ? await hash(archive) : null;
    if (this.nativeBaseline === undefined) this.nativeBaseline = this.baseline;
    return archive;
  }
  /** Validate one namespace against a pre-read disk snapshot during a native save. */
  async prepareNativeSaveGuard(body: any, remote: ChatFile | undefined): Promise<void> {
    this.verifiedHead = undefined;
    const address = this.address();
    if (body.file_name !== address.file_name || body.avatar_url !== address.avatar_url) return;
    if (!Array.isArray(body.chat) || !body.chat.length) return;
    const key = this.storageKey;
    let incoming: Archive | undefined;
    try {
      incoming = archiveFromChat(body.chat[0].chat_metadata ?? {}, body.chat.slice(1), key);
    } catch (error) {
      const e = describeError(error);
      if (e.code === 'STORAGE_MISSING' || e.code === 'STORAGE_HEAD_MISMATCH') {
        const msg = `原生保存中 ${key} 楼层变量缺失或不一致（可能被外部脚本改写），已降级放行保存：${e.message}`;
        this.onNotice?.('NATIVE_SAVE_STORAGE_DEGRADED', msg);
        this.onDegraded?.(e.code, msg);
        return;
      }
      throw error;
    }
    const incomingHash = incoming && Object.keys(incoming.commits).length ? await hash(incoming) : null;
    let archive: Archive | undefined;
    try {
      archive = remote ? archiveFromChat(remote[0].chat_metadata ?? {}, remote.slice(1) as HostMessage[], key) : undefined;
    } catch (error) {
      const e = describeError(error);
      if (e.code === 'STORAGE_MISSING' || e.code === 'STORAGE_HEAD_MISMATCH' || e.code === 'ARCHIVE_INVALID') {
        const msg = `磁盘上的 ${key} 存储记录不完整，已降级放行原生保存：${e.message}`;
        this.onNotice?.('REMOTE_STORAGE_DEGRADED', msg);
        this.onDegraded?.(e.code, msg);
        return;
      }
      throw error;
    }
    const remoteHash = archive && Object.keys(archive.commits).length ? await hash(archive) : null;
    if (this.nativeBaseline === undefined) this.nativeBaseline = remoteHash;
    // Only reject unintended sole-greeting replacement (untainted, or a single-message chat replaced without deletion).
    // Empty saves (length === 1) and multi-message chats trimmed down to #0 by user deletion must pass through.
    const untainted = body.chat[0]?.chat_metadata?.tainted !== true;
    const replacingSoleGreeting = body.chat.length === 2
      && (untainted || (remote?.length === 2 && !this.deletionSeen));
    if (replacingSoleGreeting && archive && Object.keys(archive.commits).length && !Object.keys(incoming?.commits ?? {}).length &&
        (untainted || !remote?.[1] || archive.sessionId !== incoming?.sessionId ||
          remoteHash !== this.nativeBaseline || !isGreetingSwipeRemoval(remote[1], body.chat[1], key)))
      fail('ARCHIVE_OWNERSHIP', `原生重新创建开场消息将丢失全部 ${key} 历史，已阻止保存；请重载聊天，或另开新聊天修改开场`);
    if (body.chat.length === 2 && remote && remote.length > 2 && !incomingHash &&
        remote[1]?.mes === body.chat[1].mes && remote[1]?.variables?.[remote[1].swipe_id ?? 0]?.[key]) {
      const reason = '保留的开场缺少原有楼层变量，请检查其他脚本是否覆盖了变量';
      this.onNotice?.('NATIVE_SAVE_STORAGE_DEGRADED', reason);
      this.onDegraded?.('STORAGE_MISSING', reason);
      return;
    }
    if (remoteHash !== this.nativeBaseline && incomingHash !== remoteHash) {
      const conflict = covers(incoming, archive, this.written);
      if (conflict) {
        this.onNotice?.('REMOTE_REBASED', `磁盘上的 ${key} 历史与当前页面有差异（${conflict}），已按轻量模式放行原生保存`);
      } else {
        this.onNotice?.('REMOTE_REBASED', `磁盘上的 ${key} 历史和上次记下的不同，但其中每条记录酒馆这次保存的内容里都有，照常保存`);
      }
    }
    if (!(body.chat.length === 1 && !incoming)) await assertDefinitionSnapshotUnchanged(archive, incoming);
  }
  /** Advance baselines after a native save completes and the disk file has been read back. */
  async confirmNativeSaveGuard(saved: ChatFile | undefined): Promise<void> {
    try {
      const verified = saved ? archiveFromChat(saved[0].chat_metadata ?? {}, saved.slice(1) as HostMessage[], this.storageKey) : undefined;
      const verifiedHash = verified && Object.keys(verified.commits).length ? await hash(verified) : null;
      this.baseline = verifiedHash;
      this.nativeBaseline = verifiedHash;
      this.deletionSeen = false;
      this.onNativeConfirmed?.(verified);
    } catch (error) {
      const code = describeError(error).code;
      if (code === 'STORAGE_MISSING' || code === 'STORAGE_HEAD_MISMATCH') {
        this.baseline = null;
        this.nativeBaseline = null;
        this.deletionSeen = false;
      }
      // Leave baseline/nativeBaseline unchanged on transient/unknown verification failures.
    }
  }
  /** Native edits/deletions use the same lock and lightweight alignment as SOLVE commits. */
  async guardNativeSave(body: any, send: () => Promise<Response>, isBound: () => boolean = () => true): Promise<Response> {
    return this.lock(kernelWriteLockKey(body.file_name), async () => {
      if (!isBound()) return send();
      const address = this.address();
      if (body.file_name !== address.file_name || body.avatar_url !== address.avatar_url) return send();
      if (!Array.isArray(body.chat) || !body.chat.length) return send();
      let remote: ChatFile | undefined;
      try {
        remote = await this.readFile();
      } catch {
        // Lightweight mode: if pre-save disk check hits transient HTTP error, let the tavern save proceed.
        return send();
      }
      await this.prepareNativeSaveGuard(body, remote);
      const response = await send();
      if (response.ok) {
        try {
          const saved = await this.readFile({ expected: body.chat });
          await this.confirmNativeSaveGuard(saved);
        } catch {
          // Leave baseline/nativeBaseline unchanged until disk state can be verified cleanly.
        }
      }
      return response;
    });
  }
  async reconcileNativeSave(expected: Archive): Promise<void> {
    const key = this.storageKey;
    const file = await this.readFile();
    const remote = file ? archiveFromChat(file[0].chat_metadata ?? {}, file.slice(1) as HostMessage[], key) : undefined;
    const expectedHash = await hash(expected);
    if (!remote) fail('REMOTE_HEAD_CHANGED', '酒馆原生修改尚未保存，请等待保存后重新检查');
    const proof = clone(remote);
    const messages = this.ctx().chat;
    const owners = new Set(messages.flatMap(m => [m.extra, ...(m.swipe_info ?? []).map(s => s?.extra)]).filter(e => e?.[key]).map(e => headKey(e![key])));
    // The deletion event may arrive after the native save. Only restore known, now-carrierless ancestors.
    for (const [commitId, commit] of Object.entries(expected.commits)) if (!proof.commits[commitId] && !owners.has(headKey(commit.binding))) proof.commits[commitId] = clone(commit);
    if (await hash(proof) !== expectedHash) fail('REMOTE_HEAD_CHANGED', '酒馆原生修改尚未保存或远端历史已变化，请等待保存后重新检查');
    this.baseline = await hash(remote);
  }
  async selectedHead(binding: Binding, lookup?: (id: string) => Commit | undefined): Promise<string | undefined> {
    const key = this.storageKey;
    const message = this.currentMessage(binding);
    const saved = message.extra?.[key] as SwipeArchive;
    if (!saved?.headId) return undefined;
    const commit = lookup ? lookup(saved.headId) : this.loadMemory()?.commits[saved.headId];
    if (lookup && !commit) fail('STATE_NOT_ALIGNED', '当前回复尚未加载，请重新读取历史');
    if (!commit || commit.binding.messageId !== binding.messageId || commit.binding.swipeId !== binding.swipeId) return undefined;
    if (this.blockTags !== false && commit.textDigest !== await hash(message.mes) && !operationsMatchCommit(message.mes, commit, this.blockTags)) fail('REPLAY_REQUIRED', '消息里的变量操作已变化，请显式重放历史');
    return commit.id;
  }
  private pack(archive: Archive, binding: Binding, text: string, state: LogicalState, activeHead: string, staged?: ChatFile): ChatFile {
    if (archive.heads[headKey(binding)] !== activeHead) fail('STATE_NOT_ALIGNED', '页面选中的修订已过期，请在酒馆重新加载聊天后继续，拒绝用旧正文覆盖已保存操作');
    const key = this.storageKey;
    const ctx = this.ctx(), messages = staged ? staged.slice(1) as HostMessage[] : clone(ctx.chat), metadata = staged ? staged[0].chat_metadata : clone(ctx.chatMetadata);
    const siblingV3Keys = Object.keys(metadata).filter(k => k !== key && [3, 4].includes(metadata[k]?.storage?.version));
    if (siblingV3Keys.length) {
      for (const message of messages) {
        if (message.is_user || message.is_system || !message.extra) continue;
        for (const otherKey of siblingV3Keys) {
          const other = message.extra[otherKey];
          if (other && other.ref === undefined && other.headId === undefined) delete message.extra[otherKey];
        }
      }
    }
    expandPointers(messages, key, metadata[key]?.storage, metadata[key]?.version === '0.5-slots');
    const { commits: _commits, heads: _heads, ...header } = archive;
    metadata[key] = { ...header, geneses: storeGeneses(archive) };
    // 1.19 recreates an untainted one-message chat while editing/exporting a card.
    // A fixed SOLVE Genesis is already persisted history, even before the first user message.
    metadata.tainted = true;
    for (const message of messages) {
      if (message.is_user || message.is_system) continue;
      const fallbackMessageId = message.extra?.[key]?.messageId ?? message.swipe_info?.find(info => info?.extra?.[key]?.messageId)?.extra?.[key]?.messageId;
      if (!fallbackMessageId) continue;
      const currentIndex = message.swipe_id ?? 0;
      const current = (message.extra?.[key] ?? {}) as SwipeArchive;
      const activeMessageId = current.messageId ?? fallbackMessageId;
      if (activeMessageId === binding.messageId && this.blockTags !== false) {
        message.mes = text;
        message.swipes ??= [message.mes];
        message.swipes[currentIndex] = text;
      }
      const saveSwipe = (extra: Record<string, any>, msgId: string, swipeId: string | undefined, nativeIndex: number): void => {
        if (!swipeId) return;
        const headId = archive.heads[headKey({ messageId: msgId, swipeId })];
        extra[key] = { messageId: msgId, swipeId, nativeIndex, ...(headId ? { headId } : {}) } satisfies SwipeArchive;
      };
      message.extra ??= {};
      saveSwipe(message.extra, activeMessageId, current.swipeId, currentIndex);
      message.swipe_info ??= [];
      message.swipe_info[currentIndex] ??= {};
      // Copy only this namespace into swipe_info[currentIndex].extra so sibling namespaces and foreign fields stay intact.
      message.swipe_info[currentIndex]!.extra = { ...message.swipe_info[currentIndex]!.extra };
      if (message.extra[key] !== undefined) message.swipe_info[currentIndex]!.extra![key] = clone(message.extra[key]);
      const seenSwipes = new Set<string>();
      if (current.swipeId) seenSwipes.add(current.swipeId);
      for (let i = 0; i < message.swipe_info.length; i++) if (i !== currentIndex) {
        const info = message.swipe_info[i]!;
        const other = info?.extra?.[key];
        if (other) {
          if (!other.swipeId || seenSwipes.has(other.swipeId)) {
            delete info.extra![key];
            continue;
          }
          seenSwipes.add(other.swipeId);
          saveSwipe(info.extra!, other.messageId ?? fallbackMessageId, other.swipeId, i);
        }
      }
    }
    // The floor writer assigns all revisions and carries orphan ancestors once.
    metadata[key].storage = writeMessageVariableViews(messages, archive, key, this.storageVersion);
    metadata.variables = { ...metadata.variables, [key]: activeVariableView(archive.commits[activeHead]!, state) };
    const anchor = messages.findIndex(m => m.extra?.[key]?.headId === activeHead);
    metadata[key].version = '0.5-slots';
    if (anchor >= 0) {
      const row = messages[anchor]!;
      metadata[key].slots = [anchor, row.swipes?.length ?? 1, row.variables[row.swipe_id ?? 0][key].commit.checks[3]];
    }
    stripBindings(messages, key);
    // Reject a draft that cannot carry every referenced commit into the actual file.
    const packed = archiveFromChat(metadata, messages, key);
    if (!packed || canonical(packed) !== canonical(archive)) fail('ARCHIVE_OWNERSHIP', '部分历史找不到可归档的消息/Swipe，拒绝保存');
    return [{ chat_metadata: metadata, user_name: 'unused', character_name: 'unused' }, ...messages];
  }
  private joint?: { actionId: string; stage: (draft: SaveDraft) => Promise<void> };

  /** All participants run their ordinary validation, then share one host write and readback. */
  static async submitTogether(entries: { adapter: SillyTavern119Adapter; actionId: string; run: () => Promise<Commit> }[]): Promise<Commit[]> {
    const first = entries[0]!.adapter;
    if (entries.some(e => e.adapter.joint) || new Set(entries.map(e => e.adapter.storageKey)).size !== entries.length) {
      fail('JOINT_BUSY', '联合写入目标重复或正忙');
    }
    const drafts = new Map<SillyTavern119Adapter, SaveDraft>();
    let release!: () => void, abort!: (error: unknown) => void;
    const gate = new Promise<void>((resolve, reject) => { release = resolve; abort = reject; });
    void gate.catch(() => undefined);
    const tasks = entries.map(async ({ adapter, actionId, run }) => {
      adapter.joint = { actionId, stage: draft => {
        drafts.set(adapter, draft);
        if (drafts.size === entries.length) {
          void first.lock(kernelWriteLockKey(draft.binding.chatId), () => first.writeTogether(drafts)).then(release, abort);
        }
        return gate;
      } };
      try {
        const result = await run();
        if (!drafts.has(adapter)) fail('ACTION_ID_CONFLICT', '联合操作编号已在部分历史中使用');
        return result;
      } catch (error) { abort(error); throw error; }
      finally { adapter.joint = undefined; }
    });
    const results = await Promise.allSettled(tasks);
    const failure = results.find(r => r.status === 'rejected');
    if (failure) throw failure.reason;
    return results.map(r => (r as PromiseFulfilledResult<Commit>).value);
  }

  private async writeTogether(drafts: Map<SillyTavern119Adapter, SaveDraft>): Promise<void> {
    const ctx = this.ctx(), remote = await this.readFile();
    if (!remote) fail('REMOTE_HEAD_CHANGED', '联合保存前找不到原聊天');
    const checks = new Map<SillyTavern119Adapter, string>();
    const ensureCurrent = () => {
      for (const [adapter, draft] of drafts) {
        adapter.assertCurrent(draft.binding);
        if (adapter.ctx().chat !== ctx.chat) fail('STALE_BINDING', '联合操作必须属于同一聊天');
      }
    };
    ensureCurrent();
    let chat: ChatFile | undefined;
    const original = JSON.stringify([ctx.chatMetadata, ctx.chat]);
    for (const [adapter, draft] of drafts) {
      const key = adapter.storageKey;
      const base = archiveFromChat(remote[0].chat_metadata, remote.slice(1) as HostMessage[], key);
      if (!base || await hash(base) !== adapter.baseline || base.heads[headKey(draft.binding)] !== draft.expectedHead) {
        fail('REMOTE_HEAD_CHANGED', `${key} 已在别处更新，请刷新后重试`);
      }
      const source = ctx.chat.find(m => m.extra?.[key]?.messageId === draft.binding.messageId);
      if (!source || await hash(source.mes) !== draft.sourceTextDigest || await hash(draft.text) !== draft.commit.textDigest) {
        fail('SOURCE_TEXT_CHANGED', '联合操作的原正文已变化');
      }
      await assertDefinitionSnapshotUnchanged(base, draft.archive);
      const state = await VerifiedHistory.recover(adapter.history, draft.archive, draft.commit.id);
      chat = adapter.pack(draft.archive, draft.binding, draft.text, state, draft.commit.id, chat);
      checks.set(adapter, await hash(draft.archive));
    }
    ensureCurrent();
    if (!chat || original !== JSON.stringify([ctx.chatMetadata, ctx.chat])) fail('SOURCE_TEXT_CHANGED', '准备联合保存期间聊天已变化');
    const result = await this.post('/api/chats/save', { ...this.address(), chat, force: false });
    if (result?.ok !== true) fail('HOST_SAVE_FAILED', '酒馆没有确认联合保存');
    const saved = await this.readFile({ expected: chat });
    if (!saved) fail('SAVE_VERIFY_FAILED', '联合保存无法回读');
    for (const [adapter, draft] of drafts) {
      const key = adapter.storageKey, messages = saved.slice(1) as HostMessage[];
      const confirmed = archiveFromChat(saved[0].chat_metadata, messages, key);
      const savedId = storeToken(draft.commit.id);
      if (!confirmed || await hash(confirmed) !== checks.get(adapter)
          || messages.find(m => m.variables?.[m.swipe_id ?? 0]?.[key]?.commit?.id === savedId)?.mes !== draft.text
          || canonical(variableViews(saved[0].chat_metadata, messages, key)) !== canonical(variableViews(chat[0].chat_metadata, chat.slice(1) as HostMessage[], key))) {
        fail('SAVE_VERIFY_FAILED', `${key} 联合保存回读不一致`);
      }
    }
    ensureCurrent();
    if (original !== JSON.stringify([ctx.chatMetadata, ctx.chat])) fail('SOURCE_TEXT_CHANGED', '联合保存已写入，但页面已改变，请重新加载聊天');
    for (const [adapter, draft] of drafts) adapter.applyConfirmed(chat, draft, checks.get(adapter)!);
  }
  async save(input: SaveDraft): Promise<void> {
    this.verifiedHead = undefined;
    const draft = clone(input);
    const key = this.storageKey;
    const record = draft.archive.commits[draft.commit.id];
    if (!record || canonical(record) !== canonical(draft.commit)) fail('PENDING_INVALID', '候选提交与归档记录不一致');
    if (this.joint && draft.commit.actions.at(-1)?.actionId === this.joint.actionId) return this.joint.stage(draft);
    // The target may stay selected while an earlier swipe changes during
    // the write lock or disk read. Do not apply that result to another chain.
    const selection = this.ctx().chat.map(m => ({
      swipe: m.swipe_id ?? 0, head: m.extra?.[key]?.headId, text: m.mes,
    }));
    await measure(this.performance, 'adapter.save', () => this.lock(kernelWriteLockKey(draft.binding.chatId), async () => {
      this.assertCurrent(draft.binding);
      const sourceMessage = this.currentMessage(draft.binding);
      const initialText = sourceMessage?.mes;
      if (this.blockTags !== false && draft.sourceTextDigest && (!sourceMessage || await hash(sourceMessage.mes) !== draft.sourceTextDigest)) fail('SOURCE_TEXT_CHANGED', '操作执行后原正文已变化，拒绝覆盖');
      const expectedMes = this.blockTags !== false ? draft.text : (sourceMessage?.mes ?? draft.text);
      // A retry must check every input, including edits to an earlier reply in the batch.
      const inputs = new Map<string, { text: string; swipeId: string; index: number }>();
      if (draft.replayIds) {
        const chat = this.ctx().chat;
        const indices = new Map(chat.map((m, i) => [m.extra?.[key]?.messageId, i]));
        let previous = -1;
        for (const id of draft.replayIds) {
          const revision = draft.archive.commits[id]!;
          const { messageId, swipeId } = revision.binding;
          const index = indices.get(messageId) ?? -1;
          if (index <= previous) fail('STALE_BINDING', '重放目标已删除或顺序已改变');
          const text = chat[index]!.mes;
          if (await hash(text) !== revision.textDigest) fail('SOURCE_TEXT_CHANGED', '重放草稿中的原正文已改变');
          inputs.set(messageId, { text, swipeId, index }); previous = index;
        }
      }
      const checkLive = () => {
        this.assertCurrent(draft.binding);
        const chat = this.ctx().chat;
        if (draft.sourceTextDigest && this.blockTags !== false && this.currentMessage(draft.binding).mes !== initialText) {
          fail('SOURCE_TEXT_CHANGED', '保存期间原正文已改变');
        }
        for (const [messageId, { index, text, swipeId }] of inputs) {
          const m = chat[index], saved = m?.extra?.[key];
          if (!m || saved?.messageId !== messageId || saved.swipeId !== swipeId || saved.nativeIndex !== (m.swipe_id ?? 0) || m.mes !== text) {
            fail('SOURCE_TEXT_CHANGED', '重放期间原正文或回复版本已改变');
          }
        }
        if (chat.length !== selection.length || selection.some((s, i) => {
          const m = chat[i]!;
          return (m.swipe_id ?? 0) !== s.swipe || m.extra?.[key]?.headId !== s.head || m.mes !== s.text;
        })) fail('STALE_BINDING', '保存期间聊天内容或候选回复已变化，请核对后重试');
      };
      const draftHash = await hash(draft.archive);
      const known = this.confirmed;
      // Retries and view-only writes need the actual slots, even on a tag hit.
      const probe: ChatProbe = {};
      if (known && known.hash === this.baseline && known.hash !== draftHash &&
          known.authoring === canonical(draft.archive.authoring ?? null)) probe.previous = known.tag;
      const remote = await this.readFile(probe);
      const remoteArchive = remote ? archiveFromChat(remote[0].chat_metadata ?? {}, remote.slice(1) as HostMessage[], key) : undefined;
      const remoteHash = probe.matched ? known!.hash : remoteArchive ? await hash(remoteArchive) : null;
      const alreadySaved = remoteHash === draftHash;
      await assertDefinitionSnapshotUnchanged(remoteArchive, draft.archive);
      if (this.baseline === undefined) this.baseline = remoteHash;
      if (remoteHash !== this.baseline && !alreadySaved) {
        // The disk moved since our last known state. Writing is still safe when every record on disk is also in this
        // draft, unchanged (e.g. our own earlier attempt whose verification failed, or a native save of the same history):
        // nothing on disk is lost. Records the draft does not have mean someone else wrote: refuse and say what differs.
        const conflict = covers(draft.archive, remoteArchive, this.written, new Set([headKey(draft.binding)]));
        if (conflict) fail('REMOTE_HEAD_CHANGED', `磁盘上的 ${key} 历史已被别处更新（${conflict}），为了不覆盖它们，这次没有保存。可能是另一个标签页或设备开着同一个聊天；关掉其他的，刷新页面后重试`);
        const missing = Object.keys(draft.archive.commits).filter(cid => !remoteArchive?.commits[cid]).length;
        this.onNotice?.('REMOTE_REBASED', `磁盘上的 ${key} 历史和上次记下的不同，但其中每条记录这次都有、内容一致（磁盘上少 ${missing} 条），照常保存`);
      }
      const state = await measure(this.performance, 'adapter.restore', () => VerifiedHistory.recover(this.history, draft.archive, draft.commit.id));
      if (this.blockTags !== false && await hash(draft.text) !== draft.commit.textDigest && !operationsMatchCommit(draft.text, draft.commit, this.blockTags)) fail('SAVE_TEXT_MISMATCH', '候选正文与提交摘要不对应，拒绝保存');
      const chat = measureSync(this.performance, 'adapter.pack', () => this.pack(draft.archive, draft.binding, draft.text, state, draft.commit.id));
      const views = () => variableViews(chat[0].chat_metadata, chat.slice(1) as HostMessage[], key);
      const viewsMatch = alreadySaved && remote && remote[0].chat_metadata?.[key]?.version === chat[0].chat_metadata[key].version
        && canonical(variableViews(remote[0].chat_metadata ?? {}, remote.slice(1) as HostMessage[], key)) === canonical(views())
        && canonical(remote[0].chat_metadata?.[key]?.slots ?? null) === canonical(chat[0].chat_metadata[key].slots ?? null)
        && canonical(remote[0].chat_metadata?.[key]?.storage ?? null) === canonical(chat[0].chat_metadata[key].storage)
        && remote[0].chat_metadata?.tainted === true;
      checkLive();
      if (!alreadySaved || !viewsMatch) {
        for (const cid of Object.keys(draft.archive.commits)) this.written.add(cid);
        const result = await measure(this.performance, 'adapter.write', () => this.post('/api/chats/save', { ...this.address(), chat, force: false }));
        if (result?.ok !== true) fail('HOST_SAVE_FAILED', '酒馆没有确认保存');
      }
      // No write: the pre-read is already the confirmed copy.
      let readback: ChatFile | undefined = viewsMatch ? remote : undefined;
      const verification: ChatProbe = { expected: chat };
      if (!viewsMatch) try { readback = await measure(this.performance, 'adapter.readback', () => this.readFile(verification)); }
      catch (err) {
        // Post-write transient readback failure should not block a confirmed { ok: true } save.
        this.onNotice?.('SAVE_READBACK_SKIPPED', `保存已确认，但回读校验遇到临时网络错误：${err instanceof Error ? err.message : String(err)}`);
      }
      if (readback) {
        const rows = readback.slice(1) as HostMessage[];
        if (!viewsMatch && !verification.matched) {
          const confirmed = archiveFromChat(readback[0].chat_metadata ?? {}, rows, key);
          if (!confirmed || await hash(confirmed) !== draftHash) fail('SAVE_VERIFY_FAILED', '保存后回读的历史与候选不一致');
        }
        if (readback[0].chat_metadata?.tainted !== true) fail('SAVE_VERIFY_FAILED', '保存后的固定开场保护标记缺失');
        // Check raw slots before any in-memory repair. A storage round-trip
        // must not hide a write that only looks correct after realignment.
        const savedId = storeToken(draft.commit.id);
        const savedMessage = rows.find(m => m.variables?.[m.swipe_id ?? 0]?.[key]?.commit?.id === savedId);
        for (const { index, text } of inputs.values()) if ((readback[index + 1] as HostMessage)?.mes !== text) fail('SAVE_TEXT_MISMATCH', '重放后的正文回读不一致');
        if (!savedMessage || savedMessage.mes !== expectedMes) fail('SAVE_TEXT_MISMATCH', '保存后的正文与操作结果不对应');
        if (!verification.matched && canonical(variableViews(readback[0].chat_metadata ?? {}, readback.slice(1) as HostMessage[], key)) !== canonical(views())) fail('VARIABLES_VERIFY_FAILED', '保存后楼层变量或聊天快照未完整回读');
      }
      checkLive();
      this.applyConfirmed(chat, draft, draftHash);
      if (readback) this.verifiedHead = draft.commit.id;
      this.confirmed = verification.matched
        ? { tag: verification.matched, hash: draftHash, authoring: canonical(draft.archive.authoring ?? null) } : undefined;
    }));
  }
  private applyConfirmed(chat: ChatFile, draft: SaveDraft, draftHash: string): void {
    const key = this.storageKey;
    this.baseline = draftHash;
    this.deletionSeen = false;
    const ctx = this.ctx();
    expandPointers(chat.slice(1) as HostMessage[], key, undefined, true);
    const liveByMessage = new Map<string, HostMessage>();
    for (const message of ctx.chat) {
      const msgId = message.extra?.[key]?.messageId ?? message.swipe_info?.find(s => s?.extra?.[key]?.messageId)?.extra?.[key]?.messageId;
      if (msgId && !liveByMessage.has(msgId)) liveByMessage.set(msgId, message);
    }
    // Apply only this namespace and (when blockTags is enabled) target text fields, preserving unrelated live host changes.
    for (const saved of chat.slice(1) as HostMessage[]) {
      const msgId = saved.extra?.[key]?.messageId ?? saved.swipe_info?.find(s => s?.extra?.[key]?.messageId)?.extra?.[key]?.messageId;
      if (saved.is_user || saved.is_system || !msgId) continue;
      const live = liveByMessage.get(msgId);
      if (!live) continue;
      live.extra ??= {};
      delete live.extra[key];
      if (saved.extra?.[key]) live.extra[key] = clone(saved.extra[key]);
      applyMessageVariableViews(live, saved, key);
      if (this.blockTags !== false && msgId === draft.binding.messageId) { live.mes = saved.mes; live.swipes = clone(saved.swipes); }
      if (Array.isArray(saved.swipe_info)) {
        live.swipe_info ??= [];
        for (let i = 0; i < saved.swipe_info.length; i++) {
          const sInfo = saved.swipe_info[i];
          if (!sInfo) continue;
          live.swipe_info[i] ??= {};
          if (sInfo.extra?.[key]) {
            live.swipe_info[i]!.extra ??= {};
            live.swipe_info[i]!.extra![key] = clone(sInfo.extra[key]);
          } else if (live.swipe_info[i]?.extra?.[key]) delete live.swipe_info[i]!.extra![key];
        }
      }
    }
    expandPointers(ctx.chat, key, chat[0].chat_metadata[key]?.storage, true);
    const metadata = { ...ctx.chatMetadata, tainted: true, [key]: clone(chat[0].chat_metadata[key]),
      variables: { ...ctx.chatMetadata.variables, [key]: clone(chat[0].chat_metadata.variables[key]) } };
    if (ctx.updateChatMetadata) ctx.updateChatMetadata(metadata, true); else Object.assign(ctx.chatMetadata, metadata);
    // A disk-only refresh may fail to align old live text; advance native writes only after applying a confirmed view.
    this.nativeBaseline = draftHash;
  }
  /** Backfill old chats and persist a selected Swipe snapshot without executing or creating actions. */
  async syncVariables(archive: Archive, headId: string): Promise<void> {
    const key = this.storageKey;
    const commit = archive.commits[headId];
    if (!commit) fail('BROKEN_HISTORY', '当前快照缺少对应提交');
    const index = this.ctx().chat.findIndex(message => !message.is_user && !message.is_system
      && message.extra?.[key]?.messageId === commit.binding.messageId && message.extra?.[key]?.swipeId === commit.binding.swipeId);
    if (index < 0) fail('STALE_BINDING', '当前快照的消息或回复版本已切换');
    const text = this.ctx().chat[index]!.mes, binding = this.binding(index);
    await this.save({ archive, commit, binding, text, expectedHead: headId, sourceTextDigest: await hash(text) });
  }
}

const localLocks = new Map<string, Promise<unknown>>();
export function browserWriteLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  if (globalThis.navigator?.locks) return navigator.locks.request(name, fn) as Promise<T>;
  const prev = localLocks.get(name) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  const cleanup = next.catch(() => undefined).finally(() => { if (localLocks.get(name) === cleanup) localLocks.delete(name); });
  localLocks.set(name, cleanup);
  return next;
}
