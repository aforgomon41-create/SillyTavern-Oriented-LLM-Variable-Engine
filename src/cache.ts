import { clone, fail, hash } from './json.js';
import { captureRestorePath, materializePath } from './history-restore.js';
import { archiveProof } from './history.js';
import type { Archive, LogicalState } from './types.js';
import { VerifiedHistory } from './verified-history.js';
import {
  CACHE_DB_VERSION, CACHE_STORES, COUNTER_INDEXES, METADATA_INDEXES, MIGRATION_KEY,
  NAMESPACE_KEY_PATTERN, globalProtectionKeys, hasNonSolvePrefix, isNamespaceCounter,
  isSessionCounter, namespaceCounterKey, namespaceFromPrefixedKey, normalizeMetadataRow,
  sessionCounterKey, sessionEvictionVictims,
} from './cache-store.js';
import type {
  CacheLimits, CacheStats, NamespaceCounter, SessionCounter, Snapshot, SnapshotMetadata,
} from './cache-store.js';
export type { CacheLimits, CacheStats } from './cache-store.js';

const defaults: Required<CacheLimits> = {
  maxSnapshots: 4096,
  maxBytes: 256 * 1024 * 1024,
  maxSnapshotsPerSession: 4096,
  maxBytesPerSession: 64 * 1024 * 1024,
};
/** Snapshots may use at most half of the currently available browser quota. */
const QUOTA_SHARE = 0.5;
const QUOTA_REFRESH_MS = 30_000;
const COUNT_CLEANUP_WATERMARK = 32;
const BYTE_CLEANUP_WATERMARK = 1024 * 1024;
const LEGACY_COUNTER_PREFIX = '\u0000solve-cache-counter:';
const LEGACY_MIGRATION_KEY = '\u0000solve-legacy-migration';

function cleanupTarget(limit: number, watermark: number): number {
  if (limit < watermark) return limit;
  return Math.max(0, limit - Math.floor(limit / 8));
}
function request<T>(result: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    result.onsuccess = () => resolve(result.result);
    result.onerror = () => reject(result.error);
  });
}
const isQuotaError = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'name' in error && error.name === 'QuotaExceededError';
function ensureIndexes(store: IDBObjectStore, definitions: readonly (readonly [string, string | string[]])[]): void {
  for (const [name, keyPath] of definitions) if (!store.indexNames.contains(name)) store.createIndex(name, keyPath);
}
function upgradeSchema(db: IDBDatabase, transaction: IDBTransaction, oldVersion: number): void {
  for (const name of CACHE_STORES) if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
  ensureIndexes(transaction.objectStore('snapshotMetadata'), METADATA_INDEXES);
  ensureIndexes(transaction.objectStore('cacheCounters'), COUNTER_INDEXES);
  // v2 rows are migrated after the versionchange transaction commits. The marker
  // is written synchronously here, so opening cannot expose half-built indexes.
  if (oldVersion > 0 && oldVersion < CACHE_DB_VERSION) {
    transaction.objectStore('cacheCounters').put({ key: MIGRATION_KEY, from: oldVersion }, MIGRATION_KEY);
  }
}

/** Rebuildable snapshots have bounded capacity. Pending drafts are never evicted. */
export class IndexedDbCache {
  private history = new VerifiedHistory();
  private db?: IDBDatabase;
  private opening?: Promise<void>;
  private openEpoch = 0;
  private pendingTouches = new Set<Promise<void>>();
  private quotaBytes?: number;
  private quotaCheckedAt = 0;
  private quotaCheck?: Promise<void>;
  private hasCounterStore = true;
  private legacySchema = false;
  readonly limits: Readonly<Required<CacheLimits>>;
  lastRestoreSource: 'snapshot' | 'archive' = 'archive';
  constructor(private factory: IDBFactory = indexedDB, private name = 'solve-cache-v05', limits: CacheLimits = {}, readonly namespace = 'solve') {
    if (!NAMESPACE_KEY_PATTERN.test(namespace)) fail('INVALID_NAMESPACE', `缓存命名空间无效：${namespace}`);
    const values: Required<CacheLimits> = {
      maxSnapshots: limits.maxSnapshots ?? defaults.maxSnapshots,
      maxBytes: limits.maxBytes ?? defaults.maxBytes,
      maxSnapshotsPerSession: limits.maxSnapshotsPerSession ?? defaults.maxSnapshotsPerSession,
      maxBytesPerSession: limits.maxBytesPerSession ?? defaults.maxBytesPerSession,
    };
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
  private isOwnedMetadata(value: unknown): value is SnapshotMetadata {
    if (!value || typeof value !== 'object') return false;
    const row = value as Partial<SnapshotMetadata>;
    return typeof row.key === 'string' && typeof row.sessionId === 'string'
      && typeof row.commitId === 'string' && typeof row.namespace === 'string'
      && typeof row.bytes === 'number' && Number.isFinite(row.bytes) && row.bytes >= 0
      && typeof row.usedAt === 'number' && Number.isFinite(row.usedAt)
      && this.ownsMetadataRow(row as SnapshotMetadata);
  }
  private ownsPendingKey(key: string): boolean {
    return this.namespace !== 'solve' ? key.startsWith(`${this.namespace}:`) : !hasNonSolvePrefix(key);
  }
  async open(): Promise<void> {
    if (this.db) return;
    if (this.opening) return this.opening;
    const epoch = this.openEpoch;
    this.opening = (async () => {
      const opening = this.factory.open(this.name, CACHE_DB_VERSION);
      opening.onupgradeneeded = event => upgradeSchema(opening.result, opening.transaction!, event.oldVersion);
      const opened = await new Promise<IDBDatabase>((resolve, reject) => {
        let blocked = false;
        opening.onerror = () => reject(opening.error);
        opening.onblocked = () => { blocked = true; reject(new Error('旧标签页占用缓存，请刷新旧标签页后重试；聊天归档仍可恢复')); };
        opening.onsuccess = () => { if (blocked) opening.result.close(); else resolve(opening.result); };
      });
      if (epoch !== this.openEpoch) { opened.close(); return; }
      this.db = opened;
      this.db.onversionchange = () => this.close();
      this.hasCounterStore = opened.objectStoreNames.contains('cacheCounters');
      this.legacySchema = !this.hasCounterStore;
      try {
        if (this.legacySchema) await this.migrateLegacySchema();
        else await this.migrateIfNeeded();
        await this.rawTransaction(CACHE_STORES, 'readwrite', async tx => {
          await this.readOrRepairNamespaceCounter(tx, this.namespace);
        });
        await this.checkQuota();
      } catch (error) {
        if (this.db === opened) { opened.close(); this.db = undefined; }
        throw error;
      }
    })();
    try { await this.opening; } finally { this.opening = undefined; }
  }
  private async rawTransaction<T>(stores: string | readonly string[], mode: IDBTransactionMode,
    operation: (tx: IDBTransaction) => Promise<T>): Promise<T> {
    const requested = typeof stores === 'string' ? [stores] : [...stores];
    const names = this.hasCounterStore ? requested
      : [...new Set(requested.map(name => name === 'cacheCounters' ? 'snapshotMetadata' : name))];
    const tx = this.db!.transaction(names, mode);
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('缓存事务失败'));
    });
    try {
      const result = await operation(tx);
      await done; return result;
    } catch (error) {
      try { tx.abort(); } catch { /* already completed/aborted */ }
      await done.catch(() => undefined);
      throw error;
    }
  }
  private async transaction<T>(stores: string | readonly string[], mode: IDBTransactionMode,
    operation: (tx: IDBTransaction) => Promise<T>): Promise<T> {
    await this.open();
    return this.rawTransaction(stores, mode, operation);
  }
  private counterStore(tx: IDBTransaction): IDBObjectStore {
    return tx.objectStore(this.hasCounterStore ? 'cacheCounters' : 'snapshotMetadata');
  }
  private counterKey(key: string): string {
    return this.hasCounterStore ? key : `${LEGACY_COUNTER_PREFIX}${key}`;
  }
  /**
   * Old v2 databases already carry the public version number but have no
   * counter store or secondary indexes. Keep that version stable so older tabs
   * and tests can still open it; normalize rows and keep counters under
   * reserved metadata keys. New databases take the indexed path.
   */
  private async migrateLegacySchema(): Promise<void> {
    await this.rawTransaction(['snapshots', 'snapshotMetadata', 'pending'], 'readwrite', async tx => {
      const metadata = tx.objectStore('snapshotMetadata'), snapshots = tx.objectStore('snapshots');
      const pending = tx.objectStore('pending');
      if (await request<unknown>(metadata.get(LEGACY_MIGRATION_KEY))) return;
      const snapshotKeys = new Set((await request<IDBValidKey[]>(snapshots.getAllKeys())).map(String));
      const rawRows = await request<unknown[]>(metadata.getAll());
      const namespaces = new Map<string, NamespaceCounter>();
      const sessions = new Map<string, SessionCounter>();
      const namespaceStats = (namespace: string): NamespaceCounter => {
        let row = namespaces.get(namespace);
        if (!row) {
          row = { key: namespaceCounterKey(namespace), kind: 'namespace', namespace, snapshots: 0, bytes: 0, pendingSessions: 0, clock: 0 };
          namespaces.set(namespace, row);
        }
        return row;
      };
      for (const raw of rawRows) {
        const row = normalizeMetadataRow(raw);
        if (!row || !snapshotKeys.has(row.key)) {
          if (row) await request(metadata.delete(row.key));
          continue;
        }
        const stored = await request<Snapshot | undefined>(snapshots.get(row.key));
        if (!stored || typeof stored !== 'object') {
          await request(metadata.delete(row.key));
          await request(snapshots.delete(row.key));
          continue;
        }
        if (row.proof === undefined && typeof stored.proof === 'string') row.proof = stored.proof;
        if (row.stateHash === undefined && typeof stored.stateHash === 'string') row.stateHash = stored.stateHash;
        if (row.definitionHash === undefined && typeof stored.definitionHash === 'string') row.definitionHash = stored.definitionHash;
        await request(metadata.put(row, row.key));
        const ns = namespaceStats(row.namespace);
        ns.snapshots++; ns.bytes += row.bytes; ns.clock = Math.max(ns.clock, row.usedAt);
        const sessionKey = sessionCounterKey(row.namespace, row.sessionId);
        let session = sessions.get(sessionKey);
        if (!session) {
          session = { key: sessionKey, kind: 'session', namespace: row.namespace, sessionId: row.sessionId, snapshots: 0, bytes: 0 };
          sessions.set(sessionKey, session);
        }
        session.snapshots++; session.bytes += row.bytes;
      }
      const pendingKeys = await request<IDBValidKey[]>(pending.getAllKeys());
      for (const raw of pendingKeys) {
        const namespace = namespaceFromPrefixedKey(String(raw));
        if (NAMESPACE_KEY_PATTERN.test(namespace)) namespaceStats(namespace).pendingSessions++;
      }
      for (const row of namespaces.values()) await request(metadata.put(row, this.counterKey(row.key)));
      for (const row of sessions.values()) await request(metadata.put(row, this.counterKey(row.key)));
      await request(metadata.put({ key: LEGACY_MIGRATION_KEY, version: CACHE_DB_VERSION }, LEGACY_MIGRATION_KEY));
    });
  }
  private async migrateIfNeeded(): Promise<void> {
    await this.rawTransaction(CACHE_STORES, 'readwrite', async tx => {
      const counters = tx.objectStore('cacheCounters');
      const marker = await request<{ key: string; from: number } | undefined>(counters.get(MIGRATION_KEY));
      if (!marker || typeof marker.from !== 'number') return;
      const from = marker.from;
      const snapshots = tx.objectStore('snapshots'), metadata = tx.objectStore('snapshotMetadata');
      const pending = tx.objectStore('pending');
      await request(counters.clear());
      const namespaces = new Map<string, NamespaceCounter>();
      const sessions = new Map<string, SessionCounter>();
      const namespaceStats = (namespace: string): NamespaceCounter => {
        let row = namespaces.get(namespace);
        if (!row) {
          row = { key: namespaceCounterKey(namespace), kind: 'namespace', namespace, snapshots: 0, bytes: 0, pendingSessions: 0, clock: 0 };
          namespaces.set(namespace, row);
        }
        return row;
      };
      const addSnapshot = (row: SnapshotMetadata): void => {
        const ns = namespaceStats(row.namespace);
        ns.snapshots++; ns.bytes += row.bytes; ns.clock = Math.max(ns.clock, row.usedAt);
        const key = sessionCounterKey(row.namespace, row.sessionId);
        let session = sessions.get(key);
        if (!session) {
          session = { key, kind: 'session', namespace: row.namespace, sessionId: row.sessionId, snapshots: 0, bytes: 0 };
          sessions.set(key, session);
        }
        session.snapshots++; session.bytes += row.bytes;
      };

      if (from < 2) {
        // v1 snapshots had no size/recency metadata. They are disposable; drafts are not.
        await request(snapshots.clear());
        await request(metadata.clear());
      } else {
        const allRows = await request<unknown[]>(metadata.getAll());
        const snapshotKeys = new Set((await request<IDBValidKey[]>(snapshots.getAllKeys())).map(String));
        for (const raw of allRows) {
          const row = normalizeMetadataRow(raw);
          if (!row || !snapshotKeys.has(row.key)) {
            if (row) await request(metadata.delete(row.key));
            continue;
          }
          const stored = await request<Snapshot | undefined>(snapshots.get(row.key));
          if (!stored || typeof stored !== 'object') {
            await request(metadata.delete(row.key));
            await request(snapshots.delete(row.key));
            continue;
          }
          // Old metadata did not duplicate these fields. Copy them from the
          // already-stored snapshot so the candidate fast path works after migration.
          if (row.proof === undefined && typeof stored.proof === 'string') row.proof = stored.proof;
          if (row.stateHash === undefined && typeof stored.stateHash === 'string') row.stateHash = stored.stateHash;
          if (row.definitionHash === undefined && typeof stored.definitionHash === 'string') row.definitionHash = stored.definitionHash;
          await request(metadata.put(row, row.key));
          addSnapshot(row);
        }
      }

      const pendingKeys = await request<IDBValidKey[]>(pending.getAllKeys());
      for (const raw of pendingKeys) {
        const namespace = namespaceFromPrefixedKey(String(raw));
        if (!NAMESPACE_KEY_PATTERN.test(namespace)) continue;
        namespaceStats(namespace).pendingSessions++;
      }
      for (const row of namespaces.values()) await request(counters.put(row, this.counterKey(row.key)));
      for (const row of sessions.values()) await request(counters.put(row, this.counterKey(row.key)));
      await request(counters.delete(MIGRATION_KEY));
    });
  }

  private async namespaceRows(tx: IDBTransaction, namespace: string): Promise<SnapshotMetadata[]> {
    const metadata = tx.objectStore('snapshotMetadata');
    let rawRows: unknown[];
    if (metadata.indexNames.contains('byNamespace')) {
      const index = metadata.index('byNamespace'), rowCount = await request(index.count(namespace));
      rawRows = rowCount ? await request<unknown[]>(index.getAll(namespace)) : [];
    } else {
      // Legacy v2 databases keep their version and therefore cannot gain new
      // indexes. They still use normalized rows, but this branch scans metadata.
      rawRows = await request<unknown[]>(metadata.getAll());
    }
    return rawRows.filter((row): row is SnapshotMetadata => this.isOwnedMetadata(row) && row.namespace === namespace);
  }
  private async sessionRows(tx: IDBTransaction, namespace: string, sessionId: string): Promise<SnapshotMetadata[]> {
    const metadata = tx.objectStore('snapshotMetadata');
    let rawRows: unknown[];
    if (metadata.indexNames.contains('byNamespaceSession')) {
      const index = metadata.index('byNamespaceSession'), range = [namespace, sessionId];
      const rowCount = await request(index.count(range));
      rawRows = rowCount ? await request<unknown[]>(index.getAll(range)) : [];
    } else if (typeof IDBKeyRange !== 'undefined') {
      // Existing v2 stores already key rows by "session:commit". ':' is
      // followed by ';' in IndexedDB's string ordering, so the upper bound
      // excludes other sessions even if their names share a common prefix.
      rawRows = await request<unknown[]>(metadata.getAll(IDBKeyRange.bound(sessionId + ':', sessionId + ';', false, true)));
    } else {
      rawRows = await request<unknown[]>(metadata.getAll());
    }
    return rawRows.filter((row): row is SnapshotMetadata =>
      this.isOwnedMetadata(row) && row.namespace === namespace && row.sessionId === sessionId);
  }

  /** Rebuild one namespace counter from its indexed rows only when the counter is missing. */
  private async readOrRepairNamespaceCounter(tx: IDBTransaction, namespace: string): Promise<NamespaceCounter> {
    const counters = this.counterStore(tx), key = namespaceCounterKey(namespace), storageKey = this.counterKey(key);
    const existing = await request<unknown>(counters.get(storageKey));
    if (isNamespaceCounter(existing) && existing.namespace === namespace) return existing;
    const rows = await this.namespaceRows(tx, namespace);
    let bytes = 0, clock = 0;
    const sessions = new Map<string, SessionCounter>();
    for (const row of rows) {
      bytes += row.bytes; clock = Math.max(clock, row.usedAt);
      const sessionKey = sessionCounterKey(namespace, row.sessionId);
      let session = sessions.get(sessionKey);
      if (!session) {
        session = { key: sessionKey, kind: 'session', namespace, sessionId: row.sessionId, snapshots: 0, bytes: 0 };
        sessions.set(sessionKey, session);
      }
      session.snapshots++; session.bytes += row.bytes;
    }
    const pending = tx.objectStore('pending');
    const pendingCount = await request(pending.count());
    const pendingKeys = pendingCount ? await request<IDBValidKey[]>(pending.getAllKeys()) : [];
    const pendingSessions = pendingKeys.filter(raw => namespaceFromPrefixedKey(String(raw)) === namespace).length;
    const counter: NamespaceCounter = {
      key, kind: 'namespace', namespace, snapshots: rows.length, bytes, pendingSessions, clock,
    };
    await request(counters.put(counter, storageKey));
    for (const session of sessions.values()) await request(counters.put(session, this.counterKey(session.key)));
    return counter;
  }
  private async readOrRepairSessionCounter(tx: IDBTransaction, namespace: string, sessionId: string): Promise<SessionCounter> {
    const counters = this.counterStore(tx), key = sessionCounterKey(namespace, sessionId), storageKey = this.counterKey(key);
    const existing = await request<unknown>(counters.get(storageKey));
    if (isSessionCounter(existing) && existing.namespace === namespace && existing.sessionId === sessionId) return existing;
    const rows = await this.sessionRows(tx, namespace, sessionId);
    const counter: SessionCounter = {
      key, kind: 'session', namespace, sessionId, snapshots: rows.length,
      bytes: rows.reduce((sum, row) => sum + row.bytes, 0),
    };
    await request(counters.put(counter, storageKey));
    return counter;
  }
  private async removeSessionCounters(tx: IDBTransaction, namespace: string): Promise<void> {
    const counters = this.counterStore(tx);
    const rows = counters.indexNames.contains('byNamespace')
      ? await request<unknown[]>(counters.index('byNamespace').getAll(namespace))
      : await request<unknown[]>(counters.getAll());
    for (const row of rows) {
      if (isSessionCounter(row) && row.namespace === namespace) await request(counters.delete(this.counterKey(row.key)));
    }
  }

  private effectiveLimits(): Required<CacheLimits> {
    const configured = this.limits;
    const maxBytes = this.quotaBytes === undefined ? configured.maxBytes : Math.min(configured.maxBytes, this.quotaBytes);
    return {
      ...configured,
      maxBytes,
      maxBytesPerSession: Math.min(configured.maxBytesPerSession, maxBytes),
    };
  }
  private async checkQuota(force = false): Promise<void> {
    if (!force && Date.now() - this.quotaCheckedAt < QUOTA_REFRESH_MS) return;
    if (this.quotaCheck) return this.quotaCheck;
    this.quotaCheck = (async () => {
      let nextCheckedAt = 0;
      try {
        const storage = globalThis.navigator?.storage;
        if (!storage || typeof storage.estimate !== 'function') { this.quotaBytes = undefined; return; }
        const estimate = await storage.estimate();
        const quota = estimate.quota;
        if (typeof quota !== 'number' || !Number.isFinite(quota) || quota < 0) { this.quotaBytes = undefined; return; }
        const rawUsage = estimate.usage;
        const usage = typeof rawUsage === 'number' && Number.isFinite(rawUsage) && rawUsage > 0 ? rawUsage : 0;
        this.quotaBytes = Math.floor(Math.max(0, quota - usage) * QUOTA_SHARE);
        nextCheckedAt = Date.now();
      } catch {
        this.quotaBytes = undefined;
      } finally {
        // Retry on the next write when storage.estimate() is unavailable or
        // failed, so a late-injected estimator is honoured without waiting a TTL.
        this.quotaCheckedAt = nextCheckedAt;
        this.quotaCheck = undefined;
      }
    })();
    return this.quotaCheck;
  }
  /** Refresh storage.estimate() immediately instead of waiting for the short TTL. */
  async refreshQuota(): Promise<void> {
    await this.open();
    await this.checkQuota(true);
  }

  /**
   * Delete snapshots and reconcile counters for one namespace only. This scans
   * just the rows reachable through that namespace's metadata index.
   */
  private async enforce(tx: IDBTransaction, namespace: string, limits: Required<CacheLimits>,
    hint?: { sessionId: string; counter: SessionCounter }): Promise<void> {
    const counters = this.counterStore(tx);
    const nsCounter = await this.readOrRepairNamespaceCounter(tx, namespace);
    let sessionOver = false;
    if (hint) {
      sessionOver = hint.counter.snapshots > limits.maxSnapshotsPerSession || hint.counter.bytes > limits.maxBytesPerSession;
    } else {
      const counterRows = counters.indexNames.contains('byNamespace')
        ? await request<unknown[]>(counters.index('byNamespace').getAll(namespace))
        : await request<unknown[]>(counters.getAll());
      sessionOver = counterRows.some(row => isSessionCounter(row) && row.namespace === namespace
        && (row.snapshots > limits.maxSnapshotsPerSession || row.bytes > limits.maxBytesPerSession));
    }
    if (nsCounter.snapshots <= limits.maxSnapshots && nsCounter.bytes <= limits.maxBytes && !sessionOver) return;

    const metadata = tx.objectStore('snapshotMetadata'), snapshots = tx.objectStore('snapshots');
    const rows = await this.namespaceRows(tx, namespace);
    const groups = new Map<string, SnapshotMetadata[]>();
    for (const row of rows) {
      const group = groups.get(row.sessionId);
      if (group) group.push(row); else groups.set(row.sessionId, [row]);
    }

    const countTarget = cleanupTarget(limits.maxSnapshots, COUNT_CLEANUP_WATERMARK);
    const bytesTarget = cleanupTarget(limits.maxBytes, BYTE_CLEANUP_WATERMARK);
    const sessionCountTarget = cleanupTarget(limits.maxSnapshotsPerSession, COUNT_CLEANUP_WATERMARK);
    // Per-session bytes use the same large-budget watermark, but remain soft.
    const sessionBytesTarget = cleanupTarget(limits.maxBytesPerSession, BYTE_CLEANUP_WATERMARK);
    const removed = new Map<string, SnapshotMetadata>();
    for (const group of groups.values()) {
      const victims = sessionEvictionVictims(group, sessionCountTarget, sessionBytesTarget);
      for (const row of victims) removed.set(row.key, row);
    }

    let remaining = rows.filter(row => !removed.has(row.key));
    let totalBytes = remaining.reduce((sum, row) => sum + row.bytes, 0);
    const protectedKeys = globalProtectionKeys(remaining);
    const victims = [...remaining].sort((a, b) =>
      Number(protectedKeys.has(a.key)) - Number(protectedKeys.has(b.key))
      || a.usedAt - b.usedAt || a.key.localeCompare(b.key));
    for (const row of victims) {
      if (remaining.length <= countTarget && totalBytes <= bytesTarget) break;
      removed.set(row.key, row);
      remaining = remaining.filter(item => item !== row);
      totalBytes -= row.bytes;
    }

    for (const row of removed.values()) {
      await request(snapshots.delete(row.key));
      await request(metadata.delete(row.key));
    }
    // Cleanup is already a full namespace scan, so reconcile its session
    // counters here. Normal below-limit writes never take this path.
    await this.removeSessionCounters(tx, namespace);
    const remainingGroups = new Map<string, SnapshotMetadata[]>();
    for (const row of remaining) {
      const group = remainingGroups.get(row.sessionId);
      if (group) group.push(row); else remainingGroups.set(row.sessionId, [row]);
    }
    for (const group of remainingGroups.values()) {
      const row = group[0]!;
      const counter: SessionCounter = {
        key: sessionCounterKey(namespace, row.sessionId), kind: 'session', namespace, sessionId: row.sessionId,
        snapshots: group.length, bytes: group.reduce((sum, item) => sum + item.bytes, 0),
      };
      await request(counters.put(counter, this.counterKey(counter.key)));
    }
    await request(counters.put({
      ...nsCounter, snapshots: remaining.length, bytes: totalBytes,
    }, this.counterKey(nsCounter.key)));
  }
  async pruneSnapshots(): Promise<void> {
    await this.open();
    await this.flushTouches();
    await this.checkQuota(true);
    await this.rawTransaction(CACHE_STORES, 'readwrite', async tx => {
      await this.enforce(tx, this.namespace, this.effectiveLimits());
    });
  }
  private async reclaimAndRetry(task: () => Promise<void>): Promise<void> {
    try { await task(); }
    catch (error) {
      if (!isQuotaError(error)) throw error;
      // Only this namespace's rebuildable snapshots are reclaimed. Drafts and
      // snapshots of sibling namespaces are never deleted to make room.
      await this.clearSnapshots(); await task();
    }
  }
  private historyDepth(archive: Archive, commitId: string): number {
    let depth = 0, current = archive.commits[commitId];
    const seen = new Set<string>();
    while (current?.parentId && !seen.has(current.parentId)) {
      seen.add(current.parentId); depth++; current = archive.commits[current.parentId];
    }
    return depth;
  }

  async put(archive: Archive, commitId: string, state: LogicalState, history = this.history): Promise<void> {
    // Freeze caller input before the first await so certification cannot race a mutation.
    const authority = clone(archive), candidate = clone(state), commit = authority.commits[commitId];
    if (!commit || await hash(candidate) !== commit.stateHash) fail('CACHE_STATE_MISMATCH', '快照与提交不符');
    if (!this.limits.maxSnapshots || !this.limits.maxBytes || !this.limits.maxSnapshotsPerSession) return;
    await this.checkQuota();
    const limits = this.effectiveLimits();
    // A quota drop can make existing rows exceed the new budget even when this
    // particular snapshot is too large to insert. Shrink them before returning.
    if (limits.maxBytes <= 0) { await this.pruneSnapshots(); return; }
    await VerifiedHistory.recover(history, authority, commitId);
    const snapshot: Snapshot = {
      commitId, stateHash: commit.stateHash, state: candidate,
      definitionHash: authority.definitionHash, proof: await archiveProof(authority, commitId),
    };
    const sessionId = this.scopedSessionId(authority.sessionId);
    const key = this.snapshotKey(authority.sessionId, commitId);
    const bytes = new TextEncoder().encode(JSON.stringify(snapshot) + key).byteLength;
    if (bytes > limits.maxBytes) { await this.pruneSnapshots(); return; }
    await this.flushTouches();
    await this.reclaimAndRetry(() => this.transaction(CACHE_STORES, 'readwrite', async tx => {
      const metadata = tx.objectStore('snapshotMetadata'), snapshots = tx.objectStore('snapshots');
      const counters = this.counterStore(tx);
      const nsCounter = await this.readOrRepairNamespaceCounter(tx, this.namespace);
      const sessionCounter = await this.readOrRepairSessionCounter(tx, this.namespace, sessionId);
      const existingRaw = await request<unknown>(metadata.get(key));
      const existing = this.isOwnedMetadata(existingRaw) ? existingRaw : undefined;
      const oldBytes = existing?.bytes ?? 0;
      const usedAt = Math.max(Date.now(), nsCounter.clock + 1, existing?.usedAt ?? 0);
      const row: SnapshotMetadata = {
        key, sessionId, namespace: this.namespace, commitId, bytes, usedAt,
        definitionHash: authority.definitionHash, stateHash: commit.stateHash, proof: snapshot.proof,
        historyDepth: this.historyDepth(authority, commitId),
      };
      await request(snapshots.put(snapshot, key));
      await request(metadata.put(row, key));
      const nextNamespace: NamespaceCounter = {
        ...nsCounter, snapshots: nsCounter.snapshots + (existing ? 0 : 1),
        bytes: nsCounter.bytes + bytes - oldBytes, clock: usedAt,
      };
      const nextSession: SessionCounter = {
        ...sessionCounter, snapshots: sessionCounter.snapshots + (existing ? 0 : 1),
        bytes: sessionCounter.bytes + bytes - oldBytes,
      };
      await request(counters.put(nextNamespace, this.counterKey(nextNamespace.key)));
      await request(counters.put(nextSession, this.counterKey(nextSession.key)));
      await this.enforce(tx, this.namespace, this.effectiveLimits(), { sessionId, counter: nextSession });
    }));
  }

  private scheduleTouch(key: string): void {
    const task = this.touch(key).catch(() => undefined).finally(() => { this.pendingTouches.delete(task); });
    this.pendingTouches.add(task);
  }
  private async flushTouches(): Promise<void> {
    if (this.pendingTouches.size) await Promise.allSettled([...this.pendingTouches]);
  }
  private async touch(key: string): Promise<void> {
    await this.rawTransaction(['snapshotMetadata', 'cacheCounters'], 'readwrite', async tx => {
      const metadata = tx.objectStore('snapshotMetadata'), counters = this.counterStore(tx);
      const raw = await request<unknown>(metadata.get(key));
      if (!this.isOwnedMetadata(raw)) return;
      const nsCounter = namespaceCounterKey(this.namespace);
      const nsRaw = await request<unknown>(counters.get(this.counterKey(nsCounter)));
      const clock = isNamespaceCounter(nsRaw) ? nsRaw.clock : 0;
      const usedAt = Math.max(Date.now(), raw.usedAt + 1, clock + 1);
      await request(metadata.put({ ...raw, usedAt }, key));
      if (isNamespaceCounter(nsRaw)) await request(counters.put(
        { ...nsRaw, namespace: this.namespace, clock: usedAt }, this.counterKey(nsRaw.key)));
    });
  }
  private metadataMatches(meta: unknown, authority: Archive, commitId: string, proof: string): meta is SnapshotMetadata {
    if (!this.isOwnedMetadata(meta)) return false;
    const commit = authority.commits[commitId], sessionId = this.scopedSessionId(authority.sessionId);
    return Boolean(commit) && meta.namespace === this.namespace && meta.sessionId === sessionId
      && meta.commitId === commitId && meta.definitionHash === authority.definitionHash
      && meta.stateHash === commit!.stateHash && meta.proof === proof;
  }
  private async verifiedSnapshot(cached: unknown, meta: SnapshotMetadata, authority: Archive, commitId: string): Promise<Snapshot | undefined> {
    if (!cached || typeof cached !== 'object') return undefined;
    const snapshot = cached as Partial<Snapshot>, commit = authority.commits[commitId];
    if (!commit || snapshot.commitId !== commitId || snapshot.stateHash !== commit.stateHash
        || snapshot.definitionHash !== authority.definitionHash || typeof snapshot.proof !== 'string'
        || !snapshot.state || typeof snapshot.state !== 'object') return undefined;
    if (meta.key !== this.snapshotKey(authority.sessionId, commitId)
        || (meta.definitionHash !== undefined && meta.definitionHash !== snapshot.definitionHash)
        || (meta.stateHash !== undefined && meta.stateHash !== snapshot.stateHash)
        || (meta.proof !== undefined && meta.proof !== snapshot.proof)) return undefined;
    if (snapshot.proof !== await archiveProof(authority, commitId)) return undefined;
    try { if (await hash(snapshot.state) !== commit.stateHash) return undefined; } catch { return undefined; }
    return snapshot as Snapshot;
  }
  private async nearestSnapshot(archive: Archive, commitId: string): Promise<LogicalState | undefined> {
    const session = this.scopedSessionId(archive.sessionId), path = captureRestorePath(archive, commitId);
    // Reuse the primary key range if the v2 database predates the session index.
    const sessionRows = await this.transaction('snapshotMetadata', 'readonly', tx =>
      this.sessionRows(tx, this.namespace, session));
    const rows = new Map<string, SnapshotMetadata>();
    for (const raw of sessionRows) {
      const existing = rows.get(raw.commitId);
      // Several snapshots cannot share a commit key for one session; keep the
      // most recently used row if legacy data has duplicates.
      if (!existing || raw.usedAt > existing.usedAt) rows.set(raw.commitId, raw);
    }
    if (!rows.size) return undefined;
    for (let i = path.chain.length - 2; i >= 0; i--) {
      const ancestor = path.chain[i]!, meta = rows.get(ancestor.id);
      if (!meta) continue;
      const cached = await this.singleSnapshot(meta.key);
      const snapshot = await this.verifiedSnapshot(cached, meta, archive, ancestor.id);
      if (!snapshot) continue;
      this.scheduleTouch(meta.key);
      return materializePath(path, i + 1, snapshot.state);
    }
    return undefined;
  }
  private async singleSnapshot(key: string): Promise<unknown> {
    return this.transaction('snapshots', 'readonly', tx => request(tx.objectStore('snapshots').get(key)));
  }
  private async exactSnapshot(archive: Archive, commitId: string): Promise<{ snapshot: Snapshot; key: string } | undefined> {
    const key = this.snapshotKey(archive.sessionId, commitId);
    const found = await this.transaction(['snapshotMetadata', 'snapshots'], 'readonly', async tx => {
      const rawMeta = await request(tx.objectStore('snapshotMetadata').get(key));
      if (!this.isOwnedMetadata(rawMeta)) return undefined;
      const cached = await request(tx.objectStore('snapshots').get(key));
      return { rawMeta, cached };
    });
    if (!found) return undefined;
    const snapshot = await this.verifiedSnapshot(found.cached, found.rawMeta, archive, commitId);
    return snapshot ? { snapshot, key } : undefined;
  }

  /**
   * Restore the requested commit. The optional fourth argument is the caller's
   * already-current in-memory state. Reuse requires a full archive proof, a
   * matching state digest and matching persisted metadata; any missing or
   * mismatched proof falls back to the normal verified snapshot/archive path.
   */
  async restore(archive: Archive, commitId: string, history = this.history, candidate?: LogicalState): Promise<LogicalState> {
    const authority = clone(archive);
    let current: LogicalState | undefined;
    if (candidate !== undefined) {
      try { current = clone(candidate); } catch { current = undefined; }
    }
    try {
      const commit = authority.commits[commitId], key = this.snapshotKey(authority.sessionId, commitId);
      if (current && commit) {
        const [proof, stateHash] = await Promise.all([archiveProof(authority, commitId), hash(current)]);
        if (stateHash === commit.stateHash) {
          const rawMeta = await this.transaction('snapshotMetadata', 'readonly', tx => request(tx.objectStore('snapshotMetadata').get(key)));
          if (this.metadataMatches(rawMeta, authority, commitId, proof)) {
            this.scheduleTouch(key);
            this.lastRestoreSource = 'snapshot'; return clone(current);
          }
        }
      }
      const exact = commit ? await this.exactSnapshot(authority, commitId) : undefined;
      if (exact) {
        this.scheduleTouch(exact.key);
        this.lastRestoreSource = 'snapshot'; return clone(exact.snapshot.state);
      }
      const partial = await this.nearestSnapshot(authority, commitId);
      if (partial) { this.lastRestoreSource = 'snapshot'; return partial; }
    } catch { /* A cache failure must not make a valid chat unrecoverable. */ }
    this.lastRestoreSource = 'archive'; return VerifiedHistory.recover(history, authority, commitId);
  }
  async savePending(sessionId: string, drafts: unknown): Promise<void> {
    const value = clone(drafts);
    await this.updatePending(sessionId, () => value);
  }
  private async updatePending(sessionId: string, update: (existing: unknown) => unknown): Promise<void> {
    const key = this.pendingKey(sessionId);
    await this.reclaimAndRetry(() => this.transaction(CACHE_STORES, 'readwrite', async tx => {
      const counters = this.counterStore(tx), pending = tx.objectStore('pending');
      const counter = await this.readOrRepairNamespaceCounter(tx, this.namespace);
      const existing = await request<unknown>(pending.get(key));
      const value = update(existing);
      if (Array.isArray(value) && !value.length) {
        if (existing === undefined) return;
        await request(pending.delete(key));
        const next = { ...counter, pendingSessions: Math.max(0, counter.pendingSessions - 1) };
        await request(counters.put(next, this.counterKey(next.key)));
        return;
      }
      await request(pending.put(value, key));
      if (existing === undefined) {
        const next = { ...counter, pendingSessions: counter.pendingSessions + 1 };
        await request(counters.put(next, this.counterKey(next.key)));
      }
    }));
  }
  async savePendingForChat(sessionId: string, chatId: string, drafts: unknown[]): Promise<void> {
    // Branches can share a session. Read and merge in one readwrite
    // transaction so two tabs cannot replace one another's draft list.
    const incoming = clone(drafts);
    await this.updatePending(sessionId, existing => {
      const foreign = Array.isArray(existing)
        ? existing.filter(entry => typeof entry?.binding?.chatId === 'string' && entry.binding.chatId !== chatId)
        : [];
      return [...foreign, ...incoming];
    });
  }
  async loadPending<T>(sessionId: string): Promise<T | undefined> {
    return this.transaction('pending', 'readonly', tx => request<T | undefined>(tx.objectStore('pending').get(this.pendingKey(sessionId))));
  }
  async getStats(): Promise<CacheStats> {
    await this.open();
    const counter = await this.rawTransaction(CACHE_STORES, 'readwrite', tx => this.readOrRepairNamespaceCounter(tx, this.namespace));
    return {
      snapshots: counter.snapshots, estimatedBytes: counter.bytes, pendingSessions: counter.pendingSessions,
      limits: this.effectiveLimits(),
    };
  }
  private async deleteScopedSnapshots(tx: IDBTransaction, preservePending: boolean): Promise<void> {
    const metadata = tx.objectStore('snapshotMetadata'), snapshots = tx.objectStore('snapshots');
    const counters = this.counterStore(tx);
    const rows = await this.namespaceRows(tx, this.namespace);
    for (const row of rows) {
      await request(metadata.delete(row.key));
      await request(snapshots.delete(row.key));
    }
    await this.removeSessionCounters(tx, this.namespace);
    const counter = await this.readOrRepairNamespaceCounter(tx, this.namespace);
    if (!preservePending) {
      const pending = tx.objectStore('pending'), keys = await request<IDBValidKey[]>(pending.getAllKeys());
      for (const raw of keys) if (this.ownsPendingKey(String(raw))) await request(pending.delete(raw));
    }
    await request(counters.put({
      ...counter, snapshots: 0, bytes: 0,
      pendingSessions: preservePending ? counter.pendingSessions : 0,
    }, this.counterKey(counter.key)));
  }
  async clearSnapshots(): Promise<void> {
    await this.open();
    await this.flushTouches();
    await this.rawTransaction(CACHE_STORES, 'readwrite', async tx => { await this.deleteScopedSnapshots(tx, true); });
  }
  /** Explicitly clears snapshots AND drafts within this namespace only. */
  async clear(): Promise<void> {
    await this.open();
    await this.flushTouches();
    await this.rawTransaction(CACHE_STORES, 'readwrite', async tx => { await this.deleteScopedSnapshots(tx, false); });
  }
  close(): void {
    this.openEpoch++; this.db?.close(); this.db = undefined; this.pendingTouches.clear(); this.history.clear();
  }
}
