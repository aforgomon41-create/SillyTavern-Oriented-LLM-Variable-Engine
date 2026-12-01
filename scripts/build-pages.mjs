import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const pkg = JSON.parse(await readFile('package.json', 'utf8'));
const version = pkg.version;
const required = ['dist/auto.js', 'dist/dynamic.js', 'dist/runtime.js', 'dist/debug-inline.html'];
for (const file of required) {
  if (!existsSync(file)) throw new Error(`缺少构建产物 ${file}，请先执行 npm run build`);
}

let commit = process.env.GITHUB_SHA || '';
if (!commit) {
  try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { commit = 'local'; }
}
const rawRepoUrl = String(pkg.repository?.url ?? '').replace(/^git\+/, '').replace(/\.git$/u, '');
const repoSlug = process.env.GITHUB_REPOSITORY || rawRepoUrl.match(/github\.com\/([^/]+\/[^/]+)$/u)?.[1] || '';
const repoUrl = repoSlug ? `https://github.com/${repoSlug}` : rawRepoUrl;

const siteDir = '_site';
await rm(siteDir, { recursive: true, force: true });
await mkdir(siteDir, { recursive: true });
await writeFile(`${siteDir}/.nojekyll`, '');

const meta = JSON.stringify({
  name: pkg.name,
  version,
  commit,
  shortCommit: commit.slice(0, 7),
  builtAt: new Date().toISOString(),
  repository: repoUrl,
}, null, 2) + '\n';

// Exclude .map files and keep a single `latest/` tree so the published `gh-pages` branch stays well under jsDelivr's 50 MB tarball limit.
const latestDir = `${siteDir}/latest`;
await cp('dist', latestDir, {
  recursive: true,
  filter: src => !src.endsWith('.map'),
});
await writeFile(`${latestDir}/version.json`, meta);

const jsdelivrFastBase = repoSlug ? `https://testingcf.jsdelivr.net/gh/${repoSlug}@gh-pages/latest/` : '';
const jsdelivrMainBase = repoSlug ? `https://cdn.jsdelivr.net/gh/${repoSlug}@gh-pages/latest/` : '';

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const indexHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>SOLVE · Latest Import</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
    body { max-width: 820px; margin: 40px auto; padding: 0 20px; line-height: 1.6; }
    pre { padding: 14px; border-radius: 8px; overflow-x: auto; background: rgba(127,127,127,.14); }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.92em; }
    .meta { opacity: 0.78; font-size: 0.92em; }
    button { margin-top: 6px; padding: 6px 12px; border-radius: 6px; border: 1px solid rgba(127,127,127,.35); background: transparent; cursor: pointer; }
  </style>
</head>
<body>
  <h1>SOLVE 在线 Import 分发</h1>
  <p class="meta">当前版本：<strong>${esc(version)}</strong> · Commit：<code>${esc(commit.slice(0, 7))}</code> · 许可：AGPL-3.0-only${repoUrl ? ` · <a href="${esc(repoUrl)}">对应源码</a>` : ''}</p>

  <h2>jsDelivr 恒定最新版（推荐，无需额外开启 Pages）</h2>
  <pre><code id="cdn-fast-auto">${esc(jsdelivrFastBase ? `import '${jsdelivrFastBase}auto.js';` : '')}</code></pre>
  <button type="button" data-copy="cdn-fast-auto">复制 testingcf.jsdelivr.net 一行导入</button>

  <pre><code id="cdn-fast-dynamic">${esc(jsdelivrFastBase ? `const { install } = await import('${jsdelivrFastBase}dynamic.js');\nconst SOLVE = await install();` : '')}</code></pre>
  <button type="button" data-copy="cdn-fast-dynamic">复制 testingcf.jsdelivr.net 动态导入</button>

  <p class="meta">国际主节点备用：<code>${esc(jsdelivrMainBase ? `${jsdelivrMainBase}auto.js` : '')}</code></p>

  <h2>GitHub Pages 恒定最新版（同源相对路径）</h2>
  <pre><code id="pages-auto"></code></pre>
  <button type="button" data-copy="pages-auto">复制 GitHub Pages 一行导入</button>

  <pre><code id="pages-dynamic"></code></pre>
  <button type="button" data-copy="pages-dynamic">复制 GitHub Pages 动态导入</button>

  <p class="meta">当前版本元信息：<a href="./latest/version.json"><code>./latest/version.json</code></a></p>

  <script>
    const base = new URL('./latest/', location.href).href;
    document.getElementById('pages-auto').textContent = \`import '\${base}auto.js';\`;
    document.getElementById('pages-dynamic').textContent =
      \`const { install } = await import('\${base}dynamic.js');\\nconst SOLVE = await install();\`;
    for (const btn of document.querySelectorAll('[data-copy]')) {
      btn.addEventListener('click', async () => {
        const text = document.getElementById(btn.dataset.copy).textContent;
        await navigator.clipboard.writeText(text);
        const old = btn.textContent; btn.textContent = '已复制';
        setTimeout(() => { btn.textContent = old; }, 1500);
      });
    }
  </script>
</body>
</html>
`;

await writeFile(`${siteDir}/index.html`, indexHtml);
console.log(`已生成 gh-pages 发布目录 _site/latest（排除 *.map，commit ${commit.slice(0, 7)}）。`);
