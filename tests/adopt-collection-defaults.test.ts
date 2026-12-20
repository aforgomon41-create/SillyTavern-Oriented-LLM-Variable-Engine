import test from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { z } from 'zod';
import { installKernel } from '../src/host/kernel.js';
import { mergeDataWithDefaults } from '../src/adopt.js';
import { compile } from '../src/schema.js';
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

function makeAdoptHost(chatId = 'adopt-chat-1') {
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

  const reloadFromDisk = () => {
    const saved = files.get(ctx.chatId);
    assert.ok(saved, 'disk file must exist before reload');
    ctx.chatMetadata = structuredClone(saved[0].chat_metadata);
    ctx.chat = structuredClone(saved.slice(1));
  };

  return { ctx, scope, files, emit, reloadFromDisk };
}

function makeKamiV1(id = 'kami-adopt'): Definition {
  return {
    id,
    version: '1.0.0',
    schema: z.object({
      narrative: z.object({
        characters: z.record(
          z.string(),
          z.object({
            name: z.string(),
            mood: z.string().default('calm'),
          }).passthrough(),
        ).default({}),
      }).default({ characters: {} }),
      visual: z.object({
        characters: z.record(
          z.string(),
          z.object({
            nameTag: z.string(),
          }).passthrough(),
        ).default({}),
      }).default({ characters: {} }),
    }),
    initialData: {},
  };
}

function makeKamiV2RecordDefaults(id = 'kami-adopt'): Definition {
  return {
    id,
    version: '2.0.0',
    schema: z.object({
      narrative: z.object({
        characters: z.record(
          z.string(),
          z.object({
            name: z.string(),
            mood: z.string().default('calm'),
            status: z.string().default(''),
          }).passthrough(),
        ).default({}),
      }).default({ characters: {} }),
      visual: z.object({
        characters: z.record(
          z.string(),
          z.object({
            nameTag: z.string(),
            folder: z.string().default(''),
            kind: z.enum(['oc', 'canon']).default('oc'),
          }).passthrough(),
        ).default({}),
      }).default({ characters: {} }),
    }),
    initialData: {},
  };
}

test('场景 A：仅在 z.record 值 schema 新增 .default(...) 字段（无顶层变更，>1 提交）可平滑升级', async () => {
  const host = makeAdoptHost();
  const k1 = installKernel({ scope: host.scope });
  const l1 = k1.openNamespace('kami', KAMI_OPTIONS);
  await l1.sessions.register(makeKamiV1(), { attach: { cache: false } });
  await l1.sessions.settled();
  await l1.controller!.submit({
    $set: {
      'narrative.characters.alice': { name: 'Alice', mood: 'happy' },
      'visual.characters.alice': { nameTag: 'alice_oc' },
    },
  }, { index: 0 });
  await l1.controller!.submit({
    $set: {
      'narrative.characters.bob': { name: 'Bob', mood: 'calm' },
    },
  }, { index: 0 });
  const oldHash = host.ctx.chatMetadata.kami.definitionHash;
  await l1.dispose();

  host.reloadFromDisk();
  const k2 = installKernel({ scope: host.scope });
  const l2 = k2.openNamespace('kami', KAMI_OPTIONS);
  const v2 = makeKamiV2RecordDefaults();
  await l2.sessions.register(v2, { attach: { cache: false } });
  await l2.sessions.settled();

  assert.equal(l2.sessions.getStatus().phase, 'ready', l2.sessions.getStatus().reason);
  assert.ok(l2.controller?.ready);
  assert.notEqual(host.ctx.chatMetadata.kami.definitionHash, oldHash);
  assert.deepEqual(l2.controller!.getValue('narrative.characters.alice'), { name: 'Alice', mood: 'happy', status: '' });
  assert.deepEqual(l2.controller!.getValue('narrative.characters.bob'), { name: 'Bob', mood: 'calm', status: '' });
  assert.deepEqual(l2.controller!.getValue('visual.characters.alice'), { nameTag: 'alice_oc', folder: '', kind: 'oc' });

  // Incremental $set and full reload continue to work cleanly
  await l2.controller!.submit({ $set: { 'narrative.characters.alice.status': 'busy' } }, { index: 0 });
  await l2.dispose();

  host.reloadFromDisk();
  const l3 = k2.openNamespace('kami', KAMI_OPTIONS);
  await l3.sessions.register(v2, { attach: { cache: false } });
  await l3.sessions.settled();
  assert.equal(l3.controller?.ready, true);
  assert.equal(l3.controller!.getValue('narrative.characters.alice.status'), 'busy');
  await l3.dispose();
});

test('场景 B：同时新增顶层字段与 z.record 值 schema .default(...) 字段可平滑升级', async () => {
  const host = makeAdoptHost('adopt-chat-b');
  const k = installKernel({ scope: host.scope });
  const l1 = k.openNamespace('kami', KAMI_OPTIONS);
  await l1.sessions.register(makeKamiV1(), { attach: { cache: false } });
  await l1.sessions.settled();
  await l1.controller!.submit({
    $set: {
      'narrative.characters.erin': { name: 'Erin', mood: 'focused' },
      'visual.characters.erin': { nameTag: 'erin_tag' },
    },
  }, { index: 0 });
  await l1.dispose();

  host.reloadFromDisk();
  const v2: Definition = {
    id: 'kami-adopt',
    version: '2.1.0',
    schema: z.object({
      meta: z.object({ presetVersion: z.string().default('2.1') }).default({ presetVersion: '2.1' }),
      narrative: z.object({
        characters: z.record(
          z.string(),
          z.object({
            name: z.string(),
            mood: z.string().default('calm'),
            status: z.string().default('idle'),
          }).passthrough(),
        ).default({}),
      }).default({ characters: {} }),
      visual: z.object({
        characters: z.record(
          z.string(),
          z.object({
            nameTag: z.string(),
            folder: z.string().default('root'),
            kind: z.enum(['oc', 'canon']).default('oc'),
          }).passthrough(),
        ).default({}),
      }).default({ characters: {} }),
    }),
    initialData: {},
  };
  const l2 = k.openNamespace('kami', KAMI_OPTIONS);
  await l2.sessions.register(v2, { attach: { cache: false } });
  await l2.sessions.settled();
  assert.equal(l2.sessions.getStatus().phase, 'ready', l2.sessions.getStatus().reason);
  assert.deepEqual(l2.controller!.getValue('meta'), { presetVersion: '2.1' });
  assert.deepEqual(l2.controller!.getValue('narrative.characters.erin'), { name: 'Erin', mood: 'focused', status: 'idle' });
  assert.deepEqual(l2.controller!.getValue('visual.characters.erin'), { nameTag: 'erin_tag', folder: 'root', kind: 'oc' });
  await l2.dispose();
});

test('z.array 元素对象新增 .default(...)（含工厂与嵌套 prefault）平滑补齐且不共享引用', async () => {
  const host = makeAdoptHost('adopt-chat-array');
  const k = installKernel({ scope: host.scope });
  const v1: Definition = {
    id: 'array-adopt',
    version: '1.0.0',
    schema: z.object({
      outfits: z.array(z.object({ id: z.string(), title: z.string() })).default([]),
    }),
    initialData: {},
  };
  const l1 = k.openNamespace('kami', KAMI_OPTIONS);
  await l1.sessions.register(v1, { attach: { cache: false } });
  await l1.sessions.settled();
  await l1.controller!.submit({
    $set: {
      outfits: [
        { id: 'o1', title: 'Coat' },
        { id: 'o2', title: 'Dress' },
      ],
    },
  }, { index: 0 });
  await l1.dispose();

  host.reloadFromDisk();
  const v2: Definition = {
    id: 'array-adopt',
    version: '2.0.0',
    schema: z.object({
      outfits: z.array(z.object({
        id: z.string(),
        title: z.string(),
        tags: z.array(z.string()).default(() => []),
        meta: z.object({ pinned: z.boolean().default(false), note: z.string().default('') }).prefault({}),
      })).default([]),
    }),
    initialData: {},
  };
  const l2 = k.openNamespace('kami', KAMI_OPTIONS);
  await l2.sessions.register(v2, { attach: { cache: false } });
  await l2.sessions.settled();
  assert.equal(l2.sessions.getStatus().phase, 'ready', l2.sessions.getStatus().reason);
  const outfits = l2.controller!.getValue('outfits');
  assert.deepEqual(outfits, [
    { id: 'o1', title: 'Coat', tags: [], meta: { pinned: false, note: '' } },
    { id: 'o2', title: 'Dress', tags: [], meta: { pinned: false, note: '' } },
  ]);
  // Verify distinct mutable copies per array item
  await l2.controller!.submit({ $push: { 'outfits.0.tags': 'winter' } }, { index: 0 });
  assert.deepEqual(l2.controller!.getValue('outfits.0.tags'), ['winter']);
  assert.deepEqual(l2.controller!.getValue('outfits.1.tags'), []);
  await l2.dispose();
});

test('.passthrough() 保留已有值、边界 (a) 早期提交缺字段且末楼已写值仍可迁移、且不对既有值重跑 transform', async () => {
  const host = makeAdoptHost('adopt-chat-passthrough');
  const k = installKernel({ scope: host.scope });
  const v1: Definition = {
    id: 'pt-adopt',
    version: '1.0.0',
    schema: z.object({
      chars: z.record(
        z.string(),
        z.object({ name: z.string(), label: z.string().default('lower') }).passthrough(),
      ).default({}),
    }),
    initialData: {},
  };
  const l1 = k.openNamespace('kami', KAMI_OPTIONS);
  await l1.sessions.register(v1, { attach: { cache: false } });
  await l1.sessions.settled();
  // Commit 2 on floor 0: alice lacks status (will mismatch in strict replay under v2)
  await l1.controller!.submit({
    $set: { 'chars.alice': { name: 'Alice', label: 'raw_lower' } },
  }, { index: 0 });
  // Commit 3 on floor 1 (anchorHead, descendant of Commit 2): alice gets status='awake' via .passthrough(), bob also has status='sleeping'
  host.ctx.chat.push({ mes: '第二楼', extra: {}, swipe_id: 0, swipes: ['第二楼'], swipe_info: [{ extra: {} }], variables: [{}] });
  await l1.controller!.submit({
    $set: {
      'chars.alice.status': 'awake',
      'chars.bob': { name: 'Bob', label: 'bob_lower', status: 'sleeping' },
    },
  }, { index: 1 });
  await l1.dispose();

  host.reloadFromDisk();
  let transformCalls = 0;
  const v2: Definition = {
    id: 'pt-adopt',
    version: '2.0.0',
    schema: z.object({
      chars: z.record(
        z.string(),
        z.object({
          name: z.string(),
          label: z.string().transform(s => { transformCalls++; return s.toUpperCase(); }).default('DEFAULT'),
          status: z.string().default(''),
        }).passthrough(),
      ).default({}),
    }),
    initialData: {},
  };
  const l2 = k.openNamespace('kami', KAMI_OPTIONS);
  await l2.sessions.register(v2, { attach: { cache: false } });
  await l2.sessions.settled();
  assert.equal(l2.sessions.getStatus().phase, 'ready', l2.sessions.getStatus().reason);
  assert.deepEqual(l2.controller!.getValue('chars.alice'), { name: 'Alice', label: 'raw_lower', status: 'awake' });
  assert.deepEqual(l2.controller!.getValue('chars.bob'), { name: 'Bob', label: 'bob_lower', status: 'sleeping' });
  // Directly confirm mergeDataWithDefaults never runs transform on existing values (while filling missing default)
  const compiledV2 = await compile(v2);
  transformCalls = 0;
  const merged = mergeDataWithDefaults(
    compiledV2,
    [],
    { chars: { alice: { name: 'Alice', label: 'raw_lower' } } },
    { chars: {} },
  );
  assert.equal(transformCalls, 0, 'mergeDataWithDefaults 绝不能对已有值重跑 transform');
  assert.deepEqual(merged, { chars: { alice: { name: 'Alice', label: 'raw_lower', status: '' } } });
  await l2.dispose();
});

test('反向红线：未增删字段仅改严规则/边界/校验，或新增无默认必填字段，仍必须拒绝 adopt', async () => {
  const host = makeAdoptHost('adopt-chat-redline');
  const k = installKernel({ scope: host.scope });
  const baseV1: Definition = {
    id: 'rule-redline',
    version: '1.0.0',
    schema: z.object({
      items: z.record(z.string(), z.object({ hp: z.number().min(0).max(100).default(100) }).passthrough()).default({}),
    }),
    initialData: {},
  };
  const l1 = k.openNamespace('kami', KAMI_OPTIONS);
  await l1.sessions.register(baseV1, { attach: { cache: false } });
  await l1.sessions.settled();
  await l1.controller!.submit({ $set: { 'items.a': { hp: 80 } } }, { index: 0 });
  await l1.controller!.submit({ $inc: { 'items.a.hp': -20 } }, { index: 0 });
  const oldHash = host.ctx.chatMetadata.kami.definitionHash;
  await l1.dispose();

  const rejectCases: Array<[string, Definition]> = [
    ['maxDelta 改严', { ...baseV1, version: '2.0.0', numeric: { 'items.*.hp': { maxDelta: 10 } } }],
    ['number max 改严', {
      ...baseV1,
      version: '2.0.1',
      schema: z.object({
        items: z.record(z.string(), z.object({ hp: z.number().min(0).max(50).default(50) }).passthrough()).default({}),
      }),
    }],
    ['validateState 拒绝', {
      ...baseV1,
      version: '2.0.2',
      validateState: () => { throw new Error('rule tightened'); },
    }],
    ['z.record 新增无默认必填字段', {
      ...baseV1,
      version: '2.0.3',
      schema: z.object({
        items: z.record(z.string(), z.object({ hp: z.number().min(0).max(100).default(100), requiredCode: z.string() }).passthrough()).default({}),
      }),
    }],
  ];

  for (const [label, def] of rejectCases) {
    host.reloadFromDisk();
    const l = k.openNamespace('kami', KAMI_OPTIONS);
    await l.sessions.register(def, { attach: { cache: false } });
    await l.sessions.settled();
    assert.equal(l.controller, undefined, `${label} 必须拒绝 adopt`);
    assert.equal(l.sessions.getStatus().phase, 'error', `${label} 应处于 error 态`);
    assert.ok(l.sessions.journal.read().some(e => e.code === 'ADOPT_REFUSED'), `${label} 应记录 ADOPT_REFUSED`);
    assert.equal(host.ctx.chatMetadata.kami.definitionHash, oldHash, `${label} 拒绝后不得改动旧指纹`);
    await l.dispose();
  }
});

test('边界 (b)：anchorIndex 存在多 Swipe 历史时平滑迁移清理非当前 Swipe 且保留兄弟命名空间与第三方字段', async () => {
  const host = makeAdoptHost('adopt-chat-multiswipe');
  const k = installKernel({ scope: host.scope });
  const solveDef: Definition = {
    id: 'solve-side',
    version: '1.0.0',
    schema: z.object({ hp: z.number().min(0).max(100).default(100) }),
    initialData: {},
  };
  const solveLease = k.openNamespace('solve', { cache: false });
  const kamiLease = k.openNamespace('kami', KAMI_OPTIONS);
  await solveLease.sessions.register(solveDef, { characters: ['alice.png'], attach: { cache: false } });
  await kamiLease.sessions.register(makeKamiV1(), { attach: { cache: false } });
  await solveLease.sessions.settled();
  await kamiLease.sessions.settled();

  const msg: any = {
    mes: 's0<solve_operate>{"$inc":{"hp":-10}}</solve_operate>',
    swipe_id: 0,
    swipes: ['s0<solve_operate>{"$inc":{"hp":-10}}</solve_operate>'],
    swipe_info: [{ extra: { thirdSwipe: 'tp-s0' } }],
    extra: { thirdExtra: 'tp-extra' },
    variables: [{ thirdVar: 'tp-v0' }],
  };
  host.ctx.chat.push(msg);
  await solveLease.controller!.processMessage(1);
  await kamiLease.controller!.submit({ $set: { 'narrative.characters.alice': { name: 'Alice', mood: 's0' } } }, { index: 1 });

  // Add and commit swipe 1 for both namespaces
  msg.swipe_id = 1;
  msg.swipes.push('s1<solve_operate>{"$inc":{"hp":-30}}</solve_operate>');
  msg.swipe_info.push({ extra: { thirdSwipe: 'tp-s1' } });
  msg.variables.push({ thirdVar: 'tp-v1' });
  msg.mes = msg.swipes[1];
  msg.extra = { thirdExtra: 'tp-extra-s1' };
  await host.emit('swipe', 1);
  await solveLease.controller!.processMessage(1);
  await kamiLease.controller!.submit({ $set: { 'narrative.characters.alice': { name: 'Alice', mood: 's1' } } }, { index: 1 });

  await solveLease.dispose();
  await kamiLease.dispose();

  // Reload from disk and upgrade ONLY 'kami' to v2
  host.reloadFromDisk();
  const solve2 = k.openNamespace('solve', { cache: false });
  const kami2 = k.openNamespace('kami', KAMI_OPTIONS);
  await solve2.sessions.register(solveDef, { characters: ['alice.png'], attach: { cache: false } });
  await kami2.sessions.register(makeKamiV2RecordDefaults(), { attach: { cache: false } });
  await solve2.sessions.settled();
  await kami2.sessions.settled();

  assert.equal(solve2.sessions.getStatus().phase, 'ready');
  assert.equal(kami2.sessions.getStatus().phase, 'ready', kami2.sessions.getStatus().reason);
  assert.deepEqual(kami2.controller!.getValue('narrative.characters.alice'), { name: 'Alice', mood: 's1', status: '' });
  assert.equal(solve2.controller!.getValue('hp'), 70);

  // Verify inactive swipe 0 lost obsolete 'kami' pointers/slot while preserving 'solve' and third-party fields
  const anchor = host.ctx.chat[1]!;
  assert.equal(anchor.swipe_info![0]!.extra?.kami, undefined, '非当前 swipe 0 不得残留旧 kami 指针');
  assert.equal(anchor.variables![0]?.kami, undefined, '非当前 swipe 0 不得残留旧 kami 槽位');
  assert.equal(anchor.swipe_info![0]!.extra?.thirdSwipe, 'tp-s0');
  assert.equal(anchor.variables![0]?.thirdVar, 'tp-v0');
  assert.ok(anchor.swipe_info![0]!.extra?.solve, '兄弟命名空间 solve swipe 0 必须保留');

  // Verify on-disk persistence too
  const disk = host.files.get('adopt-chat-multiswipe')!;
  const diskAnchor = disk[2];
  assert.equal(diskAnchor.swipe_info[0].extra?.kami, undefined);
  assert.equal(diskAnchor.variables[0]?.kami, undefined);
  assert.ok(diskAnchor.swipe_info[1].extra?.kami?.ref);
  assert.ok(diskAnchor.swipe_info[0].extra?.solve?.ref);
  const kamiDiskArchive = archiveFromChat(disk[0].chat_metadata, disk.slice(1), 'kami')!;
  const kamiHead = Object.values(kamiDiskArchive.heads)[0]!;
  assert.deepEqual((await restore(kamiDiskArchive, kamiHead)).data.narrative, {
    characters: { alice: { name: 'Alice', mood: 's1', status: '' } },
  });

  // Switch back to swipe 0 and verify 'solve' restores hp=90 and 'kami' can still submit
  anchor.swipe_id = 0;
  anchor.mes = anchor.swipes![0]!;
  anchor.extra = {
    ...structuredClone(anchor.swipe_info![0]!.extra),
    thirdExtra: 'tp-extra',
  };
  await host.emit('swipe', 1);
  assert.equal(solve2.controller!.getValue('hp'), 90);
  await kami2.controller!.submit({ $set: { 'narrative.characters.alice.status': 'after-swipe' } }, { index: 1 });
  assert.equal(kami2.controller!.getValue('narrative.characters.alice.status'), 'after-swipe');

  await solve2.dispose();
  await kami2.dispose();
});
