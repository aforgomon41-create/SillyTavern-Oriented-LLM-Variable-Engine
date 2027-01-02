import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './host-fixture.js';
import { attachSillyTavern } from '../src/host/controller.js';
import { archiveFromChat } from '../src/host/sillytavern.js';
import { reconcileSwipeDeletion } from '../src/host/storage-pointers.js';
import { readToken } from '../src/host/storage-tokens.js';

async function two(storageVersion: 3 | 4) {
  const opts = { cache: false as const, blockTags: false as const, storageVersion };
  const e = await setup(opts);
  const i = e.ctx.chat.push({ mes: 'A', swipes: ['A'], swipe_id: 0, swipe_info: [{ extra: {} }], extra: {} }) - 1;
  const a = await e.controller.submit({ $inc: { '@alice.hp': -15 } });
  const r = e.ctx.chat[i]!;
  r.swipes!.push('B'); r.swipe_info!.push({ extra: {} });
  r.swipe_id = 1; r.mes = 'B'; r.extra = {};
  await e.emit('swipe', i);
  const b = await e.controller.submit({ $inc: { '@alice.hp': -30 } });
  assert.equal(e.controller.getValue('@alice.hp'), 70);
  const file = structuredClone(e.files.get(e.ctx.chatId)!);
  const history = e.controller.runtime.archive;
  e.controller.dispose();
  async function open(data: any[]) {
    e.files.set(e.ctx.chatId, structuredClone(data)); e.switchChat(e.ctx.chatId);
    return attachSillyTavern(e.def, () => e.ctx, opts, e.fetcher);
  }
  return { e, i, file, history, a, b, open };
}

function noPointers(file: any[]) {
  for (const r of file.slice(1)) {
    assert.equal(r.extra?.solve, undefined);
    for (const s of r.swipe_info ?? []) assert.equal(s?.extra?.solve, undefined);
  }
}

for (const version of [3, 4] as const) {
  test('格式 ' + version + ' 只写正式槽，重开、切换、原生保存、同一操作重试均保持正确归属', async () => {
    const { e, i, file, history, open, a, b } = await two(version);
    noPointers(file);
    assert.deepEqual(archiveFromChat(file[0].chat_metadata, file.slice(1)), history);
    file[i + 1].extra.solve = { ref: 'c:invalid' };
    file[i + 1].swipe_info[1].extra.solve = { ref: file[i + 1].variables[0].solve.commit.id };
    assert.deepEqual(archiveFromChat(file[0].chat_metadata, file.slice(1)), history);
    const c = await open(file);
    try {
      for (const [n, id, hp] of [[1, b.id, 70], [0, a.id, 85], [1, b.id, 70]] as const) {
        const r = e.ctx.chat[i]!;
        r.mes = r.swipes![n]!; r.swipe_id = n; r.extra = structuredClone(r.swipe_info![n]!.extra);
        await e.emit('swipe', i);
        assert.equal(c.getValue('@alice.hp'), hp);
        assert.equal(c.runtime.headId, id);
        assert.equal(r.extra!.solve.ref, undefined);
        assert.equal(readToken(r.variables[n].solve.commit.id), id);
        e.saveNative(); noPointers(e.files.get(e.ctx.chatId)!);
      }
      for (let n = 0; n < 2; n++) await c.submit({ $inc: { '@alice.hp': -1 } }, { actionId: 'only-once' });
      assert.equal(c.getValue('@alice.hp'), 69);
      noPointers(e.files.get(e.ctx.chatId)!);
    } finally { c.dispose(); }
    const again = await open(e.files.get(e.ctx.chatId)!);
    try { assert.equal(again.getValue('@alice.hp'), 69); } finally { again.dispose(); }
  });
  test('格式 ' + version + ' 无引用也可纠正互换，拒绝同文克隆、缺失当前记录并保护外部数据', async () => {
    const { e, i, file, history, open } = await two(version);
    const row = file[i + 1];
    const check = () => archiveFromChat(file[0].chat_metadata, file.slice(1));
    const a = row.variables[0].solve, b = row.variables[1].solve;
    row.variables = [{ solve: b, foreign: 'A' }, { solve: a, foreign: 'B' }];
    assert.deepEqual(check(), history);
    assert.equal(row.variables[0].solve, b);
    const c = await open(file);
    try {
      assert.equal(c.getValue('@alice.hp'), 70);
      await c.submit({ $inc: { '@alice.hp': -1 } });
      assert.deepEqual(e.files.get(e.ctx.chatId)![i + 1].variables.map((x: any) => x.foreign), ['A', 'B']);
    } finally { c.dispose(); }
    row.variables = [{ solve: a }, {}];
    assert.throws(check, { code: 'STORAGE_MISSING' });
    row.variables[1].solve = b;
    row.swipes.push('B'); row.swipe_info.push({ extra: {} }); row.variables.push({ solve: structuredClone(b) });
    assert.throws(check, { code: 'STORAGE_HEAD_MISMATCH' });
    row.mes = row.swipes[2] = '新的 C'; row.swipe_id = 2;
    const fresh = await open(file);
    try { assert.equal(fresh.getValue('@alice.hp'), 100); } finally { fresh.dispose(); }
  });
  test('格式 ' + version + ' 新候选还没有变量槽时删除前面的候选，存活记录只移动一次', async () => {
    const { i, file, history, a, b } = await two(version);
    for (const removed of [0, 1, 2]) {
      const row = structuredClone(file[i + 1]);
      row.swipes = ['A', 'B', 'C'].filter((_, n) => n !== removed);
      row.swipe_info = [{ extra: {} }, { extra: {} }];
      row.mes = row.swipes[1]; row.swipe_id = 1;
      reconcileSwipeDeletion([row], history, { messageId: 0, swipeId: removed, newSwipeId: 1 });
      assert.equal(readToken(row.variables[0].solve.commit.id), removed === 0 ? b.id : a.id);
      if (removed === 2) {
        assert.equal(readToken(row.variables[1].solve.commit.id), b.id);
        assert.equal(row.extra.solve.headId, b.id);
      } else {
        assert.equal(row.variables[1].solve, undefined);
        assert.equal(row.extra.solve, undefined);
      }
    }
  });
}

test('正常新回复只在内存当前状态上执行，无额外整聊解析和重复选中', async () => {
  const { controller: c, addReply } = await setup({ cache: false });
  let loads = 0, selections = 0;
  const load = c.adapter.loadMemory.bind(c.adapter), select = c.runtime.select.bind(c.runtime);
  c.adapter.loadMemory = () => { loads++; return load(); };
  c.runtime.select = (...args) => { selections++; return select(...args); };
  try {
    await c.processMessage(addReply());
    assert.equal(c.getValue('@alice.hp'), 85);
    assert.deepEqual({ loads, selections }, { loads: 0, selections: 0 });
  } finally { c.dispose(); }
});
