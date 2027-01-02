import { applyAction, buildCommit, headKey, restore } from './history.js';
import { EntityLocator } from './entities.js';
import { at, assertJson, canonical, clone, fail, hash } from './json.js';
import { SolveCore } from './engine.js';
import type { Action, Archive, ArchiveAdapter, Binding, Commit, LogicalState, SaveDraft } from './types.js';
import { notifyCommitted } from './facets.js';
import { PerformanceTrace, measure } from './performance.js';
import { VerifiedHistory } from './verified-history.js';
import type { FacetDispatch } from './facets.js';
import { RuntimeIndexes, type EntityHistoryEntry, type FieldHistoryEntry, type HistoryQueryOptions } from './history-index.js';
import { hasAt, parseReadPath } from './read-index.js';

export type { EntityHistoryEntry, FieldHistoryEntry, HistoryIndexStats, HistoryQueryOptions, RuntimeIndexes } from './history-index.js';

export class SolveRuntime {
  private queue: Promise<unknown> = Promise.resolve();
  private pending = new Map<string, SaveDraft>();
  private currentState?: LogicalState;
  private currentHead: string;
  private epoch = 0;
  private queued = 0;
  private hookQueue: Promise<void> = Promise.resolve();
  private hookErrors: string[] = [];
  private hookQueued = 0;
  private revision = 0;
  private historyIndexes?: RuntimeIndexes;
  // Only the selected ancestry counts. A sibling swipe may legitimately use
  // the same action ID. Keep references to immutable commits, never state copies.
  private actionsByKey?: Map<string, Commit>;
  private selectedActions(): Map<string, Commit> {
    if (this.actionsByKey) return this.actionsByKey;
    const index = new Map<string, Commit>(), seen = new Set<string>();
    for (let cursor: string | null = this.currentHead; cursor;) {
      if (seen.has(cursor)) fail('HISTORY_CYCLE', '历史父链循环');
      seen.add(cursor);
      const record: Commit | undefined = this.currentArchive.commits[cursor];
      if (!record) fail('BROKEN_HISTORY', '动作索引缺少上游提交');
      const owner = headKey(record.binding);
      for (const action of record.actions) {
        const key = owner + ':' + action.actionId;
        if (!index.has(key)) index.set(key, record);
      }
      cursor = record.parentId;
    }
    return this.actionsByKey = index;
  }
  constructor(public readonly core: SolveCore, private currentArchive: Archive, headId: string, private adapter: ArchiveAdapter,
    private restoreState: typeof restore | undefined = undefined, private facetDispatch: FacetDispatch = {}, readonly performance = new PerformanceTrace(),
    readonly history = new VerifiedHistory({}, performance)) {
    this.currentHead = headId;
    if (core.definition.fingerprint !== currentArchive.definitionHash) fail('DEFINITION_MISMATCH', '会话绑定的定义已变化');
    this.currentArchive = clone(currentArchive);
  }
  get archive(): Archive { return clone(this.currentArchive); }
  headFor(binding: Pick<Binding, 'messageId' | 'swipeId'>): string | undefined { return this.currentArchive.heads[headKey(binding)]; }
  get commitCount(): number { return Object.keys(this.currentArchive.commits).length; }
  private readIndex?: EntityLocator;
  private requireState(): LogicalState {
    if (!this.currentState) fail('STATE_NOT_READY', 'SOLVE 状态尚未恢复');
    return this.currentState;
  }
  private setState(state: LogicalState | undefined): void {
    this.currentState = state; this.readIndex = undefined; this.revision++;
  }
  /** Resolves a read path. Plain paths and JSON Pointers never construct an entity index; @entity uses a lazy lightweight locator. */
  private readParts(state: LogicalState, path: string): string[] {
    const parsed = parseReadPath(path);
    if (parsed.kind === 'value') return parsed.parts;
    if (this.readIndex?.state !== state) this.readIndex = new EntityLocator(this.core.definition, state);
    return this.readIndex.resolve(parsed.path);
  }
  getValue(path: string): any {
    const state = this.requireState();
    return clone(at(state.data, this.readParts(state, path)));
  }
  /** Batch read in input order. Every returned value is a detached copy, exactly like getValue. */
  getValues(paths: string[]): any[] {
    if (!Array.isArray(paths)) fail('INVALID_ARGUMENT', 'paths 必须是路径数组');
    const state = this.requireState();
    return paths.map(path => clone(at(state.data, this.readParts(state, path))));
  }
  /** Own keys of the object/array at path (array indices as strings); primitives have no keys. */
  getKeys(path: string): string[] {
    const state = this.requireState(), value = at(state.data, this.readParts(state, path));
    if (Array.isArray(value)) return value.map((_, index) => String(index));
    if (value && typeof value === 'object') return Object.keys(value);
    return [];
  }
  /** Array length, string length, or own-key count of an object; other values have size 0. */
  getSize(path: string): number {
    const state = this.requireState(), value = at(state.data, this.readParts(state, path));
    if (Array.isArray(value) || typeof value === 'string') return value.length;
    if (value && typeof value === 'object') return Object.keys(value).length;
    return 0;
  }
  /** Detached array slice or string slice with the usual negative-index behavior. */
  getSlice(path: string, start?: number, end?: number): any {
    const state = this.requireState(), value = at(state.data, this.readParts(state, path));
    if (Array.isArray(value)) return clone(value.slice(start, end));
    if (typeof value === 'string') return value.slice(start, end);
    fail('INVALID_TARGET', '只能截取数组或字符串', path);
  }
  /** Existence read: false for a missing path under an existing parent; never throws for a missing leaf. */
  has(path: string): boolean {
    const state = this.requireState();
    return hasAt(state.data, this.readParts(state, path));
  }
  /** Strictly increases whenever the state observed by reads is replaced or invalidated. */
  getRevision(): number { return this.revision; }
  /** Lazily built field/entity history indexes. */
  get indexes(): RuntimeIndexes {
    return this.historyIndexes ??= new RuntimeIndexes(this.core.definition, () => this.currentArchive, () => this.currentHead);
  }
  getFieldHistory(path: string, options: HistoryQueryOptions = {}): FieldHistoryEntry[] { return this.indexes.field(path, options); }
  getEntityHistory(id: string, options: HistoryQueryOptions = {}): EntityHistoryEntry[] { return this.indexes.entity(id, options); }
  get headId(): string { return this.currentHead; }
  get busy(): boolean { return this.queued > 0; }
  get pendingCount(): number { return this.pending.size; }
  get sessionId(): string { return this.currentArchive.sessionId; }
  getHookErrors(): string[] { return [...this.hookErrors]; }
  get pendingHookCount(): number { return this.hookQueued; }
  async settledHooks(): Promise<void> { let current: Promise<void>; do { current = this.hookQueue; await current; } while (current !== this.hookQueue); }
  getCommit(commitId = this.currentHead): Commit | undefined { const value = this.currentArchive.commits[commitId]; return value ? clone(value) : undefined; }
  /** Alignment only needs IDs/parents. Never copy or expose entire Commit bodies. */
  historyLinks(): Map<string, string | null> { return new Map(Object.values(this.currentArchive.commits).map(commit => [commit.id, commit.parentId])); }
  /** A detached link for checking a selected reply without cloning its patches or state. */
  historyLink(id: string) {
    const c = this.currentArchive.commits[id];
    return c && { parentId: c.parentId, messageId: c.binding.messageId, swipeId: c.binding.swipeId, empty: !c.actions.length };
  }
  getState(): LogicalState {
    if (!this.currentState) fail('STATE_NOT_READY', 'SOLVE 状态尚未恢复');
    return clone(this.currentState);
  }
  async ready(): Promise<void> {
    const epoch = this.epoch, head = this.currentHead;
    const state = await (this.restoreState ? this.restoreState(this.currentArchive, head) : VerifiedHistory.recover(this.history, this.currentArchive, head));
    if (epoch !== this.epoch || head !== this.currentHead) fail('STALE_ACTION', '恢复期间选中历史已改变');
    this.setState(state);
  }
  async select(headId: string, stillSelected?: () => boolean): Promise<void> {
    const epoch = ++this.epoch;
    const state = await (this.restoreState ? this.restoreState(this.currentArchive, headId) : VerifiedHistory.recover(this.history, this.currentArchive, headId));
    if (epoch !== this.epoch) fail('STALE_SELECTION', '选中历史已经改变');
    if (stillSelected && !stillSelected()) return;
    this.actionsByKey = undefined;
    this.currentHead = headId; this.setState(state);
  }
  invalidate(clearHistory = true): void { this.epoch++; this.actionsByKey = undefined; this.setState(undefined); if (clearHistory) this.history.clear(); }
  submit(action: Action, binding: Binding, text: string, options: { expectedHead?: string; sourceText?: string } = {}): Promise<Commit> {
    const epoch = this.epoch;
    const expectedHead = options.expectedHead, sourceText = options.sourceText;
    // Clone at intake: callers cannot mutate a queued action or redirect a save.
    const input = clone(action), identity = clone(binding);
    assertJson(input);
    if (!input.actionId) return Promise.reject(new Error('动作必须有 actionId'));
    this.queued++;
    let committed: { commit: Commit; state: LogicalState } | undefined;
    const task = this.queue.then(async () => {
      if (epoch !== this.epoch) fail('STALE_ACTION', '聊天或回复版本已经改变');
      await this.adapter.assertCurrent(identity);
      if (epoch !== this.epoch) fail('STALE_ACTION', '身份检查期间选中历史已改变');
      if (expectedHead && this.currentHead !== expectedHead) fail('HEAD_CHANGED', '状态已变化，请重新提交');
      const key = `${headKey(identity)}:${input.actionId}`;
      const previous = this.selectedActions().get(key);
      if (previous) {
        const old = previous.actions.find(a => a.actionId === input.actionId)!;
        if (canonical(old) !== canonical(input)) fail('ACTION_ID_CONFLICT', '同一动作编号对应不同操作');
        return clone(previous);
      }
      let draft = this.pending.get(key);
      const retrying = Boolean(draft);
      if (draft) {
        if (canonical(draft.commit.actions.at(-1)) !== canonical(input)) fail('ACTION_ID_CONFLICT', '待保存动作内容不同');
        if (draft.expectedHead !== this.currentHead) fail('PENDING_CONFLICT', '待保存草稿基线已变化');
        if (draft.binding.chatId !== identity.chatId) fail('PENDING_CONFLICT', '待保存草稿不属于当前聊天');
        if (draft.sourceTextDigest && (sourceText === undefined || await hash(sourceText) !== draft.sourceTextDigest)) fail('PENDING_TEXT_CHANGED', '待保存动作的原正文已变化，不能覆盖');
        draft.binding = clone(identity); // refresh an ephemeral generation token after reload
      } else {
        // Do not accept a new mutation while an earlier unsaved result is pending.
        if (this.pending.size) fail('PENDING_SAVE', '上次操作尚未保存，请先重试或撤回');
        if (!this.currentState) await this.ready();
        const sameSwipeId = this.currentArchive.heads[headKey(identity)];
        const current = this.currentArchive.commits[this.currentHead]!;
        const revising = sameSwipeId === this.currentHead && current.binding.messageId === identity.messageId && current.binding.swipeId === identity.swipeId && current.actions.length > 0;
        const parentId = revising ? current.parentId : this.currentHead;
        // Same-Swipe revisions reuse their verified original parent. A certificate
        // is content-bound, so an old ID cannot hide edits to any ancestor.
        const base = !revising ? clone(this.currentState!) : parentId ? await measure(this.performance, 'runtime.base', () => VerifiedHistory.recover(this.history, this.currentArchive, parentId)) : clone(this.currentArchive.geneses[current.genesisId]!.state);
        if (epoch !== this.epoch || !this.currentState) fail('STALE_ACTION', '恢复基础状态期间选中历史已改变');
        const result = await measure(this.performance, 'runtime.action', () => applyAction(this.core, input, this.currentState!));
        if (epoch !== this.epoch) fail('STALE_ACTION', '计算期间聊天或回复版本已改变');
        const actions = revising ? [...current.actions, input] : [input];
        const feedback = revising ? [...current.feedback, ...result.feedback] : result.feedback;
        const aliases = revising ? { ...current.aliases, ...result.aliases } : result.aliases;
        const commit = await measure(this.performance, 'runtime.build', () => buildCommit(this.currentArchive, parentId, current.genesisId, base, result.state, identity, actions, feedback, aliases, text));
        if (epoch !== this.epoch) fail('STALE_ACTION', '归档准备期间选中历史已改变');
        // Existing records are immutable. Public reads and adapter calls still receive detached copies.
        const archive = { ...this.currentArchive, commits: { ...this.currentArchive.commits, [commit.id]: commit },
          heads: { ...this.currentArchive.heads, [headKey(identity)]: commit.id } };
        draft = { archive, commit, text, binding: identity, expectedHead: this.currentHead,
          ...(sourceText !== undefined ? { sourceTextDigest: await hash(sourceText) } : {}) };
        this.pending.set(key, draft);
      }
      await this.adapter.assertCurrent(identity);
      if (epoch !== this.epoch) fail('STALE_ACTION', '保存前选中历史已改变');
      await measure(this.performance, 'runtime.save', () => this.adapter.save(clone(draft!)));
      // Disk save succeeded: remove pending draft even if epoch/binding shifted meanwhile.
      if (epoch !== this.epoch) { this.pending.delete(key); fail('STALE_ACTION', '保存期间聊天或回复版本已改变；已写结果保留在原归属'); }
      try { await this.adapter.assertCurrent(identity); }
      catch (error) { this.pending.delete(key); throw error; }
      if (epoch !== this.epoch) { this.pending.delete(key); fail('STALE_ACTION', '保存确认期间选中历史已改变'); }
      const confirmedState = await measure(this.performance, 'runtime.confirm', () => VerifiedHistory.recover(this.history, draft!.archive, draft!.commit.id));
      if (epoch !== this.epoch) fail('STALE_ACTION', '保存恢复期间选中历史已改变');
      this.currentArchive = draft.archive; this.currentHead = draft.commit.id;
      // A normal revision carries all actions of the replaced head. A
      // recovered draft may carry a different archive, so rebuild on demand.
      if (retrying) this.actionsByKey = undefined;
      else if (this.actionsByKey) {
        const owner = headKey(draft.commit.binding);
        for (const action of draft.commit.actions) this.actionsByKey.set(owner + ':' + action.actionId, draft.commit);
      }
      this.setState(confirmedState);
      this.pending.delete(key);
      if (this.core.definition.facets?.some(facet => facet.runtimeHooks?.onStateCommitted)) committed = { commit: clone(draft.commit), state: clone(confirmedState) };
      return clone(draft.commit);
    });
    this.queue = task.catch(() => undefined);
    return task.finally(() => { this.queued--; }).then(result => {
      if (committed) {
        const event = committed;
        this.hookQueued++;
        this.hookQueue = this.hookQueue.then(async () => {
          if (epoch !== this.epoch) return;
          await notifyCommitted(this.core.definition, event.commit, event.state, this.sessionId, { ...this.facetDispatch, onError: error => {
            this.hookErrors.push(error instanceof Error ? error.message : String(error)); if (this.hookErrors.length > 100) this.hookErrors.shift();
            this.facetDispatch.onError?.(error);
          } });
        }).catch(error => { this.hookErrors.push(String(error)); }).finally(() => { this.hookQueued--; });
      }
      return result;
    });
  }
  discardPending(): void {
    if (this.busy) fail('RUNTIME_BUSY', '写入运行中不能撤回草稿');
    this.pending.clear();
  }
  /** Archive an already computed Replay result, including retries, without executing author functions again. */
  savePrepared(input: SaveDraft, sourceText: string): Promise<Commit> {
    const draft = clone(input), epoch = this.epoch;
    this.queued++;
    const task = this.queue.then(async () => {
      if (epoch !== this.epoch) fail('STALE_ACTION', '历史已改变');
      if (!draft.prepared || draft.expectedHead !== this.currentHead) fail('PENDING_CONFLICT', '重放候选基线已变化');
      if (draft.sourceTextDigest && draft.sourceTextDigest !== await hash(sourceText)) fail('PENDING_TEXT_CHANGED', '重放候选的原正文已变化');
      const key = `${headKey(draft.binding)}:prepared:${draft.commit.id}`;
      if (this.pending.size && !this.pending.has(key)) fail('PENDING_SAVE', '请先处理已有草稿');
      // Reuse the same structural checks as refresh recovery, before accepting a candidate.
      this.acceptPending([draft]);
      const state = await VerifiedHistory.recover(this.history, draft.archive, draft.commit.id);
      await this.adapter.assertCurrent(draft.binding);
      if (epoch !== this.epoch) fail('STALE_ACTION', '保存前历史已改变');
      await this.adapter.save(clone(draft));
      await this.adapter.assertCurrent(draft.binding);
      if (epoch !== this.epoch) fail('STALE_ACTION', '保存确认期间历史已改变');
      this.actionsByKey = undefined;
      this.currentArchive = draft.archive; this.currentHead = draft.commit.id; this.setState(state); this.pending.delete(key);
      return clone(draft.commit);
    });
    this.queue = task.catch(() => undefined); return task.finally(() => { this.queued--; });
  }
  // Persist these drafts locally for refresh recovery; they are never archived facts.
  exportPending(): SaveDraft[] { return clone([...this.pending.values()]); }
  importPending(drafts: SaveDraft[]): void {
    if (this.busy) fail('RUNTIME_BUSY', '运行中不能载入草稿');
    this.acceptPending(drafts);
  }
  private acceptPending(drafts: SaveDraft[]): void {
    for (const draft of drafts) {
      if (draft.archive.sessionId !== this.currentArchive.sessionId || draft.expectedHead !== this.currentHead) fail('PENDING_CONFLICT', '待保存草稿不属于当前会话基线');
      const action = draft.commit.actions.at(-1);
      if (!action && !draft.prepared) fail('PENDING_INVALID', '草稿没有动作');
      if (draft.archive.definitionHash !== this.currentArchive.definitionHash || canonical(draft.archive.commits[draft.commit.id]) !== canonical(draft.commit)
        || draft.archive.heads[headKey(draft.binding)] !== draft.commit.id || headKey(draft.commit.binding) !== headKey(draft.binding)
        || draft.commit.binding.chatId !== draft.binding.chatId) fail('PENDING_INVALID', '草稿身份或归档内容不一致');
      for (const [commitId, commit] of Object.entries(this.currentArchive.commits)) {
        if (!draft.archive.commits[commitId] || canonical(draft.archive.commits[commitId]) !== canonical(commit)) fail('PENDING_CONFLICT', '草稿缺少当前已存在的历史分支');
      }
      const changed = new Set([headKey(draft.binding)]);
      if (draft.replayIds) {
        if (!draft.prepared || !Array.isArray(draft.replayIds) || draft.replayIds.at(-1) !== draft.commit.id) fail('PENDING_INVALID', '重放草稿末端不一致');
        changed.clear();
        let parent: string | undefined;
        for (const id of draft.replayIds) {
          const revision = draft.archive.commits[id];
          if (!revision || revision.id !== id || revision.binding.chatId !== draft.binding.chatId
              || (parent ? revision.parentId !== parent : !revision.parentId || !this.currentArchive.commits[revision.parentId])) fail('PENDING_INVALID', '重放草稿父链不一致');
          const owner = headKey(revision.binding);
          const inserted = !this.currentArchive.heads[owner] && revision.actions.length === 1 &&
            revision.actions[0]?.source === 'model' && revision.actions[0]?.kind === 'operations';
          if ((!this.currentArchive.heads[owner] && !inserted) || changed.has(owner) || draft.archive.heads[owner] !== id) fail('PENDING_INVALID', '重放草稿楼层归属无效');
          changed.add(owner); parent = id;
        }
      }
      for (const [key, head] of Object.entries(this.currentArchive.heads)) {
        if (!changed.has(key) && draft.archive.heads[key] !== head) fail('PENDING_CONFLICT', '草稿的其他分支已过期');
      }
      this.pending.set(draft.prepared ? `${headKey(draft.binding)}:prepared:${draft.commit.id}` : `${headKey(draft.binding)}:${action!.actionId}`, clone(draft));
    }
  }
}
