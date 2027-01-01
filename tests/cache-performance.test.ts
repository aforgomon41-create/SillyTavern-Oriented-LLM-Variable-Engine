import test from 'node:test';
import assert from 'node:assert/strict';
import { indexedDB, IDBIndex, IDBObjectStore } from 'fake-indexeddb';
import {
  IndexedDbCache, SolveCore, archiveProof, buildCommit, compile, createArchive, restore, z,
} from '../src/index.js';

const dbName = (prefix = 'cache-performance') => `${prefix}-${crypto.randomUUID()}`;
const req = <T>(r: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
  r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error);
});
const txDone = (tx: IDBTransaction) => new Promise<void>((resolve, reject) => {
  tx.oncomplete = () => resolve(); tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('raw transaction failed'));
});

async function chain(states: number[], chatId = 'cache') {
  const core = new SolveCore(await compile({
    id: `cache-performance-${crypto.randomUUID()}`, version: '1',
    schema: z.object({ hp: z.number() }), initialData: { hp: states[0] },
  }));
  const { archive, headId } = await createArchive(core, { chatId, messageId: 'm0', swipeId: '0' });
  let head = headId, state = await restore(archive, headId);
  const entries = [{ id: head, state: structuredClone(state) }];
  for (let i = 1; i < states.length; i++) {
    const after = structuredClone(state); after.data.hp = states[i]!;
    const commit = await buildCommit(archive, head, archive.commits[head]!.genesisId, state, after,
      { chatId, messageId: `m${i}`, swipeId: '0' }, [], [], {}, '');
    archive.commits[commit.id] = commit;
    head = commit.id; state = after;
    entries.push({ id: head, state: structuredClone(state) });
  }
  return { archive, entries };
}

async function metadataRows(name: string): Promise<any[]> {
  const db = await req(indexedDB.open(name));
  try {
    const rows = await req(db.transaction('snapshotMetadata', 'readonly').objectStore('snapshotMetadata').getAll());
    return (rows as any[]).filter(row => row && typeof row.sessionId === 'string' && typeof row.commitId === 'string');
  } finally { db.close(); }
}

async function capGetAll<T>(invoke: () => Promise<T>) {
  const originalStore = IDBObjectStore.prototype.getAll;
  const originalIndex = IDBIndex.prototype.getAll;
  let stores = 0, indexes = 0;
  const usedIndexes: string[] = [];
  IDBObjectStore.prototype.getAll = function (...args: Parameters<typeof originalStore>) {
    stores++; return originalStore.apply(this, args);
  };
  IDBIndex.prototype.getAll = function (...args: Parameters<typeof originalIndex>) {
    indexes++; usedIndexes.push(`${this.objectStore.name}.${this.name}`); return originalIndex.apply(this, args);
  };
  try {
    const value = await invoke();
    return { value, stores, indexes, usedIndexes };
  } finally {
    IDBObjectStore.prototype.getAll = originalStore;
    IDBIndex.prototype.getAll = originalIndex;
  }
}

test('默认容量与热路径：精确取放和统计不调用整表 getAll，历史恢复只走会话索引', async () => {
  const f = await chain([100, 99, 98, 97]), name = dbName(), cache = new IndexedDbCache(indexedDB, name);
  assert.equal(cache.limits.maxSnapshots, 4096);
  assert.equal(cache.limits.maxBytes, 256 * 1024 * 1024);
  assert.equal(cache.limits.maxBytesPerSession, 64 * 1024 * 1024);
  await cache.open();

  const hot = await capGetAll(async () => {
    await cache.put(f.archive, f.entries[0]!.id, f.entries[0]!.state);
    const stats = await cache.getStats();
    const state = await cache.restore(f.archive, f.entries[0]!.id);
    return { stats, state };
  });
  assert.equal(hot.stores, 0, 'put/精确 restore/getStats 不应读取整表快照');
  assert.equal(hot.indexes, 0, '未超限时 put 不应扫描元数据索引');
  assert.equal(hot.value.stats.snapshots, 1);
  assert.equal(hot.value.state.data.hp, 100);
  assert.equal(cache.lastRestoreSource, 'snapshot');

  await (cache as any).flushTouches();
  await cache.put(f.archive, f.entries[2]!.id, f.entries[2]!.state);
  const partial = await capGetAll(() => cache.restore(f.archive, f.entries[3]!.id));
  assert.equal(partial.stores, 0, '最近祖先恢复也不应整表 getAll');
  assert.ok(partial.indexes >= 1, '历史恢复应查询会话索引');
  assert.ok(partial.usedIndexes.includes('snapshotMetadata.byNamespaceSession'));
  assert.equal(partial.value.data.hp, 97);
  assert.equal(cache.lastRestoreSource, 'snapshot');
  const raw = await req(indexedDB.open(name, 2));
  try {
    const metadata = raw.transaction('snapshotMetadata', 'readonly').objectStore('snapshotMetadata');
    assert.equal(raw.version, 2, '数据库版本保持 2，旧标签页/既有测试可按版本 2 打开');
    assert.ok(metadata.indexNames.contains('byNamespaceSession'));
    assert.ok(metadata.indexNames.contains('byNamespaceSessionUsed'));
    assert.ok(metadata.indexNames.contains('byNamespaceCommit'));
    assert.ok(metadata.indexNames.contains('byNamespaceSessionDepth'));
  } finally { raw.close(); }
  await (cache as any).flushTouches();
  cache.close();
});

test('历史恢复选最近祖先，而不是较旧但仍存在的锚点', async () => {
  const f = await chain([100, 99, 98, 97]), cache = new IndexedDbCache(indexedDB, dbName());
  await cache.put(f.archive, f.entries[0]!.id, f.entries[0]!.state);
  await cache.put(f.archive, f.entries[2]!.id, f.entries[2]!.state);
  const originalGet = IDBObjectStore.prototype.get;
  const snapshotGets: string[] = [];
  IDBObjectStore.prototype.get = function (...args: Parameters<typeof originalGet>) {
    if (this.name === 'snapshots') snapshotGets.push(String(args[0]));
    return originalGet.apply(this, args);
  };
  try {
    const restored = await cache.restore(f.archive, f.entries[3]!.id);
    assert.equal(restored.data.hp, 97);
    assert.equal(cache.lastRestoreSource, 'snapshot');
  } finally { IDBObjectStore.prototype.get = originalGet; }
  assert.equal(snapshotGets.length, 1);
  assert.ok(snapshotGets[0]!.endsWith(`:${f.entries[2]!.id}`));
  await (cache as any).flushTouches();
  cache.close();
});

test('第四参候选命中只核对元数据，伪造或缺失证明时安全回退', async () => {
  const f = await chain([100]), cache = new IndexedDbCache(indexedDB, dbName());
  await cache.put(f.archive, f.entries[0]!.id, f.entries[0]!.state);
  const originalGet = IDBObjectStore.prototype.get;
  const snapshotGets: string[] = [];
  IDBObjectStore.prototype.get = function (...args: Parameters<typeof originalGet>) {
    if (this.name === 'snapshots') snapshotGets.push(String(args[0]));
    return originalGet.apply(this, args);
  };
  try {
    const reused = await cache.restore(f.archive, f.entries[0]!.id, undefined, structuredClone(f.entries[0]!.state));
    assert.equal(reused.data.hp, 100);
    assert.equal(cache.lastRestoreSource, 'snapshot');
    assert.equal(snapshotGets.length, 0, '可信候选不应读取快照正文');

    const forged = structuredClone(f.entries[0]!.state); forged.data.hp = 1;
    const fallback = await cache.restore(f.archive, f.entries[0]!.id, undefined, forged);
    assert.equal(fallback.data.hp, 100, '不匹配候选必须回到已认证的持久化快照');
    assert.equal(cache.lastRestoreSource, 'snapshot');
    assert.equal(snapshotGets.length, 1, '候选不匹配时应走原精确读取路径');
  } finally { IDBObjectStore.prototype.get = originalGet; }
  await (cache as any).flushTouches();
  cache.close();

  const empty = new IndexedDbCache(indexedDB, dbName());
  assert.deepEqual((await empty.restore(f.archive, f.entries[0]!.id, undefined, f.entries[0]!.state)).data, { hp: 100 });
  assert.equal(empty.lastRestoreSource, 'archive', '没有持久化元数据证明时不得把候选当作缓存命中');
  empty.close();
});

test('单聊天保留近期快照与分散历史锚点，字节软限至少保留最新一份', async () => {
  const f = await chain([100, 99, 98, 97, 96, 95, 94, 93, 92, 91]), name = dbName();
  const cache = new IndexedDbCache(indexedDB, name, {
    maxSnapshots: 20, maxSnapshotsPerSession: 4, maxBytes: 16 * 1024 * 1024, maxBytesPerSession: 16 * 1024 * 1024,
  });
  for (const entry of f.entries) await cache.put(f.archive, entry.id, entry.state);
  const kept = await metadataRows(name);
  assert.deepEqual(kept.map(row => row.historyDepth).sort((a, b) => a - b), [0, 2, 8, 9]);
  assert.equal((await cache.getStats()).snapshots, 4);
  cache.close();

  const tiny = new IndexedDbCache(indexedDB, dbName(), {
    maxSnapshots: 20, maxSnapshotsPerSession: 20, maxBytes: 16 * 1024 * 1024, maxBytesPerSession: 1,
  });
  await tiny.put(f.archive, f.entries[0]!.id, f.entries[0]!.state);
  assert.equal((await tiny.getStats()).snapshots, 1, '单个最新快照超过软限时仍保留');
  await tiny.put(f.archive, f.entries[1]!.id, f.entries[1]!.state);
  assert.equal((await tiny.getStats()).snapshots, 1, '软限下只保留最新一份而不是让两份同时超限');
  assert.equal((await tiny.restore(f.archive, f.entries[1]!.id)).data.hp, 99);
  tiny.close();
});

test('全局清理先淘汰密集历史中的中间项，保留各会话最新与历史锚点', async () => {
  const a = await chain([100, 99, 98], 'chat-a'), b = await chain([50], 'chat-b'), name = dbName();
  const cache = new IndexedDbCache(indexedDB, name, {
    maxSnapshots: 3, maxSnapshotsPerSession: 10, maxBytes: 16 * 1024 * 1024, maxBytesPerSession: 16 * 1024 * 1024,
  });
  await cache.savePending(a.archive.sessionId, [{ draft: 'keep-me' }]);
  for (const entry of a.entries) await cache.put(a.archive, entry.id, entry.state);
  await cache.put(b.archive, b.entries[0]!.id, b.entries[0]!.state);
  const kept = (await metadataRows(name)).map(row => row.commitId).sort();
  assert.deepEqual(kept, [a.entries[0]!.id, a.entries[2]!.id, b.entries[0]!.id].sort());
  assert.equal((await cache.getStats()).snapshots, 3);
  assert.deepEqual(await cache.loadPending(a.archive.sessionId), [{ draft: 'keep-me' }]);
  await cache.restore(a.archive, a.entries[0]!.id); assert.equal(cache.lastRestoreSource, 'snapshot');
  await cache.restore(a.archive, a.entries[2]!.id); assert.equal(cache.lastRestoreSource, 'snapshot');
  // The middle snapshot was evicted, but the retained oldest anchor still
  // restores it without a full archive replay.
  assert.equal((await cache.restore(a.archive, a.entries[1]!.id)).data.hp, 99);
  assert.equal(cache.lastRestoreSource, 'snapshot');
  await (cache as any).flushTouches();
  cache.close();
});

test('可用存储配额会收缩字节容量，仍未淘汰草稿，配额恢复后容量也恢复', async () => {
  const f = await chain([100, 99, 98, 97]), name = dbName();
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  let quota = 1024 * 1024 * 1024, usage = 0;
  try {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true, value: { storage: { estimate: async () => ({ quota, usage }) } },
    });
    const cache = new IndexedDbCache(indexedDB, name);
    await cache.savePending(f.archive.sessionId, [{ unsaved: true }]);
    for (const entry of f.entries) await cache.put(f.archive, entry.id, entry.state);
    const before = await cache.getStats();
    assert.equal(before.limits.maxBytes, 256 * 1024 * 1024);
    assert.equal(before.snapshots, 4);

    const available = Math.ceil(before.estimatedBytes * 1.2);
    quota = available; usage = 0;
    await cache.pruneSnapshots();
    const shrunk = await cache.getStats();
    const budget = Math.floor(available * 0.5);
    assert.equal(shrunk.limits.maxBytes, budget);
    assert.ok(shrunk.estimatedBytes <= budget, '清理后字节必须落在收缩预算内');
    assert.ok(shrunk.snapshots > 0 && shrunk.snapshots < before.snapshots);
    assert.equal(shrunk.pendingSessions, 1);
    assert.deepEqual(await cache.loadPending(f.archive.sessionId), [{ unsaved: true }]);

    quota = 1024 * 1024 * 1024;
    await cache.refreshQuota();
    assert.equal((await cache.getStats()).limits.maxBytes, 256 * 1024 * 1024);
    cache.close();
  } finally {
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
    else delete (globalThis as any).navigator;
  }
});

test('旧 v2 数据库保留数据和版本，补摘要字段与计数后候选路径可复用', async () => {
  const f = await chain([100]), name = dbName('cache-v2-migration');
  const commit = f.archive.commits[f.entries[0]!.id]!;
  const proof = await archiveProof(f.archive, commit.id);
  const snapshot = {
    commitId: commit.id, stateHash: commit.stateHash, state: f.entries[0]!.state,
    definitionHash: f.archive.definitionHash, proof,
  };
  const key = `${f.archive.sessionId}:${commit.id}`;
  const bytes = new TextEncoder().encode(JSON.stringify(snapshot) + key).byteLength;
  const opening = indexedDB.open(name, 2);
  opening.onupgradeneeded = () => {
    opening.result.createObjectStore('snapshots');
    opening.result.createObjectStore('snapshotMetadata');
    opening.result.createObjectStore('pending');
  };
  const old = await req(opening), tx = old.transaction(['snapshots', 'snapshotMetadata', 'pending'], 'readwrite');
  const done = txDone(tx);
  await Promise.all([
    req(tx.objectStore('snapshots').put(snapshot, key)),
    req(tx.objectStore('snapshotMetadata').put({
      key, sessionId: f.archive.sessionId, bytes, usedAt: Date.now(),
    }, key)),
    req(tx.objectStore('pending').put([{ legacyDraft: true }], f.archive.sessionId)),
  ]);
  await done; old.close();

  const cache = new IndexedDbCache(indexedDB, name);
  assert.deepEqual(await cache.loadPending(f.archive.sessionId), [{ legacyDraft: true }]);
  assert.deepEqual({ ...await cache.getStats(), limits: undefined }, {
    snapshots: 1, estimatedBytes: bytes, pendingSessions: 1, limits: undefined,
  });
  const result = await cache.restore(f.archive, commit.id, undefined, f.entries[0]!.state);
  assert.equal(result.data.hp, 100);
  assert.equal(cache.lastRestoreSource, 'snapshot');
  const rows = await metadataRows(name);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].namespace, 'solve');
  assert.equal(rows[0].commitId, commit.id);
  assert.equal(rows[0].proof, proof);
  const db = await req(indexedDB.open(name));
  try {
    assert.equal(db.version, 2);
    assert.equal(db.objectStoreNames.contains('cacheCounters'), false, '旧 v2 无法原地加索引，使用兼容回退');
  } finally { db.close(); }
  await (cache as any).flushTouches();
  cache.close();
});
