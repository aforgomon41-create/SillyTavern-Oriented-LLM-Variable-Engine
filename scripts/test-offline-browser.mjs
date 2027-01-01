// Local-only browser acceptance. Pass the executable path of an installed Chromium browser.
import { spawn } from 'node:child_process';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { signRelease } from './sign-kernel.mjs';
import assert from 'node:assert/strict';

const browser = process.argv[2];
if (!browser) throw Error('Pass a Chromium executable path');
const offline = await readFile('dist/kernel-offline.min.js');
const original = JSON.parse(await readFile('dist/kernel-manifest.json', 'utf8'));
const source = await readFile('dist/kernel.min.js', 'utf8');
const target = '999.0.1';
// Simulate a new release using the local engine with a different version.
const next = Buffer.from(source.replaceAll(JSON.stringify(original.version), JSON.stringify(target)));
const manifest = { ...original, version: target, bytes: next.length, sha256: createHash('sha256').update(next).digest('hex') };
const pair = generateKeyPairSync('ed25519');
const { publicKey, signature } = signRelease(manifest, pair.privateKey.export({type:'pkcs8',format:'pem'}));
manifest.signature = signature;
const results = [];
const html = `<!doctype html><meta charset="utf-8"><script type="module">
  const stage = Number(location.search.slice(1) || 0);
  try {
    const { loadSolveKernel, checkKernelUpdate, getKernelUpdateStatus } = await import('/kernel-offline.min.js');
    const k = await loadSolveKernel({ publicKey: '${publicKey}', sources: [location.origin], updateIntervalMs: 0,
      fetcher: stage ? async () => { throw Error('offline'); } : fetch.bind(window) });
    const { z, compile, SolveCore, createArchive, restore } = k.engine;
    const def = await compile({ id: 'demo', version: '1', schema: z.object({hp: z.number().default(100)}), initialData: {} });
    const core = new SolveCore(def);
    const state = await core.initialize();
    const result = await core.execute({$inc:{hp:-25}}, state);
    if (stage === 0) {
      const { archive, headId } = await createArchive(core, { chatId:'demo', messageId:'root', swipeId:'0' });
      localStorage.setItem('test', JSON.stringify({archive,headId}));
      const status = await checkKernelUpdate();
      if (status.updateError || !status.available) throw Error(status.updateError || 'no staged update');
    }
    const {archive,headId} = JSON.parse(localStorage.getItem('test'));
    const previous = await restore(archive,headId);
    const info = { stage, secure:isSecureContext, subtle:!!crypto.subtle, uuid:!!crypto.randomUUID, version:k.version,
      source:getKernelUpdateStatus().source, hp:result.state.data.hp, restored:previous.data.hp };
    await fetch('/result',{method:'POST', body:JSON.stringify(info)});
    if (stage < 2) location.href='/?'+(stage+1);
  } catch (e) { await fetch('/result',{method:'POST',body:JSON.stringify({error:String(e),stack:e.stack?.slice(0,600)})}); }
</script>`;
let finish;
const completed = new Promise(resolve => { finish = resolve; });
const server = createServer(async (req, res) => {
  const send = (type, content) => { res.writeHead(200, { 'Content-Type':type, 'Cache-Control':'no-store' }); res.end(content); };
  if (req.url.startsWith('/?')) return send('text/html',html);
  if (req.url === '/kernel-offline.min.js') return send('text/javascript', offline);
  if (req.url === '/kernel-manifest.json') return send('application/json', JSON.stringify(manifest));
  if (req.url === '/kernel.min.js') return send('text/javascript', next);
  if (req.url === '/result') {
    let data = '';
    for await (const chunk of req) data += chunk;
    results.push(JSON.parse(data));
    send('text/plain','ok');
    if (results.length === 3 || results.at(-1).error) finish();
    return;
  }
  res.writeHead(404); res.end();
});
await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
const profile = await mkdtemp(join(tmpdir(), 'solve-kernel-test-'));
const child = spawn(browser, ['--headless=new','--no-first-run','--no-default-browser-check','--disable-background-networking',
  '--no-proxy-server','--host-resolver-rules=MAP solve.test 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE localhost',
  '--user-data-dir='+profile, 'http://solve.test:'+server.address().port+'/?0'], { windowsHide:true, stdio:'ignore' });
child.on('error', finish);
child.on('exit', finish);
const timer = setTimeout(finish, 30000);
try {
  await completed;
  console.log(results);
  assert.equal(results.length, 3);
  for (const [i, row] of results.entries()) {
    assert.deepEqual(row, {stage:i,secure:false,subtle:false,uuid:false,version:i ? target : original.version,
      source:i ? 'cache' : 'bundled',hp:75,restored:100});
  }
} finally {
  clearTimeout(timer);
  server.closeAllConnections(); server.close();
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill();
    await exited;
  }
  if (dirname(profile) === tmpdir() && basename(profile).startsWith('solve-kernel-test-'))
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}
