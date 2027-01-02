import test from 'node:test';
import assert from 'node:assert/strict';
import { indexedDB } from 'fake-indexeddb';
import { z } from 'zod';
import { hostEnvironment } from './host-fixture.js';
import { attachSillyTavern } from '../src/host/controller.js';
import { installKernel } from '../src/host/kernel.js';
import { archiveFromChat } from '../src/host/sillytavern.js';
import { expandPointers } from '../src/host/storage-pointers.js';
import { IndexedDbCache } from '../src/cache.js';
import { operationsMatchCommit } from '../src/parser.js';

function makeNoMutualDef() {
  return {
    id: 'kami-no-mutual-test',
    version: '1.0.0',
    schema: z.object({
      characters: z.record(z.string(), z.object({
        name: z.string().default(''),
        hp: z.number().default(100),
        note: z.string().default(''),
        combat: z.object({ rage: z.number().default(0) }).optional(),
      })).default({}),
    }),
    initialData: {
      characters: { alice: { name: 'Alice', hp: 100, note: '' } },
    },
    entities: [{ path: 'characters', type: 'character' }],
    modules: {
      combat: { label: '战斗', enabled: false, paths: ['characters.*.combat'] },
    },
  };
}

function makeKernelEnv(chatId = 'kernel-branch-test') {
  const files = new Map<string, any[]>();
  const handlers = new Map<string, Set<(...args: any[]) => unknown>>();
  const ctx: any = {
    chatId,
    characterId: 0,
    groupId: null,
    characters: [{ name: '测试', avatar: 'test.png' }],
    chat: [{ mes: '开场', extra: {}, swipe_id: 0, swipes: ['开场'], swipe_info: [{ extra: {} }], variables: [{}] }],
    chatMetadata: { integrity: 'test' },
    getRequestHeaders: () => ({}),
    updateChatMetadata: (m: any) => { ctx.chatMetadata = m; },
    eventTypes: {
      GENERATION_STARTED: 'start',
      GENERATION_ENDED: 'end',
      GENERATION_STOPPED: 'stop',
      MESSAGE_SWIPED: 'swipe',
      MESSAGE_SWIPE_DELETED: 'swipeDeleted',
      CHAT_CHANGED: 'chat',
      MESSAGE_EDITED: 'edit',
      MESSAGE_DELETED: 'delete',
    },
    eventSource: {
      on: (name: string, fn: any) => { if (!handlers.has(name)) handlers.set(name, new Set()); handlers.get(name)!.add(fn); },
      removeListener: (name: string, fn: any) => { handlers.get(name)?.delete(fn); },
    },
  };
  const fetcher = (async (url: any, opts?: any) => {
    const u = typeof url === 'string' ? url : url.url ?? String(url);
    if (u.endsWith('/version')) return Response.json({ pkgVersion: '1.19.0' });
    const body = JSON.parse(opts.body);
    if (u.endsWith('/api/chats/get')) return Response.json(files.get(body.file_name) ?? {});
    if (u.endsWith('/api/chats/save')) {
      files.set(body.file_name, structuredClone(body.chat));
      return Response.json({ ok: true });
    }
    throw new Error(`未知请求 ${u}`);
  }) as typeof fetch;
  const scope: any = {
    SillyTavern: { getContext: () => ctx },
    location: new URL('http://localhost:11451/'),
    fetch: fetcher,
    crypto,
  };
  const emit = async (name: string, ...args: any[]) => {
    for (const h of [...(handlers.get(name) ?? [])]) await h(...args);
  };
  const saveNative = () => files.set(ctx.chatId, structuredClone([{ chat_metadata: ctx.chatMetadata }, ...ctx.chat]));
  return { scope, ctx, files, handlers, emit, saveNative, fetcher };
}

test('1. 无 mutual 标签命名空间：user 动作 + 纯正文修改后切换 Swipe 与重载不报 REPLAY_REQUIRED / SAVE_TEXT_MISMATCH', async () => {
  const env = await hostEnvironment();
  const def = makeNoMutualDef();
  const opts = { namespace: 'kami', storageKey: 'kami', blockTags: { model: 'kami_vars' }, cache: false as const };
  let c = await attachSillyTavern(def, () => env.ctx, opts, env.fetcher);

  env.ctx.chat.push({ mes: '第一楼剧情。<kami_vars>{"$inc":{"@alice.hp":-10}}</kami_vars>', extra: {}, swipe_id: 0, swipes: ['第一楼剧情。<kami_vars>{"$inc":{"@alice.hp":-10}}</kami_vars>'], swipe_info: [{ extra: {} }], variables: [{}] });
  await c.processMessage(1);
  await c.setModule('combat', true, { index: 1 });
  await c.submit({ $set: { '@alice.note': '用户面板备注', '@alice.combat.rage': 3 } }, { index: 1 });
  assert.equal(c.getValue('@alice.hp'), 90);
  assert.equal(c.getValue('@alice.combat.rage'), 3);

  const msg = env.ctx.chat[1]!;
  // Simulate prose-only edit (typo fix / image_task rewrite) without any mutual block
  msg.mes = '第一楼剧情（已润色）。<kami_vars>{"$inc":{"@alice.hp":-10}}</kami_vars>';
  msg.swipes![0] = msg.mes;
  env.saveNative();
  const commit = c.runtime.getCommit()!;
  assert.equal(operationsMatchCommit(msg.mes, commit, { model: 'kami_vars' }), true);

  // Add second swipe and switch back to edited swipe 0
  msg.swipes!.push('另一分支。<kami_vars>{"$inc":{"@alice.hp":-25}}</kami_vars>');
  msg.swipe_info!.push({ extra: {} });
  msg.swipe_id = 1;
  msg.mes = msg.swipes![1]!;
  msg.extra = {};
  await env.emit('swipe', 1);
  await c.processMessage(1);
  assert.equal(c.getValue('@alice.hp'), 75);

  msg.swipe_id = 0;
  msg.mes = msg.swipes![0]!;
  msg.extra = structuredClone(msg.swipe_info![0]!.extra);
  await env.emit('swipe', 1);
  await c.whenIdle();
  assert.equal(c.ready, true, c.getStatus().reason);
  assert.equal(c.getValue('@alice.hp'), 90);
  assert.equal(c.getValue('@alice.note'), '用户面板备注');
  assert.equal(c.journal.read().some(e => e.code === 'REPLAY_REQUIRED' || e.code === 'SAVE_TEXT_MISMATCH'), false);

  // Reload chat (start()) with edited prose must also succeed without errors
  env.saveNative();
  c.dispose();
  c = await attachSillyTavern(def, () => env.ctx, opts, env.fetcher);
  assert.equal(c.ready, true, c.getStatus().reason);
  assert.equal(c.getValue('@alice.hp'), 90);
  assert.equal(c.getValue('@alice.note'), '用户面板备注');
  assert.equal(c.journal.read().some(e => e.code === 'REPLAY_REQUIRED' || e.code === 'SAVE_TEXT_MISMATCH'), false);
  c.dispose();
});

test('2. 中间楼层切 Swipe（无 mutual 标签）：下游楼层重演保留 setModule 与 submit 用户动作', async () => {
  const env = await hostEnvironment();
  const def = makeNoMutualDef();
  const opts = { namespace: 'kami', storageKey: 'kami', blockTags: { model: 'kami_vars' }, cache: false as const };
  const c = await attachSillyTavern(def, () => env.ctx, opts, env.fetcher);

  env.ctx.chat.push({ mes: '分叉楼A。<kami_vars>{"$inc":{"@alice.hp":-10}}</kami_vars>', extra: {}, swipe_id: 0, swipes: ['分叉楼A。<kami_vars>{"$inc":{"@alice.hp":-10}}</kami_vars>'], swipe_info: [{ extra: {} }], variables: [{}] });
  await c.processMessage(1);
  env.ctx.chat.push({ mes: '下游楼。<kami_vars>{"$inc":{"@alice.hp":-5}}</kami_vars>', extra: {}, swipe_id: 0, swipes: ['下游楼。<kami_vars>{"$inc":{"@alice.hp":-5}}</kami_vars>'], swipe_info: [{ extra: {} }], variables: [{}] });
  await c.processMessage(2);
  await c.setModule('combat', true, { index: 2 });
  await c.submit({ $set: { '@alice.combat.rage': 7 } }, { index: 2 });
  assert.equal(c.getValue('@alice.hp'), 85);
  assert.equal(c.getValue('@alice.combat.rage'), 7);

  // Create archived swipe 1 on floor 1
  const m1 = env.ctx.chat[1]!;
  m1.swipes!.push('分叉楼B。<kami_vars>{"$inc":{"@alice.hp":-30}}</kami_vars>');
  m1.swipe_info!.push({ extra: {} });
  m1.swipe_id = 1;
  m1.mes = m1.swipes![1]!;
  m1.extra = {};
  await c.processMessage(1);
  // Process marks dirty because downstream floor 2 still points to swipe 0; switching back to swipe 0 self-heals.
  m1.swipe_id = 0;
  m1.mes = m1.swipes![0]!;
  m1.extra = structuredClone(m1.swipe_info![0]!.extra);
  await env.emit('swipe', 1);
  await c.whenIdle();
  assert.equal(c.ready, true, c.getStatus().reason);
  assert.equal(c.getValue('@alice.hp'), 85);
  assert.equal(c.getValue('@alice.combat.rage'), 7);

  // Now switch from swipe 0 to archived swipe 1: downstream floor 2 auto-replays while keeping user actions.
  const journalBefore = c.journal.read().length;
  m1.swipe_id = 1;
  m1.mes = m1.swipes![1]!;
  m1.extra = structuredClone(m1.swipe_info![1]!.extra);
  await env.emit('swipe', 1);
  await c.whenIdle();
  assert.equal(c.ready, true, c.getStatus().reason);
  assert.equal(c.getValue('@alice.hp'), 65, '100 - 30 - 5 = 65');
  assert.equal(c.getValue('@alice.combat.rage'), 7, '下游楼 setModule 与 submit 用户动作必须保留');
  assert.equal(c.journal.read().slice(journalBefore).some(e => e.code === 'MODULE_DORMANT' || e.code === 'HISTORY_DIRTY'), false);
  c.dispose();
});

test('3. 中间楼层 Overswipe 不提前重演下游或抢写磁盘，切回旧 Swipe 正常恢复', async () => {
  const env = await hostEnvironment();
  let saveCalls = 0;
  const countingFetcher = (async (url: any, opts?: any) => {
    if (String(url).endsWith('/api/chats/save')) saveCalls++;
    return env.fetcher(url, opts);
  }) as typeof fetch;
  const c = await attachSillyTavern(env.def, () => env.ctx, { cache: false }, countingFetcher);
  const f1 = env.addReply('{"$inc":{"@alice.hp":-10}}');
  await c.processMessage(f1);
  const f2 = env.addReply('{"$inc":{"@alice.hp":-20}}');
  await c.processMessage(f2);
  assert.equal(c.getValue('@alice.hp'), 70);

  const m1 = env.ctx.chat[f1]!;
  const savesBeforeOverswipe = saveCalls;
  // Simulate ST 1.19 overswipe: swipe_id = swipes.length, extra still carries swipe 0 metadata
  m1.swipe_id = m1.swipes!.length;
  await env.emit('swipe', f1);
  await c.whenIdle();
  assert.equal(saveCalls, savesBeforeOverswipe, 'Overswipe 期间不得抢写磁盘');
  assert.equal(c.journal.read().some(e => e.code === 'AUTO_REPLAY'), false, 'Overswipe 期间不得提前重演下游');

  // Switch back to swipe 0
  m1.swipe_id = 0;
  m1.mes = m1.swipes![0]!;
  m1.extra = structuredClone(m1.swipe_info![0]!.extra);
  await env.emit('swipe', f1);
  await c.whenIdle();
  assert.equal(c.ready, true, c.getStatus().reason);
  assert.equal(c.getValue('@alice.hp'), 70);
  c.dispose();
});

test('4. 连续快速切换 Swipe（2 → 1 → 0）：被覆盖的切换静默退出，不标脏不报 STALE_BINDING', async () => {
  const env = await hostEnvironment();
  const c = await attachSillyTavern(env.def, () => env.ctx, { cache: false }, env.fetcher);
  const idx = env.addReply('{"$inc":{"@alice.hp":-10}}');
  await c.processMessage(idx);
  const msg = env.ctx.chat[idx]!;
  for (const delta of [-20, -30]) {
    const s = msg.swipes!.length;
    msg.swipes!.push(`回复${s}。<solve_operate>{"$inc":{"@alice.hp":${delta}}}</solve_operate>`);
    msg.swipe_info!.push({ extra: {} });
    msg.swipe_id = s;
    msg.mes = msg.swipes![s]!;
    msg.extra = {};
    await c.processMessage(idx);
  }
  assert.equal(c.getValue('@alice.hp'), 70);

  // Fire rapid back-to-back swipe switches without awaiting in between
  msg.swipe_id = 2; msg.mes = msg.swipes![2]!; msg.extra = structuredClone(msg.swipe_info![2]!.extra);
  const p2 = env.emit('swipe', idx);
  msg.swipe_id = 1; msg.mes = msg.swipes![1]!; msg.extra = structuredClone(msg.swipe_info![1]!.extra);
  const p1 = env.emit('swipe', idx);
  msg.swipe_id = 0; msg.mes = msg.swipes![0]!; msg.extra = structuredClone(msg.swipe_info![0]!.extra);
  const p0 = env.emit('swipe', idx);
  await Promise.all([p2, p1, p0]);
  await c.whenIdle();

  assert.equal(c.ready, true, c.getStatus().reason);
  assert.equal(c.getValue('@alice.hp'), 90);
  assert.equal(c.journal.read().some(e => e.code === 'STALE_BINDING' || e.code === 'HISTORY_DIRTY'), false);
  c.dispose();
});

test('5. 原生创建/切换分支聊天：共享 sessionId 时不串读/不清空主聊天 pending 草稿，正文微调不报 SAVE_TEXT_MISMATCH', async () => {
  const env = await hostEnvironment();
  const cache = new IndexedDbCache(indexedDB, `branch-pending-${crypto.randomUUID()}`);
  const opts = { namespace: 'kami', storageKey: 'kami', blockTags: { model: 'kami_vars' }, cache };
  const def = makeNoMutualDef();
  const main = await attachSillyTavern(def, () => env.ctx, opts, env.fetcher);

  env.ctx.chat.push({ mes: '分支点。<kami_vars>{"$inc":{"@alice.hp":-10}}</kami_vars>', extra: {}, swipe_id: 0, swipes: ['分支点。<kami_vars>{"$inc":{"@alice.hp":-10}}</kami_vars>'], swipe_info: [{ extra: {} }], variables: [{}] });
  await main.processMessage(1);
  const sessionId = main.runtime.sessionId;
  env.saveNative();

  // Main chat writes floor 2 and leaves an unsaved pending draft
  env.ctx.chat.push({ mes: '主线楼2。<kami_vars>{"$inc":{"@alice.hp":-5}}</kami_vars>', extra: {}, swipe_id: 0, swipes: ['主线楼2。<kami_vars>{"$inc":{"@alice.hp":-5}}</kami_vars>'], swipe_info: [{ extra: {} }], variables: [{}] });
  await main.processMessage(2);
  env.setFailBefore(true);
  await assert.rejects(main.submit({ $set: { '@alice.note': '主聊未保存草稿' } }, { index: 2 }));
  env.setFailBefore(false);
  const mainDrafts = await cache.loadPending<any[]>(sessionId);
  assert.equal(mainDrafts?.length, 1);
  assert.equal(mainDrafts![0].binding.chatId, 'controller-test');
  main.dispose();

  // Simulate ST bookmarks.js createBranch(1): copy chat_metadata, truncate chat[0..1], tweak prose slightly
  const mainFile = env.files.get('controller-test')!;
  const branchFile = structuredClone(mainFile.slice(0, 3));
  branchFile[0].chat_metadata.main_chat = 'controller-test';
  branchFile[0].chat_metadata.integrity = 'branch-integrity';
  branchFile[2].mes = '分支点（轻改文案）。<kami_vars>{"$inc":{"@alice.hp":-10}}</kami_vars>';
  branchFile[2].swipes[0] = branchFile[2].mes;
  env.files.set('branch-chat-1', branchFile);
  env.switchChat('branch-chat-1');

  const branch = await attachSillyTavern(def, () => env.ctx, opts, env.fetcher);
  assert.equal(branch.ready, true, branch.getStatus().reason);
  assert.equal(branch.getStatus().pendingCount, 0, '分支聊天不得导入主聊天的 pending 草稿');
  assert.equal(branch.getValue('@alice.hp'), 90);
  // Submitting inside branch must NOT erase main chat's pending draft
  await branch.submit({ $set: { '@alice.note': '分支修改' } }, { index: 1 });
  const remaining = await cache.loadPending<any[]>(sessionId);
  assert.equal(remaining?.length, 1, '分支保存后必须保留主聊天的 pending 草稿');
  assert.equal(remaining![0].binding.chatId, 'controller-test');
  assert.equal(branch.journal.read().some(e => e.code === 'PENDING_CONFLICT' || e.code === 'SAVE_TEXT_MISMATCH'), false);
  branch.dispose();
  cache.close();
});

test('6. storage v3 指针容错：非激活槽缺失/克隆重复自动剔除，索引错位自愈，激活槽缺失仍报 STORAGE_MISSING', async () => {
  const env = await hostEnvironment();
  let c = await attachSillyTavern(env.def, () => env.ctx, { cache: false }, env.fetcher);
  const idx = env.addReply('{"$inc":{"@alice.hp":-10}}');
  await c.processMessage(idx);
  const msg = env.ctx.chat[idx]!;
  msg.swipes!.push('分支1。<solve_operate>{"$inc":{"@alice.hp":-25}}</solve_operate>');
  msg.swipe_info!.push({ extra: {} });
  msg.swipe_id = 1;
  msg.mes = msg.swipes![1]!;
  msg.extra = {};
  await env.emit('swipe', idx);
  await c.processMessage(idx);
  const head1 = c.runtime.headId;
  c.dispose();

  // Simulate an old archive carrying redundant compact pointers.
  const oldHeader = env.files.get(env.ctx.chatId)![0].chat_metadata.solve;
  oldHeader.version = '0.5'; delete oldHeader.slots;
  const oldRow = env.files.get(env.ctx.chatId)![idx + 1];
  oldRow.extra.solve = { ref: oldRow.variables[1].solve.commit.id, index: 1 };
  oldRow.swipe_info[0].extra.solve = { ref: oldRow.variables[0].solve.commit.id };
  oldRow.swipe_info[1].extra.solve = { ...oldRow.extra.solve };
  // (a) Wipe inactive swipe 0's variables slot while keeping swipe_info[0].extra.solve.ref, plus add a cloned duplicate slot 2
  const file = structuredClone(env.files.get(env.ctx.chatId)!);
  const fMsg = file[idx + 1];
  delete fMsg.variables[0].solve;
  fMsg.swipes.push('克隆槽');
  fMsg.swipe_info.push({ extra: { solve: structuredClone(fMsg.extra.solve) } });
  const loaded = archiveFromChat(file[0].chat_metadata, file.slice(1));
  assert.ok(loaded?.commits[head1], '非激活槽缺失或克隆重复不得拖垮整聊解析');
  expandPointers(file.slice(1));
  assert.equal(file[idx + 1].swipe_info[0].extra.solve, undefined, '损坏的非激活指针应被剔除');
  assert.equal(file[idx + 1].swipe_info[2].extra.solve, undefined, '克隆重复的旧指针应被剔除');

  // (b) Shift declared pointer index on active slot to a wrong slot -> self-heals by refId scan
  const shiftedFile = structuredClone(env.files.get(env.ctx.chatId)!);
  shiftedFile[idx + 1].extra.solve.index = 0; // actual commit lives at index 1
  const shiftedArchive = archiveFromChat(shiftedFile[0].chat_metadata, shiftedFile.slice(1));
  assert.ok(shiftedArchive?.commits[head1], '索引错位应按 refId 扫描自愈');

  // (c) Active swipe variables slot wiped -> MUST still throw STORAGE_MISSING
  const brokenActive = structuredClone(env.files.get(env.ctx.chatId)!);
  delete brokenActive[idx + 1].variables[1].solve;
  assert.throws(() => archiveFromChat(brokenActive[0].chat_metadata, brokenActive.slice(1)), /缺少|丢失/u);
});

test('7. 多命名空间（solve + kami）共享 MESSAGE_SWIPED 协调器：单监听、零竞态、释放归零', async () => {
  const env = makeKernelEnv('kernel-swipe-coord');
  const kernel = installKernel({ scope: env.scope });
  const solveLease = kernel.openNamespace('solve', { kind: 'native', cache: false });
  const kamiLease = kernel.openNamespace('kami', {
    kind: 'external',
    scope: 'all-chats',
    macroPrefix: 'kami',
    blockTags: { model: 'kami_vars' },
    waitBeforeRequest: false,
    toastWarnings: false,
    enableGate: false,
    cache: false,
  });
  await solveLease.sessions.register(makeNoMutualDef(), { characters: ['test.png'], attach: { cache: false } });
  await kamiLease.sessions.register(makeNoMutualDef(), { attach: { cache: false } });
  await solveLease.sessions.settled();
  await kamiLease.sessions.settled();
  assert.equal(env.handlers.get('swipe')?.size, 1, '双命名空间只应注册一个共享 MESSAGE_SWIPED 监听');

  env.ctx.chat.push({
    mes: 's0。<solve_operate>{"$inc":{"@alice.hp":-10}}</solve_operate><kami_vars>{"$inc":{"@alice.hp":-5}}</kami_vars>',
    extra: {},
    swipe_id: 0,
    swipes: ['s0。<solve_operate>{"$inc":{"@alice.hp":-10}}</solve_operate><kami_vars>{"$inc":{"@alice.hp":-5}}</kami_vars>'],
    swipe_info: [{ extra: {} }],
    variables: [{}],
  });
  await solveLease.controller!.processMessage(1);
  await kamiLease.controller!.processMessage(1);
  assert.equal(solveLease.controller!.getValue('@alice.hp'), 90);
  assert.equal(kamiLease.controller!.getValue('@alice.hp'), 95);

  const msg = env.ctx.chat[1]!;
  msg.swipes!.push('s1。<solve_operate>{"$inc":{"@alice.hp":-30}}</solve_operate><kami_vars>{"$inc":{"@alice.hp":-20}}</kami_vars>');
  msg.swipe_info!.push({ extra: {} });
  msg.swipe_id = 1;
  msg.mes = msg.swipes![1]!;
  msg.extra = {};
  await env.emit('swipe', 1);
  await solveLease.controller!.processMessage(1);
  await kamiLease.controller!.processMessage(1);
  assert.equal(solveLease.controller!.getValue('@alice.hp'), 70);
  assert.equal(kamiLease.controller!.getValue('@alice.hp'), 80);

  // 压缩指针经过 structuredClone 后丢失非枚举的 headId，且宿主未发 swipe 事件。
  const choose = (index: number) => {
    msg.swipe_id = index;
    msg.mes = msg.swipes![index]!;
    msg.extra = structuredClone(msg.swipe_info![index]!.extra);
  };
  choose(0);
  const before = JSON.stringify(env.ctx.chat);
  const filesBefore = structuredClone(env.files);
  const both = [solveLease.controller!, kamiLease.controller!];
  for (const c of both) {
    assert.equal(c.getStatus().ready, false);
    assert.equal(c.getStatus().busy, true, '多个读取者复用同一次恢复');
  }
  await Promise.all(both.map(c => c.whenIdle()));
  for (const c of both) assert.equal(c.getStatus().ready, true);
  assert.deepEqual(both.map(c => c.getValue('@alice.hp')), [90, 95]);
  assert.equal(JSON.stringify(env.ctx.chat), before, '不改写回复、变量记录和候选');
  assert.deepEqual(env.files, filesBefore, '自动对齐不写入聊天文件');

  // 从没有调用 getStatus 的聊天直接开始生成，外部命名空间也必须先对齐。
  choose(1);
  await env.emit('start', 'normal');
  assert.deepEqual(both.map(c => c.getValue('@alice.hp')), [70, 80]);
  await env.emit('stop');

  // Switch back to swipe 0 via shared coordinator
  msg.swipe_id = 0;
  msg.mes = msg.swipes![0]!;
  msg.extra = structuredClone(msg.swipe_info![0]!.extra);
  await env.emit('swipe', 1);
  await solveLease.controller!.whenIdle();
  await kamiLease.controller!.whenIdle();
  assert.equal(solveLease.controller!.ready, true);
  assert.equal(kamiLease.controller!.ready, true);
  assert.equal(solveLease.controller!.getValue('@alice.hp'), 90);
  assert.equal(kamiLease.controller!.getValue('@alice.hp'), 95);

  await kamiLease.dispose();
  await solveLease.dispose();
  assert.equal(env.handlers.get('swipe')?.size ?? 0, 0, '释放最后一个租约后共享 swipe 监听应归零');
});

test('漏掉末楼删除通知时从本地历史恢复，切换聊天和待保存状态不能越过保护', async () => {
  const env = makeKernelEnv('missing-delete');
  const c = await attachSillyTavern(makeNoMutualDef(), () => env.ctx, { cache: false }, env.fetcher);
  const add = async (delta: number) => {
    const mes = '<solve_operate>{"$inc":{"@alice.hp":' + delta + '}}</solve_operate>';
    env.ctx.chat.push({ mes, extra: {}, swipe_id: 0, swipes: [mes], swipe_info: [{extra:{}}], variables: [{}] });
    await c.processMessage(env.ctx.chat.length - 1);
  };
  await add(-5);
  await add(-8);
  assert.equal(c.getValue('@alice.hp'), 87);
  const last = env.ctx.chat.pop();
  const oldHead = c.runtime.headId;
  const fail = Object.getOwnPropertyDescriptor(c.runtime, 'pendingCount');
  Object.defineProperty(c.runtime, 'pendingCount', { configurable: true, value: 1 });
  assert.equal(c.getStatus().busy, false);
  assert.equal(c.getStatus().ready, false);
  assert.equal(c.runtime.headId, oldHead);
  if (fail) Object.defineProperty(c.runtime, 'pendingCount', fail);
  else Reflect.deleteProperty(c.runtime, 'pendingCount');
  assert.equal(c.getStatus().busy, true);
  env.ctx.chatId = 'elsewhere';
  await c.whenIdle();
  assert.equal(c.runtime.headId, oldHead, '不能恢复已切走的聊天');
  env.ctx.chatId = 'missing-delete';
  assert.equal(c.getStatus().busy, true);
  env.ctx.chat.push(last);
  await c.whenIdle();
  assert.equal(c.runtime.headId, oldHead, '快速切回时丢弃过期恢复');
  env.ctx.chat.pop();
  await c.beforeRequest();
  assert.equal(c.getStatus().ready, true);
  assert.equal(c.getValue('@alice.hp'), 95);
  await c.dispose();
});
