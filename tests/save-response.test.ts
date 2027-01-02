import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { attachSillyTavern } from '../src/host/controller.js';
import { hostEnvironment } from './host-fixture.js';

async function tagged() {
  const e = await hostEnvironment();
  const counts = { reads: 0, parsed: 0, writes: 0 };
  let damage = false;
  const fetcher: typeof fetch = async (url, init) => {
    const response = await e.fetcher(url, init);
    if (url === '/api/chats/save') {
      counts.writes++;
      if (damage) delete e.files.get(e.ctx.chatId)![0].chat_metadata.variables.solve;
    }
    if (url !== '/api/chats/get') return response;
    counts.reads++;
    const data = await response.text();
    const digest = createHash('sha1').update(data).digest('base64').slice(0, 27);
    const result = new Response(data, { headers: { etag: 'W/"' + Buffer.byteLength(data).toString(16) + '-' + digest + '"' } });
    const parse = result.json.bind(result);
    result.json = () => { counts.parsed++; return parse(); };
    return result;
  };
  const attach = () => attachSillyTavern(e.def, () => e.ctx, { cache: false }, fetcher);
  const c = await attach();
  const reset = () => Object.assign(counts, { reads: 0, parsed: 0, writes: 0 });
  reset();
  return { ...e, c, counts, reset, attach, damage: (on: boolean) => { damage = on; } };
}

test('确认过的回复重复送达无读写，连续修改只核对响应标记，视图损坏仍可发现', async () => {
  const e = await tagged(), { c, counts } = e;
  try {
    const index = e.addReply();
    await c.processMessage(index);
    assert.deepEqual(counts, { reads: 2, parsed: 0, writes: 1 });
    e.reset();
    await c.processMessage(index);
    for (let i = 0; i < 100; i++) assert.equal(c.getValue('@alice.hp'), 85);
    assert.deepEqual(counts, { reads: 0, parsed: 0, writes: 0 });
    e.damage(true);
    await assert.rejects(c.submit({ $inc: { '@alice.hp': -3 } }), { code: 'VARIABLES_VERIFY_FAILED' });
    assert.equal(counts.parsed, 1);
    assert.equal(c.getPending().length, 1);
    e.damage(false);
    await c.retryPending();
    assert.equal(c.getValue('@alice.hp'), 82);
  } finally { c.dispose(); }
});

test('响应标记变化时重新读取，过期客户端不能覆盖另一个窗口的操作', async () => {
  const e = await tagged(), { c } = e;
  const second = await hostEnvironment();
  second.ctx.chat = structuredClone(e.ctx.chat);
  second.ctx.chatMetadata = structuredClone(e.ctx.chatMetadata);
  const other = await attachSillyTavern(e.def, () => second.ctx, { cache: false }, e.fetcher);
  try {
    await other.submit({ $inc: { '@alice.hp': -20 } });
    e.reset();
    await assert.rejects(c.submit({ $inc: { '@alice.hp': -5 } }), { code: 'REMOTE_HEAD_CHANGED' });
    assert.deepEqual(e.counts, { reads: 1, parsed: 1, writes: 0 });
    assert.equal(e.files.get(e.ctx.chatId)![0].chat_metadata.variables.solve.data.characters.alice.hp, 80);
  } finally { other.dispose(); c.dispose(); }
});

test('相邻编辑共用一次写入，移动、引用、原子回滚、级联删除和逐步撤销仍生效', async () => {
  const e = await tagged(), { c } = e;
  try {
    assert.equal(c.getValue('@sword.name'), '剑');
    const copy = c.getValue('@alice');
    copy.gold = 0;
    e.ctx.chatMetadata.variables.solve.data.characters.alice.gold = 1;
    const move = c.submit({ $group: [{ $inc: { '@alice.gold': -30 } }, { $move: { '@sword': '@alice.items' } }] });
    await Promise.resolve();
    await Promise.resolve();
    const link = c.submit({ $set: { '@bob.friend': '@alice' } });
    const rollback = c.submit({ $group: [{ $inc: { '@bob.hp': -10 } }, { $inc: { '@alice.gold': -100 } }] });
    await c.flush();
    const commits = await Promise.all([move, link, rollback]);
    assert.equal(new Set(commits.map(v => v.id)).size, 3);
    assert.equal(e.counts.writes, 1);
    assert.equal(c.getValue('@alice.gold'), 20);
    assert.equal(c.getValue('@bob.hp'), 80);
    assert.equal(c.getValue('@bob.friend'), '@alice');
    assert.equal(c.getValue('@sword.name'), '剑');
    assert.equal(c.getValue('@alice.items.sword.name'), '剑');
    assert.ok(c.getEntityHistory('sword').some(v => v.pointerAfter === '/characters/alice/items/sword'));
    await c.submit({ $deleteEntity: ['@alice'] });
    assert.equal(c.getValue('@bob.friend'), null);
    assert.throws(() => c.getValue('@sword.name'), { code: 'ENTITY_NOT_FOUND' });
    await c.undoUser();
    assert.equal(c.getValue('@bob.friend'), '@alice');
    assert.equal(c.getValue('@alice.gold'), 20);
    assert.equal(c.getValue('@sword.name'), '剑');
  } finally { c.dispose(); }
});

test('写入成功但回读断网的回复，重复通知时仍要重新核对存档', async () => {
  const e = await hostEnvironment();
  let disconnect = false, writes = 0, reads = 0;
  const fetcher: typeof fetch = async (url, init) => {
    if (url === '/api/chats/get') {
      reads++;
      if (disconnect) { disconnect = false; throw new Error('回读断网'); }
    }
    if (url === '/api/chats/save' && ++writes === 2) disconnect = true;
    return e.fetcher(url, init);
  };
  const c = await attachSillyTavern(e.def, () => e.ctx, { cache: false }, fetcher);
  try {
    const index = e.addReply();
    await c.processMessage(index);
    reads = 0;
    await c.processMessage(index);
    assert.equal(reads, 1);
    assert.equal(writes, 2);
    assert.equal(c.getValue('@alice.hp'), 85);
  } finally { c.dispose(); }
});
