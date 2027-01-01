import type { LogicalState } from './types.js';

// Keep the public database version at 2: existing tests and older tabs open
// 'solve-cache-v05' at version 2. New databases receive all indexes/schema in
// that upgrade; legacy v2 databases without the counter store use the safe
// metadata fallback path instead of forcing an incompatible version bump.
export const CACHE_DB_VERSION = 2;
export const MIGRATION_KEY = 'migration';
export const NAMESPACE_KEY_PATTERN = /^[a-z][a-z0-9_-]{1,23}$/u;
export const CACHE_STORES = ['snapshots', 'snapshotMetadata', 'pending', 'cacheCounters'] as const;

export interface CacheLimits {
  maxSnapshots?: number;
  maxBytes?: number;
  maxSnapshotsPerSession?: number;
  /** Soft per-chat budget. A chat may still keep its newest snapshot when it alone exceeds this budget. */
  maxBytesPerSession?: number;
}
export interface CacheStats {
  snapshots: number;
  estimatedBytes: number;
  pendingSessions: number;
  limits: Required<CacheLimits>;
}
export interface Snapshot {
  commitId: string;
  stateHash: string;
  state: LogicalState;
  definitionHash: string;
  proof: string;
}
export interface SnapshotMetadata {
  key: string;
  sessionId: string;
  namespace: string;
  commitId: string;
  bytes: number;
  usedAt: number;
  /** Filled by v3 writes and by migration when the stored snapshot carries these fields. */
  definitionHash?: string;
  stateHash?: string;
  proof?: string;
  /** Number of parent links below this commit. Legacy rows use zero until replaced. */
  historyDepth: number;
}
export interface NamespaceCounter {
  key: string;
  kind: 'namespace';
  namespace: string;
  snapshots: number;
  bytes: number;
  pendingSessions: number;
  /** Monotonic recency clock for this namespace, shared by reads and writes. */
  clock: number;
}
export interface SessionCounter {
  key: string;
  kind: 'session';
  namespace: string;
  sessionId: string;
  snapshots: number;
  bytes: number;
}
export type CounterRecord = NamespaceCounter | SessionCounter;

export const METADATA_INDEXES: readonly (readonly [string, string | string[]])[] = [
  ['byNamespace', 'namespace'],
  ['byNamespaceCommit', ['namespace', 'commitId']],
  ['bySession', 'sessionId'],
  ['bySessionCommit', ['sessionId', 'commitId']],
  ['bySessionUsed', ['sessionId', 'usedAt']],
  ['byNamespaceUsed', ['namespace', 'usedAt']],
  ['byNamespaceSession', ['namespace', 'sessionId']],
  ['byNamespaceSessionUsed', ['namespace', 'sessionId', 'usedAt']],
  ['byNamespaceSessionDepth', ['namespace', 'sessionId', 'historyDepth']],
];
export const COUNTER_INDEXES: readonly (readonly [string, string | string[]])[] = [
  ['byNamespace', 'namespace'],
  ['byNamespaceSession', ['namespace', 'sessionId']],
];

/** Same interpretation as the original cache's namespace prefix detection. */
export function hasNonSolvePrefix(value: string): boolean {
  const index = value.indexOf(':');
  if (index <= 0) return false;
  const prefix = value.slice(0, index);
  return prefix !== 'solve' && NAMESPACE_KEY_PATTERN.test(prefix);
}

export function namespaceFromPrefixedKey(key: string): string {
  const index = key.indexOf(':');
  if (index > 0) {
    const prefix = key.slice(0, index);
    if (prefix !== 'solve' && NAMESPACE_KEY_PATTERN.test(prefix)) return prefix;
  }
  return 'solve';
}

export function namespaceCounterKey(namespace: string): string {
  return `ns:${namespace}`;
}
export function sessionCounterKey(namespace: string, sessionId: string): string {
  return `sg:${namespace}:${sessionId}`;
}
export function isNamespaceCounter(value: unknown): value is NamespaceCounter {
  if (!value || typeof value !== 'object') return false;
  const row = value as Partial<NamespaceCounter>;
  return row.kind === 'namespace' && typeof row.namespace === 'string'
    && typeof row.snapshots === 'number' && Number.isFinite(row.snapshots) && row.snapshots >= 0
    && typeof row.bytes === 'number' && Number.isFinite(row.bytes) && row.bytes >= 0
    && typeof row.pendingSessions === 'number' && Number.isFinite(row.pendingSessions) && row.pendingSessions >= 0
    && typeof row.clock === 'number' && Number.isFinite(row.clock);
}
export function isSessionCounter(value: unknown): value is SessionCounter {
  if (!value || typeof value !== 'object') return false;
  const row = value as Partial<SessionCounter>;
  return row.kind === 'session' && typeof row.namespace === 'string' && typeof row.sessionId === 'string'
    && typeof row.snapshots === 'number' && Number.isFinite(row.snapshots) && row.snapshots >= 0
    && typeof row.bytes === 'number' && Number.isFinite(row.bytes) && row.bytes >= 0;
}

/**
 * Convert a v2 (or earlier namespaced) metadata row into the indexed v3 shape.
 * Invalid rows are ignored so they can be removed without making the upgrade fail.
 */
export function normalizeMetadataRow(raw: unknown): SnapshotMetadata | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const input = raw as Record<string, unknown>;
  if (typeof input.key !== 'string' || typeof input.sessionId !== 'string'
      || typeof input.bytes !== 'number' || !Number.isFinite(input.bytes) || input.bytes < 0) return undefined;
  let namespace: string, sessionId: string;
  if (typeof input.namespace === 'string') {
    namespace = input.namespace;
    if (!NAMESPACE_KEY_PATTERN.test(namespace)) return undefined;
    sessionId = namespace === 'solve'
      ? input.sessionId
      : (input.sessionId.startsWith(`${namespace}:`) ? input.sessionId : `${namespace}:${input.sessionId}`);
  } else if (hasNonSolvePrefix(input.sessionId)) {
    namespace = namespaceFromPrefixedKey(input.sessionId);
    sessionId = input.sessionId;
  } else {
    namespace = 'solve';
    sessionId = input.sessionId;
  }
  if (!input.key.startsWith(`${sessionId}:`)) return undefined;
  const commitId = input.key.slice(sessionId.length + 1);
  if (!commitId) return undefined;
  const usedAt = typeof input.usedAt === 'number' && Number.isFinite(input.usedAt) ? Math.max(0, Math.floor(input.usedAt)) : 0;
  const row: SnapshotMetadata = {
    key: input.key, sessionId, namespace, commitId, bytes: input.bytes, usedAt,
    historyDepth: typeof input.historyDepth === 'number' && Number.isFinite(input.historyDepth) && input.historyDepth >= 0
      ? Math.floor(input.historyDepth) : 0,
  };
  if (typeof input.definitionHash === 'string') row.definitionHash = input.definitionHash;
  if (typeof input.stateHash === 'string') row.stateHash = input.stateHash;
  if (typeof input.proof === 'string') row.proof = input.proof;
  return row;
}

function depthOf(row: SnapshotMetadata): number {
  return Number.isFinite(row.historyDepth) ? row.historyDepth : 0;
}
function newestFirst(rows: SnapshotMetadata[]): SnapshotMetadata[] {
  return [...rows].sort((a, b) => b.usedAt - a.usedAt || a.key.localeCompare(b.key));
}
function farthestFrom(rows: SnapshotMetadata[], kept: SnapshotMetadata[]): SnapshotMetadata | undefined {
  if (!rows.length) return undefined;
  let best: SnapshotMetadata | undefined, bestDistance = -1;
  for (const row of rows) {
    const distance = kept.length
      ? Math.min(...kept.map(other => Math.abs(depthOf(row) - depthOf(other)))) : Number.POSITIVE_INFINITY;
    // When all rows share a depth (legacy data), the oldest remaining row is the historical anchor.
    if (distance > bestDistance || (distance === bestDistance && distance === 0 && best && row.usedAt < best.usedAt)) {
      best = row; bestDistance = distance;
    }
  }
  if (bestDistance === 0) {
    const oldest = [...rows].sort((a, b) => a.usedAt - b.usedAt || a.key.localeCompare(b.key))[0];
    return oldest;
  }
  return best;
}
/**
 * Choose a retention set that starts with recent snapshots, then fills with
 * depth-diverse anchors from the remaining history.
 */
export function pickSessionKeep(rows: SnapshotMetadata[], count: number): Set<string> {
  if (count <= 0) return new Set();
  const sorted = newestFirst(rows), keep: SnapshotMetadata[] = [];
  const recentCount = Math.min(count, Math.max(1, Math.ceil(count / 2)));
  keep.push(...sorted.slice(0, recentCount));
  let remaining = sorted.slice(recentCount);
  while (keep.length < count && remaining.length) {
    const next = farthestFrom(remaining, keep)!;
    keep.push(next); remaining = remaining.filter(row => row !== next);
  }
  return new Set(keep.map(row => row.key));
}

/**
 * Per-session budget enforcement. Count is a firm ceiling, while bytes are
 * soft: the newest snapshot survives even when it alone exceeds maxBytes.
 * Other rows are removed oldest first, so dispersed anchors remain whenever
 * the byte budget has room for them.
 */
export function sessionEvictionVictims(rows: SnapshotMetadata[], maxCount: number, maxBytes: number): SnapshotMetadata[] {
  if (!rows.length) return [];
  if (maxCount <= 0) return [...rows];
  const sorted = newestFirst(rows);
  let keep = sorted.filter(row => pickSessionKeep(sorted, maxCount).has(row.key));
  if (!keep.length) return [...rows];
  const core = new Set<string>([keep[0]!.key]);
  let bytes = keep.reduce((sum, row) => sum + row.bytes, 0);
  while (bytes > maxBytes && keep.length > core.size) {
    const victim = [...keep].filter(row => !core.has(row.key))
      .sort((a, b) => a.usedAt - b.usedAt || a.key.localeCompare(b.key))[0];
    if (!victim) break;
    keep = keep.filter(row => row !== victim); bytes -= victim.bytes;
  }
  const keepKeys = new Set(keep.map(row => row.key));
  return sorted.filter(row => !keepKeys.has(row.key));
}

/**
 * Global eviction protects each session's newest snapshot and one dispersed
 * historical anchor. Rows outside that core are considered for eviction first,
 * oldest-used first.
 */
export function globalProtectionKeys(rows: SnapshotMetadata[]): Set<string> {
  const sessions = new Map<string, SnapshotMetadata[]>();
  for (const row of rows) {
    const group = sessions.get(row.sessionId);
    if (group) group.push(row); else sessions.set(row.sessionId, [row]);
  }
  const protectedKeys = new Set<string>();
  for (const group of sessions.values()) {
    const sorted = newestFirst(group);
    protectedKeys.add(sorted[0]!.key);
    if (sorted.length > 1) {
      const anchor = farthestFrom(sorted.slice(1), [sorted[0]!]);
      if (anchor) protectedKeys.add(anchor.key);
    }
  }
  return protectedKeys;
}
