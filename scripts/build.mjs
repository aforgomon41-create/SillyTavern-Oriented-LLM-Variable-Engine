import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { createKernelZodPlugin, FORBIDDEN_KERNEL_INPUTS } from './kernel-build-plugin.mjs';
const { version } = JSON.parse(await readFile('package.json', 'utf8'));
const sourceUrl = 'https://github.com/aforgomon41-create/SillyTavern-Oriented-LLM-Variable-Engine';
const bannerText = `/*! SOLVE ${version} | Copyright 2026 aforgomon41-create and SOLVE contributors | SPDX-License-Identifier: AGPL-3.0-only | Source: SOURCE_CODE.zip included in release packages | Project: ${sourceUrl} | See LICENSE and THIRD_PARTY_NOTICES.txt. */`;
// Inline the worker so embedded and offline distributions never fetch executable dependencies.
const restoreWorker = await build({ entryPoints: ['src/history-worker.ts'], bundle: true, write: false,
  format: 'iife', platform: 'browser', target: 'es2022', minify: true, define: { __SOLVE_RESTORE_WORKER__: 'undefined' } });
const builds = [];
const browserBuild = async options => {
  // Stylesheets imported by the status bar are bundled as text (they are adopted into its shadow root).
  if (!options.entryPoints.some(entry => entry.startsWith('src/debug/'))) options = { loader: { '.css': 'text' }, jsx: 'automatic', ...options, define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{"MODE":"production"}', ...options.define } };
  const result = await build({ metafile: true, banner: { js: bannerText }, ...options,
    define: { ...options.define, __SOLVE_RESTORE_WORKER__: JSON.stringify(restoreWorker.outputFiles[0].text) } });
  builds.push(result);
  if (options.sourcemap && options.outfile && options.write !== false) {
    const path = options.outfile + '.map', map = JSON.parse(await readFile(path, 'utf8'));
    // CRLF and LF sources map to the same lines; normalize embedded text for reproducible archives.
    if (map.sourcesContent) map.sourcesContent = map.sourcesContent.map(source => source?.replaceAll('\r\n', '\n') ?? null);
    await writeFile(path, JSON.stringify(map) + '\n');
  }
  return result;
};

// Fail fast if any stylesheet wrapped in `@layer k.components` has unbalanced braces.
const assertBalancedCss = (css, file) => {
  let depth = 0, quote = '', comment = false;
  for (let i = 0; i < css.length; i++) {
    const ch = css[i], next = css[i + 1];
    if (comment) { if (ch === '*' && next === '/') { comment = false; i++; } continue; }
    if (quote) { if (ch === '\\') { i++; continue; } if (ch === quote) quote = ''; continue; }
    if (ch === '/' && next === '*') { comment = true; i++; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}' && --depth < 0) throw new Error(`CSS 花括号不配对（多余右括号）：${file}`);
  }
  if (depth !== 0) throw new Error(`CSS 花括号不配对（未闭合 ${depth} 层）：${file}`);
};
for (const cssFile of ['src/ui/kit-solve/tokens.css', 'src/ui/kit-solve/kit.css', 'src/ui/statusbar/statusbar.css', 'src/ui/debug/debug.css', 'src/ui/builder/builder.css']) {
  assertBalancedCss(await readFile(cssFile, 'utf8'), cssFile);
}

await mkdir('dist', { recursive: true });
const kernelZodStats = { locales: 0, external: 0, jsonSchema: 0 };
const kernelBuild = await browserBuild({ entryPoints: ['src/kernel-entry.ts'], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', outfile: 'dist/kernel.min.js', minify: true, sourcemap: true, plugins: [createKernelZodPlugin(process.cwd(), kernelZodStats)] });
if (!kernelZodStats.locales || !kernelZodStats.external) {
  throw new Error('kernel-trim-zod 插件未命中预期 zod 内部路径，请检查 zod 依赖版本');
}
const kernelInputs = Object.keys(kernelBuild.metafile?.inputs ?? {}).map(p => p.replaceAll('\\', '/'));
const offendingInputs = kernelInputs.filter(input => FORBIDDEN_KERNEL_INPUTS.some(pattern => input.includes(pattern)));
if (offendingInputs.length) {
  throw new Error(`dist/kernel.min.js 混入了禁入依赖或 UI/Layer1A 源码：\n${offendingInputs.join('\n')}`);
}
const kernelBuf = await readFile('dist/kernel.min.js');
const kernelGzipBytes = gzipSync(kernelBuf).length;
const kernelLimit = 512 * 1024;
if (kernelGzipBytes > kernelLimit) {
  const topInputs = Object.entries(kernelBuild.metafile?.inputs ?? {})
    .sort((a, b) => (b[1].bytes ?? 0) - (a[1].bytes ?? 0))
    .slice(0, 15)
    .map(([file, info]) => `  ${info.bytes} B  ${file}`)
    .join('\n');
  throw new Error(`dist/kernel.min.js gzip 体积超出预算：${kernelGzipBytes} B > ${kernelLimit} B（未压缩 ${kernelBuf.length} B）\n前 15 大输入：\n${topInputs}`);
}
const kernelSha256 = createHash('sha256').update(kernelBuf).digest('hex');
await writeFile('dist/kernel-manifest.json', JSON.stringify({
  abiVersion: 1,
  abiMinor: 1,
  version,
  url: 'kernel.min.js',
  sha256: kernelSha256,
  bytes: kernelBuf.length,
  gzipBytes: kernelGzipBytes,
  generatedAt: new Date().toISOString(),
}, null, 2) + '\n');
await browserBuild({ entryPoints: ['src/kernel-loader.ts'], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', outfile: 'dist/kernel-loader.min.js', minify: true, sourcemap: true });
const loaderBuf = await readFile('dist/kernel-loader.min.js');
const loaderGzipBytes = gzipSync(loaderBuf).length;
const loaderLimit = 4 * 1024;
if (loaderGzipBytes > loaderLimit) {
  throw new Error(`dist/kernel-loader.min.js gzip 体积超出预算：${loaderGzipBytes} B > ${loaderLimit} B（未压缩 ${loaderBuf.length} B）`);
}
console.log(`Kernel v1：kernel.min.js ${kernelBuf.length} B（gzip ${kernelGzipBytes} B / 上限 ${kernelLimit} B），kernel-loader.min.js ${loaderBuf.length} B（gzip ${loaderGzipBytes} B）。`);
await browserBuild({ entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', outfile: 'dist/solve.js', sourcemap: true });
await browserBuild({ entryPoints: ['src/host/index.ts'], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', outfile: 'dist/sillytavern.js', sourcemap: true });
await browserBuild({ entryPoints: ['src/extension.ts'], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', outfile: 'dist/index.js', sourcemap: true });
await browserBuild({ entryPoints: ['src/runtime-entry.ts'], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', outfile: 'dist/runtime.js', sourcemap: true });
await browserBuild({ entryPoints: ['src/dynamic.ts'], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', outfile: 'dist/dynamic.js', sourcemap: true });
await browserBuild({ entryPoints: ['src/auto.ts'], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', outfile: 'dist/auto.js', sourcemap: true });
const panelBuild = await browserBuild({ entryPoints: ['src/debug/app.tsx'], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', outfile: 'dist/debug.js', minify: true, sourcemap: true, metafile: true, define: { 'process.env.NODE_ENV': '"production"' } });
const inlinePanel = await browserBuild({ entryPoints: ['src/debug/app.tsx'], bundle: true, format: 'iife', platform: 'browser', target: 'es2022', outfile: 'dist/inline-debug.js', write: false, minify: true, define: { 'process.env.NODE_ENV': '"production"' } });
const inlineJs = inlinePanel.outputFiles.find(file => file.path.endsWith('.js')).text;
const inlineCss = inlinePanel.outputFiles.find(file => file.path.endsWith('.css')).text;
const inlineHtml = (await readFile('src/debug/index.html', 'utf8')).replace('<link rel="stylesheet" href="./debug.css">', () => `<style>${inlineCss}</style>`).replace('<script type="module" src="./debug.js"></script>', () => `<script>${inlineJs.replaceAll('</script', '<\\/script')}</script>`);
await writeFile('dist/debug-inline.html', inlineHtml);
const embedded = await browserBuild({ entryPoints: ['src/embedded-entry.ts'], bundle: true, format: 'iife', platform: 'browser', target: 'es2022', write: false, minify: true, define: { SOLVE_DEBUG_HTML: JSON.stringify(inlineHtml) } });
// The parent realm owns timers and subscriptions even after the importing helper iframe is removed.
const literal = text => JSON.stringify(text).replaceAll('<', '\\u003c');
await writeFile('dist/embedded.js', `${bannerText}\nconst SOLVE = (() => {\n  const host = window.parent !== window && window.parent.SillyTavern?.getContext ? window.parent : window;\n  const cmp = (a, b) => {\n    const p = v => String(v ?? '').split(/[^0-9]+/u).filter(Boolean).slice(0, 3).map(Number);\n    const [a0 = 0, a1 = 0, a2 = 0] = p(a), [b0 = 0, b1 = 0, b2 = 0] = p(b);\n    return a0 !== b0 ? a0 - b0 : a1 !== b1 ? a1 - b1 : a2 - b2;\n  };\n  const expected = ${JSON.stringify(version)};\n  if (host.SOLVE?.version && host.SOLVE.version === expected && (host.SOLVE.source ?? 'embedded')) {\n    console.warn('[SOLVE] 检测到同版本 SOLVE 已加载，卡内嵌单文件将复用已有实例（建议仅保留一份载体避免重复加载）');\n  } else {\n    const script = host.document.createElement('script');\n    script.textContent = ${literal(embedded.outputFiles[0].text)};\n    host.document.head.append(script); script.remove();\n  }\n  if (!host.SOLVE?.version || cmp(host.SOLVE.version, expected) < 0) throw new Error('SOLVE内嵌版本过低，请更新后刷新');\n  if (host.SOLVE.version !== expected) console.warn('[SOLVE] 复用页面已有的较新版本 ' + host.SOLVE.version + '（内嵌包为 ' + expected + '）');\n  const lease = host.SOLVE.use({ kind: 'embedded' });\n  window.addEventListener('pagehide', () => { void lease.dispose(); }, { once: true });\n  return lease;\n})();\n`);
const packages = new Set(builds.flatMap(b => Object.keys(b.metafile?.inputs ?? {})).map(path => path.match(/^node_modules\/(@[^/]+\/[^/]+|[^/]+)\//)?.[1]).filter(Boolean));
const notices = [];
for (const name of [...packages].sort()) {
  const directory = `node_modules/${name}`;
  const info = JSON.parse(await readFile(`${directory}/package.json`, 'utf8'));
  const licenses = (await readdir(directory)).filter(file => /^licen[sc]e(?:\.|$)/i.test(file));
  for (const license of licenses) notices.push(`${name}@${info.version}\n${await readFile(`${directory}/${license}`, 'utf8')}`);
}
await writeFile('dist/THIRD_PARTY_NOTICES.txt', notices.join('\n\n----------------------------------------\n\n'));
await copyFile('src/debug/index.html', 'dist/debug.html');
await browserBuild({ entryPoints: ['scripts/host-preview.ts'], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', outfile: 'dist/host-preview.js', minify: true });
await copyFile('scripts/host-preview.html', 'dist/host-preview.html');
await browserBuild({ entryPoints: ['examples/rpg-definition.ts'], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', outfile: 'dist/rpg-example.js', sourcemap: true });
await browserBuild({ entryPoints: ['examples/authoring-examples.ts'], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', outfile: 'dist/author-examples.js', sourcemap: true });
await writeFile('dist/manifest.json', JSON.stringify({ display_name: 'SOLVE 变量引擎与调试面板', author: 'SOLVE', version,
  loading_order: 50, requires: [], optional: [], js: 'index.js', generate_interceptor: 'solve_generation_interceptor',
  auto_update: false, minimum_client_version: '1.19.0' }, null, 2));
await mkdir('dist/docs', { recursive: true });
await mkdir('dist/docs/images', { recursive: true });
for (const entry of await readdir('docs/images', { withFileTypes: true })) {
  if (entry.isFile() && /\.(?:png|jpe?g|webp|gif|svg)$/iu.test(entry.name)) await copyFile(`docs/images/${entry.name}`, `dist/docs/images/${entry.name}`);
}
await copyFile('README.md', 'dist/README.md');
await copyFile('CONTRIBUTING.md', 'dist/CONTRIBUTING.md');
await copyFile('CHANGELOG.md', 'dist/CHANGELOG.md');
await copyFile('LICENSE', 'dist/LICENSE');
await copyFile('NOTICE', 'dist/NOTICE');
await writeFile('dist/SOURCE_CODE.md', `# SOLVE ${version} corresponding source\n\nLicense: AGPL-3.0-only. See LICENSE and NOTICE.\n\nRelease packages generated by npm run package include SOURCE_CODE.zip with the actual sources used for this build, a lockfile, tests and build scripts. Package metadata records its SHA256. A standalone development dist is built from the surrounding project workspace; package it before distribution.\n\nProject repository: ${sourceUrl}\n\nBuild with Node.js 22 or later: npm ci, then npm run check:portable. Preserve third-party notices. A repository homepage or an unpublished tag does not replace the corresponding source archive.\n`);
for (const entry of await readdir('docs', { withFileTypes: true })) {
  if (entry.isFile() && entry.name.endsWith('.md')) await copyFile(`docs/${entry.name}`, `dist/docs/${entry.name}`);
}
console.log('已生成动态Import、卡内嵌单文件、原生扩展及React / Radix调试面板。');
