import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolveObjectURL } from 'node:buffer';
import vm from 'node:vm';
import { gzipSync } from 'node:zlib';

const sandbox = { crypto, TextEncoder, structuredClone, setTimeout, clearTimeout, console: { info() {}, error() {}, warn() {}, log() {} } };
const extensionCode = (await readFile('dist/index.js', 'utf8')).replaceAll('import.meta.url', JSON.stringify('http://localhost/solve/index.js'));
vm.runInNewContext(extensionCode, sandbox, { filename: 'solve-bundle.js' });
const api = sandbox.SOLVE;
const { version } = JSON.parse(await readFile('package.json', 'utf8'));
assert.equal(api.version, version);
assert.equal(api.VERSION, version);
const manifest = JSON.parse(await readFile('dist/manifest.json', 'utf8'));
assert.equal(manifest.version, version);
assert.equal(typeof api.compileAuthorDefinition, 'function');
assert.equal(typeof api.compose, 'function');
assert.equal(typeof api.registerWorldInfo, 'function');
assert.equal(typeof api.readWorldInfo, 'function');
assert.equal(typeof api.IndexedDbCache.prototype.getStats, 'function');
assert.equal(typeof api.IndexedDbCache.prototype.pruneSnapshots, 'function');
assert.equal(typeof api.getGuide, 'function');
assert.equal(typeof api.author, 'function');
for (const removed of ['officialStructure','OFFICIAL_LISTS','bgm','selectBgm','validateTracks','openDebugger','closeDebugger']) {
  assert.equal(removed in api, false, removed);
}
for (const file of ['index.js','runtime.js','kernel.min.js']) {
  const map = JSON.parse(await readFile('dist/' + file + '.map', 'utf8'));
  assert.ok(map.sources.every(path => !/src\/(ui|debug|official)\/|src\/host\/(bgm|images|statusbar)\.|node_modules\/(react|react-dom|radix-ui|lucide-react|json-edit-react|@xyflow|@dnd-kit)\//u.test(path)), file);
}
const embeddedCode = await readFile('dist/embedded.js', 'utf8');
assert.equal(/<\/script/iu.test(embeddedCode), false, '助手内联脚本不能含HTML结束标签');
const parent = vm.createContext({ crypto, TextEncoder, structuredClone, setTimeout, clearTimeout, console: sandbox.console, document: { body: null, createElement: () => ({ remove() {} }), head: { append(script) { vm.runInContext(script.textContent, parent); } } } });
parent.SillyTavern = { getContext: () => ({}) };
const iframe = vm.createContext({ window: { parent, addEventListener() {} } });
vm.runInContext(embeddedCode, iframe);
assert.equal(parent.SOLVE.version, version);
assert.equal(typeof parent.SOLVE.compileAuthorDefinition, 'function');
assert.equal(typeof parent.SOLVE.registerWorldInfo, 'function');
assert.equal(typeof vm.runInContext('SOLVE.registerWorldInfo', iframe), 'function');
assert.equal(typeof vm.runInContext('SOLVE.getGuide', iframe), 'function');
assert.equal(typeof vm.runInContext('SOLVE.author', iframe), 'function');
assert.equal(vm.runInContext('SOLVE.version', iframe), version);
assert.equal(parent.SOLVE.distribution().native, false);
assert.equal(parent.SOLVE.distribution().providers[0].kind, 'embedded');
const host = await import('../dist/sillytavern.js');
assert.equal(typeof host.SolveSessionManager, 'function');
assert.equal(typeof host.attachSillyTavern, 'function');
assert.equal(typeof host.readWorldInfoSelection, 'function');
// An author definition created outside the host realm must remain usable.
const { z } = await import('zod');
const definition = await api.compile({ id: 'cross-realm', version: '1', schema: z.object({ hp: z.number().default(100) }), initialData: {} });
const core = new api.SolveCore(definition);
const result = await core.execute({ $inc: { hp: -30 } }, await core.initialize());
assert.equal(result.state.data.hp, 70);
assert.ok(api.toJson(definition, result.state).includes('hp'));
assert.ok(api.toToon(definition, result.state).includes('hp'));
const kernelBuf = await readFile('dist/kernel.min.js');
const kernelManifest = JSON.parse(await readFile('dist/kernel-manifest.json', 'utf8'));
const kernelGzipBytes = gzipSync(kernelBuf).length;
const kernelSha256 = createHash('sha256').update(kernelBuf).digest('hex');
assert.equal(kernelManifest.abiVersion, 1);
assert.equal(kernelManifest.version, version);
assert.equal(kernelManifest.url, 'kernel.min.js');
assert.equal(kernelManifest.bytes, kernelBuf.length);
assert.equal(kernelManifest.gzipBytes, kernelGzipBytes);
assert.equal(kernelManifest.sha256, kernelSha256);
assert.ok(kernelGzipBytes <= 512 * 1024, `kernel.min.js gzip 超限：${kernelGzipBytes}`);
const loaderBuf = await readFile('dist/kernel-loader.min.js');
const loaderGzipBytes = gzipSync(loaderBuf).length;
assert.ok(loaderGzipBytes <= 4 * 1024, `kernel-loader.min.js gzip 超限：${loaderGzipBytes}`);
const kernelModule = await import('../dist/kernel.min.js');
assert.equal(kernelModule.kernel.abiVersion, 1);
assert.equal(kernelModule.kernel.abiMinor, kernelManifest.abiMinor);
assert.equal(typeof kernelModule.kernel.submitTogether, 'function');
assert.equal(kernelModule.kernel.version, version);
assert.equal(typeof kernelModule.kernel.openNamespace, 'function');
assert.equal(typeof kernelModule.kernel.upgradeToFull, 'function');
assert.equal(kernelModule.kernel.engine.officialStructure, undefined);
const kz = kernelModule.kernel.engine.z;
const kDef = await kernelModule.kernel.engine.compile({
  id: 'kernel-smoke',
  version: '1.0.0',
  schema: kz.object({ name: kz.string().default('hero'), hp: kz.number().min(0).max(100).default(100) }),
  initialData: {},
});
const kCore = new kernelModule.kernel.engine.SolveCore(kDef);
const kState = await kCore.initialize();
const kRes = await kCore.execute({ $inc: { hp: -25 } }, kState);
assert.equal(kRes.state.data.hp, 75);
assert.equal(kRes.state.data.name, 'hero');
// Run the actual embedded Worker source in an isolated VM and exercise the restricted-host fallback.
const engine = kernelModule.kernel.engine;
const owner = { chatId: 'worker', messageId: 'root', swipeId: '0' };
const { archive, headId } = await engine.createArchive(kCore, owner);
let tail = headId;
for (let i = 1; i <= 127; i++) {
  const commit = await engine.buildCommit(archive, tail, archive.commits[tail].genesisId, kState, i === 127 ? kRes.state : kState,
    { ...owner, messageId: String(i) }, [], [], {}, '');
  archive.commits[commit.id] = commit;
  tail = commit.id;
}
const originalWorker = globalThis.Worker;
let workerResult;
try {
  globalThis.Worker = class {
    constructor(url) { this.script = resolveObjectURL(url).text(); }
    async postMessage(data) {
      try {
        const self = { postMessage: result => { workerResult = result; this.onmessage({ data: structuredClone(result) }); } };
        vm.runInNewContext(await this.script, { self, crypto, TextEncoder, structuredClone, setTimeout, clearTimeout });
        await self.onmessage({ data: structuredClone(data) });
      } catch (err) { this.onerror(err); }
    }
    terminate() {}
  };
  assert.equal((await engine.restore(archive, tail)).data.hp, 75);
  assert.equal(workerResult.state.data.hp, 75);
  globalThis.Worker = class { constructor() { throw new Error('Worker disabled'); } };
  assert.equal((await engine.restore(archive, tail)).data.hp, 75);
} finally {
  if (originalWorker === undefined) delete globalThis.Worker;
  else globalThis.Worker = originalWorker;
}
delete globalThis.__SOLVE_KERNEL__;
delete globalThis.solve_generation_interceptor;
console.log('构建包验证通过：Kernel v1、三载体、父页面执行、精简构建边界和跨上下文定义可运行。');
