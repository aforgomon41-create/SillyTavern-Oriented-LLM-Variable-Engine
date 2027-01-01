import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './host-fixture.js';
import { attachSillyTavern } from '../src/host/controller.js';

const hp = '@alice.hp';
const delta = (amount: number) => ({ $inc: { [hp]: amount } });
const block = (amount: number) => '<solve_operate>' + JSON.stringify(delta(amount)) + '</solve_operate>';
type Env = Awaited<ReturnType<typeof setup>>;
async function add(e: Env, amount: number) {
  const i = e.addReply(JSON.stringify(delta(amount)));
  await e.controller.processMessage(i);
  return i;
}
function select(e: Env, index: number, slot: number) {
  const m = e.ctx.chat[index]!;
  m.swipe_id = slot;
  m.mes = m.swipes![slot]!;
  m.extra = structuredClone(m.swipe_info![slot]!.extra);
}
async function choose(e: Env, index: number, slot: number) {
  select(e, index, slot);
  await e.emit('swipe', index);
  await e.controller.whenIdle();
}
async function reopen(e: Env) {
  e.controller.dispose();
  e.switchChat(e.ctx.chatId);
  e.controller = await attachSillyTavern(e.def, () => e.ctx, { cache: false }, e.fetcher);
  await e.controller.whenIdle();
}
function expectHp(e: Env, value: number) {
  const c = e.controller, s = c.getStatus();
  assert.ok(s.ready, s.reason);
  assert.equal(c.getValue(hp), value);
  assert.equal(JSON.parse(e.macros.get('solve_json').handler({ unnamedArgs: [] })).characters['@alice'].hp, value);
  assert.equal(e.ctx.chatMetadata.variables.solve.data.characters.alice.hp, value);
  assert.equal(e.ctx.chatMetadata.variables.solve.ready, true);
}
for (const storageVersion of [3, 4] as const) {
  for (const mode of ['event', 'reload', 'missed', 'submit', 'rebuild'] as const) {
    test(`格式 ${storageVersion} 中间回复切到纯剧情后不继承旧候选的扣减 · ${mode}`, async () => {
      const e = await setup({ cache: false, storageVersion });
      try {
        const i = await add(e, -10), m = e.ctx.chat[i]!;
        m.swipes!.push('没有受伤'); m.swipe_info!.push({ extra: {} });
        await choose(e, i, 1);
        await e.controller.processMessage(i);
        await choose(e, i, 0);
        await add(e, -5);
        expectHp(e, 85);
        if (mode === 'event') await choose(e, i, 1);
        else {
          select(e, i, 1);
          if (mode === 'reload') { e.saveNative(); await reopen(e); }
          else {
            assert.equal(e.controller.getStatus().ready, false);
            assert.throws(() => e.controller.getValue(hp));
            assert.equal(e.macros.get('solve_json').handler({ unnamedArgs: [] }), '');
            if (mode === 'missed') await e.controller.beforeRequest();
            if (mode === 'rebuild') await e.controller.rebuild();
          }
        }
        if (mode !== 'submit') expectHp(e, 95);
        await e.controller.submit(delta(-1));
        expectHp(e, 94);
        await reopen(e); expectHp(e, 94);
        await choose(e, i, 0); expectHp(e, 84);
        await choose(e, i, 1); expectHp(e, 94);
      } finally { e.controller.dispose(); }
    });
  }
}
test('重新生成纯剧情可首次写入，重复处理、重开都不重复扣减', async () => {
  const e = await setup({ cache: false });
  try {
    await add(e,-10); await add(e,-5);
    await e.emit('start','regenerate',{},false); e.ctx.chat.pop(); await e.emit('delete',2);
    e.ctx.chat.push({ mes: '只有剧情', extra: {} }); e.saveNative(); await e.emit('end');
    expectHp(e,90);
    const id = { actionId: 'heal-test' };
    await e.controller.submit(delta(-1), id);
    await e.controller.submit(delta(-1), id);
    await e.controller.processMessage(2);
    expectHp(e,89);
    await reopen(e); expectHp(e,89);
  } finally { e.controller.dispose(); }
});
test('纯剧情后补操作，编辑通知和手动重放均可纳入历史，重复重放不会叠加', async () => {
  for (const mode of ['edit', 'manual', 'reload', 'missed']) {
    const e = await setup({ cache: false });
    try {
      await add(e,-10);
      e.ctx.chat.push({ mes: '剧情', extra: {} }); await e.controller.processMessage(2);
      await add(e,-5);
      e.ctx.chat[2]!.mes += block(-20);
      if (mode === 'edit') await e.emit('edit',2);
      else if (mode === 'reload') { e.saveNative(); await reopen(e); }
      else if (mode === 'missed') {
        assert.equal(e.controller.getStatus().ready, false);
        await e.controller.beforeRequest();
      }
      else await e.controller.replayFrom(2);
      await e.controller.whenIdle(); expectHp(e,65);
      await e.controller.replayFrom(2); expectHp(e,65);
      await reopen(e); expectHp(e,65);
    } finally { e.controller.dispose(); }
  }
});
test('脚本改写旧楼后自动续算已归档的后续楼层，保留玩家动作', async () => {
  for (const blockTags of [false,undefined] as const) {
    const e = await setup({ cache:false,blockTags });
    try {
      for (const n of [-10,-5]) {
        e.ctx.chat.push({mes:'剧情', extra:{}});
        await e.controller.submit(delta(n));
      }
      await e.controller.submit(delta(-1), {index:1});
      expectHp(e,84);
      await e.controller.submit(delta(-1)); expectHp(e,83);
    } finally { e.controller.dispose(); }
  }
});
test('漏掉中间切换通知，在下一次生成前按当前候选修复', async () => {
  const e = await setup({ cache:false });
  try {
    const i = await add(e,-10), m=e.ctx.chat[i]!;
    m.swipes!.push(block(-30)); m.swipe_info!.push({extra:{}});
    await choose(e,i,1); await e.controller.processMessage(i); await add(e,-5); expectHp(e,65);
    select(e,i,0); await e.emit('start','normal'); expectHp(e,85);
    e.addReply(JSON.stringify(delta(-1))); await e.emit('end'); expectHp(e,84);
  } finally { e.controller.dispose(); }
});

test('玩家草稿重试只允许写回原候选，切回后恰好执行一次', async () => {
  const e = await setup({ cache: false });
  try {
    const i = await add(e, -10), m = e.ctx.chat[i]!;
    m.swipes!.push(block(-30)); m.swipe_info!.push({ extra: {} });
    await choose(e, i, 1); await e.controller.processMessage(i);
    await choose(e, i, 0);
    e.setFailBefore(true);
    await assert.rejects(e.controller.submit(delta(-1)));
    e.setFailBefore(false);
    const draft = e.controller.getPending()[0]!;
    await choose(e, i, 1);
    const before = structuredClone(e.files.get(e.ctx.chatId));
    await assert.rejects(e.controller.retryPending(), { code: 'PENDING_CONFLICT' });
    assert.equal(e.controller.getPending()[0]?.commit.id, draft.commit.id);
    assert.deepEqual(e.files.get(e.ctx.chatId), before);
    await choose(e, i, 0);
    await e.controller.retryPending();
    expectHp(e, 89);
    await choose(e, i, 1); expectHp(e, 70);
  } finally { e.controller.dispose(); }
});

test('保存时上游悄悄切换，禁止用旧计算覆盖新选择，切回后可重试', async () => {
  const e = await setup({ cache: false });
  try {
    const i = await add(e, -10), m = e.ctx.chat[i]!;
    m.swipes!.push('无伤'); m.swipe_info!.push({ extra: {} });
    await add(e, -5);
    const before = structuredClone(e.files.get(e.ctx.chatId));
    const adapter = e.controller.adapter;
    const read = adapter.readFile.bind(adapter);
    adapter.readFile = async () => {
      const file = await read(); adapter.readFile = read;
      select(e, i, 1);
      return file;
    };
    await assert.rejects(e.controller.submit(delta(-1)), { code: 'STALE_BINDING' });
    await assert.rejects(e.controller.retryPending(), { code: 'PENDING_CONFLICT' });
    assert.deepEqual(e.files.get(e.ctx.chatId), before);
    assert.equal(e.controller.getPending().length, 1);
    select(e, i, 0);
    await e.controller.retryPending();
    expectHp(e, 84);
  } finally { e.controller.dispose(); }
});

test('模型夹带的玩家操作首次处理被忽略，改写上游后也不会生效', async () => {
  const e = await setup({ cache: false });
  try {
    const i = await add(e, -10);
    e.ctx.chat.push({ mes: block(-5) + '<solve_mutual_operate>[' + JSON.stringify(delta(-37)) + ']</solve_mutual_operate>', extra: {} });
    await e.controller.processMessage(2); expectHp(e, 85);
    await e.controller.submit(delta(-1), { index: i }); expectHp(e, 84);
    e.ctx.chat[2]!.mes += '仅修改剧情。';
    await e.emit('edit', 2); expectHp(e, 84);
    await reopen(e); expectHp(e, 84);
  } finally { e.controller.dispose(); }
});

test('切换开场白为纯剧情，后续不再继承已隐藏的开场玩家动作', async () => {
  const e = await setup({ cache: false });
  try {
    await e.controller.submit(delta(-10));
    const m = e.ctx.chat[0]!;
    m.swipes!.push('无伤开场'); m.swipe_info!.push({ extra: {} });
    await add(e, -5);
    await choose(e, 0, 1); expectHp(e, 95);
    await reopen(e); expectHp(e, 95);
  } finally { e.controller.dispose(); }
});

for (const storageVersion of [3, 4] as const) {
  test(`格式 ${storageVersion} 当前消息丢失指针时按同槽正式记录找回，不重复执行`, async () => {
    const e = await setup({ cache: false, storageVersion });
    try {
      const i = await add(e, -10);
      const head = e.controller.runtime.headId, m = e.ctx.chat[i]!;
      delete m.extra!.solve;
      e.saveNative(); await reopen(e);
      expectHp(e, 90);
      assert.equal(e.controller.runtime.headId, head);
      await e.controller.submit(delta(-1)); expectHp(e, 89);
    } finally { e.controller.dispose(); }
  });
}

test('候选仍是生成占位或操作块尚未写完时，不允许当纯剧情写入', async () => {
  const e = await setup({ cache: false });
  try {
    const i = await add(e, -10), m = e.ctx.chat[i]!;
    const before = structuredClone(e.files.get(e.ctx.chatId));
    m.swipe_id = m.swipes!.length;
    await assert.rejects(e.controller.submit(delta(-1)), { code: 'NO_SWIPE_STATE' });
    m.mes = '还在生成<solve_operate>'; m.swipes!.push(m.mes);
    await assert.rejects(e.controller.submit(delta(-1)), { code: 'NO_SWIPE_STATE' });
    assert.deepEqual(e.files.get(e.ctx.chatId), before);
  } finally { e.controller.dispose(); }
});
