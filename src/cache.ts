import { clone, fail, hash } from './json.js';
import { captureRestorePath, materializePath } from './history-restore.js';
import { archiveProof } from './history.js';
import type { Archive, LogicalState } from './types.js';
import { VerifiedHistory } from './verified-history.js';

interface Snapshot { commitId: string; stateHash: string; state: LogicalState; definitionHash: string; proof: string }
interface SnapshotMetadata { key: string; sessionId: string; namespace?: string; bytes: number; usedAt: number }
export interface CacheLimits { maxSnapshots?: number; maxBytes?: number; maxSnapshotsPerSession?: number }
export interface CacheStats { snapshots: number; estimatedBytes: number; pendingSessions: number; limits: Required<CacheLimits> }
const defaults: Required<CacheLimits> = { maxSnapshots: 64, maxBytes: 32 * 1024 * 1024, maxSnapshotsPerSession: 4 };
const snapshotStores = ['snapshots', 'snapshotMetadata'];
const NAMESPACE_KEY_PATTERN = /^[a-z][a-z0-9_-]{1,23}$/u;
function hasNonSolvePrefix(str: string): boolean {
  const idx = str.indexOf(':');
  if (idx <= 0) return false;
  const prefix = str.slice(0, idx);
  return prefix !== 'solve' && NAMESPACE_KEY_PATTERN.test(prefix);
}
function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
}
const isQuotaError = (error: unknown): boolean => typeof error === 'object' && error !== null && 'name' in error && error.name === 'QuotaExceededError';
/** Rebuildable snapshots have bounded capacity. Pending drafts are never evicted. */
export class IndexedDbCache {
  private history = new VerifiedHistory();
  private db?: IDBDatabase;
  private opening?: Promise<void>;
  private openEpoch = 0;
  readonly limits: Readonly<Required<CacheLimits>>;
  lastRestoreSource: 'snapshot' | 'archive' = 'archive';
  constructor(private factory: IDBFactory = indexedDB, private name = 'solve-cache-v05', limits: CacheLimits = {}, readonly namespace = 'solve') {
    if (!NAMESPACE_KEY_PATTERN.test(namespace)) fail('INVALID_NAMESPACE', `缓存命名空间无效：${namespace}`);
    const values = { ...defaults, ...limits };
    for (const value of Object.values(values)) if (!Number.isSafeInteger(value) || value < 0) fail('CACHE_LIMIT', '缓存容量必须是非负整数');
    this.limits = Object.freeze(values);
  }
  private scopedSessionId(sessionId: string): string {
    return this.namespace === 'solve' ? sessionId : `${this.namespace}:${sessionId}`;
  }
  private snapshotKey(sessionId: string, commitId: string): string {
    return `${this.scopedSessionId(sessionId)}:${commitId}`;
  }
  private pendingKey(sessionId: string): string {
    return this.scopedSessionId(sessionId);
  }
  private ownsMetadataRow(row: SnapshotMetadata): boolean {
    if (this.namespace !== 'solve') {
      return row.namespace === this.namespace
        || (row.namespace === undefined && row.key.startsWith(`${this.namespace}:`) && row.sessionId.startsWith(`${this.namespace}:`));
    }
    return row.namespace ? row.namespace === 'solve' : !hasNonSolvePrefix(row.sessionId);
  }
  private ownsSnapshotKey(key: string): boolean {
    if (this.namespace !== 'solve') return key.startsWith(`${this.namespace}:`);
    const first = key.indexOf(':');
    const second = first > 0 ? key.indexOf(':', first + 1) : -1;
    return !(second > first && hasNonSolvePrefix(key));
  }
  private ownsPendingKey(key: string): boolean {
    return this.namespace !== 'solve' ? key.startsWith(`${this.namespace}:`) : !hasNonSolvePrefix(key);
  }
  async open(): Promise<void> {
    if (this.db) return;
    if (this.opening) return this.opening;
    const epoch = this.openEpoch;
    this.opening = (async () => {
      const r = this.factory.open(this.name, 2);
      r.onupgradeneeded = () => {
        for (const store of [...snapshotStores, 'pending']) if (!r.result.objectStoreNames.contains(store)) r.result.createObjectStore(store);
        // Legacy snapshots have no size/recency metadata. Only rebuild these; preserve drafts.
        r.transaction!.objectStore('snapshots').clear();
      };
      const opened = await new Promise<IDBDatabase>((resolve, reject) => {
        let blocked = false;
        r.onerror = () => reject(r.error);
        r.onblocked = () => { blocked = true; reject(new Error('旧标签页占用缓存，请刷新旧标签页后重试；聊天归档仍可恢复')); };
        r.onsuccess = () => { if (blocked) r.result.close(); else resolve(r.result); };
      });
      if (epoch !== this.openEpoch) { opened.close(); return; }
      this.db = opened;
      this.db.onversionchange = () => this.close();
    })();
    try { await this.opening; } finally { this.opening = undefined; }
  }
  private async transaction<T>(stores: string | string[], mode: IDBTransactionMode, operation: (tx: IDBTransaction) => Promise<T>): Promise<T> {
    await this.open();
    const tx = this.db!.transaction(stores, mode);
    const done = new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('缓存事务失败')); });
    try {
      const result = await operation(tx);
      await done; return result;
    } catch (error) {
      try { tx.abort(); } catch { /* already completed/aborted */ }
      await done.catch(() => undefined);
      throw error;
    }
  }
  private async single<T>(store: string, mode: IDBTransactionMode, operation: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    return this.transaction(store, mode, tx => request(operation(tx.objectStore(store))));
  }
  private enforce(tx: IDBTransaction, rows: SnapshotMetadata[]): void {
    const valid: SnapshotMetadata[] = [];
    for (const row of rows) {
      if (!row || typeof row.key !== 'string' || typeof row.sessionId !== 'string' || typeof row.bytes !== 'number' || !Number.isFinite(row.bytes) || row.bytes < 0) {
        if (typeof row?.key === 'string' && this.ownsSnapshotKey(row.key)) { tx.objectStore('snapshots').delete(row.key); tx.objectStore('snapshotMetadata').delete(row.key); }
      } else if (this.ownsMetadataRow(row)) {
        valid.push(row);
      }
    }
    valid.sort((a, b) => (Number.isFinite(b.usedAt) ? b.usedAt : 0) - (Number.isFinite(a.usedAt) ? a.usedAt : 0) || a.key.localeCompare(b.key));
    let count = 0, bytes = 0;
    const sessions = new Map<string, number>();
    for (const row of valid) {
      const sessionCount = sessions.get(row.sessionId) ?? 0;
      if (count >= this.limits.maxSnapshots || sessionCount >= this.limits.maxSnapshotsPerSession || bytes + row.bytes > this.limits.maxBytes) {
        tx.objectStore('snapshots').delete(row.key); tx.objectStore('snapshotMetadata').delete(row.key);
      } else { count++; bytes += row.bytes; sessions.set(row.sessionId, sessionCount + 1); }
    }
  }
  async pruneSnapshots(): Promise<void> {
    await this.transaction(snapshotStores, 'readwrite', async tx => {
      this.enforce(tx, await request<SnapshotMetadata[]>(tx.objectStore('snapshotMetadata').getAll()));
    });
  }
  private async reclaimAndRetry(task: () => Promise<void>): Promise<void> {
    try { await task(); }
    catch (error) {
      if (!isQuotaError(error)) throw error;
      // Reclaim only expendable snapshots in this namespace, including when a draft needs room.
      await this.clearSnapshots(); await task();
    }
  }
  async put(archive: Archive, commitId: string, state: LogicalState, history = this.history): Promise<void> {
    // Freeze caller input before the first await so certification cannot race a mutation.
    const authority = clone(archive), candidate = clone(state), commit = authority.commits[commitId];
    if (!commit || await hash(candidate) !== commit.stateHash) fail('CACHE_STATE_MISMATCH', '快照与提交不符');
    if (!this.limits.maxSnapshots || !this.limits.maxBytes || !this.limits.maxSnapshotsPerSession) return;
    await VerifiedHistory.recover(history, authority, commitId);
    const snapshot: Snapshot = { commitId, stateHash: commit.stateHash, state: candidate, definitionHash: authority.definitionHash, proof: await archiveProof(authority, commitId) };
    const sessionId = this.scopedSessionId(authority.sessionId);
    const key = this.snapshotKey(authority.sessionId, commitId), bytes = new TextEncoder().encode(JSON.stringify(snapshot) + key).byteLength;
    if (bytes > this.limits.maxBytes) return;
    await this.reclaimAndRetry(() => this.transaction(snapshotStores, 'readwrite', async tx => {
      const metadata = tx.objectStore('snapshotMetadata'), rows = await request<SnapshotMetadata[]>(metadata.getAll());
      const owned = rows.filter(item => item && typeof item.key === 'string' && typeof item.sessionId === 'string' && this.ownsMetadataRow(item));
      const row: SnapshotMetadata = { key, sessionId, namespace: this.namespace, bytes, usedAt: Math.max(Date.now(), ...owned.map(item => Number.isFinite(item.usedAt) ? item.usedAt + 1 : 0)) };
      tx.objectStore('snapshots').put(snapshot, key); metadata.put(row, key);
      this.enforce(tx, [...rows.filter(item => item?.key !== key), row]);
    }));
  }
  private async nearestSnapshot(archive: Archive, commitId: string): Promise<LogicalState | undefined> {
    const session = this.scopedSessionId(archive.sessionId);
    const rows = await this.single<SnapshotMetadata[]>('snapshotMetadata', 'readonly', s => s.getAll());
    const keys = new Set(rows.filter(r => r?.sessionId === session && this.ownsMetadataRow(r)).map(r => r.key));
    if (!keys.size) return;
    const path = captureRestorePath(archive, commitId);
    for (let i = path.chain.length - 2; i >= 0; i--) {
      const ancestor = path.chain[i]!, key = this.snapshotKey(archive.sessionId, ancestor.id);
      if (!keys.has(key)) continue;
      const cached = await this.single<Snapshot | undefined>('snapshots', 'readonly', s => s.get(key));
      if (cached?.commitId !== ancestor.id || cached.definitionHash !== archive.definitionHash || cached.stateHash !== ancestor.stateHash
          || cached.proof !== await archiveProof(archive, ancestor.id) || await hash(cached.state) !== ancestor.stateHash) continue;
      return materializePath(path, i + 1, cached.state);
    }
  }
  async restore(archive: Archive, commitId: string, history = this.history): Promise<LogicalState> {
    const authority = clone(archive);
    try {
      const key = this.snapshotKey(authority.sessionId, commitId);
      const cached = await this.single<Snapshot | undefined>('snapshots', 'readonly', s => s.get(key)), commit = authority.commits[commitId];
      if (cached && commit && cached.commitId === commitId && cached.proof === await archiveProof(authority, commitId) && cached.definitionHash === authority.definitionHash && cached.stateHash === commit.stateHash && await hash(cached.state) === commit.stateHash) {
        try {
          await this.transaction(snapshotStores, 'readwrite', async tx => {
            const store = tx.objectStore('snapshotMetadata'), rows = await request<SnapshotMetadata[]>(store.getAll()), row = rows.find(item => item?.key === key && this.ownsMetadataRow(item));
            if (row) {
              const owned = rows.filter(item => item && typeof item.key === 'string' && typeof item.sessionId === 'string' && this.ownsMetadataRow(item));
              row.usedAt = Math.max(Date.now(), ...owned.map(item => Number.isFinite(item.usedAt) ? item.usedAt + 1 : 0));
              store.put(row, key); this.enforce(tx, rows);
            }
          });
        } catch { /* Bookkeeping cannot invalidate a verified restore. */ }
        this.lastRestoreSource = 'snapshot'; return clone(cached.state);
      }
      const partial = await this.nearestSnapshot(authority, commitId);
      if (partial) { this.lastRestoreSource = 'snapshot'; return partial; }
    } catch { /* A cache failure must not make a valid chat unrecoverable. */ }
    this.lastRestoreSource = 'archive'; return VerifiedHistory.recover(history, authority, commitId);
  }
  async savePending(sessionId: string, drafts: unknown): Promise<void> {
    const value = clone(drafts), key = this.pendingKey(sessionId);
    if (Array.isArray(value) && !value.length) { await this.single('pending', 'readwrite', s => s.delete(key)); return; }
    await this.reclaimAndRetry(async () => { await this.single('pending', 'readwrite', s => s.put(value, key)); });
  }
  async savePendingForChat(sessionId: string, chatId: string, drafts: unknown[]): Promise<void> {
    const existing = await this.loadPending<unknown[]>(sessionId);
    const foreign = Array.isArray(existing)
      ? existing.filter((entry: any) => entry && typeof entry === 'object' && typeof entry.binding?.chatId === 'string' && entry.binding.chatId !== chatId)
      : [];
    await this.savePending(sessionId, [...foreign, ...drafts]);
  }
  async loadPending<T>(sessionId: string): Promise<T | undefined> { return this.single('pending', 'readonly', s => s.get(this.pendingKey(sessionId))); }
  async getStats(): Promise<CacheStats> {
    return this.transaction(['snapshotMetadata', 'pending'], 'readonly', async tx => {
      const [rows, pendingKeys] = await Promise.all([request<SnapshotMetadata[]>(tx.objectStore('snapshotMetadata').getAll()), request<IDBValidKey[]>(tx.objectStore('pending').getAllKeys())]);
      const owned = rows.filter(row => row && typeof row.key === 'string' && typeof row.sessionId === 'string' && this.ownsMetadataRow(row));
      const pendingSessions = pendingKeys.filter(key => this.ownsPendingKey(String(key))).length;
      return { snapshots: owned.length, estimatedBytes: owned.reduce((sum, row) => sum + (Number.isFinite(row?.bytes) ? row.bytes : 0), 0), pendingSessions, limits: { ...this.limits } };
    });
  }
  private async deleteScopedSnapshots(tx: IDBTransaction): Promise<void> {
    const metaStore = tx.objectStore('snapshotMetadata'), snapStore = tx.objectStore('snapshots');
    const [rows, snapKeys] = await Promise.all([
      request<SnapshotMetadata[]>(metaStore.getAll()),
      request<IDBValidKey[]>(snapStore.getAllKeys()),
    ]);
    const deleteMetaKeys = new Set<string>();
    const otherOwnedKeys = new Set<string>();
    for (const row of rows) {
      if (row && typeof row.key === 'string' && typeof row.sessionId === 'string') {
        if (this.ownsMetadataRow(row)) deleteMetaKeys.add(row.key);
        else otherOwnedKeys.add(row.key);
      } else if (row && typeof row.key === 'string' && typeof row.sessionId !== 'string' && this.ownsSnapshotKey(row.key)) {
        deleteMetaKeys.add(row.key);
      }
    }
    for (const key of deleteMetaKeys) { metaStore.delete(key); snapStore.delete(key); }
    for (const rawKey of snapKeys) {
      const key = String(rawKey);
      if (!otherOwnedKeys.has(key) && this.ownsSnapshotKey(key)) snapStore.delete(rawKey);
    }
  }
  async clearSnapshots(): Promise<void> {
    await this.transaction(snapshotStores, 'readwrite', async tx => { await this.deleteScopedSnapshots(tx); });
  }
  /** Explicitly clears snapshots AND drafts within this namespace only. */
  async clear(): Promise<void> {
    await this.transaction([...snapshotStores, 'pending'], 'readwrite', async tx => {
      await this.deleteScopedSnapshots(tx);
      const pendingStore = tx.objectStore('pending');
      const keys = await request<IDBValidKey[]>(pendingStore.getAllKeys());
      for (const rawKey of keys) if (this.ownsPendingKey(String(rawKey))) pendingStore.delete(rawKey);
    });
  }
  close(): void { this.openEpoch++; this.db?.close(); this.db = undefined; this.history.clear(); }
}
