import { VERSION } from './version.js';
import { hostWindow } from './host/install.js';
import type { Carrier } from './host/install.js';

/** Import in a Tavern Helper script, then register the card definition on this lease. */
export async function install(options: { kind?: Exclude<Carrier, 'native'> } = {}) {
  const host = hostWindow();
  if (!host.document || !host.SillyTavern?.getContext) throw new Error('请从酒馆助手脚本中加载SOLVE');
  if (host.__SOLVE_KERNEL__ && host.__SOLVE_KERNEL__.abiVersion !== 1) {
    throw Object.assign(
      new Error(`页面已加载不兼容主版本的 SOLVE Kernel（当前 ABI v${host.__SOLVE_KERNEL__.abiVersion} / ${host.__SOLVE_KERNEL__.version}，需要 ABI v1），请统一主版本后刷新页面`),
      { code: 'KERNEL_ABI_INCOMPATIBLE' },
    );
  }
  let disposed = false;
  let lease: ReturnType<ReturnType<typeof import('./host/install.js').installRuntime>['use']> | undefined;
  const abort = new AbortController();
  const cleanup = () => { disposed = true; abort.abort(); void lease?.dispose(); };
  window.addEventListener('pagehide', cleanup, { once: true });
  try {
    // Loaded before and uninstalled since: the module is still in the page, start it again.
    const restart = host[Symbol.for('solve.runtime.start')];
    if (!host.SOLVE && typeof restart === 'function' && restart.url === new URL('./runtime.js', import.meta.url).href) restart();
    if (!host.SOLVE || compareVersion(VERSION, String(host.SOLVE.version ?? '0.0.0')) > 0) {
      const key = '__SOLVE_LOADING__';
      host[key] ??= new Promise<void>((resolve, reject) => {
        const script = host.document.createElement('script'); script.type = 'module';
        script.src = new URL('./runtime.js', import.meta.url).href;
        script.onload = () => { script.remove(); delete host[key]; resolve(); };
        script.onerror = () => { script.remove(); delete host[key]; reject(new Error('SOLVE动态模块加载失败，请检查地址和CORS设置')); };
        host.document.head.append(script);
      });
      await host[key];
    }
    if (!host.SOLVE?.use) throw new Error('SOLVE共享运行时启动失败，请检查酒馆控制台');
    warnIfOtherCopy(host);
    if (host.SOLVE.version !== VERSION) {
      const text = `页面已有另一版本 SOLVE（${host.SOLVE.version}），当前脚本为 ${VERSION}，已自动复用页面运行时继续。`;
      console.warn('[SOLVE] ' + text);
      try { host.toastr?.warning(text, 'SOLVE 版本提示', { timeOut: 8000 }); } catch { /* no toasts */ }
    }
    const panel = await fetch(new URL('./debug-inline.html', import.meta.url), { signal: abort.signal });
    if (!panel.ok) throw new Error(`SOLVE调试面板加载失败（${panel.status}）`);
    const html = await panel.text();
    if (disposed) throw new Error('SOLVE加载期间脚本已停用');
    lease = host.SOLVE.use({ kind: options.kind ?? 'dynamic', debugger: { html } });
    return lease;
  } catch (error) { window.removeEventListener('pagehide', cleanup); throw error; }
}

function compareVersion(a: string, b: string): number {
  const parse = (v: string) => { const [m, p] = v.split('-', 2); return { nums: m!.split('.').map(n => Number(n) || 0), pre: p ?? '' }; };
  const pa = parse(a), pb = parse(b);
  for (let i = 0; i < Math.max(pa.nums.length, pb.nums.length); i++) {
    const d = (pa.nums[i] ?? 0) - (pb.nums[i] ?? 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre, undefined, { numeric: true });
}

/**
 * Builds of one version share the version string, so a second import silently reuses whatever SOLVE the page
 * already has (an older link in another script, the native extension). Say so: the player thinks they updated.
 */
function warnIfOtherCopy(host: any): void {
  let running: string | undefined;
  try { running = host.SOLVE.distribution?.().source; } catch { running = undefined; }
  const mine = new URL('./runtime.js', import.meta.url).href;
  if (!running || running === mine) return;
  const where = (url: string) => url.replace(/\/[^/]*$/u, '/');
  const text = `页面上已经有另一份 SOLVE（${where(running)}），这次导入的 ${where(mine)} 没有生效，正在用旧的那份。`
    + '请在酒馆助手的全局、预设、角色脚本里停用旧的 SOLVE 导入（或停用 SOLVE 原生扩展），然后刷新页面。';
  console.warn('[SOLVE] ' + text);
  try { host.toastr?.warning(text, 'SOLVE 没有更新', { timeOut: 0, extendedTimeOut: 0, closeButton: true }); } catch { /* no toasts */ }
}
