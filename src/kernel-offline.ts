import { gunzipSync } from 'fflate';
import { etc, verify as verifySignature } from '@noble/ed25519';
import { sha512 } from '@noble/hashes/sha2';
import { sha256Hex } from './portable-crypto.js';
import { compatible, defaultScope, getKernelUpdateStatus, singleFlight, start,
  type KernelLoaderOptions, type KernelUpdateStatus } from './kernel-source.js';
import type { KernelManifest, NamespaceLease, SolveKernelV1 } from './host/kernel.js';
export { DEFAULT_KERNEL_SOURCES, getKernelUpdateStatus, type KernelUpdateStatus } from './kernel-source.js';

type Payload = { manifest: KernelManifest; gzipBase64: string; publicKey?: string };
declare const __SOLVE_OFFLINE_KERNEL__: Payload | undefined;
export interface OfflineOptions extends KernelLoaderOptions {
  /** Optional for the standalone bundle. Source integrations can supply their own pinned release. */
  bundled?: Payload;
  publicKey?: string;
  minAbiMinor?: number;
  /** Zero disables automatic network checks. */
  updateIntervalMs?: number;
}

const decode = (data: string) => Uint8Array.from(atob(data), c => c.charCodeAt(0));
etc.sha512Sync = (...parts) => sha512(etc.concatBytes(...parts));

function trusted(m: KernelManifest, publicKey: string) {
  if (!publicKey || !m.signature || !compatible(m)) return false;
  try {
    // URL and deployment time can differ between mirrors. Only signed executable identities are trusted.
    const message = JSON.stringify(['SOLVE/kernel-v1', m.abiVersion, m.abiMinor, m.version, m.bytes, m.sha256]);
    return verifySignature(decode(m.signature), new TextEncoder().encode(message), decode(publicKey), { zip215: false });
  } catch { return false; }
}

interface Watch { check: () => Promise<void>; stop: () => void }
const watches = new WeakMap<object, Watch>();

function schedule(scope: any, status: KernelUpdateStatus, check: () => Promise<void>, interval: number) {
  watches.get(scope)?.stop();
  let job: Promise<void> | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false, delay = interval;
  const run = () => {
    if (stopped) return Promise.resolve();
    if (job) return job;
    clearTimeout(timer);
    job = check().then(() => { delay = interval; }, err => {
      delay = Math.min(interval, status.updateError ? delay * 2 : 60_000);
      status.updateError = String(err);
    }).finally(() => {
      job = undefined;
      if (!stopped && interval > 0) {
        timer = setTimeout(run, delay);
        timer.unref?.();
      }
    });
    return job;
  };
  const resume = () => {
    if (!scope.document?.hidden && Date.now() - (status.lastCheck ?? 0) >= delay) void run();
  };
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    scope.removeEventListener?.('online', run);
    scope.document?.removeEventListener?.('visibilitychange', resume);
    watches.delete(scope);
  };
  watches.set(scope, { check: run, stop });
  if (interval > 0) {
    scope.addEventListener?.('online', run);
    scope.document?.addEventListener?.('visibilitychange', resume);
    void run();
  }
}

export function stopKernelUpdates(scope: object = defaultScope()) { watches.get(scope)?.stop(); }
export async function checkKernelUpdate(scope: object = defaultScope()) {
  await watches.get(scope)?.check();
  return getKernelUpdateStatus(scope);
}

function health(k: SolveKernelV1, min: number, manifest?: KernelManifest) {
  if (k?.abiVersion !== 1 || !Number.isInteger(k.abiMinor) || k.abiMinor < min ||
    typeof k.openNamespace !== 'function' || typeof k.engine?.z?.object !== 'function' ||
    typeof k.engine?.compile !== 'function' || (manifest && (k.version !== manifest.version || k.abiMinor !== manifest.abiMinor)))
    throw new Error('SOLVE 内核版本或必要接口不兼容，不能覆盖正在运行的实例');
}

/** Offline-first entry. It never downloads a kernel to finish starting the current page. */
export async function loadSolveKernel(options: OfflineOptions = {}): Promise<SolveKernelV1> {
  const scope = options.scope ?? defaultScope();
  const min = options.minAbiMinor ?? 1;
  const result = await singleFlight(scope, () => {
    const embedded = options.bundled ?? (typeof __SOLVE_OFFLINE_KERNEL__ === 'undefined' ? undefined : __SOLVE_OFFLINE_KERNEL__);
    if (!embedded || !compatible(embedded.manifest) || embedded.manifest.abiMinor < min) throw new Error('缺少兼容的内置 SOLVE 内核');
    const key = options.publicKey ?? embedded.publicKey ?? '';
    const manifest = embedded.manifest;
    return start(scope, options, {
      key: 'kernel-v1:signed:' + key,
      digest: sha256Hex,
      bundled: { manifest, read: () => gunzipSync(decode(embedded.gzipBase64)) },
      accept: m => m.abiMinor >= min && trusted(m, key),
      health: (k, m) => health(k, min, m),
      afterStart(status, check) {
        if (!key) { status.updateError = '未配置发布公钥，仅运行内置内核'; return; }
        schedule(scope, status, check, options.updateIntervalMs ?? 6 * 3600_000);
      },
    });
  });
  health(result, min);
  return result;
}

/** An installed kernel is independent of whether the selected chat is safe to read or write. */
export function getKernelHealth(scope: any = defaultScope(), lease?: NamespaceLease) {
  const kernel = scope.__SOLVE_KERNEL__;
  let kernelError = '';
  try { health(kernel, 1); } catch (err) { kernelError = String(err); }
  const update = getKernelUpdateStatus(scope);
  const info = { kernelReady: !kernelError, kernelError, version: kernel?.version, update };
  try {
    const session = lease?.sessions.getStatus();
    const c = session?.controller;
    const ready = !kernelError && !!lease?.controller && session?.phase === 'ready' && !!c?.ready
      && !!session.chatId && session.chatId === c.chatId && c.chatId === c.boundChatId;
    return { ...info, chatReady: ready, phase: session?.phase, chatId: session?.chatId,
      pendingCount: c?.pendingCount, reason: ready ? '' : c?.reason || session?.reason || '聊天未绑定或未对齐' };
  } catch (err) { return { ...info, chatReady: false, reason: String(err) }; }
}
