import { indexedDB } from 'fake-indexeddb';
import { IndexedDbCache } from '../src/cache.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hostEnvironment } from './host-fixture.js';
import { attachSillyTavern, type AttachOptions } from '../src/host/controller.js';
import { archiveFromChat } from '../src/host/sillytavern.js';
import { restore } from '../src/history.js';

async function counted(options: AttachOptions = {}) {
  const env = await hostEnvironment(), calls: string[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    if (String(url).includes('/chats/')) calls.push(String(url).split('/').at(-1)!);
    return env.fetcher(url, init);
  };
  const attach = () => attachSillyTavern(env.def, () => env.ctx, { cache: false, ...options }, fetcher);
  const controller = await attach();
  calls.length = 0;
  return { ...env, calls, attach, controller };
}

test('重开已确认 v3 聊天不重复读写，显式刷新仍核对磁盘', async () => {
  const e = await counted();
  await e.controller.submit({ $inc: { '@alice.hp': -1 } });
  e.controller.dispose(); e.switchChat(e.ctx.chatId); e.calls.length = 0;
  const c = await e.attach();
  assert.equal(c.getValue('@alice.hp'), 99);
  assert.deepEqual(e.calls, []);
  await c.refresh();
  assert.deepEqual(e.calls, ['get']);
  c.dispose();
});

for (const external of [true, false]) test('并发提交保留独立历史、一次写入、支持逐次撤销和重载 ' + external, async () => {
  const e = await counted(external ? { namespace: 'kami', blockTags: false } : {});
  const c = e.controller;
  const changes = [1, 2, 3, 4].map(n => c.submit({ $inc: { '@alice.hp': -n } }));
  await c.flush();
  const commits = await Promise.all(changes);
  assert.deepEqual(e.calls, ['get', 'save', 'get']);
  assert.equal(c.getValue('@alice.hp'), 90);
  const file = e.files.get(e.ctx.chatId)!;
  const archive = archiveFromChat(file[0].chat_metadata, file.slice(1), c.storageKey)!;
  const hp = await Promise.all(commits.map(async commit => (await restore(archive, commit.id)).data.characters as any));
  assert.deepEqual(hp.map(v => v.alice.hp), [99,97,94,90]);
  assert.equal(file[0].chat_metadata.variables[c.storageKey].data.characters.alice.hp, 90);
  if (!external) assert.equal(e.ctx.chat[0]!.mes.match(/<solve_mutual_operate>/gu)?.length, 1);
  await c.undoUser();
  assert.equal(c.getValue('@alice.hp'), 94);
  await c.undoUser();
  assert.equal(c.getValue('@alice.hp'), 97);
  c.dispose(); e.switchChat(e.ctx.chatId); e.calls.length = 0;
  const next = await e.attach();
  assert.equal(next.getValue('@alice.hp'), 97);
  assert.deepEqual(e.calls, []);
  next.dispose();
});

test('合并保存失败保留完整草稿，重试只应用一次', async () => {
  const e = await counted();
  const c = e.controller;
  e.setFailBefore(true);
  const results = await Promise.allSettled([1,2].map(n => c.submit({ $inc: { '@alice.hp': -n } })));
  assert.ok(results.every(r => r.status === 'rejected'));
  assert.equal(c.getValue('@alice.hp'), 100);
  assert.equal(c.getStatus().pendingCount, 1);
  await assert.rejects(c.flush(), /未保存/u);
  e.setFailBefore(false);
  await c.retryPending();
  assert.equal(c.getValue('@alice.hp'), 97);
  assert.equal(c.getStatus().pendingCount, 0);
  c.dispose();
});

test('带前置条件的写入不与普通写入合并，并保留并发冲突检测', async () => {
  const e = await counted();
  const c = e.controller;
  const expectedHead = c.runtime.headId;
  const a = c.submit({ $inc: { '@alice.hp': -1 } });
  const b = c.submit({ $inc: { '@alice.hp': -2 } }, { expectedHead });
  await assert.rejects(b, /变化/u); await a;
  assert.equal(c.getValue('@alice.hp'), 99);
  assert.equal(e.calls.filter(x => x === 'save').length, 1);
  c.dispose();
});

test('精简档切回兼容格式仍保留所有修订与当前快照', async () => {
  const e = await counted({ storageVersion: 4 });
  const commits = await Promise.all([1,2,3].map(n => e.controller.submit({ $inc: { '@alice.hp': -n } })));
  const file = e.files.get(e.ctx.chatId)!;
  assert.equal(file[0].chat_metadata.solve.storage.version, 4);
  assert.equal(file[0].chat_metadata.variables.solve.data.characters.alice.hp, 94);
  e.controller.dispose(); e.switchChat(e.ctx.chatId);
  const c = await attachSillyTavern(e.def, () => e.ctx, { cache: false }, e.fetcher);
  assert.equal(c.getValue('@alice.hp'), 94);
  await c.submit({ $inc: { '@alice.hp': -1 } });
  const current = e.files.get(e.ctx.chatId)!;
  assert.equal(current[0].chat_metadata.solve.storage.version, 3);
  const archive = archiveFromChat(current[0].chat_metadata, current.slice(1))!;
  for (const commit of commits) assert.deepEqual(archive.commits[commit.id], commit);
  c.dispose();
});

test('按需读取与订阅只报告已确认的变化，返回对象可安全修改', async () => {
  const e = await counted(), c = e.controller;
  assert.equal(c.has('characters.alice.hp'), true);
  assert.equal(c.has('/characters/alice/missing'), false);
  assert.throws(() => c.getValue('$self.hp'), /绑定/u);
  assert.deepEqual(c.getValues(['characters.alice.hp','/characters/alice/hp','@alice.hp']), [100,100,100]);
  assert.ok(c.getKeys('characters').includes('alice'));
  assert.equal(c.getSize('characters'), c.getKeys('characters').length);
  const values: number[] = [], rev = c.getRevision();
  const stop = c.subscribePath('characters.alice', (v: any, old: any) => {
    values.push(old.hp, v.hp); v.hp = -100;
  });
  const unexpected: unknown[] = [];
  c.subscribePath('characters.alice.missing', v => unexpected.push(v));
  e.setFailBefore(true);
  await assert.rejects(c.submit({ $inc: { '@alice.hp': -2 } }));
  assert.deepEqual(values, []);
  e.setFailBefore(false); await c.retryPending(); await c.refresh();
  assert.ok(c.getRevision() > rev);
  assert.equal(c.getValue('@alice.hp'), 98);
  assert.ok(c.getFieldHistory('characters.alice.hp').length);
  assert.ok(c.getEntityHistory('alice').length);
  await c.submit({ $inc: { '@alice.hp': -1 } });
  stop();
  await c.submit({ $inc: { '@alice.hp': -1 } });
  assert.deepEqual(values, [100,98,98,97]);
  assert.deepEqual(unexpected, []);
  c.dispose();
});

test('主动等待快照后能重用最新状态，失败草稿无需等待快照写入', async () => {
  const cache = new IndexedDbCache(indexedDB, 'io-' + crypto.randomUUID());
  const e = await counted({ cache }), c = e.controller;
  const original = cache.put.bind(cache), wrote: string[] = [];
  cache.put = async (...args) => { wrote.push(args[1]); await original(...args); };
  try {
    await c.submit({ $inc: { '@alice.hp': -1 } });
    await c.flushCache();
    assert.deepEqual(wrote, [c.runtime.headId]);
    e.setFailBefore(true);
    await Promise.allSettled([1,2].map(n => c.submit({ $inc: { '@alice.hp': -n } })));
    assert.equal((await cache.loadPending(c.runtime.sessionId) as unknown[]).length, 1);
    e.setFailBefore(false); await c.retryPending();
    assert.deepEqual(await cache.loadPending(c.runtime.sessionId) ?? [], []);
    assert.equal(c.getValue('@alice.hp'), 96);
  } finally { c.dispose(); cache.close(); }
});

test('两个标签同时保存同一会话的不同分支时保留各自草稿', async () => {
  const name = 'pending-' + crypto.randomUUID();
  const a = new IndexedDbCache(indexedDB, name), b = new IndexedDbCache(indexedDB, name);
  const one = { binding: { chatId: 'first' } }, two = { binding: { chatId: 'second' } };
  try {
    await Promise.all([a.getStats(), b.getStats()]);
    await Promise.all([a.savePendingForChat('s', 'first', [one]), b.savePendingForChat('s', 'second', [two])]);
    assert.deepEqual(new Set(await a.loadPending<unknown[]>('s')), new Set([one,two]));
    await a.savePendingForChat('s', 'first', []);
    assert.deepEqual(await b.loadPending('s'), [two]);
  } finally { a.close(); b.close(); }
});

test('未保存的一批操作可跨重开恢复，重试后仍能分别撤销', async () => {
  const cache = new IndexedDbCache(indexedDB, 'reload-' + crypto.randomUUID());
  const e = await counted({ cache });
  let c = e.controller;
  try {
    e.setFailBefore(true);
    const failed = await Promise.allSettled([1,2].map(n => c.submit({ $inc: { '@alice.hp': -n } })));
    assert.ok(failed.every(r => r.status === 'rejected'));
    c.dispose(); e.setFailBefore(false); e.switchChat(e.ctx.chatId);
    c = await e.attach();
    assert.equal(c.getStatus().pendingCount, 1);
    await c.retryPending();
    assert.equal(c.getValue('@alice.hp'), 97);
    await c.undoUser();
    assert.equal(c.getValue('@alice.hp'), 99);
  } finally { c.dispose(); cache.close(); }
});
