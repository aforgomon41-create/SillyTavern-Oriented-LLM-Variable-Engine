import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './host-fixture.js';
import { attachSillyTavern } from '../src/host/controller.js';
import { archiveFromChat } from '../src/host/sillytavern.js';
import { expandPointers } from '../src/host/storage-pointers.js';
import { readToken as expectedHead } from '../src/host/storage-tokens.js';
import { canonical } from '../src/json.js';

async function pair(storageVersion: 3 | 4) {
  const options = { storageVersion, cache: false as const };
  const e = await setup(options);
  const i = e.addReply();
  await e.controller.processMessage(i);
  const message = e.ctx.chat[i]!;
  message.swipes!.push('另一个回复。<solve_operate>{"$inc":{"@alice.hp":-30}}</solve_operate>');
  message.swipe_info!.push({ extra: structuredClone(message.extra) });
  message.swipe_id = 1;
  message.mes = message.swipes![1]!;
  message.extra = structuredClone(message.extra);
  await e.emit('swipe', i);
  await e.controller.processMessage(i);
  assert.equal(e.controller.getValue('@alice.hp'), 70);
  e.controller.dispose();
  const file = structuredClone(e.files.get(e.ctx.chatId)!);
  // Recreate the v3/v4 wire layout a pre-slot client would have written.
  const header = file[0].chat_metadata.solve;
  header.version = '0.5'; delete header.slots;
  for (const row of file.slice(1)) {
    for (const [n, slot] of (row.variables ?? []).entries()) if (slot?.solve) {
      const marker = { ref: slot.solve.commit.id, ...(n ? { index: n } : {}) };
      row.swipe_info[n].extra.solve = marker;
      if ((row.swipe_id ?? 0) === n) row.extra.solve = { ...marker };
    }
  }
  e.files.set(e.ctx.chatId, structuredClone(file));
  const open = async () => {
    e.switchChat(e.ctx.chatId);
    return attachSillyTavern(e.def, () => e.ctx, options, e.fetcher);
  };
  return { e, file, i, open };
}

const archive = (file: any[]) => archiveFromChat(file[0].chat_metadata, file.slice(1));
const lose = (m: any) => { delete m.extra.solve; delete m.swipe_info[1].extra.solve; };
const stale = (m: any) => {
  m.extra.solve = structuredClone(m.swipe_info[0].extra.solve);
  m.swipe_info[1].extra.solve = structuredClone(m.extra.solve);
};
const reverse = (m: any) => {
  const [a, b] = m.variables;
  [a.solve, b.solve] = [b.solve, a.solve];
};

for (const version of [3, 4] as const) {
  test('格式 ' + version + ' 从当前正文与正式记录重建引用，读取原档不产生副作用', async () => {
    const { file, i } = await pair(version);
    const expected = canonical(archive(file)!);
    for (const change of [lose, stale, reverse,
      (m: any) => { delete m.extra.solve; delete m.swipe_info; },
      (m: any) => { m.extra.solve.ref = 'c:?'; },
      (m: any) => { delete m.extra.solve.ref; delete m.swipe_info[1].extra.solve.ref; },
      (m: any) => { m.extra.solve.index = 100; m.swipe_info[1].extra.solve.index = -1; },
      (m: any) => { delete m.swipe_info[0].extra.solve; },
    ]) {
      const copy = structuredClone(file), m = copy[i + 1];
      change(m);
      const original = structuredClone(copy);
      assert.equal(canonical(archive(copy)!), expected);
      assert.deepEqual(copy, original);
      expandPointers([m], 'solve', copy[0].chat_metadata.solve.storage);
      assert.equal(m.extra.solve.nativeIndex, 1);
      assert.equal(m.extra.solve.headId, expectedHead(file[i + 1].extra.solve.ref));
      const once = structuredClone(copy);
      expandPointers([m], 'solve', copy[0].chat_metadata.solve.storage);
      assert.deepEqual(copy, once);
    }
  });

  test('格式 ' + version + ' 自动纠错后可继续写入、重开和切回旧回复，不改其他变量', async () => {
    const { file, i, e, open } = await pair(version);
    const m = file[i + 1];
    reverse(m);
    m.variables[0].other = 'A'; m.variables[1].other = 'B';
    m.extra.solve.ref = 'c:?';
    e.files.set(e.ctx.chatId, file);
    const c = await open();
    assert.equal(c.getValue('@alice.hp'), 70);
    await c.submit({ $inc: { '@alice.hp': -1 } });
    c.dispose();
    const after = await open(), row = e.ctx.chat[i]!;
    assert.equal(after.getValue('@alice.hp'), 69);
    assert.deepEqual(row.variables.map((x: any) => x.other), ['A', 'B']);
    row.swipe_id = 0; row.mes = row.swipes![0]!; row.extra = structuredClone(row.swipe_info![0]!.extra);
    await e.emit('swipe', i);
    assert.equal(after.getValue('@alice.hp'), 85);
    after.dispose();
  });
}

test('正式记录缺失、归属不明、正文冲突时不猜测，不改写原档', async () => {
  const { file, i } = await pair(3);
  for (const change of [
    (m: any) => { delete m.variables[1].solve; },
    (m: any) => { delete m.variables[1].solve; stale(m); m.extra.solve.index = 1; },
    (m: any) => { delete m.variables[1].solve; stale(m); m.extra.solve.commits = {}; },
    (m: any) => { stale(m); m.mes = m.swipes[1] = '已经换成另一条回复'; },
    (m: any) => { lose(m); m.swipes[0] = m.swipes[1]; },
    (m: any) => { reverse(m); m.mes = m.swipes[1] = '不完整'; },
    (m: any) => { lose(m); m.variables[1].solve.commit.id = 'c:?'; },
  ]) {
    const copy = structuredClone(file);
    change(copy[i + 1]);
    const original = structuredClone(copy);
    assert.throws(() => archive(copy), (error: any) => /^STORAGE_/.test(error.code));
    assert.deepEqual(copy, original);
  }
});

test('五千楼重复读取与追加普通消息不再遍历中间楼层或解析提交链', async () => {
  const { controller, ctx, addReply } = await setup({ cache: false, blockTags: false });
  const index = addReply();
  await controller.submit({ $inc: { '@alice.hp': -1 } });
  const chat = ctx.chat;
  for (let n = 0; n < 5000; n++) chat.push({ mes: '普通消息', is_user: n % 2 === 0, extra: {} });
  let reads = 0, links = 0;
  ctx.chat = new Proxy(chat, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && Number(prop) > index && Number(prop) < 5000) reads++;
      return Reflect.get(target, prop, receiver);
    },
  });
  const link = controller.runtime.historyLink.bind(controller.runtime);
  controller.runtime.historyLink = id => { links++; return link(id); };
  assert.ok(controller.getStatus().ready);
  assert.ok(reads > 4900 && links > 0);
  reads = links = 0;
  for (let n = 0; n < 100; n++) {
    if (n === 50) chat.push({ mes: '新回复', extra: {} });
    assert.equal(controller.getValue('@alice.hp'), 99);
    assert.ok(controller.getStatus().ready);
  }
  assert.deepEqual({ reads, links }, { reads: 0, links: 0 });
  controller.dispose();
});

test('运行中丢失两份指针或更换引用后，按选中的正式记录纠正，不重复执行操作', async () => {
  const { i, e, open } = await pair(3);
  const c = await open(), row = e.ctx.chat[i]!;
  const head = c.runtime.headId;
  assert.equal(c.getValue('@alice.hp'), 70);
  const expected = row.extra!.solve.headId;
  row.extra!.solve.ref = 'c:?';
  assert.equal(c.getValue('@alice.hp'), 70);
  assert.equal(row.extra!.solve.headId, expected);
  lose(row);
  assert.equal(c.getValue('@alice.hp'), 70);
  assert.equal(row.extra!.solve.headId, expected);
  assert.equal(c.runtime.headId, head);
  c.dispose();
});

test('新回复继承旧回复的两份指针和变量副本时仍从共同上游开始', async () => {
  const { i, e, open } = await pair(4);
  const c = await open(), row = e.ctx.chat[i]!;
  row.swipes!.push('第三条。<solve_operate>{"$inc":{"@alice.hp":-40}}</solve_operate>');
  row.swipe_info!.push(structuredClone(row.swipe_info![1]!));
  row.variables.push(structuredClone(row.variables[1]));
  row.swipe_id = 2; row.mes = row.swipes![2]!; row.extra = structuredClone(row.extra);
  await e.emit('swipe', i);
  await c.processMessage(i);
  assert.equal(c.getValue('@alice.hp'), 60);
  c.dispose();
  const after = await open();
  assert.equal(after.getValue('@alice.hp'), 60);
  for (const [choice, hp] of [[0, 85], [1, 70], [2, 60]] as const) {
    const current = e.ctx.chat[i]!;
    current.swipe_id = choice; current.mes = current.swipes![choice]!;
    current.extra = structuredClone(current.swipe_info![choice]!.extra);
    await e.emit('swipe', i);
    assert.equal(after.getValue('@alice.hp'), hp);
  }
  after.dispose();
});
