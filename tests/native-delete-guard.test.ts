import test from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { z } from 'zod';
import { installKernel } from '../src/host/kernel.js';
import { archiveFromChat } from '../src/host/sillytavern.js';
import { restore } from '../src/history.js';
import type { HostContext } from '../src/host/sillytavern.js';
import type { Definition } from '../src/types.js';

const KAMI_OPTIONS = {
  kind: 'external' as const,
  scope: 'all-chats' as const,
  macroPrefix: false as const,
  blockTags: false as const,
  waitBeforeRequest: false,
  toastWarnings: false,
  enableGate: false,
  enableStatusBar: false,
  enableLauncher: false,
  cache: false as const,
};

function makeHost(chatId = 'delete-guard-chat') {
  const files = new Map<string, any[]>();
  const handlers = new Map<string, Set<(...args: any[]) => unknown>>();
  const ctx: HostContext = {
    chatId,
    characterId: 0,
    groupId: null,
    characters: [{ name: 'Alice', avatar: 'alice.png' }],
    chat: [{ mes: '开场白', extra: { thirdParty: 'greet' } }],
    chatMetadata: { integrity: 'ok', thirdPartyMeta: { keep: true } },
    getRequestHeaders: () => ({}),
    updateChatMetadata: m => { ctx.chatMetadata = m; },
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
      on: (name, fn) => {
        if (!handlers.has(name)) handlers.set(name, new Set());
        handlers.get(name)!.add(fn);
      },
      makeLast: (name, fn) => {
        if (!handlers.has(name)) handlers.set(name, new Set());
        handlers.get(name)!.add(fn);
      },
      removeListener: (name, fn) => { handlers.get(name)?.delete(fn); },
    },
  };

  const baseFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = typeof input === 'string' ? input : 'url' in input ? input.url : input.href;
    const url = new URL(rawUrl, 'http://localhost:11451');
    if (url.pathname === '/version') return Response.json({ pkgVersion: '1.19.0' });
    const req = new Request(typeof input === 'object' && 'clone' in input ? input.clone() : url, init);
    const bytes = Buffer.from(await req.arrayBuffer());
    const text = req.headers.get('content-encoding') === 'gzip'
      ? gunzipSync(bytes).toString('utf8')
      : bytes.toString('utf8');
    const body = text ? JSON.parse(text) : {};
    if (url.pathname === '/api/chats/get') {
      return Response.json(files.get(body.file_name) ?? {});
    }
    if (url.pathname === '/api/chats/save') {
      files.set(body.file_name, structuredClone(body.chat));
      return Response.json({ ok: true });
    }
    throw new Error(`未知请求: ${url.pathname}`);
  }) as typeof fetch;

  const scope: any = {
    SillyTavern: { getContext: () => ctx },
    location: new URL('http://localhost:11451/'),
    fetch: baseFetch,
    crypto,
  };

  const emit = async (name: string, ...args: any[]) => {
    for (const fn of [...handlers.get(name) ?? []]) await fn(...args);
  };

  const saveNative = () => scope.fetch('/api/chats/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      file_name: ctx.chatId,
      avatar_url: 'alice.png',
      ch_name: 'Alice',
      force: false,
      chat: [{ chat_metadata: structuredClone(ctx.chatMetadata) }, ...structuredClone(ctx.chat)],
    }),
  });

  const reloadFromDisk = () => {
    const saved = files.get(ctx.chatId);
    assert.ok(saved, 'disk file must exist before reload');
    ctx.chatMetadata = structuredClone(saved[0].chat_metadata);
    ctx.chat = structuredClone(saved.slice(1));
  };

  return { ctx, scope, files, emit, saveNative, reloadFromDisk };
}

function makeKamiDef(version = '1.0.0', withStatus = false): Definition {
  return {
    id: 'kami-del-test',
    version,
    schema: z.object({
      narrative: z.object({
        characters: z.record(
          z.string(),
          z.object({
            name: z.string(),
            ...(withStatus ? { status: z.string().default('') } : {}),
          }).passthrough(),
        ).default({}),
      }).default({ characters: {} }),
    }),
    initialData: {},
  };
}

test('场景 1：原生删空聊天（从 #0 楼删掉全部消息，body.chat 仅剩 metadata 头）放行保存且不卡死在 BROKEN_HISTORY', async () => {
  const host = makeHost('del-empty');
  const kernel = installKernel({ scope: host.scope });
  const lease = kernel.openNamespace('kami', KAMI_OPTIONS);
  await lease.sessions.register(makeKamiDef(), { attach: { cache: false } });
  await lease.sessions.settled();

  await lease.controller!.submit({
    $set: { 'narrative.characters.alice': { name: 'Alice' } },
  }, { index: 0 });
  assert.ok(host.files.get('del-empty')!.length >= 2);

  // Simulate user deleting from #0 so chat is completely empty
  host.ctx.chat = [];
  const res = await host.saveNative();
  assert.equal(res.ok, true, '删空聊天时 /api/chats/save 必须放行');
  assert.equal(host.files.get('del-empty')!.length, 1);

  await host.emit('delete');
  await lease.controller!.whenIdle();
  const status = lease.controller!.getStatus();
  assert.equal(status.ready, true, `删空后控制器不应卡死在 BROKEN_HISTORY，实际：${status.reason}`);
  assert.equal(
    lease.controller!.journal.read().some(e => e.code === 'BROKEN_HISTORY'),
    false,
    '不应记录 BROKEN_HISTORY 错误',
  );
  assert.equal((lease.controller!.adapter as any).baseline, null);
  assert.equal((lease.controller!.adapter as any).nativeBaseline, null);

  // Verify subsequent new reply can initialize and submit cleanly
  host.ctx.chat.push({ mes: '新开场', extra: {}, swipe_id: 0, swipes: ['新开场'], swipe_info: [{ extra: {} }], variables: [{}] });
  await lease.controller!.submit({ $set: { 'narrative.characters.bob': { name: 'Bob' } } }, { index: 0 });
  assert.deepEqual(lease.controller!.getValue('narrative.characters.bob'), { name: 'Bob' });
  await lease.dispose();
});

test('场景 2：compatibleAdoption 锚点落在 #2 楼后删掉 #1..N 保留 #0 楼，放行保存且后续新回复可正常 $set', async () => {
  const host = makeHost('del-to-zero-adopted');
  const kernel = installKernel({ scope: host.scope });
  const l1 = kernel.openNamespace('kami', KAMI_OPTIONS);
  await l1.sessions.register(makeKamiDef('1.0.0', false), { attach: { cache: false } });
  await l1.sessions.settled();

  host.ctx.chat.push({ mes: '玩家说话', is_user: true, extra: {} });
  host.ctx.chat.push({ mes: 'AI 第一回复', extra: {}, swipe_id: 0, swipes: ['AI 第一回复'], swipe_info: [{ extra: {} }], variables: [{}] });
  await l1.controller!.submit({ $set: { 'narrative.characters.alice': { name: 'Alice' } } }, { index: 2 });
  await l1.dispose();

  // Reload and upgrade to v2 (smooth migration anchors on floor #2, leaving floor #0 clean)
  host.reloadFromDisk();
  const l2 = kernel.openNamespace('kami', KAMI_OPTIONS);
  await l2.sessions.register(makeKamiDef('2.0.0', true), { attach: { cache: false } });
  await l2.sessions.settled();
  assert.equal(l2.sessions.getStatus().phase, 'ready', l2.sessions.getStatus().reason);
  assert.equal(host.ctx.chat[0]!.extra?.kami, undefined, '迁移后 #0 楼无归档指针');
  assert.ok(host.ctx.chat[2]!.extra?.kami, '迁移后锚点落在 #2 楼');
  assert.equal(host.ctx.chatMetadata.tainted, true);

  // User deletes #1..#2 leaving only #0 (ST emits saveChat BEFORE MESSAGE_DELETED)
  host.ctx.chat.splice(1);
  assert.equal(host.ctx.chat.length, 1);
  const saveRes = await host.saveNative();
  assert.equal(saveRes.ok, true, '删掉 #1..N 只留 #0 楼时 /api/chats/save 必须放行');
  assert.equal(host.files.get('del-to-zero-adopted')!.length, 2);
  assert.equal((l2.controller!.adapter as any).baseline, null);
  assert.equal((l2.controller!.adapter as any).nativeBaseline, null);

  await host.emit('delete');
  await l2.controller!.whenIdle();
  assert.equal(l2.controller!.getStatus().ready, true, l2.controller!.getStatus().reason);
  assert.equal(l2.controller!.journal.read().some(e => e.code === 'BROKEN_HISTORY'), false);

  // Subsequent new AI reply can submit $set cleanly and persist to disk
  host.ctx.chat.push({ mes: '新回复', extra: {}, swipe_id: 0, swipes: ['新回复'], swipe_info: [{ extra: {} }], variables: [{}] });
  await l2.controller!.submit({ $set: { 'narrative.characters.clara': { name: 'Clara', status: 'ok' } } }, { index: 1 });
  assert.deepEqual(l2.controller!.getValue('narrative.characters.clara'), { name: 'Clara', status: 'ok' });
  const disk = host.files.get('del-to-zero-adopted')!;
  const diskArchive = archiveFromChat(disk[0].chat_metadata, disk.slice(1), 'kami')!;
  const head = Object.values(diskArchive.heads)[0]!;
  assert.deepEqual((await restore(diskArchive, head)).data.narrative, {
    characters: { clara: { name: 'Clara', status: 'ok' } },
  });
  await l2.dispose();
});

test('场景 3：#0 楼被外部美化/MVU 脚本抹掉 variables[0][key] 后删回 #0 楼，/api/chats/save 降级放行不抛 STORAGE_MISSING', async () => {
  const host = makeHost('del-mvu-wiped');
  const kernel = installKernel({ scope: host.scope });
  const lease = kernel.openNamespace('kami', KAMI_OPTIONS);
  await lease.sessions.register(makeKamiDef(), { attach: { cache: false } });
  await lease.sessions.settled();

  await lease.controller!.submit({ $set: { 'narrative.characters.alice': { name: 'Alice' } } }, { index: 0 });
  host.ctx.chat.push({ mes: '后续楼层', extra: {}, swipe_id: 0, swipes: ['后续楼层'], swipe_info: [{ extra: {} }], variables: [{}] });
  await lease.controller!.submit({ $set: { 'narrative.characters.bob': { name: 'Bob' } } }, { index: 1 });

  // External beautification/MVU script overwrites chat[0].variables[0], dropping kami slot while extra.kami.ref remains
  host.ctx.chat[0]!.variables = [{ mvuVar: { hp: 10 } }];
  assert.ok(host.ctx.chat[0]!.extra?.kami?.ref, 'extra.kami.ref 仍在');
  assert.equal(host.ctx.chat[0]!.variables![0]!.kami, undefined, 'variables[0].kami 已被外部脚本抹除');

  // Player deletes #1..N back to #0 and SillyTavern saves
  host.ctx.chat.splice(1);
  const saveRes = await host.saveNative();
  assert.equal(saveRes.ok, true, '外部脚本破坏楼层变量后不得阻断原生 /api/chats/save');
  assert.equal(host.files.get('del-mvu-wiped')!.length, 2);
  assert.equal(host.files.get('del-mvu-wiped')![1].variables[0].mvuVar.hp, 10);
  assert.ok(
    lease.controller!.journal.read().some(e => e.code === 'NATIVE_SAVE_STORAGE_DEGRADED'),
    '应记录 NATIVE_SAVE_STORAGE_DEGRADED 告警',
  );
  assert.equal(lease.controller!.ready, false, '受影响命名空间应降级标记 dirty');
  assert.equal((lease.controller!.adapter as any).baseline, null);
  assert.equal((lease.controller!.adapter as any).nativeBaseline, null);
  await lease.dispose();
});

test('场景 4：真正的非预期开场覆写（未 tainted 的单楼开场替换已有历史）仍会被 ARCHIVE_OWNERSHIP 阻止', async () => {
  const host = makeHost('del-untainted-guard');
  const kernel = installKernel({ scope: host.scope });
  const lease = kernel.openNamespace('kami', KAMI_OPTIONS);
  await lease.sessions.register(makeKamiDef(), { attach: { cache: false } });
  await lease.sessions.settled();

  await lease.controller!.submit({ $set: { 'narrative.characters.alice': { name: 'Alice' } } }, { index: 0 });
  const diskBefore = JSON.stringify(host.files.get('del-untainted-guard'));

  // Simulate non-deletion untainted sole-greeting overwrite (e.g. createOrEditCharacter)
  const overwriteRes = host.scope.fetch('/api/chats/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      file_name: host.ctx.chatId,
      avatar_url: 'alice.png',
      ch_name: 'Alice',
      force: false,
      chat: [
        { chat_metadata: { ...host.ctx.chatMetadata, tainted: false } },
        { mes: '重新生成的开场白', extra: {}, swipes: ['重新生成的开场白'], swipe_id: 0, swipe_info: [{ extra: {} }] },
      ],
    }),
  });
  await assert.rejects(overwriteRes, (err: any) => err?.code === 'ARCHIVE_OWNERSHIP');
  assert.equal(JSON.stringify(host.files.get('del-untainted-guard')), diskBefore, '被阻止时磁盘归档不得被覆盖');
  await lease.dispose();
});
