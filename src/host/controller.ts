import { SelectionCursor } from './selection-cursor.js';
import type { HistoryQueryOptions } from '../history-index.js';
import { prepareEdits } from './prepare-edits.js';
import { compile } from '../schema.js';
import { SolveCore } from '../engine.js';
import { createArchive, headKey, restore, replay, type ReplayOptions } from '../history.js';
import { SolveRuntime } from '../runtime.js';
import { PerformanceTrace, measure } from '../performance.js';
import { VerifiedHistory } from '../verified-history.js';
import { IndexedDbCache } from '../cache.js';
import { assertJson, canonical, clone, fail, hash, id, SolveError } from '../json.js';
import { DEFAULT_BLOCK_TAGS, readMessageBlocks, type ModelBlocks, hideBlocks, operationsMatchCommit, parseOperations, promptText, stripBlocks, type NamespaceBlockTags } from '../parser.js';
import { guide, registerMacros, sop, toJson, toToon } from '../projection.js';
import { archiveFromChat, browserWriteLock, preserveOrphanAncestors, SillyTavern119Adapter } from './sillytavern.js';
import { DiagnosticJournal, describeError, inspectCapabilities } from '../diagnostics.js';
import { EntityGraph } from '../entities.js';
import { at } from '../json.js';
import { project } from '../projection.js';
import { schemaText } from '../schema-text.js';
import type { ProjectionOptions } from '../projection.js';
import jsonpatch from 'fast-json-patch';
import { isModuleEnabled } from '../schema.js';
import { activeVariableView, writeMessageVariableViews } from './variables.js';
import { readToken, storeToken } from './storage-tokens.js';
import { expandPointers, reconcileSwipeDeletion } from './storage-pointers.js';
import { verifyDefinitionSnapshot } from '../definition-snapshot.js';
import { adoptArchive, checkAdopted, compatibleAdoption, mergeDataWithDefaults, verifyAdoption, type AdoptionMismatch } from '../adopt.js';
import type { HostContext } from './sillytavern.js';
import type { Action, Batch, Binding, Commit, Definition, Json, SettingsPatch } from '../types.js';
import { computeAll, listLimit, nextRound } from '../features.js';
import { operatorRequest as prefsRequest, readOperatorPrefs, UPDATE_PREFS, type OperatorPrefs } from './operator.js';

/** Added to the operator prompt while the chat has no data yet (out-of-band). */
export const INIT_NOTE = '（执行变量初始化：现在还没有任何变量。按数据结构，根据设定和目前的剧情，一次建好开局需要的实体并填好字段。）';
export interface AttachOptions {
  mode?: 'in-band' | 'out-of-band';
  operatorFormat?: 'json' | 'toon';
  operatorProfileId?: string;
  operatorRequest?: (prompt: string, signal: AbortSignal) => Promise<string>;
  operatorTimeoutMs?: number;
  allowRequestsDuringOperatorBusy?: boolean;
  /** The chat was started under another version of this definition: take it over if every commit replays identically (src/adopt.ts). */
  adopt?: boolean;
  cache?: IndexedDbCache | false;
  onError?: (error: unknown) => void;
  namespace?: string;
  storageKey?: string;
  /** Format 4 needs a compatible reader on every device. */
  storageVersion?: 3 | 4;
  macroPrefix?: string | false;
  blockTags?: NamespaceBlockTags | false;
  waitBeforeRequest?: boolean;
  toastWarnings?: boolean;
  coordinateSwipe?: boolean;
  coordinateSwipeDeletion?: boolean;
}
/** The operations in an operator model's answer: its operation block, or the bare JSON (code fences allowed). */
export function parseOperatorOutput(output: string, blockTags: NamespaceBlockTags = DEFAULT_BLOCK_TAGS, report?: (blocks: ModelBlocks) => void): Batch {
  const raw = readMessageBlocks(output, blockTags);
  if (raw.blocks) report?.(raw.blocks);
  return raw.model ?? parseOperations(output.trim().replace(/^```[a-z]*\s*/iu, '').replace(/\s*```\s*$/u, ''), true);
}
const HIDE_KEY = Symbol.for('solve.hide-operation-blocks');
type HideEntry = (() => boolean) | { alive: () => boolean; blockTags: NamespaceBlockTags };
/**
 * One display hook per page (the tavern's formatter has no way to remove a hook): it hides operation blocks while any
 * SOLVE part that asked for it is alive. The set of askers lives on the formatter, so a reloaded SOLVE reuses the hook.
 */
export function hideOperationBlocks(
  formatter: { addHook(fn: (text: string) => string, options?: { stage?: string; order?: number }): void },
  alive: () => boolean,
  blockTags: NamespaceBlockTags = DEFAULT_BLOCK_TAGS,
): () => void {
  const holder = formatter as unknown as Record<symbol, Set<HideEntry> | undefined>;
  let askers = holder[HIDE_KEY];
  if (!askers) {
    askers = holder[HIDE_KEY] = new Set();
    const set = askers;
    formatter.addHook((text: string) => {
      if (typeof text !== 'string') return text;
      const activeTags: NamespaceBlockTags[] = [];
      const seen = new Set<string>();
      for (const entry of set) {
        try {
          const on = typeof entry === 'function' ? entry() : entry.alive();
          if (!on) continue;
          const tags = typeof entry === 'function' ? DEFAULT_BLOCK_TAGS : entry.blockTags;
          const key = `${tags.model}|${tags.mutual ?? ''}`;
          if (!seen.has(key)) { seen.add(key); activeTags.push(tags); }
        } catch { /* a stale asker counts as gone */ }
      }
      let out = text;
      for (const tags of activeTags) out = hideBlocks(out, tags);
      return out;
    }, { stage: 'beforeRegex', order: 5 });
  }
  const entry: HideEntry = { alive, blockTags };
  askers.add(entry);
  return () => { askers!.delete(entry); };
}
/** Only a verified, visible change of route can be repaired automatically. */
class SelectionGap extends SolveError {
  constructor(readonly index: number) {
    super('HISTORY_BRANCH_CONFLICT', `第 ${index} 楼仍沿用之前的回复，请从这一楼重放`);
  }
}

export class SillyTavernController {
  readonly adapter: SillyTavern119Adapter;
  readonly namespace: string;
  readonly storageKey: string;
  readonly macroPrefix: string | false;
  readonly blockTags: NamespaceBlockTags | false;
  readonly waitBeforeRequest: boolean;
  readonly toastWarnings: boolean;
  runtime!: SolveRuntime;
  private disposers: (() => void)[] = [];
  private readyState = false;
  private operator?: AbortController;
  private processing: Promise<unknown> = Promise.resolve();
  private queued = 0;
  private swipeEpoch = 0;
  private aligning?: Promise<void>;
  private failedSelection?: string;
  private lastAlignedHead?: string;
  private chatId: string;
  private generated = false;
  private generationEpoch = 0;
  private generationRendered?: Promise<void>;
  private releaseGeneration?: () => void;
  private finalizingGeneration = false;
  private disposed = false;
  private reason = '正在初始化';
  private hostVersion?: string;
  private cache?: IndexedDbCache;
  private ownsCache = false;
  private cacheError?: string;
  private pendingImportError?: string;
  private nativeHistoryChanged = false;
  private savedRevision?: number;
  private delayedDeletion?: { start: number; swipe: number; generation: number; runtime: SolveRuntime };
  private listeners = new Set<() => void>();
  readonly journal = new DiagnosticJournal();
  readonly performance = new PerformanceTrace();
  private history = new VerifiedHistory({}, this.performance);
  getPerformance() { return this.performance.read(); }
  getVerificationStats() { return this.history.getStats(); }
  clearPerformance(): void { this.performance.clear(); }
  constructor(public readonly core: SolveCore, private context: () => HostContext, public readonly options: AttachOptions = {}, fetcher: typeof fetch = fetch) {
    this.chatId = context().chatId;
    this.namespace = options.namespace ?? 'solve';
    this.storageKey = options.storageKey ?? this.namespace;
    this.macroPrefix = options.macroPrefix === undefined ? (this.namespace === 'solve' ? 'solve' : false) : options.macroPrefix;
    this.blockTags = options.blockTags === undefined ? (this.namespace === 'solve' ? DEFAULT_BLOCK_TAGS : false) : options.blockTags;
    this.waitBeforeRequest = options.waitBeforeRequest ?? (this.namespace === 'solve');
    this.toastWarnings = options.toastWarnings ?? (this.namespace === 'solve');
    this.adapter = new SillyTavern119Adapter(context, fetcher, browserWriteLock, this.performance, this.history, { storageKey: this.storageKey, blockTags: this.blockTags, storageVersion: options.storageVersion });
    this.adapter.onNotice = (code, message) => this.record(code, message, 'warning');
    this.adapter.onDegraded = (_code, message) => { if (!this.disposed) this.markDirty(message); };
    this.adapter.onNativeConfirmed = verified => this.resumeDeletion(verified);
    if (options.cache) this.cache = options.cache;
    else if (options.cache !== false && typeof indexedDB !== 'undefined') { this.cache = new IndexedDbCache(indexedDB, 'solve-cache-v05', {}, this.namespace); this.ownsCache = true; }
  }
  get isDisposed(): boolean { return this.disposed; }
  get busy(): boolean { return this.finalizingGeneration || this.queued > 0 || Boolean(this.operator) || Boolean(this.runtime?.busy); }
  get boundChatId(): string { return this.chatId; }
  get ready(): boolean {
    if (!this.readyState || this.disposed) return false;
    // The host replaces chat data before its CHAT_CHANGED signal. Formatting
    // may probe the previous scoped controller during that interval.
    try { return this.context().chatId === this.chatId; } catch { return false; }
  }
  assertReady(): void { if (!this.ready) fail('STATE_NOT_READY', `当前聊天尚未绑定并恢复 ${this.namespace} 状态${this.reason ? `：${this.reason}` : ''}`); }
  private assertBound(): void { if (this.disposed || this.context().chatId !== this.chatId) fail('STALE_BINDING', '控制器已释放或聊天已经切换'); }
  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private notify(): void {
    this.updateVariableSnapshot();
    for (const listener of this.listeners) { try { listener(); } catch { /* A debug view cannot break a commit. */ } }
  }
  private snapshot?: { runtime: SolveRuntime; head: string; view: ReturnType<typeof activeVariableView> };
  private async hasCurrentProjection(meta = this.context().chatMetadata): Promise<boolean> {
    const view = meta.variables?.[this.storageKey];
    if (!this.ready || meta.tainted !== true || ![3, 4].includes(meta[this.storageKey]?.storage?.version) ||
        !view?.ready || view.headId !== this.runtime.headId || !view.data || !view.engineState ||
        view.stateHash !== this.runtime.getCommit()?.stateHash) return false;
    try { return await hash({ data: view.data, engineState: view.engineState }) === view.stateHash; }
    catch { return false; }
  }
  private updateVariableSnapshot(): void {
    if (!this.runtime) return;
    try {
      const ctx = this.context(); if (ctx.chatId !== this.chatId) return;
      const status = this.getStatus(), prev = this.snapshot;
      const unchanged = prev && prev.runtime === this.runtime && prev.head === this.runtime.headId &&
        ctx.chatMetadata.variables?.[this.storageKey] === prev.view;
      const commit = unchanged ? prev.view : this.runtime.getCommit();
      if (!commit) return;
      const ready = status.ready && !status.pendingCount && !this.disposed;
      const reason = status.pendingCount ? '有待保存操作，显示已确认的历史状态' : status.reason;
      if (unchanged && prev.view.ready === ready && (prev.view.reason ?? '') === reason) return;
      // getState already returns an isolated copy. Busy/log notifications must
      // not clone this entire tree a second time or expose the core's state.
      const { data, engineState } = unchanged ? prev.view : this.runtime.getState();
      const view = { headId: this.runtime.headId, stateHash: commit.stateHash, ready, ...(reason ? { reason } : {}), data, engineState };
      this.snapshot = { runtime: this.runtime, head: this.runtime.headId, view };
      ctx.chatMetadata.variables = { ...ctx.chatMetadata.variables, [this.storageKey]: view };
    } catch { /* Stale/disposed contexts must not touch the next chat. */ }
  }
  bumpSwipeEpoch(): number { this.selection = undefined; return ++this.swipeEpoch; }
  private async syncVariableViews(options: { fatalOnDrift?: boolean } = {}): Promise<void> {
    this.assertBound();
    this.updateVariableSnapshot();
    if (this.ready && !this.runtime.pendingCount && !this.pendingImportError && !this.nativeHistoryChanged) {
      try { await this.adapter.syncVariables(this.runtime.archive, this.runtime.headId); }
      // Writing back an already archived history adds nothing new: a failure (network…) leaves the disk behind, not the state wrong.
      // Stay usable; the next save writes the same views again.
      catch (error) {
        const code = describeError(error).code;
        if (options.fatalOnDrift !== false && ['REMOTE_HEAD_CHANGED', 'ARCHIVE_OWNERSHIP', 'STATE_NOT_ALIGNED', 'DEFINITION_SNAPSHOT_CHANGED', 'STORAGE_MISSING', 'STORAGE_HEAD_MISMATCH'].includes(code)) {
          this.readyState = false; this.reason = describeError(error).message;
          throw error;
        }
        this.record('VARIABLES_SYNC_FAILED', `写回变量快照失败：${describeError(error).message}`, 'warning');
      }
      this.assertBound(); this.updateVariableSnapshot();
    }
  }
  async guardNativeSave(body: unknown, send: () => Promise<Response>): Promise<Response> {
    try {
      this.assertBound();
      return await this.adapter.guardNativeSave(body, send, () => !this.disposed && this.context().chatId === this.chatId);
    } catch (error) {
      if (!this.disposed) { this.markDirty(describeError(error).message); this.report(error); }
      throw error;
    }
  }
  async validateNativeSave(body: any, remote: any): Promise<void> {
    if (this.disposed) return;
    try {
      if (this.context().chatId !== this.chatId) return;
      await this.adapter.prepareNativeSaveGuard(body, remote);
    } catch (error) {
      if (describeError(error).code === 'STALE_BINDING') return;
      if (!this.disposed) { this.markDirty(describeError(error).message); this.report(error); }
      throw error;
    }
  }
  async confirmNativeSave(saved: any): Promise<void> {
    if (this.disposed) return;
    await this.adapter.confirmNativeSaveGuard(saved);
  }
  handleMessageSwiped(index: number, token = this.bumpSwipeEpoch()): Promise<void> {
    if (!this.ready && !this.runtime) return Promise.resolve();
    const onError = (error: unknown) => this.report(error);
    return this.enqueue(async () => {
      if (this.disposed || token !== this.swipeEpoch) return;
      this.selection = undefined;
      this.operator?.abort(); this.adapter.invalidate();
      // Selecting can lose a race with the tavern's own save right after a swipe: try again quietly before reporting.
      let failure: unknown;
      let matchedHead: string | undefined;
      for (const wait of [0, 500, 1500]) {
        if (wait) { await new Promise(resolve => setTimeout(resolve, wait)); if (this.disposed || token !== this.swipeEpoch) return; this.adapter.invalidate(); }
        try {
          const binding = this.adapter.binding(index);
          const head = await this.adapter.selectedHead(binding, id => this.runtime.getCommit(id));
          matchedHead = head;
          await this.runtime.select(head ?? this.findParent(index));
          if (token !== this.swipeEpoch) return;
          if (failure) this.record('AUTO_RETRY_SWIPE', `切换回复后恢复变量第一次失败（${describeError(failure).message}），重试成功`);
          failure = undefined;
          this.record('SWIPE_SELECTED', `已恢复楼层 ${index} 当前回复的变量状态`);
          break;
        } catch (error) { failure = error; }
      }
      if (token !== this.swipeEpoch) return;
      if (failure) { this.readyState = false; throw failure; }
      // A completed plain reply has no head. It still replaces the other swipe's
      // effects. Never consume the placeholder used while generating a new swipe.
      let aligned = true;
      try {
        const selected = this.selectedHistory();
        if (selected !== this.runtime.headId && matchedHead && !this.runtime.pendingCount && !this.pendingImportError)
          await this.runtime.select(selected, () => token === this.swipeEpoch);
        aligned = selected === this.runtime.headId;
      } catch (error) {
        if (!(error instanceof SelectionGap)) { this.markDirty(describeError(error).message); return; }
        aligned = false;
      }
      if (token !== this.swipeEpoch) return;
      let healed = false;
      const row = this.context().chat[index];
      const complete = row && row.swipes?.[row.swipe_id ?? 0] === row.mes && !this.generated;
      if (!aligned && (matchedHead !== undefined || complete) && !this.runtime.pendingCount && !this.pendingImportError) {
        const nextFloor = this.context().chat.findIndex((m, i) => i > index && !m.is_user && !m.is_system && m.extra?.[this.storageKey]?.headId);
        if (nextFloor >= 0) {
          try {
            await this.autoHealFrom(matchedHead ? nextFloor : index);
            healed = true;
            aligned = true;
            this.record('AUTO_REPLAY', `切换楼层 ${index} 回复后已自动重演对齐后续楼层`);
          } catch (error) {
            if (token !== this.swipeEpoch) return;
            this.markDirty(`切换回复后自动对齐失败：${describeError(error).message}`);
            return;
          }
        }
      }
      if (aligned && !this.readyState && !this.runtime.pendingCount && !this.pendingImportError) {
        this.readyState = true;
        this.reason = '';
      }
      if (token !== this.swipeEpoch) return;
      if (matchedHead !== undefined && !healed) {
        // Writing the variable snapshot back is secondary: the state is already selected; never lock readyState on drift.
        try { await this.syncVariableViews({ fatalOnDrift: false }); }
        catch (error) { this.record('SWIPE_SYNC_FAILED', `切换回复后写回变量快照失败（${describeError(error).message}），变量照常可用，下次保存时一并写入`, 'warning'); }
      } else {
        this.updateVariableSnapshot();
      }
      // A swipe that carries operations but was never processed (its save failed earlier, SOLVE was off…): process it now.
      if (token === this.swipeEpoch) this.catchUp();
    }).catch(error => {
      if (token !== this.swipeEpoch) return;
      onError(error);
    });
  }
  handleAfterSwipeDeletion(): Promise<void> { this.selection = undefined; return this.runDeleted(); }
  handleSwipeDeletionError(error: unknown): void {
    if (!this.disposed) { this.markDirty(describeError(error).message); this.report(error); }
  }
  private record(code: string, message: string, level: 'info' | 'warning' | 'error' = 'info', durationMs?: number): void { this.journal.add(level, code, message, durationMs); this.notify(); }
  private report(error: unknown): void {
    const e = describeError(error); this.record(e.code, e.message, 'error');
    try { this.options.onError?.(error); } catch { /* observer only */ }
  }
  private restoreState: typeof restore = (archive, commitId) => {
    if (!this.cache) return VerifiedHistory.recover(this.history, archive, commitId);
    const view = this.context().chatMetadata.variables?.[this.storageKey];
    const candidate = view?.ready && view.headId === commitId && view.stateHash === archive.commits[commitId]?.stateHash
      ? { data: view.data, engineState: view.engineState } : undefined;
    return this.cache.restore(archive, commitId, this.history, candidate);
  };
  private createRuntime(archive: import('../types.js').Archive, head: string): SolveRuntime {
    const key = this.storageKey;
    return new SolveRuntime(this.core, archive, head, this.adapter, this.restoreState, {
      onError: error => { this.record('FACET_HOOK_FAILED', error instanceof Error ? error.message : String(error), 'warning'); },
      submit: (operations, parent, chain, actionId) => {
        this.assertBound(); this.adapter.assertCurrent(parent.binding);
        const index = this.context().chat.findIndex(message => message.extra?.[key]?.messageId === parent.binding.messageId);
        if (index < 0) fail('STALE_BINDING', 'Hook原消息已经不存在');
        return this.submit(operations, { actionId, index, expectedHead: parent.id, authorInputs: { solveFacetChain: chain } });
      },
    }, this.performance, this.history);
  }
  private async useCache(task: (cache: IndexedDbCache) => Promise<unknown>): Promise<void> {
    if (!this.cache) return;
    try { await task(this.cache); this.cacheError = undefined; }
    catch (error) { this.cacheError = describeError(error).message; this.record('CACHE_UNAVAILABLE', this.cacheError, 'warning'); }
    finally { if (this.disposed && this.ownsCache) this.cache.close(); }
  }
  async start(): Promise<this> {
    this.assertBound(); this.hostVersion = await this.adapter.verifyVersion(); this.assertBound();
    const ctx = this.context();
    const index = ctx.chat.findIndex(m => !m.is_user && !m.is_system);
    let archive = await this.adapter.loadForStart();
    this.assertBound();
    let head: string, branchStart: number | undefined;
    let waitingGreeting = false;
    if (index < 0 && !archive) {
      // Empty chat with no assistant greeting yet: initialize in memory and persist on the first assistant reply.
      const synthetic: import('../types.js').Binding = { chatId: ctx.chatId, messageId: 'pending-greeting', swipeId: '0' };
      const created = await createArchive(this.core, synthetic);
      archive = created.archive; head = created.headId;
      waitingGreeting = true;
    } else if (!archive) {
      const initialBinding = this.adapter.binding(index);
      const created = await createArchive(this.core, initialBinding);
      archive = created.archive; head = created.headId;
      const root = archive.commits[head]!; root.textDigest = await hash(ctx.chat[index]!.mes);
      await this.adapter.save({ archive, commit: root, binding: initialBinding, text: ctx.chat[index]!.mes, expectedHead: null });
    } else {
      if (archive.definitionHash !== this.core.definition.fingerprint) {
        if (!this.options.adopt) fail('DEFINITION_MISMATCH', '此聊天使用不同版本的作者定义');
        const targetIndex = index >= 0 ? index : ctx.chat.findIndex(m => !m.is_user && !m.is_system);
        const initialBinding = targetIndex >= 0 ? this.adapter.binding(targetIndex) : { chatId: ctx.chatId, messageId: 'pending-greeting', swipeId: '0' };
        archive = await this.adopt(archive, targetIndex, initialBinding);
      }
      if (archive.authoring) await verifyDefinitionSnapshot(archive.authoring, archive.definitionHash);
      try { head = this.findParent(ctx.chat.length, archive); }
      catch (error) {
        if (!['HISTORY_BRANCH_CONFLICT', 'GENESIS_SELECTION'].includes(describeError(error).code)) throw error;
        if (error instanceof SelectionGap) branchStart = error.index;
        head = ctx.chat.map(m => m.extra?.[this.storageKey]?.headId).filter((id: string) => archive!.commits[id]).at(-1)
          ?? Object.values(archive.commits).find(c => c.parentId === null)?.id;
        if (!head) throw error;
        this.reason = describeError(error).message;
      }
    }
    this.runtime = this.createRuntime(archive, head);
    await this.runtime.ready(); this.assertBound();
    if (this.reason === '正在初始化') this.reason = '';
    let firstChangedFloor: number | undefined;
    if (this.blockTags !== false) {
      for (let i = 0; i < ctx.chat.length; i++) {
        const message = ctx.chat[i]!;
        const commit = archive.commits[message.extra?.[this.storageKey]?.headId];
        if (commit && commit.textDigest !== await hash(message.mes) && !operationsMatchCommit(message.mes, commit, this.blockTags)) {
          firstChangedFloor = i;
          this.reason = '消息里的变量操作与归档不一致，正在尝试自动对齐';
          break;
        }
      }
    }
    this.readyState = !this.reason;
    if (this.cache) {
      let drafts: import('../types.js').SaveDraft[] | undefined;
      await this.useCache(async cache => { drafts = await cache.loadPending(archive!.sessionId); });
      if (drafts && !Array.isArray(drafts)) { this.pendingImportError = '本地草稿格式无效，检查备份后可用 discardPending() 放弃'; this.record('PENDING_INVALID', this.pendingImportError, 'warning'); }
      if (Array.isArray(drafts) && drafts.length) {
        // A lost response can leave a draft which is already part of the confirmed archive.
        const pending = drafts.filter((d: any) => {
          if (!d || typeof d !== 'object') return true;
          if (d.commit?.id && archive!.commits[d.commit.id]) return false;
          if (typeof d.binding?.chatId === 'string' && d.binding.chatId !== ctx.chatId) return false;
          return true;
        });
        if (pending.length) {
          try { this.runtime.importPending(pending); }
          catch (error) { this.pendingImportError = describeError(error).message; this.record('PENDING_CONFLICT', `本地草稿无法导入：${this.pendingImportError}`, 'warning'); }
        }
      }
    }
    if (ctx.macros?.registry && this.macroPrefix !== false) this.disposers.push(registerMacros(ctx.macros.registry, () => {
      this.assertReadable();
      return { definition: this.core.definition, state: this.runtime.getState(), feedback: this.runtime.getCommit()?.feedback ?? [] };
    }, () => this.mode() === 'out-of-band', { prefix: this.macroPrefix, blockTags: this.blockTags === false ? undefined : this.blockTags }));
    if (!waitingGreeting) {
      if (await this.hasCurrentProjection()) this.updateVariableSnapshot();
      else await this.syncVariableViews();
    }
    this.installEvents();
    // Auto-heal offline edits or branch mismatches if there are no pending drafts blocking replay.
    if (!this.readyState && !this.runtime.pendingCount && !this.pendingImportError && (firstChangedFloor !== undefined || branchStart !== undefined)) {
      const startAt = Math.min(firstChangedFloor ?? Infinity, branchStart ?? Infinity);
      if (startAt >= 0) {
        try {
          await this.autoHealFrom(startAt);
          this.record('AUTO_REPLAY', '打开聊天时已自动重演对齐变量历史');
        } catch (error) {
          this.reason = `历史需要重放但自动对齐未完成：${describeError(error).message}`;
        }
      }
    }
    for (const capability of inspectCapabilities(ctx, this.hostVersion).filter(c => !c.available)) this.record('CAPABILITY_MISSING', `${capability.label}：${capability.detail}`, 'warning');
    this.record(this.readyState ? 'READY' : 'HISTORY_DIRTY', this.readyState ? (waitingGreeting ? '新聊天已就绪，等待首条角色回复' : '当前聊天状态已恢复') : this.reason, this.readyState ? 'info' : 'warning');
    if (this.readyState) this.catchUp();
    return this;
  }
  /**
   * Take over a chat started under another version of the definition. Replays strictly first;
   * if rules/fields/greeting changed, falls back to smooth compatible migration preserving valid data.
   */
  private async adopt(archive: import('../types.js').Archive, greeting: number, binding: import('../types.js').Binding): Promise<import('../types.js').Archive> {
    const chat = this.context().chat, key = this.storageKey;
    const floor = new Map<string, number>();
    chat.forEach((m, i) => { const id = m.extra?.[key]?.messageId; if (id && !floor.has(id)) floor.set(id, i); });
    const def = this.core.definition;
    let strictOk = false, strictError: unknown, commits = 0, mismatchInfo: AdoptionMismatch | undefined;
    try {
      commits = (await verifyAdoption(
        this.core,
        archive,
        c => floor.has(c.binding.messageId) ? `第 ${floor.get(c.binding.messageId)} 楼` : '一条已不在聊天里的历史',
        info => { mismatchInfo = info; },
      )).commits;
      strictOk = true;
    } catch (error) {
      strictError = error;
      if (describeError(error).code !== 'DEFINITION_MISMATCH' || archive.authoring) throw error;
    }
    this.assertBound();
    if (strictOk) {
      const next = adoptArchive(archive, def.fingerprint);
      const head = next.heads[headKey(binding)];
      const commit = head ? next.commits[head] : undefined;
      if (commit && greeting >= 0) {
        const text = chat[greeting]!.mes;
        if (this.blockTags === false || await hash(text) === commit.textDigest || operationsMatchCommit(text, commit, this.blockTags)) {
          commit.textDigest = await hash(text);
          await checkAdopted(next, head!);
          await this.adapter.save({ archive: next, commit, binding, text, expectedHead: head! });
          this.assertBound();
          const loaded = await this.adapter.load();
          if (!loaded || loaded.definitionHash !== def.fingerprint) fail('SAVE_VERIFY_FAILED', '换用当前结构后回读的聊天不对');
          if (this.cache) await this.useCache(cache => cache.savePendingForChat(archive.sessionId, this.chatId, []));
          this.record('ADOPTED', `这个聊天由另一版结构开局，已换用 ${def.id}@${def.version} 继续：${commits} 条变量记录在当前结构下逐条重算，结果与存档一致`, 'info');
          if (this.toastWarnings) try { (globalThis as any).toastr?.info(`这个聊天是用旧版结构开的，已换用当前版本继续。${commits} 条变量记录逐条重算过，结果完全一致。`, 'SOLVE', { timeOut: 8000 }); } catch { /* no toasts */ }
          return loaded;
        }
      }
    }
    // Smooth upgrade fallback: preserve current state, fill new defaults, anchor on latest assistant floor.
    const latestIndex = chat.findLastIndex(m => !m.is_user && !m.is_system && m.extra?.[key]?.headId && archive.commits[m.extra[key].headId]);
    const anchorIndex = latestIndex >= 0 ? latestIndex : greeting;
    const anchorHead = latestIndex >= 0 ? chat[latestIndex]!.extra![key].headId as string
      : (archive.heads[headKey(binding)] ?? Object.values(archive.commits).find(c => c.parentId === null)?.id);
    if (anchorIndex < 0 || !anchorHead || !archive.commits[anchorHead]) throw (strictError ?? new Error('找不到可迁移的历史状态'));
    if (strictError && Object.keys(archive.commits).length > 1) {
      const oldState = await restore(archive, anchorHead);
      let fresh: import('../types.js').LogicalState;
      try { fresh = await this.core.initialize(); } catch { throw strictError; }
      const hasSchemaDiff = (state: import('../types.js').LogicalState): boolean =>
        canonical(mergeDataWithDefaults(def, [], state.data, fresh.data) as never) !== canonical(state.data as never)
        || canonical(Object.keys(def.modules ?? {}).sort()) !== canonical(Object.keys(state.engineState.activeModules ?? {}).sort());
      let schemaChanged = hasSchemaDiff(oldState);
      if (!schemaChanged && mismatchInfo) {
        const sampleState = mismatchInfo.stage === 'genesis'
          ? (mismatchInfo.genesisId ? archive.geneses[mismatchInfo.genesisId]?.state : undefined)
          : (mismatchInfo.commitId && mismatchInfo.commitId !== anchorHead ? await restore(archive, mismatchInfo.commitId) : undefined);
        if (sampleState) schemaChanged = hasSchemaDiff(sampleState);
      }
      if (!schemaChanged) throw strictError;
    }
    const anchorBinding = this.adapter.binding(anchorIndex);
    const anchorText = chat[anchorIndex]!.mes;
    const migrated = await compatibleAdoption(this.core, archive, anchorHead, anchorBinding, anchorText);
    // Clear obsolete floor pointers on earlier floors and inactive swipes of anchorIndex so pack() stores a clean baseline.
    const currentSwipe = chat[anchorIndex]!.swipe_id ?? 0;
    const undoDeletes: Array<() => void> = [];
    const delKey = (obj: Record<string, any> | undefined): void => {
      if (obj && Object.hasOwn(obj, key)) {
        const prev = obj[key];
        delete obj[key];
        undoDeletes.push(() => { obj[key] = prev; });
      }
    };
    for (let i = 0; i < chat.length; i++) {
      const msg = chat[i]!;
      if (i === anchorIndex) {
        if (Array.isArray(msg.swipe_info)) {
          for (let s = 0; s < msg.swipe_info.length; s++) if (s !== currentSwipe) delKey(msg.swipe_info[s]?.extra);
        }
        if (Array.isArray(msg.variables)) {
          for (let s = 0; s < msg.variables.length; s++) if (s !== currentSwipe && msg.variables[s] && typeof msg.variables[s] === 'object') delKey(msg.variables[s]);
        }
        continue;
      }
      delKey(msg.extra);
      for (const info of msg.swipe_info ?? []) delKey(info?.extra);
      for (const slot of msg.variables ?? []) if (slot && typeof slot === 'object') delKey(slot);
    }
    try {
      await this.adapter.save({ archive: migrated.archive, commit: migrated.commit, binding: anchorBinding, text: anchorText, expectedHead: null });
    } catch (error) {
      for (let i = undoDeletes.length - 1; i >= 0; i--) undoDeletes[i]!();
      throw error;
    }
    this.assertBound();
    const loaded = await this.adapter.load();
    if (!loaded || loaded.definitionHash !== def.fingerprint) fail('SAVE_VERIFY_FAILED', '平滑升级后回读的聊天不对');
    if (this.cache) await this.useCache(cache => cache.savePendingForChat(archive.sessionId, this.chatId, []));
    this.record('ADOPTED', `已将旧版结构平滑升级为 ${def.id}@${def.version}，原有数据已保留并补全默认值`, 'info');
    if (this.toastWarnings) try { (globalThis as any).toastr?.info(`数据结构已平滑升级到 ${def.id}@${def.version}，原有变量已保留并自动补齐新增字段。`, 'SOLVE', { timeOut: 8000 }); } catch { /* no toasts */ }
    return loaded;
  }
  private hasModelBlock(text: string): boolean {
    const tag = this.blockTags && this.blockTags.model;
    return !!tag && text.includes(`<${tag}>`) && text.includes(`</${tag}>`);
  }
  /** The latest reply carries a complete operation block that was never processed (e.g. SOLVE was off or failed then). */
  private unprocessedReply(): number | undefined {
    if (this.blockTags === false) return undefined;
    const modelRe = new RegExp(`<${this.blockTags.model}>[\\s\\S]*?</${this.blockTags.model}>`, 'u');
    const chat = this.context().chat;
    for (let i = chat.length - 1; i > 0; i--) {
      const m = chat[i]!;
      if (m.is_user || m.is_system) continue;
      return !m.extra?.[this.storageKey]?.headId && modelRe.test(m.mes ?? '') ? i : undefined;
    }
    return undefined;
  }
  /** On opening a chat: process a latest reply whose operations never were. */
  private catchUp(): void {
    const index = this.unprocessedReply();
    if (index === undefined) return;
    this.record('CATCH_UP', `楼层 ${index} 的回复带有变量操作但还没处理过，现在补上`);
    void this.processMessage(index).then(commit => {
      if (commit) this.record('CATCH_UP', `楼层 ${index} 的变量操作已补处理`);
    }, error => {
      // Overtaken by a generation or a chat switch: nothing went wrong, the next turn sees it again.
      if (['STALE_BINDING', 'STALE_ACTION', 'STATE_NOT_ALIGNED'].includes(describeError(error).code)) { this.record('CATCH_UP', `楼层 ${index} 的补处理被新的生成打断，稍后再补`); return; }
      void this.retrySilently(error).then(ok => { if (!ok) this.tellUnprocessed(index, describeError(error).message); });
    });
  }
  private tellUnprocessed(index: number, why: string): void {
    this.record('REPLY_UNPROCESSED', `楼层 ${index} 回复里的变量操作没有处理：${why}`, 'warning');
    if (!this.toastWarnings) return;
    const fix = this.runtime.pendingCount ? '可以点输入框上方的「重试保存」' : '可以点输入框上方的「重新处理变量」或「重建」';
    try { (globalThis as any).toastr?.warning(`SOLVE 没有处理第 ${index} 楼回复里的变量操作：${why}。${fix}。`, 'SOLVE', { timeOut: 15000 }); } catch { /* no toasts */ }
  }
  private selection?: SelectionCursor;
  private selectedHistory(): string {
    const chat = this.context().chat;
    const saved = this.selection?.current(this.runtime, chat);
    if (saved !== undefined) return saved;
    this.selection = undefined;
    const cursor = new SelectionCursor(this.runtime, chat, this.storageKey, !!this.blockTags);
    const head = this.findParent(chat.length, undefined, true, cursor);
    cursor.confirm(head);
    this.selection = cursor;
    return head;
  }
  private parentForNewReply(index: number): string {
    const chat = this.context().chat;
    if (index === chat.length - 1 && !chat[index]?.extra?.[this.storageKey]?.headId) return this.selectedHistory();
    return this.findParent(index);
  }
  private findParent(beforeIndex: number, archive?: import('../types.js').Archive, strict = false, cursor?: SelectionCursor): string {
    const link = (id: string) => {
      if (!archive) return this.runtime.historyLink(id);
      const c = archive.commits[id];
      return c && { parentId: c.parentId, messageId: c.binding.messageId, swipeId: c.binding.swipeId, empty: !c.actions.length };
    };
    const messages = this.context().chat, key = this.storageKey;
    let selected: string | undefined, unrecorded: number | undefined;
    for (let i = 0; i < beforeIndex; i++) {
      const message = messages[i];
      const pointer = message?.extra?.[key];
      // SillyTavern can clone the selected swipe without its non-enumerable binding fields.
      const slot = message?.swipe_id ?? 0;
      if (message && ((pointer?.ref !== undefined && (!pointer.headId || pointer.nativeIndex !== slot ||
          pointer.ref !== storeToken(pointer.headId))) ||
          (!pointer && (message.swipe_info?.[slot]?.extra?.[key]?.ref !== undefined ||
            [3, 4].includes(message.variables?.[slot]?.[key]?.version)))))
        expandPointers([message], key, this.context().chatMetadata[key]?.storage, this.context().chatMetadata[key]?.version === '0.5-slots');
      if (message) cursor?.observe(i, message);
      const head = message?.extra?.[key]?.headId;
      if (!head) {
        // A missed edit can add an operation without a pointer. Only fill
        // holes between recorded replies. The latest reply uses catchUp().
        if (selected && unrecorded === undefined && message && !message.is_user && !message.is_system &&
            this.hasModelBlock(message.mes) && (!message.swipes || (message.swipe_id ?? 0) < message.swipes.length))
          unrecorded = i;
        continue;
      }
      const current = link(head), ref = message!.extra![key];
      if (strict && (!current || ref.nativeIndex !== (message!.swipe_id ?? 0) ||
          ref.messageId !== current.messageId || ref.swipeId !== current.swipeId))
        fail('STORAGE_HEAD_MISMATCH', `第 ${i} 楼的回复与已加载的记录不匹配`);
      if (!current) continue;
      if (unrecorded !== undefined) throw new SelectionGap(unrecorded);
      if (selected !== head && current.parentId !== (selected ?? null)) {
        // Ancestor membership alone is insufficient: a plain swipe can hide
        // a previously selected, state-changing parent between two visible rows.
        let cursor = current.parentId;
        const seen = new Set<string>();
        while (cursor && cursor !== selected) {
          if (seen.has(cursor)) fail('HISTORY_CYCLE', '父链出现循环');
          seen.add(cursor);
          const skipped = link(cursor);
          if (!skipped) fail('BROKEN_HISTORY', `第 ${i} 楼缺少上游记录，已停止写入`);
          if (!selected && skipped.parentId === null && skipped.empty) { cursor = null; break; }
          if (skipped.messageId !== current.messageId || !skipped.empty) {
            const owner = messages.slice(0, i).some(m => m.extra?.[key]?.messageId === skipped.messageId ||
              m.swipe_info?.some(info => info?.extra?.[key]?.messageId === skipped.messageId));
            if (!owner && skipped.parentId !== null) fail('ARCHIVE_OWNERSHIP', `第 ${i} 楼的上游记录缺少所属回复，请先确认删楼已保存`);
            throw new SelectionGap(i);
          }
          cursor = skipped.parentId;
        }
        if (cursor !== (selected ?? null)) throw new SelectionGap(i);
      }
      selected = head;
    }
    if (selected) return selected;
    const roots = archive ? Object.values(archive.commits).filter(c => c.parentId === null).map(c => [c.id] as const)
      : [...this.runtime.historyLinks()].filter(([, parentId]) => parentId === null);
    if (roots.length !== 1) fail('GENESIS_SELECTION', '无法确定当前开场分支的初始状态');
    return roots[0]![0];
  }
  /** A missed host event can leave an otherwise valid selection behind. Only select a
   * verified local revision. Never save, discard pending work or replay operations here. */
  private alignSelection(head: string): Promise<void> | undefined {
    if (this.aligning) return this.aligning;
    if (head === this.runtime.headId) return;
    // A debugger can deliberately move the runtime for a preview while the host
    // remains unchanged. Only recover if the host moved away from our last match.
    if (this.lastAlignedHead !== this.runtime.headId) return;
    const runtime = this.runtime, swipe = this.swipeEpoch, generation = this.generationEpoch;
    const safe = () => this.ready && this.runtime === runtime && !this.generated && !this.finalizingGeneration &&
      !this.operator && !runtime.busy && !runtime.pendingCount && !runtime.pendingHookCount &&
      !this.pendingImportError && swipe === this.swipeEpoch && generation === this.generationEpoch;
    if (this.busy || !safe() || this.failedSelection === head) return;
    const matches = () => safe() && this.findParent(this.context().chat.length, undefined, true) === head;
    // Enqueue without notifying during a synchronous status read. The normal queue
    // completion notifies all subscribers, including non-interactive namespaces.
    this.aligning = this.enqueue(async () => {
      if (!matches() || runtime.headId === head) return;
      const commit = runtime.getCommit(head);
      const message = this.context().chat.findLast(m => m.extra?.[this.storageKey]?.headId === head);
      if (!commit || !message || runtime.headFor(commit.binding) !== head) {
        fail('STATE_NOT_ALIGNED', '当前回复缺少可验证的存档，请重新读取历史');
      }
      const pointer = message.extra![this.storageKey];
      if (pointer.messageId !== commit.binding.messageId || pointer.swipeId !== commit.binding.swipeId ||
          pointer.nativeIndex !== (message.swipe_id ?? 0)) {
        fail('STORAGE_HEAD_MISMATCH', '当前回复与存档绑定不一致');
      }
      if (this.blockTags !== false && commit.textDigest !== await hash(message.mes) &&
          !operationsMatchCommit(message.mes, commit, this.blockTags)) {
        fail('REPLAY_REQUIRED', '当前回复的变量操作已变化，请重放历史');
      }
      if (!matches()) return;
      await runtime.select(head, matches);
      if (runtime.headId === head && matches()) {
        this.failedSelection = undefined;
        this.journal.add('info', 'SELECTION_RESTORED', '已恢复当前选中的回复，无需重放');
      }
    }, false).catch(() => {
      if (safe()) this.failedSelection = head;
    }).finally(() => {
      this.aligning = undefined;
      if (this.ready && runtime === this.runtime && runtime.headId !== head && this.failedSelection !== head) this.notify();
    });
    return this.aligning;
  }
  private checkSelection(): Promise<void> | undefined {
    if (!this.ready || !this.runtime) return;
    if (this.aligning) return this.aligning;
    if (this.busy || this.generated) return;
    try { return this.alignSelection(this.selectedHistory()); }
    catch (error) {
      if (!(error instanceof SelectionGap) || this.runtime.pendingCount || this.pendingImportError ||
          this.runtime.pendingHookCount || this.nativeHistoryChanged) return;
      // Only an explicit request/generation may write. A status read stays read-only.
      return this.enqueue(() => this.repairSelection()).catch(failure => {
        if (!this.disposed) this.record('AUTO_REPLAY_FAILED', describeError(failure).message, 'warning');
      });
    }
  }
  private async repairSelection(): Promise<void> {
    try { this.selectedHistory(); }
    catch (error) {
      if (!(error instanceof SelectionGap) || this.generated || this.runtime.pendingCount || this.pendingImportError ||
          this.nativeHistoryChanged) throw error;
      const chat = this.context().chat;
      if (chat.some(m => m.swipes && (m.swipe_id ?? 0) >= m.swipes.length)) throw error;
      await this.autoHealFrom(error.index);
      this.assertReadable();
      this.record('AUTO_REPLAY', `已从第 ${error.index} 楼恢复当前候选的后续变量`);
    }
  }
  private listen(event: string, fn: (...args: any[]) => unknown, last = false): void {
    const ctx = this.context(), name = ctx.eventTypes?.[event];
    if (!name || !ctx.eventSource) return;
    if (last && ctx.eventSource.makeLast) ctx.eventSource.makeLast(name, fn);
    else ctx.eventSource.on(name, fn);
    this.disposers.push(() => ctx.eventSource!.removeListener(name, fn));
  }
  private installEvents(): void {
    const onError = (error: unknown) => this.report(error);
    this.listen('CHAT_CHANGED', () => {
      this.readyState = false; this.reason = '聊天已切换';
      this.releaseGeneration?.(); this.finalizingGeneration = false;
      this.operator?.abort(); this.adapter.invalidate(); this.runtime.invalidate();
      this.record('CHAT_CHANGED', this.reason);
    });
    this.listen('GENERATION_STARTED', async (type, _options, dryRun) => {
      if (dryRun || !this.ready || type === 'quiet' || type === 'impersonate') return;
      const epoch = this.generationEpoch;
      const alignment = this.checkSelection();
      if (alignment) await alignment;
      if (!this.ready || epoch !== this.generationEpoch) return;
      if (this.blockTags === false && this.mode() === 'in-band') return;
      this.releaseGeneration?.(); this.generationEpoch++; this.finalizingGeneration = false;
      const ctx = this.context();
      this.generationRendered = ctx.saveChat && ctx.eventTypes?.CHARACTER_MESSAGE_RENDERED ? new Promise(resolve => { this.releaseGeneration = resolve; }) : undefined;
      this.generated = true; this.adapter.invalidate(); this.record('GENERATION_STARTED', '宿主开始生成');
    });
    this.listen('CHARACTER_MESSAGE_RENDERED', () => { this.releaseGeneration?.(); });
    this.listen('GENERATION_STOPPED', () => { this.generated = false; this.generationEpoch++; this.finalizingGeneration = false; this.releaseGeneration?.(); this.operator?.abort(); this.adapter.invalidate(); this.record('GENERATION_STOPPED', '生成已停止，不执行未完成的回复'); });
    this.listen('GENERATION_ENDED', async () => {
      if (this.blockTags === false && this.mode() === 'in-band') return;
      if (!this.ready || !this.generated) return;
      this.generated = false; const epoch = this.generationEpoch; this.finalizingGeneration = true;
      try {
        // In 1.19 streaming, ENDED fires before render hooks and the final native save.
        // Wait for rendering (bounded to 5s so a skipped render never deadlocks busy), then join native save.
        if (this.generationRendered) {
          await Promise.race([this.generationRendered, new Promise<void>(resolve => setTimeout(resolve, 5000))]);
          await new Promise(resolve => setTimeout(resolve, 0));
          if (epoch !== this.generationEpoch || this.disposed) return;
          this.assertBound(); await this.context().saveChat?.();
        }
        if (epoch === this.generationEpoch && !this.disposed && this.runtime.pendingCount && this.mode() === 'in-band') {
          // A draft left from an earlier failed save would block this reply: rebuild, redo that reply, then go on.
          const messageId = this.runtime.exportPending()[0]?.binding.messageId;
          const redo = await this.enqueue(() => this.dropStalePending('新回复到达时还有上次没保存的草稿'));
          if (redo?.kind === 'model' && messageId) {
            const atIdx = this.context().chat.findIndex(m => m.extra?.[this.storageKey]?.messageId === messageId);
            if (atIdx >= 0 && atIdx < this.context().chat.length - 1) await this.redoReply(messageId);
          }
        }
        if (epoch === this.generationEpoch && !this.disposed) await this.processMessage();
        const left = this.disposed ? undefined : this.unprocessedReply();
        if (left !== undefined && left === this.context().chat.length - 1) this.tellUnprocessed(left, '原因未知，见调试日志');
      } catch (error) {
        if (!this.disposed) {
          // A save that failed once (often a race with the tavern's own save around swipes) usually goes through on retry.
          if (await this.retrySilently(error)) return;
          onError(error);
          const left = this.unprocessedReply();
          if (left !== undefined) this.tellUnprocessed(left, describeError(error).message);
        }
      }
      finally { if (epoch === this.generationEpoch) { this.finalizingGeneration = false; this.notify(); } }
    });
    if (!this.options.coordinateSwipe) {
      this.listen('MESSAGE_SWIPED', (index: number) => {
        const token = this.bumpSwipeEpoch();
        return this.handleMessageSwiped(index, token);
      });
    }
    // An edited reply: prose-only edits keep history intact; operation-block edits auto-replay inside the queue.
    this.listen('MESSAGE_EDITED', (index: number) => {
      this.selection = undefined;
      if (this.blockTags === false) return;
      const tags = this.blockTags;
      return this.enqueue(async () => {
        const message = this.context().chat[index], headId = message?.extra?.[this.storageKey]?.headId;
        if (!headId && (!message || message.is_user || message.is_system || !this.hasModelBlock(message.mes))) return;
        const commit = headId ? this.runtime.getCommit(headId) : undefined;
        if (commit) {
          try {
            if (commit.textDigest === await hash(message!.mes)) { this.record('MESSAGE_EDITED', `楼层 ${index} 正文没有变化，变量历史保持原样`); return; }
            if (operationsMatchCommit(message!.mes, commit, tags)) { this.record('MESSAGE_EDITED', `楼层 ${index} 仅调整了剧情正文，变量历史保持同步`); return; }
          } catch { /* compare failed: replay to be safe */ }
        }
        this.markDirty(`楼层 ${index} 变量操作已编辑，正在从这一楼自动重放`);
        try {
          await this.autoHealFrom(index);
          this.record('AUTO_REPLAY', `楼层 ${index} 已编辑，已自动从这一楼重放`);
        } catch (error) {
          this.reason = `楼层 ${index} 已编辑，自动重放没有完成：${describeError(error).message}。请修正操作后重新执行重放`;
          this.notify(); throw error;
        }
      }).catch(onError);
    });
    this.listen('MESSAGE_DELETED', () => { this.selection = undefined; return this.runDeleted(); });
    if (!this.options.coordinateSwipeDeletion) {
      this.listen('MESSAGE_SWIPE_DELETED', async event => {
        try {
          this.assertBound(); reconcileSwipeDeletion(this.context().chat, this.runtime.archive, event, this.storageKey);
          await this.runDeleted();
        } catch (error) { this.markDirty(describeError(error).message); onError(error); }
      }, true);
    }
    // Operation blocks never show in the chat (display only; the reply keeps them for replay and editing).
    const formatter = this.context().messageFormatter;
    if (formatter && this.blockTags !== false) this.disposers.push(hideOperationBlocks(formatter, () => !this.disposed, this.blockTags));
  }
  private async resetToEmptyArchive(): Promise<void> {
    const key = this.storageKey;
    const ctx = this.context();
    if (ctx.chatMetadata && Object.hasOwn(ctx.chatMetadata, key)) delete ctx.chatMetadata[key];
    if (ctx.chatMetadata?.variables && Object.hasOwn(ctx.chatMetadata.variables, key)) delete ctx.chatMetadata.variables[key];
    const synthetic: import('../types.js').Binding = { chatId: this.chatId, messageId: 'pending-greeting', swipeId: '0' };
    const created = await createArchive(this.core, synthetic);
    this.runtime.invalidate();
    this.runtime = this.createRuntime(created.archive, created.headId);
    await this.runtime.ready();
    this.assertBound();
    this.nativeHistoryChanged = false;
    this.adapter.resetBaseline(null);
    this.readyState = true;
    this.reason = '';
    this.record('HISTORY_RESET', '已清空失效归档，将在下次写入时重新初始化');
  }
  private resumeDeletion(verified?: import('../types.js').Archive): void {
    const pending = this.delayedDeletion;
    if (this.disposed || !this.runtime || this.context().chatId !== this.chatId) return;
    if (!pending) {
      // The delete notification itself can be lost. Only infer a deletion
      // when an ancestor missing on disk is still verified in this runtime
      // and the live selection independently reports a missing owner.
      if (!this.ready || this.busy || this.generated || this.runtime.pendingCount || this.pendingImportError ||
          !verified || verified.sessionId !== this.runtime.sessionId ||
          !Object.values(verified.commits).some(c => c.parentId && !verified.commits[c.parentId] && this.runtime.historyLink(c.parentId))) return;
      try { this.findParent(this.context().chat.length, undefined, true); }
      catch (error) {
        if (describeError(error).code === 'ARCHIVE_OWNERSHIP') void this.runDeleted(true);
      }
      return;
    }
    // The native save still owns the write lock. Queue the replay, but never
    // wait for a nested write inside the confirmation callback.
    void this.enqueue(async () => {
      if (pending !== this.delayedDeletion || !this.nativeHistoryChanged || this.runtime !== pending.runtime ||
          this.swipeEpoch !== pending.swipe || this.generationEpoch !== pending.generation ||
          this.runtime.pendingCount || this.pendingImportError) return;
      await this.autoHealFrom(pending.start);
      this.delayedDeletion = undefined;
      this.record('AUTO_REPLAY', '酒馆已确认删楼，已按剩余回复恢复变量');
    }).catch(error => {
      if (!this.disposed && pending === this.delayedDeletion) this.markDirty(describeError(error).message);
    });
  }
  private runDeleted(inferred = false): Promise<void> {
    const key = this.storageKey;
    const runtime = this.runtime, swipe = this.swipeEpoch, generation = this.generationEpoch;
    return this.enqueue(async () => {
      if (inferred && (runtime !== this.runtime || swipe !== this.swipeEpoch || generation !== this.generationEpoch ||
          this.runtime.pendingCount || this.pendingImportError)) return;
      this.delayedDeletion = undefined;
      this.operator?.abort(); this.adapter.invalidate(); this.nativeHistoryChanged = true;
      if (!inferred) this.adapter.markDeletion();
      const affected = new Set<string>();
      preserveOrphanAncestors(this.runtime.archive, this.context().chat, key, affected);
      if ((this.runtime.pendingCount || this.pendingImportError) && this.mode() === 'in-band') {
        // The draft was made before the deletion: rebuild instead of leaving the chat stuck.
        const messageId = this.runtime.exportPending()[0]?.binding.messageId;
        try {
          const redo = await this.dropStalePending('删除消息时还有没保存的草稿', 'delete');
          if (redo && messageId) {
            const atIdx = this.context().chat.findIndex(m => m.extra?.[key]?.messageId === messageId);
            if (atIdx >= 0) await this.processMessageInternal(atIdx);
          }
        } catch (error) { this.markDirty(describeError(error).message); throw error; }
      } else if (this.runtime.pendingCount || this.pendingImportError) {
        this.markDirty('删除后仍有待保存草稿，请先处理草稿，再重新检查历史'); return;
      }
      try {
        const ctx = this.context();
        const archive = ctx.chat.length ? this.adapter.loadMemory() : undefined;
        if (!archive || !Object.keys(archive.commits).length) {
          await this.resetToEmptyArchive();
          return;
        }
        if (affected.size) {
          const firstSurviving = ctx.chat.findIndex(m => !m.is_user && !m.is_system && affected.has(m.extra?.[key]?.headId));
          if (firstSurviving >= 0) {
            this.delayedDeletion = { start: firstSurviving, runtime: this.runtime, swipe: this.swipeEpoch, generation: this.generationEpoch };
            try {
              await this.autoHealFrom(firstSurviving);
            } catch (error) {
              if (this.nativeHistoryChanged && describeError(error).code === 'REMOTE_HEAD_CHANGED') {
                this.readyState = false;
                this.reason = '正在等待酒馆确认删楼，确认后自动重算。若其他页面改过此聊天，请先核对存档';
                this.record('WAITING_NATIVE_SAVE', this.reason, 'warning');
                return;
              }
              this.delayedDeletion = undefined;
              throw error;
            }
            this.delayedDeletion = undefined;
            this.record('AUTO_REPLAY', '删除中间楼层后已自动重演对齐剩余历史');
            return;
          }
        }
        const head = this.findParent(this.context().chat.length, archive);
        this.runtime.invalidate(); this.runtime = this.createRuntime(archive, head); await this.runtime.ready(); this.assertBound();
        this.readyState = true; this.reason = '';
        if (this.context().chatMetadata[key]) this.context().chatMetadata[key].storage = writeMessageVariableViews(this.context().chat, this.runtime.archive, key, this.adapter.storageVersion);
        this.record('HISTORY_TRIMMED', '已恢复删除后的剩余历史');
      } catch (error) { this.markDirty(describeError(error).message); throw error; }
    }).catch(error => this.report(error));
  }
  /**
   * Before a story request goes out (native: the manifest's generate interceptor; script carriers: the fetch guard).
   * SOLVE never stops the tavern's request. While it is still saving or updating, the request waits (up to 60 s);
   * when the chat needs attention (not ready, unsaved operation, history not aligned) the request goes out anyway,
   * this turn just is not tracked, and the player is told why.
   */
  async intercept(chat: { mes: string }[], _contextSize?: number, _abort?: (immediate: boolean) => void): Promise<void> {
    if (this.context().chatId !== this.chatId) return;
    await this.beforeRequest(false);
    // Player actions reach the model as one line of narration; operations never do.
    if (this.blockTags !== false) {
      const tags = this.blockTags;
      for (const message of chat) message.mes = promptText(message.mes, tags);
    }
  }
  /** Synchronous diagnostic check used by the kernel fetch guard when waitBeforeRequest is false. */
  reportRequestProblemSync(): void {
    const problem = this.requestProblem();
    if (problem) this.warnUntracked(problem);
  }
  /** fromFetch: the fetch guard also sees the operator model's own request, which must not wait for itself. */
  async beforeRequest(fromFetch = true): Promise<void> {
    const alignment = this.checkSelection();
    if (alignment && this.waitBeforeRequest) await alignment;
    if (this.waitBeforeRequest && this.busy && !(fromFetch && this.operator) && !this.options.allowRequestsDuringOperatorBusy) {
      this.record('REQUEST_WAITING', 'SOLVE 正在保存或更新变量，请求稍等后发送');
      if (!await this.whenIdle()) this.record('REQUEST_WAITING', '等待超过 60 秒，请求照常发送', 'warning');
    }
    this.reportRequestProblemSync();
  }
  /** Resolves true once nothing is running, false after maxMs. */
  async whenIdle(maxMs = 60_000): Promise<boolean> {
    const end = Date.now() + maxMs;
    while (this.busy && !this.disposed && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 100));
    return !this.busy;
  }
  /** Why a story request now would not be tracked (undefined: it will be). */
  requestProblem(): string | undefined {
    try {
      if (!this.ready) return this.reason || 'SOLVE 状态未就绪';
      if (this.pendingImportError) return this.pendingImportError;
      if (this.runtime.pendingCount) {
        const draft = this.runtime.exportPending()[0]!;
        if (this.mode() !== 'in-band' || draft.prepared || draft.commit.actions.at(-1)?.source !== 'model')
          return '有一次操作没有保存成功，请切回原回复重试';
      }
      if (this.findParent(this.context().chat.length, undefined, true) !== this.runtime.headId) return '选中历史尚未对齐，请重放后续楼层';
    } catch (error) { return describeError(error).message; }
    return undefined;
  }
  private lastWarning?: { text: string; at: number };
  private warnUntracked(problem: string): void {
    this.record('REQUEST_UNTRACKED', `请求照常发送，这一轮不更新变量：${problem}`, 'warning');
    if (!this.toastWarnings) return;
    const now = Date.now();
    if (this.lastWarning?.text === problem && now - this.lastWarning.at < 60_000) return;
    this.lastWarning = { text: problem, at: now };
    try { (globalThis as any).toastr?.warning(`这一轮照常发送，但 SOLVE 不会更新变量：${problem}。`, 'SOLVE', { timeOut: 12000 }); } catch { /* no toasts */ }
  }
  processMessage(index = this.context().chat.length - 1): Promise<Commit | undefined> {
    if (this.blockTags === false && this.mode() === 'in-band') return Promise.resolve(undefined);
    const candidate = this.context().chat[index];
    if (!candidate || candidate.is_user || candidate.is_system) return Promise.resolve(undefined);
    const binding = this.adapter.binding(index);
    const initialText = candidate.mes;
    return this.enqueue(() => this.processMessageInternal(index, binding, initialText));
  }
  private async ensureAnchoredArchive(binding: import('../types.js').Binding, expectedHead?: string): Promise<void> {
    if (expectedHead !== undefined) return;
    const syntheticHead = this.runtime.headFor({ messageId: 'pending-greeting', swipeId: '0' });
    if (!syntheticHead || this.runtime.commitCount !== 1) return;
    const created = await createArchive(this.core, binding);
    this.runtime.invalidate();
    this.runtime = this.createRuntime(created.archive, created.headId);
    await this.runtime.ready();
    this.assertBound();
  }
  private async processMessageInternal(index: number, binding = this.adapter.binding(index), initialText?: string): Promise<Commit | undefined> {
    this.assertReady(); if (this.pendingImportError) fail('PENDING_CONFLICT', this.pendingImportError); this.adapter.assertCurrent(binding);
    const message = this.context().chat[index];
    if (!message || message.is_user || message.is_system) return undefined;
    if (this.blockTags === false && this.mode() === 'in-band') return undefined;
    await this.ensureAnchoredArchive(binding);
    const tags = this.blockTags === false ? DEFAULT_BLOCK_TAGS : this.blockTags;
    let text = message.mes;
    // Another extension may rewrite the reply right after it arrives (formatting, tables…): process what is there now.
    if (initialText !== undefined && text !== initialText && this.blockTags !== false) { this.record('REPLY_CHANGED', `楼层 ${index} 的回复在处理前被改动，按最新正文处理`); }
    const raw = this.blockTags === false ? {} : readMessageBlocks(text!, tags);
    const existingId = message.extra?.[this.storageKey]?.headId, existing = existingId ? this.runtime.getCommit(existingId) : undefined;
    const sameText = this.blockTags !== false && existing?.binding.swipeId === binding.swipeId && existing.textDigest === await hash(text!);
    if (this.blockTags !== false && existing?.binding.swipeId === binding.swipeId && (sameText || operationsMatchCommit(text!, existing, tags)) && existing.actions.length) {
      const selected = this.findParent(this.context().chat.length, undefined, true);
      if (this.runtime.headId !== selected) await this.runtime.select(selected);
      // A second delivery of the same reply needs no pack, write or server probe.
      // A selection change, reload, missing slot or stale public view still takes the repair path.
      if (sameText && this.savedRevision === this.getRevision() && this.adapter.hasVerifiedHead(existing.id) &&
          existing.id === this.runtime.headId && !this.nativeHistoryChanged && !this.runtime.pendingCount &&
          message.variables?.[message.swipe_id ?? 0]?.[this.storageKey]?.commit?.id === storeToken(existing.id) &&
          await this.hasCurrentProjection()) return existing;
      await this.syncVariableViews(); return existing;
    }
    if (raw.mutual && (!existing || existing.binding.swipeId !== binding.swipeId || (existing.textDigest !== await hash(text!) && !operationsMatchCommit(text!, existing, tags)))) {
      this.record('UNTRUSTED_MUTUAL_BLOCK_IGNORED', '模型输出中出现未授权的玩家操作块，已自动忽略并继续执行', 'warning');
    }
    const parent = existing?.binding.swipeId === binding.swipeId && existing.parentId ? existing.parentId : this.parentForNewReply(index);
    if (this.runtime.headId !== parent) await this.runtime.select(parent);
    const pending = this.runtime.exportPending().find(d => headKey(d.binding) === headKey(binding));
    if (pending) {
      const priorAction = pending.commit.actions.at(-1)!;
      return this.persist(() => this.runtime.submit(priorAction, binding, pending.text, this.blockTags === false ? {} : { sourceText: text! }));
    }
    let blocks = raw.blocks;
    let operations: Batch;
    let finalText = text!;
    if (this.mode() === 'in-band') {
      // A reply without operations still advances the engine round (or persists a pending empty-chat genesis).
      if (!raw.model && !this.core.definition.round && this.context().chatMetadata[this.storageKey]) {
        await this.finishRevision(index);
        await this.syncVariableViews(); return undefined;
      }
      operations = raw.model ?? [];
    } else if (raw.model) {
      // Written earlier (by the operator model, 单独生成变量 or by hand): the reply carries its operations.
      operations = raw.model;
    } else {
      const skip = this.operatorSkip(text!);
      if (skip) { this.record('OPERATOR_SKIPPED', `楼层 ${index} 没有请求操作模型：${skip}`); await this.syncVariableViews(); return undefined; }
      const prompt = this.operatorPrompt(index);
      const output = await this.requestOperator(prompt, index);
      this.adapter.assertCurrent(binding);
      operations = parseOperatorOutput(output, tags, details => { blocks = details; });
      if (this.blockTags !== false) finalText = text!.trimEnd() + `\n<${tags.model}>\n${JSON.stringify(operations)}\n</${tags.model}>`;
    }
    const actionId = 'model:' + await hash({ messageId: binding.messageId, swipeId: binding.swipeId, parent, sourceText: text!, operations });
    // The round is fixed in the action, so Replay and Restore reproduce it exactly.
    const authorInputs = this.core.definition.round || blocks ? {
      ...(this.core.definition.round ? { solveRound: nextRound(this.core.definition, this.runtime.getState(), index) } : {}),
      ...(blocks ? { solveBlocks: blocks } : {}),
    } : undefined;
    return this.persist(() => this.runtime.submit({ actionId, kind: 'operations', source: 'model', operations, ...(authorInputs ? { authorInputs } : {}) }, binding, finalText, this.blockTags === false ? {} : { sourceText: text! }));
  }
  private collecting?: { binding: Binding; inputs: Action[]; results: Promise<Commit[]>; release(): void };
  private closeBatch(): void {
    this.collecting?.release();
    this.collecting = undefined;
  }
  /** End the collection window immediately and wait for all preceding edits. */
  async flush(): Promise<void> {
    this.closeBatch();
    await this.processing;
    this.assertBound();
    if (this.pendingImportError || this.runtime.pendingCount) fail('PENDING_SAVE', '仍有未保存的操作');
  }
  private enqueue<T>(task: () => Promise<T>, announce = true): Promise<T> {
    this.closeBatch(); // Any unrelated task is an ordering barrier.
    this.queued++; if (announce) this.notify();
    const promise = this.processing.then(() => { this.assertBound(); return task(); }).catch(error => { this.report(error); throw error; });
    const settled = promise.finally(() => { this.queued--; this.notify(); });
    this.processing = settled.catch(() => undefined);
    return settled;
  }
  /** Saved update preferences of this browser, once the player saved any (otherwise the card's attach options decide). */
  private updatePrefs(): OperatorPrefs | undefined {
    if (this.namespace !== 'solve') return undefined;
    const scope = globalThis as any;
    try { if (!scope.localStorage?.getItem(UPDATE_PREFS)) return undefined; } catch { return undefined; }
    return readOperatorPrefs(scope);
  }
  /** Who writes the operations: the story model (in-band) or a separate request (out-of-band). The player's choice wins. */
  mode(): 'in-band' | 'out-of-band' { return this.updatePrefs()?.mode ?? this.options.mode ?? 'in-band'; }
  /** Why the operator model is not asked automatically for this reply (undefined: ask). */
  private operatorSkip(text: string): string | undefined {
    const body = this.blockTags === false ? text.trim() : stripBlocks(text, this.blockTags).trim();
    if (!body) return '回复是空的（可能被截断，或只有被正则去掉的思考内容）';
    const p = this.updatePrefs(); if (!p) return undefined;
    if (!p.auto) return '设置里关掉了自动请求，可以点「单独生成变量」';
    if (p.minLength > 0 && body.length < p.minLength) return `回复不到 ${p.minLength} 字`;
    const trigger = p.trigger.trim(), re = /^\/(.+)\/([a-z]*)$/u.exec(trigger);
    if (trigger) {
      let hit: boolean;
      try { hit = re ? new RegExp(re[1]!, re[2]).test(text) : text.includes(trigger); } catch { hit = text.includes(trigger); }
      if (!hit) return `回复里没有触发标签 ${trigger}`;
    }
    return undefined;
  }
  private operatorPrompt(index: number): string {
    const tags = this.blockTags === false ? DEFAULT_BLOCK_TAGS : this.blockTags;
    const state = this.runtime.getState(), def = this.core.definition, prefs = this.updatePrefs();
    const history = Math.max(1, prefs?.history ?? 4);
    const recent = this.context().chat.slice(Math.max(0, index - history + 1), index + 1);
    const lines = recent.map((m, i, all) => `${i === all.length - 1 ? '【最新回复】' : ''}${m.is_user ? '玩家' : (m.name || '角色')}：${(this.blockTags === false ? (m.mes ?? '') : stripBlocks(m.mes ?? '', tags)).trim()}`);
    // Nothing written yet: ask for the opening set-up, alongside the player's message (before the reply when there is none).
    if (this.noData()) {
      const at = recent.map(m => !!m.is_user).lastIndexOf(true);
      if (at >= 0) lines[at] += `\n${INIT_NOTE}`; else lines.splice(lines.length - 1, 0, INIT_NOTE);
    }
    const format = prefs?.format ?? this.options.operatorFormat;
    const encoded = format === 'toon' ? toToon(def, state, { view: 'operator' }) : toJson(def, state, { view: 'operator' });
    const feedback = this.runtime.getCommit()?.feedback ?? [];
    return [
      '# 任务\n你是变量更新器，不写故事。读下面的说明、当前变量和最近的对话，只根据【最新回复】里发生的事，写出这一轮要做的变量操作。'
        + `\n只输出一个或多个 <${tags.model}> 块（每块写操作的 JSON 数组），不要输出别的文字；这一轮没有变化就输出 <${tags.model}>[]</${tags.model}>。`,
      sop(tags), schemaText(def, state), guide(def, state),
      `# 当前变量（${format === 'toon' ? 'TOON' : 'JSON'}）\n${encoded}`,
      ...(feedback.length ? [`# 上一轮的反馈\n${JSON.stringify(feedback)}`] : []),
      `# 最近的对话\n${lines.join('\n\n')}`,
      `# 现在输出\n只输出 <${tags.model}> 块。`,
    ].join('\n\n');
  }
  /** No operation has changed the data in this chat yet (only the structure's defaults). */
  private noData(): boolean {
    let commit = this.runtime.getCommit(), seen = 0;
    while (commit && seen++ < 10000) {
      if (commit.dataPatch.length) return false;
      commit = commit.parentId ? this.runtime.getCommit(commit.parentId) : undefined;
    }
    return true;
  }
  /** The request for the operator model: the player's settings, else the card's attach options. */
  private operatorRequestFn(): (prompt: string, signal: AbortSignal) => Promise<string> {
    const prefs = this.updatePrefs();
    const tags = this.blockTags === false ? DEFAULT_BLOCK_TAGS : this.blockTags;
    if (prefs && prefs.source !== 'same') return prefsRequest(globalThis, prefs, tags);
    if (this.options.operatorRequest) return this.options.operatorRequest;
    if (this.options.operatorProfileId) {
      const profileId = this.options.operatorProfileId;
      return async (prompt, signal) => {
        const service = this.context().ConnectionManagerRequestService;
        if (!service) fail('OPERATOR_NOT_CONFIGURED', '需要操作模型的独立连接预设或请求函数');
        const result = await service.sendRequest(profileId, prompt, 2048, { stream: false, signal, extractData: true, includePreset: true });
        return typeof result === 'string' ? result : result?.content;
      };
    }
    if ((globalThis as any).SillyTavern?.getContext) return prefsRequest(globalThis, prefs ?? readOperatorPrefs(globalThis), tags);
    fail('OPERATOR_NOT_CONFIGURED', '需要操作模型的独立连接预设或请求函数');
  }
  /** Last operator request. */
  lastOperator?: { ok: boolean; at: number; ms?: number; chars?: number; error?: string };
  private toastOperator(kind: 'info' | 'error' | 'clear', text = ''): void {
    if (!this.toastWarnings) return;
    const t = (globalThis as any).toastr, prefs = this.updatePrefs();
    try {
      if (kind === 'clear') { if (this.operatorToast) t?.clear(this.operatorToast); this.operatorToast = undefined; return; }
      if (kind === 'info' && prefs?.notify.working === false) return;
      if (kind === 'error' && prefs?.notify.failed === false) return;
      const el = kind === 'info' ? t?.info(text, 'SOLVE', { timeOut: 0, extendedTimeOut: 0 }) : t?.error(text, 'SOLVE', { timeOut: 15000 });
      if (kind === 'info') this.operatorToast = el;
    } catch { /* no toasts */ }
  }
  private operatorToast: unknown;
  private async requestOperator(prompt: string, index?: number): Promise<string> {
    if (this.operator) fail('OPERATOR_BUSY', '操作模型任务正在运行');
    const prefs = this.updatePrefs();
    const tries = 1 + Math.max(0, prefs?.retries ?? 0);
    const timeoutMs = prefs ? prefs.timeout * 1000 : this.options.operatorTimeoutMs ?? 60_000;
    const request = this.operatorRequestFn();
    const started = performance.now(); this.record('OPERATOR_STARTED', `独立操作模型请求开始${index === undefined ? '' : `（楼层 ${index}）`}`);
    this.toastOperator('info', '正在更新变量…');
    let lastError: unknown, cancelled = false;
    try {
      for (let attempt = 1; attempt <= tries; attempt++) {
        const controller = new AbortController(); this.operator = controller;
        const timer = setTimeout(() => controller.abort(new Error(`操作模型超时（${Math.round(timeoutMs / 1000)} 秒）`)), timeoutMs);
        try {
          const aborted = new Promise<never>((_resolve, reject) => {
            controller.signal.addEventListener('abort', () => reject(controller.signal.reason ?? new Error('操作模型已取消')), { once: true });
          });
          const text = await Promise.race([request(prompt, controller.signal), aborted]);
          controller.signal.throwIfAborted();
          if (typeof text !== 'string' || !text.trim()) fail('OPERATOR_RESPONSE', '操作模型没有返回文本');
          parseOperatorOutput(text, this.blockTags === false ? DEFAULT_BLOCK_TAGS : this.blockTags); // a reply that cannot be read counts as a failed try
          this.record('OPERATOR_COMPLETED', `操作模型返回 ${text.length} 字符${attempt > 1 ? `（第 ${attempt} 次）` : ''}`, 'info', performance.now() - started);
          this.lastOperator = { ok: true, at: Date.now(), ms: performance.now() - started, chars: text.length };
          return text;
        } catch (error) {
          lastError = error;
          // Cancelled by the player, a swipe or a chat switch: do not try again.
          if (controller.signal.aborted && !String((controller.signal.reason as Error | undefined)?.message ?? '').includes('超时')) { cancelled = true; break; }
          // The same limit would cut it again.
          if ((error as { code?: string } | undefined)?.code === 'OPERATOR_TRUNCATED') break;
          if (attempt < tries) this.record('OPERATOR_RETRY', `操作模型第 ${attempt} 次没有成功（${describeError(error).message}），重试`, 'warning');
        } finally { clearTimeout(timer); if (this.operator === controller) this.operator = undefined; }
      }
      const why = describeError(lastError).message;
      this.lastOperator = { ok: false, at: Date.now(), ms: performance.now() - started, error: why };
      this.toastOperator('clear');
      if (!cancelled) this.toastOperator('error', `变量没有更新：${why}。可以点输入框上方的「单独生成变量」再试。`);
      throw lastError;
    } finally { this.toastOperator('clear'); this.notify(); }
  }
  // The durable save has finished. Only keep the latest request to warm the
  // local snapshot. Delay both potentially large clones until it actually runs.
  private cacheTimer?: ReturnType<typeof setTimeout>;
  private cacheJob: Promise<void> = Promise.resolve();
  private scheduleSnapshot(): void {
    if (!this.cache || this.disposed) return;
    clearTimeout(this.cacheTimer);
    this.cacheTimer = setTimeout(() => { void this.flushCache(); }, 80);
  }
  async flushCache(): Promise<void> {
    if (this.cacheTimer !== undefined) {
      clearTimeout(this.cacheTimer); this.cacheTimer = undefined;
      const runtime = this.runtime, head = runtime.headId;
      this.cacheJob = this.cacheJob.then(async () => {
        if (this.disposed || runtime !== this.runtime || runtime.headId !== head) return;
        await this.useCache(cache => measure(this.performance, 'controller.cache', () =>
          cache.put(runtime.archive, head, runtime.getState(), this.history)));
      });
    }
    await this.cacheJob;
  }
  private async finishRevision(index: number): Promise<void> {
    const chat = this.context().chat;
    const next = chat.findIndex((m,i) => i > index && !m.is_user && !m.is_system && m.extra?.[this.storageKey]?.headId);
    if (next >= 0 && !this.runtime.pendingCount && !this.pendingImportError) {
      try {
        let selected: string | undefined;
        try { selected = this.findParent(chat.length, undefined, true); }
        catch (error) { if (!(error instanceof SelectionGap)) throw error; }
        if (selected) {
          if (this.runtime.headId !== selected) await this.runtime.select(selected);
          return;
        }
        await this.autoHealFrom(next);
        this.record('AUTO_REPLAY', `第 ${index} 楼变更，已从第 ${next} 楼更新后续历史`);
      } catch (error) {
        this.markDirty(`第 ${index} 楼已处理，后续重放未完成：${describeError(error).message}`);
        throw error;
      }
    } else this.checkAlignment();
  }
  private async persist(task: () => Promise<Commit>, align = true): Promise<Commit> {
    const hadDraft = this.runtime.pendingCount > 0;
    try {
      if (this.nativeHistoryChanged) { await this.adapter.reconcileNativeSave(this.runtime.archive); this.nativeHistoryChanged = false; }
      const result = await measure(this.performance, 'controller.mutation', task);
      this.savedRevision = this.ready ? this.getRevision() : undefined;
      this.scheduleSnapshot();
      this.record('ARCHIVED', '酒馆已确认保存状态');
      if (align) {
        const index = this.context().chat.findLastIndex(m => m.extra?.[this.storageKey]?.messageId === result.binding.messageId);
        if (index >= 0) await this.finishRevision(index);
        else this.checkAlignment();
      }
      return result;
    } finally {
      if (hadDraft || this.runtime.pendingCount) await this.useCache(cache => cache.savePendingForChat(this.runtime.sessionId, this.chatId, this.runtime.exportPending()));
    }
  }
  /** Acquire controller queues in a stable order, then append all player actions to the same reply. */
  static async submitTogether(requests: { controller: SillyTavernController; operations: Batch; expectedHead: string }[], actionId: string): Promise<Record<string, Commit>> {
    if (!actionId || requests.length < 2 || new Set(requests.map(r => r.controller.storageKey)).size !== requests.length) {
      fail('INVALID_JOINT', '请提供唯一操作编号和至少两个不同的命名空间');
    }
    const rows = requests.map(({ controller, operations, expectedHead }) => ({
      controller, expectedHead, action: { kind: 'operations', source: 'user', operations: clone(operations), actionId } as Action,
    })).sort((a, b) => a.controller.storageKey.localeCompare(b.controller.storageKey));
    const acquire = (i: number): Promise<Record<string, Commit>> => {
      if (i < rows.length) return rows[i]!.controller.enqueue(() => acquire(i + 1));
      return submit();
    };
    const submit = async () => {
      const first = rows[0]!.controller, index = first.lastAssistantIndex();
      const source = first.context().chat[index]?.mes;
      if (source === undefined) fail('NO_REPLY', '没有可联合写入的回复');
      let text = source;
      const targets = rows.map(({ controller: c, expectedHead, action }) => {
        c.assertReady();
        if (c.context().chat !== first.context().chat || c.generated || c.operator || c.nativeHistoryChanged
            || c.runtime.busy || c.runtime.pendingCount || c.pendingImportError) fail('JOINT_BUSY', '请等待同一聊天的所有操作完成');
        const binding = c.adapter.binding(index), current = c.runtime.getCommit()!;
        if (headKey(current.binding) !== headKey(binding) || c.findParent(index + 1) !== current.id) fail('HEAD_CHANGED', '联合操作要求各命名空间已对齐最新回复');
        if (c.blockTags && current.actions.length && !operationsMatchCommit(source, current, c.blockTags)) {
          fail('REPLAY_REQUIRED', '联合操作前需要先处理当前回复中已编辑的变量');
        }
        const previous = current.actions.find(a => a.actionId === actionId);
        if (previous && canonical(previous) !== canonical(action)) fail('ACTION_ID_CONFLICT', '同一联合编号对应不同操作');
        if (!previous && current.id !== expectedHead) fail('HEAD_CHANGED', '联合操作的状态已变化');
        if (c.blockTags && c.blockTags.mutual && !previous) {
          const tag = c.blockTags.mutual;
          const actions = [...current.actions.filter(a => a.source === 'user'), action];
          text = text.replace(new RegExp(`<${tag}>[\\s\\S]*?</${tag}>`, 'gu'), '').trimEnd()
            + `\n<${tag}>\n${JSON.stringify(actions)}\n</${tag}>`;
        }
        return { c, current, previous, binding, action };
      });
      if (targets.every(t => t.previous)) return Object.fromEntries(targets.map(t => [t.c.namespace, t.current]));
      if (targets.some(t => t.previous)) fail('ACTION_ID_CONFLICT', '联合操作编号仅在部分历史中存在');
      try {
        const commits = await SillyTavern119Adapter.submitTogether(targets.map(({ c, current, binding, action }) => ({
          adapter: c.adapter, actionId, run: () => c.runtime.submit(action, binding, text, { expectedHead: current.id, sourceText: source }),
        })));
        return Object.fromEntries(targets.map(({ c }, i) => [c.namespace, commits[i]!]));
      } catch (error) {
        // A joint candidate must never be retried as an independent single-namespace save.
        for (const { c } of targets) {
          if (!c.runtime.busy && c.runtime.exportPending().some(d => d.commit.actions.at(-1)?.actionId === actionId)) c.runtime.discardPending();
          c.markDirty('联合保存未确认，请重新载入聊天后核对');
        }
        throw error;
      }
    };
    return acquire(0);
  }
  async submit(operations: Batch, options: { actionId?: string; index?: number; authorInputs?: Json; expectedHead?: string } = {}): Promise<Commit> {
    return this.submitUser({ actionId: options.actionId ?? id('action'), kind: 'operations', source: 'user', operations,
      ...(options.authorInputs !== undefined ? { authorInputs: options.authorInputs } : {}) }, options.index, options.expectedHead, options.actionId === undefined);
  }
  async setModule(module: string, enabled: boolean, options: { actionId?: string; index?: number } = {}): Promise<Commit> {
    return this.submitUser({ actionId: options.actionId ?? id('action'), kind: 'module', source: 'user', module, enabled }, options.index);
  }
  /**
   * Revert the latest player action on the current reply. The archive keeps every revision, so this
   * re-selects the revision before that action and restores its message text; nothing is recomputed.
   */
  async undoUser(options: { index?: number } = {}): Promise<Commit> {
    this.assertReady();
    const index = options.index ?? this.lastAssistantIndex(), binding = this.adapter.binding(index);
    return this.enqueue(async () => {
      this.assertReady(); if (this.pendingImportError) fail('PENDING_CONFLICT', this.pendingImportError); this.adapter.assertCurrent(binding);
      const head = await this.adapter.selectedHead(binding, id => this.runtime.getCommit(id));
      if (!head) fail('NO_SWIPE_STATE', '当前回复尚未完成变量同步');
      if (this.runtime.headId !== head) await this.runtime.select(head);
      const current = this.runtime.getCommit(head)!, last = current.actions.at(-1);
      if (!last || last.source !== 'user') fail('NOTHING_TO_UNDO', '当前回复没有可以撤销的玩家操作');
      const want = canonical(current.actions.slice(0, -1)), archive = this.runtime.archive;
      const before = Object.values(archive.commits).find(c => c.id !== current.id && c.parentId === current.parentId
        && headKey(c.binding) === headKey(current.binding) && canonical(c.actions) === want);
      if (!before) fail('UNDO_UNAVAILABLE', '找不到这次操作之前的记录，无法撤销');
      const message = this.adapter.currentMessage(binding);
      let text: string | undefined;
      if (this.blockTags === false || !this.blockTags.mutual) {
        text = message.mes;
      } else {
        const mutualTag = this.blockTags.mutual;
        const mutualRe = new RegExp(`<${mutualTag}>[\\s\\S]*?<\\/${mutualTag}>`, 'gu');
        const mutualOptRe = new RegExp(`\\n?<${mutualTag}>[\\s\\S]*?<\\/${mutualTag}>`, 'gu');
        const prefix = message.mes.replace(mutualRe, '').trimEnd();
        const users = current.actions.slice(0, -1).filter(a => a.source === 'user');
        const candidates = users.length ? [prefix + `\n<${mutualTag}>\n${JSON.stringify(users)}\n</${mutualTag}>`] : [prefix, message.mes.replace(mutualOptRe, '')];
        for (const candidate of candidates) if (await hash(candidate) === before.textDigest) { text = candidate; break; }
        if (text === undefined) fail('UNDO_UNAVAILABLE', '回复正文已变化，无法撤销');
      }
      archive.heads[headKey(binding)] = before.id;
      const draft = { archive, commit: before, binding, text, ...(this.blockTags === false ? {} : { sourceTextDigest: await hash(message.mes) }), expectedHead: this.runtime.headId, prepared: true as const };
      return this.persist(() => this.runtime.savePrepared(draft, message.mes));
    });
  }
  /** Player settings: list caps/warnings and per-change limits. `null` restores a default. */
  async setSettings(settings: SettingsPatch, options: { actionId?: string; index?: number } = {}): Promise<Commit> {
    return this.submitUser({ actionId: options.actionId ?? id('action'), kind: 'settings', source: 'user', settings: clone(settings) }, options.index);
  }
  getSettings() {
    const state = this.getState(), def = this.core.definition;
    return {
      lists: Object.fromEntries(Object.entries(def.lists ?? {}).map(([pattern, rule]) => [pattern, { ...listLimit(def, state, pattern)!, default: { max: rule.max, warn: rule.warn }, ...(rule.label ? { label: rule.label } : {}) }])),
      maxDelta: Object.fromEntries(Object.entries(def.numeric ?? {}).filter(([, rule]) => rule.maxDelta !== undefined).map(([pattern, rule]) => [pattern, { value: state.engineState.settings?.maxDelta?.[pattern] ?? rule.maxDelta!, default: rule.maxDelta! }])),
    };
  }
  /** Derived values (e.g. WOD transcendence) keyed by JSON pointer, for consumers. */
  getComputed() { return computeAll(this.core.definition, this.getState()); }
  /** Presentation metadata (labels, spoiler levels, widgets, layout) declared by the structure. */
  getDisplay() { return clone(this.core.definition.display ?? {}); }
  getMigration() { return clone(this.getState().engineState.migration); }
  private lastAssistantIndex(): number { return this.context().chat.findLastIndex(m => !m.is_user && !m.is_system); }
  private async submitUser(action: Action, index = this.lastAssistantIndex(), expectedHead?: string, merge = false): Promise<Commit> {
    this.assertReady();
    const binding = this.adapter.binding(index), input = clone(action);
    // Preconditions, retries, explicit idempotency keys and post-commit hooks
    // need their own acknowledgement. Never cross a generation or swipe.
    if (!merge || expectedHead !== undefined || this.runtime.pendingCount || this.pendingImportError ||
        this.core.definition.facets?.some(f => f.runtimeHooks?.onStateCommitted)) {
      return this.enqueue(() => this.submitUserInternal(input, index, binding, expectedHead));
    }
    assertJson(input);
    const batch = this.collecting;
    if (batch && batch.inputs.length < 32 && batch.binding.chatId === binding.chatId &&
        batch.binding.generationToken === binding.generationToken && headKey(batch.binding) === headKey(binding)) {
      const slot = batch.inputs.push(input) - 1;
      if (batch.inputs.length === 32) this.closeBatch();
      return (await batch.results)[slot]!;
    }
    const inputs = [input];
    // One bounded window, never extended by a later edit. Reserve the queue
    // position now so flush, undo and generation cannot overtake these edits.
    let release!: () => void;
    const windowClosed = new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        if (this.collecting?.inputs === inputs) this.closeBatch();
        else resolve();
      }, 12);
      release = () => { clearTimeout(timer); resolve(); };
    });
    const results = this.enqueue(async () => {
      await windowClosed;
      this.assertBound();
      const commits: Commit[] = [];
      const last = await this.submitUserInternal(input, index, binding, undefined,
        inputs.length > 1 ? { inputs, commits } : undefined);
      return commits.length ? commits : [last];
    }, false);
    this.collecting = { binding, inputs, results, release };
    this.notify();
    return (await results)[0]!;
  }
  private async submitUserInternal(input: Action, index = this.lastAssistantIndex(), binding = this.adapter.binding(index), expectedHead?: string,
    batch?: { inputs: Action[]; commits: Commit[] }): Promise<Commit> {
    this.assertReady(); if (this.pendingImportError) fail('PENDING_CONFLICT', this.pendingImportError); this.adapter.assertCurrent(binding);
    if (this.generated && this.mode() === 'in-band') fail('GENERATION_BUSY', '模型正在根据当前变量生成回复，请等生成结束再修改');
    await this.ensureAnchoredArchive(binding, expectedHead);
    await this.repairSelection();
    const message = this.adapter.currentMessage(binding);
    const head = await this.adapter.selectedHead(binding, id => this.runtime.getCommit(id));
    // A completed plain reply inherits its predecessor until its first edit.
    // Never convert an unprocessed model action or a live overswipe into one.
    if (!head && ((message.swipes && (message.swipe_id ?? 0) >= message.swipes.length) ||
        (this.blockTags && (message.mes.includes(`<${this.blockTags.model}>`) || this.core.definition.round)))) {
      fail('NO_SWIPE_STATE', '当前回复尚未处理完，请先处理变量或等待生成结束');
    }
    if (batch) {
      const mutual = this.blockTags && this.blockTags.mutual || undefined;
      const target = head ?? this.parentForNewReply(index);
      if (this.runtime.headId !== target) await this.runtime.select(target);
      const { draft, commits } = await prepareEdits(this.runtime, this.history, binding, batch.inputs, message.mes, mutual, this.blockTags !== false);
      this.assertBound();
      this.adapter.assertCurrent(binding);
      const result = await this.persist(() => this.runtime.savePrepared(draft, message.mes));
      batch.commits.push(...commits);
      return result;
    }
    if (this.blockTags === false || !this.blockTags.mutual) {
      const targetHead = head ?? this.parentForNewReply(index);
      if (expectedHead !== undefined && (expectedHead !== targetHead || expectedHead !== this.runtime.headId)) fail('HEAD_CHANGED', '状态已变化或目标楼层不一致，请重新预演；当前执行位置未改变');
      if (this.runtime.headId !== targetHead) await this.runtime.select(targetHead);
      return this.persist(() => this.runtime.submit(input, binding, message.mes, { expectedHead, ...(this.blockTags === false ? {} : { sourceText: message.mes }) }));
    }
    const target = head ?? this.parentForNewReply(index);
    if (expectedHead !== undefined && (expectedHead !== target || expectedHead !== this.runtime.headId)) fail('HEAD_CHANGED', '状态已变化或目标楼层不一致，请重新预演；当前执行位置未改变');
    if (this.runtime.headId !== target) await this.runtime.select(target);
    const existing = head ? this.runtime.getCommit(head)!.actions.filter(a => a.source === 'user') : [];
    const mutualTag = this.blockTags.mutual;
    const mutualRe = new RegExp(`<${mutualTag}>[\\s\\S]*?<\\/${mutualTag}>`, 'gu');
    const prefix = message.mes.replace(mutualRe, '').trimEnd();
    const actions = existing.some(a => a.actionId === input.actionId) ? existing : [...existing, input];
    const text = prefix + `\n<${mutualTag}>\n${JSON.stringify(actions)}\n</${mutualTag}>`;
    return this.persist(() => this.runtime.submit(input, binding, text, { sourceText: message.mes, expectedHead }));
  }
  /** Explicitly reinterpret an edited selected message; unaffected old branches remain archived. */
  async replayMessage(index: number): Promise<Commit> {
    if (this.context().chatId !== this.chatId) return Promise.reject(new Error('请先绑定当前聊天'));
    const binding = this.adapter.binding(index);
    return this.enqueue(async () => { const commit = await this.replayBatch([{ index, binding }]); await this.finishRevision(index); return commit; });
  }
  private replayActions(old: Commit, originalText: string): Action[] {
    const actions: Action[] = [];
    if (this.blockTags === false) {
      actions.push(...clone(old.actions));
    } else {
      const raw = readMessageBlocks(originalText, this.blockTags);
      const prior = old.actions.find(a => a.source === 'model');
      // An operation-free reply still carries its engine round and must be replayed with it.
      if (raw.model || (this.core.definition.round && prior)) {
        const inputs = prior?.authorInputs && typeof prior.authorInputs === 'object' && !Array.isArray(prior.authorInputs) ? { ...prior.authorInputs } : {};
        if (raw.blocks) inputs.solveBlocks = raw.blocks; else delete inputs.solveBlocks;
        actions.push({ actionId: prior?.actionId ?? id('model-replay'), kind: 'operations', source: 'model', operations: raw.model ?? [],
          ...(Object.keys(inputs).length ? { authorInputs: inputs } : {}) });
      }
      if (!this.blockTags.mutual) {
        for (const userAction of old.actions.filter(a => a.source === 'user')) actions.push(clone(userAction));
      } else if (raw.mutual) {
        const values = JSON.parse(raw.mutual); assertJson(values);
        if (!Array.isArray(values)) fail('MUTUAL_FORMAT', '玩家动作块必须为有序数组');
        if (!old.actions.some(a => a.source === 'user')) return actions;
        for (let i = 0; i < values.length; i++) {
          const value: any = values[i];
          if (value?.kind === 'operations' || value?.kind === 'module' || value?.kind === 'settings') {
            if (value.source !== 'user' || typeof value.actionId !== 'string') fail('MUTUAL_FORMAT', '玩家动作身份无效');
            if (value.kind === 'operations') parseOperations(JSON.stringify(value.operations));
            else if (value.kind === 'settings') { if (!value.settings || typeof value.settings !== 'object' || Array.isArray(value.settings)) fail('MUTUAL_FORMAT', '设置动作无效'); }
            else if (typeof value.module !== 'string' || typeof value.enabled !== 'boolean') fail('MUTUAL_FORMAT', '模块动作无效');
            actions.push(value as Action);
          } else actions.push({ actionId: `replay:${old.id}:${i}`, kind: 'operations', source: 'user', operations: parseOperations(JSON.stringify(value)) });
        }
      }
    }
    return actions;
  }
  private async replayBatch(targets: { index: number; binding: Binding }[], options: ReplayOptions = {}): Promise<Commit> {
    if (this.runtime.pendingCount || this.pendingImportError) fail('PENDING_SAVE', '请先处理待保存草稿');
    options.signal?.throwIfAborted();
    const archive = this.nativeHistoryChanged ? this.adapter.loadMemory()! : this.runtime.archive;
    const replacements: Record<string, Action[]> = Object.create(null);
    const chat = this.context().chat;
    const swipe = this.swipeEpoch;
    const rows = targets.map(({ index, binding }) => {
      const message = chat[index]!, text = message.mes;
      const old = archive?.commits[message.extra?.[this.storageKey]?.headId];
      if (!old && this.blockTags && !message.extra?.[this.storageKey]?.headId && !archive.heads[headKey(binding)]) {
        const raw = readMessageBlocks(text, this.blockTags);
        if (!raw.model) fail('NO_SWIPE_STATE', '该回复没有可重放的归档');
        const action: Action = { actionId: id('model-replay'), kind: 'operations', source: 'model', operations: raw.model,
          ...(raw.blocks ? { authorInputs: { solveBlocks: raw.blocks } } : {}) };
        return { index, binding, text, old, step: { binding, action, floor: index } };
      }
      if (!old || headKey(old.binding) !== headKey(binding)) fail('NO_SWIPE_STATE', '该回复没有可重放的归档');
      if (replacements[old.id]) fail('HISTORY_BRANCH_CONFLICT', '重放目标重复');
      // For unchanged text, replay only what was actually accepted, including
      // any decision to ignore a model-supplied player block.
      replacements[old.id] = old.actions;
      return { index, binding, text, old, step: old.id };
    });
    const parent = this.findParent(rows[0]!.index, archive, true);
    const digests = await Promise.all(rows.map(async row => {
      const digest = await hash(row.text);
      if (row.old && row.old.textDigest !== digest) replacements[row.old.id] = this.replayActions(row.old, row.text);
      return digest;
    }));
    if (this.nativeHistoryChanged) {
      await this.adapter.reconcileNativeSave(archive); this.nativeHistoryChanged = false;
      const sourceHead = archive.commits[this.runtime.headId] ? this.runtime.headId : parent;
      this.runtime.invalidate(); this.runtime = this.createRuntime(archive, sourceHead); await this.runtime.ready();
    }
    const result = await replay(this.core, archive, rows.map(r => r.step), parent, replacements, { ...options, history: this.history, reuseUnchanged: true });
    const replayIds = rows.map((row, index) => {
      const revision = result.archive.commits[result.archive.heads[headKey(row.binding)]!]!;
      const { generationToken, ...stored } = row.binding;
      revision.binding = stored;
      revision.textDigest = digests[index]!;
      return revision.id;
    });
    const { binding, text: originalText } = rows.at(-1)!;
    const commit = result.archive.commits[result.headId]!;
    options.signal?.throwIfAborted();
    this.adapter.assertCurrent(binding);
    if (swipe !== this.swipeEpoch || this.findParent(rows[0]!.index, archive, true) !== parent)
      fail('STALE_BINDING', '重放期间上游回复已切换');
    for (const row of rows) {
      const live = this.context().chat[row.index];
      if (live?.mes !== row.text || live?.extra?.[this.storageKey]?.headId !== row.old?.id ||
          live?.extra?.[this.storageKey]?.swipeId !== row.binding.swipeId) fail('SOURCE_TEXT_CHANGED', '重放期间正文或分支已改变');
    }
    await this.persist(() => this.runtime.savePrepared({ archive: result.archive, commit, binding, text: originalText,
      sourceTextDigest: commit.textDigest, expectedHead: this.runtime.headId, prepared: true, ...(rows.length > 1 ? { replayIds } : {}) }, originalText), false);
    this.readyState = true; this.reason = '';
    this.record('REPLAY_COMPLETED', `已重放 ${rows.length} 个回复，旧修订保留`);
    return commit;
  }
  replayFrom(index: number, options: Pick<ReplayOptions, 'signal' | 'onProgress'> = {}): Promise<void> {
    this.assertBound();
    if (!Number.isInteger(index) || index < 0 || index >= this.context().chat.length) return Promise.reject(new Error('请选择有效的起始楼层'));
    return this.enqueue(async () => {
      try {
        await this.autoHealFrom(index, options);
      } catch (error) {
        this.markDirty(`重放中断：${describeError(error).message}。请修正后从该楼层继续重放`);
        throw error;
      }
    });
  }
  private async autoHealFrom(index: number, options: ReplayOptions = {}): Promise<void> {
    const targets = this.adapter.replayTargets(index);
    if (this.blockTags) {
      const chat = this.context().chat;
      for (let i = Math.max(1, index); i < chat.length; i++) {
        const m = chat[i]!;
        if (m.is_user || m.is_system || m.extra?.[this.storageKey]?.headId || !this.hasModelBlock(m.mes)) continue;
        if (m.swipes && (m.swipe_id ?? 0) >= m.swipes.length) fail('GENERATION_BUSY', '请等待候选回复生成结束');
        targets.push({ index: i, binding: this.adapter.binding(i) });
      }
      targets.sort((a,b) => a.index - b.index);
    }
    if (targets.length) await this.replayBatch(targets, options);
    this.checkAlignment();
    if (!this.ready) fail('STATE_NOT_ALIGNED', this.reason || '重放完成后变量仍未对齐');
  }
  private checkAlignment(): void {
    try { if (this.selectedHistory() !== this.runtime.headId) this.markDirty('后续历史尚未对齐，请重放后续楼层'); }
    catch (error) { this.markDirty(describeError(error).message); }
  }
  private markDirty(reason: string): void {
    this.readyState = false; this.reason = reason; this.operator?.abort(); this.adapter.invalidate(); this.runtime.invalidate(); this.record('HISTORY_DIRTY', reason, 'warning');
  }
  getStatus() {
    let aligned = this.ready, reason = this.ready ? '' : this.reason;
    if (aligned && this.runtime) {
      try {
        const head = this.selectedHistory();
        if (head !== this.runtime.headId) {
          aligned = false;
          reason = '选中历史尚未对齐，请重放后续楼层';
          void this.alignSelection(head);
        } else {
          this.lastAlignedHead = head;
          if (!this.busy) this.failedSelection = undefined;
        }
      }
      catch (error) { aligned = false; reason = describeError(error).message; }
    }
    return {
      ready: aligned, busy: this.busy, reason, chatId: this.context().chatId, boundChatId: this.chatId,
      definition: { id: this.core.definition.id, version: this.core.definition.version, fingerprint: this.core.definition.fingerprint },
      sessionId: this.runtime?.sessionId, headId: this.runtime?.headId, pendingCount: (this.runtime?.pendingCount ?? 0) + (this.pendingImportError ? 1 : 0), pendingImportError: this.pendingImportError,
      cache: { enabled: Boolean(this.cache), error: this.cacheError, source: this.cache?.lastRestoreSource ?? 'archive' },
      facetHooksPending: this.runtime?.pendingHookCount ?? 0,
      capabilities: inspectCapabilities(this.context(), this.hostVersion), mode: this.mode(), cardMode: this.options.mode ?? 'in-band', operatorBusy: Boolean(this.operator),
      generating: this.generated || this.finalizingGeneration,
    };
  }
  private assertReadable(): void {
    this.assertReady();
    if (this.selectedHistory() !== this.runtime.headId)
      fail('STATE_NOT_ALIGNED', '当前回复尚未完成变量对齐');
  }
  getState() { this.assertReadable(); return this.runtime.getState(); }
  getValue(path: string) { this.assertReadable(); return this.runtime.getValue(path); }
  getValues(paths: string[]) { this.assertReadable(); return this.runtime.getValues(paths); }
  getKeys(path: string) { this.assertReadable(); return this.runtime.getKeys(path); }
  getSize(path: string) { this.assertReadable(); return this.runtime.getSize(path); }
  getSlice(path: string, start?: number, end?: number) { this.assertReadable(); return this.runtime.getSlice(path, start, end); }
  has(path: string) { this.assertReadable(); return this.runtime.has(path); }
  getFieldHistory(path: string, options?: HistoryQueryOptions) { this.assertReadable(); return this.runtime.getFieldHistory(path, options); }
  getEntityHistory(id: string, options?: HistoryQueryOptions) { this.assertReadable(); return this.runtime.getEntityHistory(id, options); }

  private readVersion?: { runtime: SolveRuntime; revision: number; serial: number };
  /** A local change token. A refresh may replace the entire runtime. */
  getRevision(): number {
    this.assertReady();
    const last = this.readVersion, revision = this.runtime.getRevision();
    if (last?.runtime === this.runtime && last.revision === revision) return last.serial;
    this.readVersion = { runtime: this.runtime, revision, serial: (last?.serial ?? 0) + 1 };
    return this.readVersion.serial;
  }
  /** Observe confirmed values only. Missing fields and entities yield undefined. */
  subscribePath(path: string, listener: (value: Json | undefined, previous: Json | undefined) => void): () => void {
    const read = (): Json | undefined => {
      try { return this.getValue(path); }
      catch (error) {
        if (['PATH_NOT_FOUND', 'ENTITY_NOT_FOUND'].includes(describeError(error).code)) return undefined;
        throw error;
      }
    };
    let serial = this.getRevision(), previous = read();
    return this.subscribe(() => {
      if (!this.ready || this.getRevision() === serial) return;
      const next = read();
      serial = this.getRevision();
      if (next === previous || (next && previous && typeof next === 'object' && typeof previous === 'object' &&
          canonical(next) === canonical(previous))) return;
      const old = previous;
      previous = next;
      listener(clone(next), old);
    });
  }
  getGuide(tag?: string): string {
    this.assertReady();
    if (this.selectedHistory() !== this.runtime.headId) fail('STATE_NOT_ALIGNED', '模型输入尚未对齐当前选中的历史');
    return guide(this.core.definition, this.runtime.getState(), tag);
  }
  getProjectedState(options: ProjectionOptions = {}) { return project(this.core.definition, this.getState(), options); }
  getContextPreview(options: ProjectionOptions = {}) {
    const state = this.getState(), def = this.core.definition;
    const tags = this.blockTags === false ? DEFAULT_BLOCK_TAGS : this.blockTags;
    return { json: toJson(def, state, options), toon: toToon(def, state, options), sop: sop(tags), schema: schemaText(def, state), guide: guide(def, state), feedback: this.runtime.getCommit()?.feedback ?? [], operatorPrompt: this.operatorPrompt(this.lastAssistantIndex()) };
  }
  getDefinitionInfo() {
    const def = this.core.definition;
    return clone({ id: def.id, version: def.version, fingerprint: def.fingerprint, schema: def.schemaShape, entities: def.entities ?? [], references: def.refs ?? [],
      modules: def.modules ?? {}, numeric: def.numeric ?? {}, readonly: def.readonly ?? [], internal: def.internal ?? [], templates: def.templates ?? {}, prefabs: def.prefabs ?? {}, customViews: Object.keys(def.views ?? {}), hasStateValidator: Boolean(def.validateState) });
  }
  getModules() {
    const state = this.getState(); return Object.entries(this.core.definition.modules ?? {}).map(([name, spec]) => ({ name, ...clone(spec), enabled: isModuleEnabled(this.core.definition, state, name), preference: state.engineState.activeModules[name] }));
  }
  clearDiagnostics(): void { this.journal.clear(); this.notify(); }
  getMessages() {
    const key = this.storageKey;
    return this.context().chat.map((message, index) => ({ index, role: message.is_user ? 'user' : message.is_system ? 'system' : 'assistant',
      swipeIndex: message.swipe_id ?? 0, swipeCount: message.swipes?.length ?? 1, messageId: message.extra?.[key]?.messageId as string | undefined,
      swipeId: message.extra?.[key]?.swipeId as string | undefined, headId: message.extra?.[key]?.headId as string | undefined, text: message.mes }));
  }
  getHistory() {
    const archive = this.runtime.archive;
    return Object.values(archive.commits).map(commit => ({ ...commit, current: commit.id === this.runtime.headId, selected: archive.heads[headKey(commit.binding)] === commit.id }));
  }
  async inspectCommit(commitId = this.runtime.headId) {
    this.assertBound(); const archive = this.runtime.archive;
    if (!archive.commits[commitId]) commitId = readToken(commitId);
    const commit = archive.commits[commitId];
    if (!commit) fail('BROKEN_HISTORY', '找不到指定提交');
    const state = await restore(archive, commitId), graph = new EntityGraph(this.core.definition, state);
    return { commit: clone(commit), state, entities: [...graph.entities.values()].map(clone), references: clone(graph.refs) };
  }
  async preview(operations: Batch, authorInputs?: Json) {
    this.assertReady(); const before = this.runtime.getState(), baseHeadId = this.runtime.headId;
    const result = await this.core.execute(clone(operations), before, { source: 'user', authorInputs });
    return { ...result, baseHeadId, dataPatch: jsonpatch.compare(before.data, result.state.data), enginePatch: jsonpatch.compare(before.engineState, result.state.engineState) };
  }
  async compareCommits(beforeId: string, afterId: string) {
    const archive = this.runtime.archive;
    if (!archive.commits[beforeId]) beforeId = readToken(beforeId);
    if (!archive.commits[afterId]) afterId = readToken(afterId);
    const [before, after] = await Promise.all([restore(archive, beforeId), restore(archive, afterId)]);
    return { beforeId, afterId, dataPatch: jsonpatch.compare(before.data, after.data), enginePatch: jsonpatch.compare(before.engineState, after.engineState) };
  }
  getPending() { return this.runtime.exportPending(); }
  /**
   * After a failed save: retry quietly a few times before telling the player. Returns true once nothing is left
   * unsaved and the latest reply is processed.
   */
  private async retrySilently(error: unknown): Promise<boolean> {
    if (!this.runtime.pendingCount && !this.pendingImportError) return false;
    const why = describeError(error).message;
    for (const wait of [400, 1200, 3000]) {
      await new Promise(resolve => setTimeout(resolve, wait));
      if (this.disposed) return false;
      if (!this.runtime.pendingCount && !this.pendingImportError) break;
      try { await this.retryPending(); }
      catch (again) { this.record('AUTO_RETRY_FAILED', `自动重试保存没有成功：${describeError(again).message}`, 'warning'); continue; }
    }
    if (this.runtime.pendingCount || this.pendingImportError) return false;
    this.record('AUTO_RETRY_SAVED', `保存失败（${why}），已自动重试保存成功`);
    this.notify();
    return this.unprocessedReply() === undefined;
  }
  /** 重新处理变量: read the latest reply's operations again (a draft left unsaved is retried first). */
  async reprocessLatest(): Promise<Commit | undefined> {
    this.assertBound();
    if (this.runtime.pendingCount || this.pendingImportError) {
      const commit = await this.retryPending();
      if (this.unprocessedReply() === undefined) return commit;
    }
    const index = this.lastAssistantIndex();
    if (index < 0) fail('NO_REPLY', '还没有可处理的回复');
    if (!this.ready) fail('STATE_NOT_READY', this.reason || 'SOLVE 状态尚未就绪，可以先试「重建」');
    const message = this.context().chat[index]!;
    const commit = message.extra?.[this.storageKey]?.headId && this.runtime.getCommit(message.extra[this.storageKey].headId)
      ? await this.replayMessage(index) : await this.processMessage(index);
    this.record('REPROCESSED', `已重新处理楼层 ${index} 的变量操作`);
    return commit;
  }
  /**
   * 重建: forget any unsaved draft and rebuild the variables from what the chat file holds, then process the latest
   * reply if it was never processed. For a chat stuck after an error.
   */
  async rebuild(): Promise<void> {
    this.assertBound();
    this.operator?.abort();
    await this.enqueue(() => this.dropStalePending('玩家要求重建', 'rebuild'));
    this.checkAlignment();
    await this.syncVariableViews().catch(() => undefined);
    const left = this.unprocessedReply();
    if (left !== undefined) await this.processMessage(left);
    this.record('REBUILT', this.ready ? '已按聊天记录重建变量' : `已重建，但后续楼层还需要重放：${this.reason}`, this.ready ? 'info' : 'warning');
    this.notify();
  }
  /**
   * 单独生成变量: ask a model for the operations of one reply (when the story model left them out), write them into
   * the reply as its operation block, then process it (and replay the floors after it).
   */
  async generateOperations(request?: (prompt: string, signal: AbortSignal) => Promise<string>, index = this.lastAssistantIndex()): Promise<{ operations: number }> {
    this.assertBound();
    if (index < 0) fail('NO_REPLY', '还没有可处理的回复');
    if (this.runtime.pendingCount || this.pendingImportError) fail('PENDING_SAVE', '请先重试或放弃待保存草稿，再单独生成变量');
    const binding = this.adapter.binding(index);
    const { prompt, sourceText, sourceHead, runtime } = await this.enqueue(async () => {
      this.assertReady(); this.adapter.assertCurrent(binding);
      const runtime = this.runtime, sourceHead = runtime.headId, sourceText = this.context().chat[index]!.mes;
      const parent = this.findParent(index);
      if (parent !== sourceHead) await runtime.select(parent);
      try { return { prompt: this.operatorPrompt(index), sourceHead, sourceText, runtime }; }
      finally { if (parent !== sourceHead) await runtime.select(sourceHead); }
    });
    let output: string;
    if (!request) output = await this.requestOperator(prompt, index);
    else {
      if (this.operator) fail('OPERATOR_BUSY', '操作模型任务正在运行');
      const controller = new AbortController(); this.operator = controller;
      const started = performance.now(); this.record('OPERATOR_STARTED', `单独生成楼层 ${index} 的变量`);
      try {
        const timer = setTimeout(() => controller.abort(new Error('生成变量超时')), this.options.operatorTimeoutMs ?? 120_000);
        try { output = await request(prompt, controller.signal); } finally { clearTimeout(timer); }
      } finally { if (this.operator === controller) this.operator = undefined; }
      controller.signal.throwIfAborted();
      if (typeof output !== 'string' || !output.trim()) fail('OPERATOR_RESPONSE', '模型没有返回内容');
      this.record('OPERATOR_COMPLETED', `返回 ${output.length} 字符`, 'info', performance.now() - started);
    }
    const tags = this.blockTags === false ? DEFAULT_BLOCK_TAGS : this.blockTags;
    const operations = parseOperatorOutput(output, tags, details => {
      for (const skipped of details.skipped) this.record(skipped.code, `已跳过独立模型输出的第 ${skipped.block} 个操作块`, 'warning');
    });
    this.adapter.assertCurrent(binding);
    if (runtime !== this.runtime || sourceHead !== runtime.headId || this.queued || runtime.busy || runtime.pendingCount) {
      fail('HEAD_CHANGED', '生成期间变量已经变化，请重新生成');
    }
    if (sourceText !== this.context().chat[index]?.mes) fail('SOURCE_TEXT_CHANGED', '生成期间回复已改变，保留当前正文');
    const ctx = this.context(), message = ctx.chat[index]!;
    if (this.blockTags !== false) {
      // Keep the player's block; replace (or add) the model's.
      const mutual = tags.mutual ? new RegExp(`<${tags.mutual}>[\\s\\S]*?<\\/${tags.mutual}>`, 'u').exec(message.mes)?.[0] : undefined;
      const body = stripBlocks(message.mes, tags).trimEnd();
      message.mes = body + `\n<${tags.model}>\n${JSON.stringify(operations)}\n</${tags.model}>` + (mutual ? '\n' + mutual : '');
      if (Array.isArray(message.swipes) && typeof message.swipe_id === 'number') message.swipes[message.swipe_id] = message.mes;
      try { ctx.updateMessageBlock?.(index, message); } catch { /* the text is saved either way */ }
      await ctx.saveChat?.();
    }
    if (message.extra?.[this.storageKey]?.headId && this.runtime.getCommit(message.extra[this.storageKey].headId)) await this.replayFrom(index);
    else {
      await this.processMessage(index);
    }
    this.record('OPERATIONS_GENERATED', `楼层 ${index} 已写入 ${Array.isArray(operations) ? operations.length : 1} 组生成的变量操作`);
    return { operations: Array.isArray(operations) ? operations.length : 1 };
  }
  retryPending(): Promise<Commit | undefined> {
    let redo: { kind: 'model'; messageId: string } | undefined;
    return this.enqueue(async () => {
      const draft = this.runtime.exportPending()[0]; if (!draft) fail('NO_PENDING_SAVE', '没有待保存操作');
      try {
        const index = this.context().chat.findIndex(m => m.extra?.[this.storageKey]?.messageId === draft.binding.messageId);
        if (index < 0) fail('PENDING_CONFLICT', '待保存操作所属消息已不存在');
        const binding = this.adapter.binding(index);
        if (headKey(binding) !== headKey(draft.binding)) fail('PENDING_CONFLICT', '请切回待保存操作所属的回复版本');
        const first = draft.replayIds ? draft.archive.commits[draft.replayIds[0]!]! : draft.commit;
        const start = this.context().chat.findIndex(m => m.extra?.[this.storageKey]?.messageId === first.binding.messageId);
        if (start < 0 || (first.parentId && first.parentId !== this.findParent(start, undefined, true)))
          fail('PENDING_CONFLICT', '草稿上游回复已变化，请切回原候选后重试');
        if (draft.prepared) {
          const commit = await this.persist(() => this.runtime.savePrepared({ ...draft, binding }, this.context().chat[index]!.mes), false);
          this.readyState = true; this.reason = ''; this.checkAlignment(); return commit;
        }
        return await this.persist(() => this.runtime.submit(draft.commit.actions.at(-1)!, binding, draft.text, this.blockTags === false ? {} : { sourceText: this.context().chat[index]!.mes }));
      } catch (error) {
        if (!this.canRedoPending(error, draft)) throw error;
        redo = await this.dropStalePending(`重试保存时这份草稿已经过时（${describeError(error).message}）`);
        return undefined;
      }
    }).then(commit => {
      if (!redo) return commit;
      return this.redoReply(redo.messageId);
    });
  }
  /**
   * Only a model action can be recovered from the reply. A player edit exists
   * solely in the draft until its save is confirmed.
   */
  private canRedoPending(error: unknown, draft?: import('../types.js').SaveDraft): boolean {
    if (this.mode() !== 'in-band') return false;
    if (this.blockTags === false) return false;
    if (draft?.prepared || draft?.commit.actions.at(-1)?.source !== 'model') return false;
    return ['PENDING_TEXT_CHANGED', 'SOURCE_TEXT_CHANGED']
      .includes(describeError(error).code);
  }
  private async dropStalePending(why: string, mode: 'retry' | 'delete' | 'rebuild' = 'retry'): Promise<{ kind: 'model'; messageId: string } | undefined> {
    const draft = this.runtime.exportPending()[0];
    const lastAction = draft?.commit.actions.at(-1);
    const chat = this.context().chat, key = this.storageKey;
    const owner = draft && chat.find(m => m.extra?.[key]?.messageId === draft.binding.messageId ||
      m.swipe_info?.some(s => s.extra?.[key]?.messageId === draft.binding.messageId));
    const removed = mode === 'delete' && !owner;
    if (mode !== 'rebuild' && (this.pendingImportError || this.runtime.pendingCount > 1 || draft?.prepared ||
        (draft && !removed && (lastAction?.source !== 'model' || owner?.extra?.[key]?.swipeId !== draft.binding.swipeId))))
      fail('PENDING_CONFLICT', '仍有未保存的草稿，请切回原回复后重试，或明确放弃草稿');
    this.adapter.invalidate();
    const archive = this.adapter.loadMemory(); if (!archive) fail('BROKEN_HISTORY', '当前聊天缺少归档');
    preserveOrphanAncestors(archive, chat, key);
    let head: string, gap: number | undefined;
    try { head = this.findParent(chat.length, archive, true); }
    catch (error) {
      if (!(error instanceof SelectionGap) || mode !== 'rebuild') throw error;
      gap = error.index;
      head = this.findParent(gap, archive, true);
    }
    const restored = this.createRuntime(archive, head);
    await restored.ready(); this.assertBound();
    if (this.cache) await this.cache.savePendingForChat(this.runtime.sessionId, this.chatId, []);
    this.assertBound();
    this.runtime.invalidate(); this.runtime = restored; this.pendingImportError = undefined;
    this.readyState = true; this.reason = '';
    if (gap !== undefined) await this.autoHealFrom(gap);
    if (!removed && draft && !draft.prepared && lastAction?.source === 'model') {
      this.record('PENDING_REBUILT', `${why}；已放弃这份草稿，按当前聊天重建历史，再从回复正文重新处理`, 'warning');
      return { kind: 'model', messageId: draft.binding.messageId };
    }
    this.record('PENDING_REBUILT', `${why}；已按当前聊天重建历史`, 'warning');
    return undefined;
  }
  /** Process the reply that carried a dropped draft again, if it is still in the chat. */
  private async redoReply(messageId: string): Promise<Commit | undefined> {
    const index = this.context().chat.findIndex(m => m.extra?.[this.storageKey]?.messageId === messageId);
    if (index < 0) { this.record('PENDING_REBUILT', '草稿所属的回复已经不在聊天里，不需要重新处理'); return undefined; }
    return this.processMessage(index);
  }
  discardPending(): Promise<void> {
    return this.enqueue(async () => {
      if (this.runtime.busy) fail('RUNTIME_BUSY', '请等待写入完成');
      const draft = this.runtime.exportPending()[0];
      if (draft) {
        const file = await this.adapter.readFile();
        const remote = file ? archiveFromChat(file[0].chat_metadata ?? {}, file.slice(1) as import('./sillytavern.js').HostMessage[], this.storageKey) : undefined;
        if (remote?.commits[draft.commit.id]) {
          const index = this.context().chat.findIndex(m => m.extra?.[this.storageKey]?.messageId === draft.binding.messageId);
          const binding = this.adapter.binding(index);
          if (draft.prepared) {
            await this.persist(() => this.runtime.savePrepared({ ...draft, binding }, this.context().chat[index]!.mes), false);
            this.readyState = true; this.reason = ''; this.checkAlignment();
          } else await this.persist(() => this.runtime.submit(draft.commit.actions.at(-1)!, binding, draft.text, this.blockTags === false ? {} : { sourceText: this.context().chat[index]!.mes }));
          this.record('ALREADY_ARCHIVED', '该操作实际已保存，仅响应丢失；已恢复正式结果，不作为本地草稿放弃'); return;
        }
      }
      // Persist first: an unavailable database must not revive a discarded draft on refresh.
      if (this.cache) await this.cache.savePendingForChat(this.runtime.sessionId, this.chatId, []);
      this.runtime.discardPending(); this.pendingImportError = undefined; this.record('PENDING_DISCARDED', '已放弃本地待保存操作；正式聊天中的历史不受影响');
    });
  }
  cancelOperator(): void { this.operator?.abort(new Error('用户取消独立操作模型')); this.record('OPERATOR_CANCELLED', '已取消操作模型请求'); }
  refresh(): Promise<void> {
    return this.enqueue(async () => {
      if (this.runtime.pendingCount) fail('PENDING_SAVE', '请先重试或放弃待保存操作');
      let disk: Record<string, any> | undefined;
      const archive = this.nativeHistoryChanged ? this.adapter.loadMemory() : await this.adapter.load(meta => { disk = meta; }); this.assertBound();
      if (!archive || archive.definitionHash !== this.core.definition.fingerprint) fail('DEFINITION_MISMATCH', '无法用当前定义恢复此聊天');
      if (this.blockTags !== false) {
        const tags = this.blockTags;
        for (let i = 0; i < this.context().chat.length; i++) {
          const message = this.context().chat[i]!;
          const commit = archive.commits[message.extra?.[this.storageKey]?.headId];
          if (commit && commit.textDigest !== await hash(message.mes) && !operationsMatchCommit(message.mes, commit, tags)) fail('REPLAY_REQUIRED', '消息里的变量操作已变化，请使用重放，重新读取不能代替重放');
        }
      }
      const head = this.findParent(this.context().chat.length, archive);
      if (this.nativeHistoryChanged) { await this.adapter.reconcileNativeSave(archive); this.nativeHistoryChanged = false; }
      const next = this.createRuntime(archive, head); await next.ready(); this.assertBound();
      // The replacement has just checked the same shared certificates. Retire
      // the old Runtime without clearing the replacement's verification cache.
      this.runtime.invalidate(false); this.runtime = next; this.readyState = true; this.reason = '';
      // Only repair missing or stale views. Check both sides: another tab can
      // have superseded this page's selected revision on the same swipe.
      if (disk && await this.hasCurrentProjection(disk) && await this.hasCurrentProjection() &&
          archive.heads[headKey(archive.commits[head]!.binding)] === head &&
          await hash(archive) === await hash(this.adapter.loadMemory())) this.updateVariableSnapshot();
      else await this.syncVariableViews();
      this.record('RESTORE_COMPLETED', '当前选中历史已重新恢复');
    });
  }
  async validateArchive() {
    this.assertBound(); const archive = this.runtime.archive, results = [];
    for (const commitId of new Set(Object.values(archive.heads))) {
      const started = performance.now();
      try { await restore(archive, commitId); results.push({ commitId, valid: true, durationMs: performance.now() - started }); }
      catch (error) { results.push({ commitId, valid: false, durationMs: performance.now() - started, ...describeError(error) }); }
    }
    this.record('ARCHIVE_CHECKED', `已检查 ${results.length} 条历史链`, results.some(r => !r.valid) ? 'error' : 'info'); return results;
  }
  async rebuildCache(): Promise<void> {
    this.assertBound(); if (!this.cache) fail('CACHE_DISABLED', '当前未启用浏览器缓存');
    const archive = this.runtime.archive, head = this.runtime.headId;
    clearTimeout(this.cacheTimer); this.cacheTimer = undefined; await this.cacheJob; this.assertBound();
    await this.cache.clearSnapshots(); await this.cache.put(archive, head, await restore(archive, head), this.history);
    this.cacheError = undefined; this.record('CACHE_REBUILT', '已重建快照缓存，待保存草稿保留');
  }
  exportDebugReport(options: { includeState?: boolean; includeText?: boolean } = {}) {
    const report: Record<string, unknown> = { exportedAt: new Date().toISOString(), status: this.getStatus(), logs: this.journal.read(),
      performance: { samples: this.getPerformance(), verification: this.getVerificationStats() },
      history: this.getHistory(), messages: this.getMessages().map(({ text, ...meta }) => options.includeText ? { ...meta, text } : meta) };
    if (options.includeState) { try { report.state = this.runtime.getState(); } catch { report.state = null; } }
    return report;
  }
  dispose(): void {
    if (this.disposed) return;
    this.closeBatch(); this.savedRevision = undefined;
    this.selection = undefined;
    this.generationEpoch++; this.finalizingGeneration = false; this.releaseGeneration?.();
    clearTimeout(this.cacheTimer); this.cacheTimer = undefined;
    this.disposed = true; this.readyState = false; this.reason = '控制器已释放'; this.operator?.abort(); this.adapter.invalidate(); this.runtime?.invalidate();
    this.disposers.splice(0).reverse().forEach(fn => fn()); if (this.ownsCache) this.cache?.close();
    this.record('DISPOSED', this.reason); this.snapshot = undefined; this.readVersion = undefined; this.listeners.clear();
  }
}
export async function attachSillyTavern(definition: Definition, context: () => HostContext, options: AttachOptions = {}, fetcher: typeof fetch = fetch): Promise<SillyTavernController> {
  const core = new SolveCore(await compile(definition));
  const controller = new SillyTavernController(core, context, options, fetcher);
  try { return await controller.start(); } catch (error) { controller.dispose(); throw error; }
}
