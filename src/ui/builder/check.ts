/**
 * 结构制作：检查草稿。三层结果——错误（编译不过 / 开局数据不符，挡住发布）、警告（能用但多半不对）、影响（只影响新聊天还是立即生效）。
 * 编译器目前遇到第一个错误就停（方案 §九.2 会改成一次收集全部），所以错误层最多一条编译错误，加上开局数据错误。
 */
import { compileStructure, type FieldNode, type StructureDescription } from '../../structure.js';
import { compile } from '../../schema.js';
import { isSafeMediaUrl } from '../../features.js';
import { SolveCore } from '../../engine.js';
import type { CompiledDefinition } from '../../types.js';
import { addrKey, childrenOf, nodeAt, rootNode, type Addr } from './draft.js';

export interface Issue { level: 'error' | 'warning'; code: string; message: string; addr?: Addr; where?: string }
export interface CheckResult {
  issues: Issue[];
  fingerprint?: string;
  /** The draft compiled (absent while it has a compile error): previews render with it. */
  compiled?: CompiledDefinition;
  /** none: same as the published version; display: applies to every chat at once; structure: new chats only. */
  impact: 'none' | 'display' | 'structure' | 'unknown';
  fieldCount: number;
}

const toAddr = (path?: string): Addr | undefined => (path ? path.split('.').filter(Boolean) : undefined);
const fingerprints = new WeakMap<StructureDescription, Promise<string | undefined>>();
async function fingerprintOf(d: StructureDescription): Promise<string | undefined> {
  if (!fingerprints.has(d)) fingerprints.set(d, (async () => { try { return (await compile(compileStructure(d))).fingerprint; } catch { return undefined; } })());
  return fingerprints.get(d)!;
}

export async function checkStructure(draft: StructureDescription, published: StructureDescription): Promise<CheckResult> {
  const issues: Issue[] = [];
  let fingerprint: string | undefined, compiled: CompiledDefinition | undefined;
  try {
    compiled = await compile(compileStructure(draft));
    fingerprint = compiled.fingerprint;
    try { await new SolveCore(compiled).initialize(draft.initialData ?? {}); }
    catch (error: any) { issues.push({ level: 'error', code: 'INITIAL_DATA', message: '开局数据不符合结构：' + (error?.message ?? String(error)), where: '开局数据' }); }
  } catch (error: any) {
    const message = String(error?.message ?? error);
    const path = error?.path ?? /^([^：]+)：/u.exec(message)?.[1];
    issues.push({ level: 'error', code: error?.code ?? 'COMPILE', message: path ? message.replace(/^[^：]+：/u, '') : message, ...(path && path !== '(根)' ? { addr: toAddr(path) } : {}) });
  }
  // Lints.
  const modules = draft.modules ?? {}, used = new Set<string>();
  const layoutPaths = new Set<string>();
  const collectStrings = (v: unknown) => {
    if (typeof v === 'string') layoutPaths.add(v);
    else if (Array.isArray(v)) v.forEach(collectStrings);
    else if (v && typeof v === 'object') Object.values(v).forEach(collectStrings);
  };
  collectStrings((draft.display as Record<string, unknown> | undefined)?.layout);
  collectStrings((draft.display as Record<string, unknown> | undefined)?.overview);
  const inLayout = (path: string) => [...layoutPaths].some(s => s === path || s.startsWith(path + '.'));
  const walk = (node: FieldNode, addr: Addr) => {
    for (const [key, child] of childrenOf(node)) {
      const a = [...addr, key], path = addrKey(a);
      for (const m of ([] as string[]).concat(child.module ?? [])) used.add(m);
      if (key !== '*' && !child.label) issues.push({ level: 'warning', code: 'NO_LABEL', message: '没有显示名，状态栏会直接显示键名', addr: a });
      if (key !== '*' && !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) issues.push({ level: 'warning', code: 'KEY_NAME', message: '键名建议只用英文字母、数字和下划线', addr: a });
      if ((child.type === 'enum' || child.type === 'ladder') && !child.values?.length) issues.push({ level: 'warning', code: 'NO_VALUES', message: '没有可选的值', addr: a });
      if ((child.type === 'ref' || child.type === 'refs') && !child.to) issues.push({ level: 'warning', code: 'REF_ANY', message: '没有限定指向哪类实体，任何实体都能填', addr: a });
      if (child.type === 'array' && !child.list && child.of?.type !== 'int' && child.of?.type !== 'number') issues.push({ level: 'warning', code: 'NO_LIST', message: '会变长的列表没有设上限，模型可能一直往里加', addr: a });
      if (child.type === 'record' && !child.entity && !child.keys && !child.list) issues.push({ level: 'warning', code: 'NO_LIST', message: '按名字的字典没有设上限', addr: a });
      if (addr.length === 0 && !inLayout(path)) issues.push({ level: 'warning', code: 'NOT_IN_LAYOUT', message: '没放进状态栏布局，会显示在「其他」里', addr: a });
      walk(child, a);
    }
  };
  walk(rootNode(draft), []);
  const parents = new Set(Object.values(modules).map(m => m.parent).filter(Boolean) as string[]);
  for (const [name, m] of Object.entries(modules)) {
    if (!used.has(name) && !parents.has(name)) issues.push({ level: 'warning', code: 'MODULE_UNUSED', message: `模块「${m.label ?? name}」没有字段，也没有下级模块`, where: '模块' });
    if (m.parent && !modules[m.parent]) issues.push({ level: 'error', code: 'MODULE_PARENT', message: `模块「${m.label ?? name}」的上级 ${m.parent} 不存在`, where: '模块' });
    if (m.exclusive && !draft.groups?.[m.exclusive]) issues.push({ level: 'warning', code: 'GROUP_LABEL', message: `互斥组 ${m.exclusive} 没有显示名`, where: '模块' });
  }
  const templates = (draft as Record<string, any>).templates as Record<string, any> | undefined;
  if (templates && typeof templates === 'object') {
    for (const [tid, tpl] of Object.entries(templates)) {
      if (!tpl || typeof tpl !== 'object' || (!tpl.data && !tpl.fields && !Object.keys(tpl).length)) {
        issues.push({ level: 'warning', code: 'TEMPLATE_EMPTY', message: `模板「${tid}」没有有效默认数据`, where: '模板' });
      }
    }
  }
  const prefabs = (draft as Record<string, any>).prefabs as Record<string, any> | undefined;
  if (prefabs && typeof prefabs === 'object') {
    for (const [pid, spec] of Object.entries(prefabs)) {
      const col = typeof spec?.collection === 'string' ? spec.collection : undefined;
      if (col && !nodeAt(draft, col.split('.'))) {
        issues.push({ level: 'warning', code: 'PREFAB_COLLECTION', message: `预制实体「${pid}」指定的集合 ${col} 不存在`, where: '预制实体' });
      }
    }
  }
  if (draft.bgm?.library) {
    for (const track of draft.bgm.library) {
      if (!isSafeMediaUrl(track.url, 'audio')) {
        issues.push({ level: 'warning', code: 'BGM_URL', message: `曲目「${track.title ?? track.id}」的音频链接不安全或格式无效`, where: '音乐' });
      }
    }
  }
  // Impact against the published version.
  const before = await fingerprintOf(published);
  const impact: CheckResult['impact'] = !fingerprint || !before ? 'unknown' : fingerprint !== before ? 'structure' : JSON.stringify(draft) === JSON.stringify(published) ? 'none' : 'display';
  let count = 0; const countAll = (n: FieldNode) => { for (const [, c] of childrenOf(n)) { count++; countAll(c); } }; countAll(rootNode(draft));
  return { issues, ...(fingerprint ? { fingerprint } : {}), ...(compiled ? { compiled } : {}), impact, fieldCount: count };
}

/** World-book entries for a description (split when large). */
export function worldEntries(d: StructureDescription, size = 30000): { comment: string; content: string }[] {
  const text = JSON.stringify(d), parts = Math.max(1, Math.ceil(text.length / size));
  return Array.from({ length: parts }, (_, i) => ({
    comment: `[SOLVE:STRUCTURE${parts > 1 ? ` part=${i + 1}/${parts}` : ''}] ${d.label ?? d.id} ${d.version}`,
    content: text.slice(i * size, (i + 1) * size),
  }));
}
/** A script to paste after SOLVE is loaded (card script / dynamic import). */
export function scriptFor(d: StructureDescription): string {
  const safeComment = (s: unknown) => String(s ?? '').replace(/[\r\n\u2028\u2029]/gu, ' ').replace(/<\//gu, '<\\/');
  const safeJson = JSON.stringify(d, null, 2).replace(/</gu, '\\u003c').replace(/\u2028/gu, '\\u2028').replace(/\u2029/gu, '\\u2029');
  return `// SOLVE 数据结构：${safeComment(d.label ?? d.id)}（${safeComment(d.id)}@${safeComment(d.version)}），由 SOLVE 结构制作页生成。
// 用法：放在加载 SOLVE 之后（卡内单文件之后，或动态 Import 的 install() 之后）。
// 修改字段、模块或约束后请提高版本号：已有聊天继续用旧版本，新聊天用新版本。
const STRUCTURE = ${safeJson};
const host = window.parent?.SillyTavern?.getContext?.() ?? window.SillyTavern?.getContext?.();
const avatar = host?.characters?.[String(host?.characterId ?? '')]?.avatar;
if (!avatar) throw new Error('未找到当前角色卡');
await SOLVE.register(SOLVE.compileStructure(STRUCTURE), { characters: [avatar] });
`;
}
