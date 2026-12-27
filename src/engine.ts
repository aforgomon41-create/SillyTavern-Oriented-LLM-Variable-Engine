import { at, assertJson, canonical, clone, covered, expand, fail, matches, merge, pointer, safeKey, SolveError, write } from './json.js';
import { EntityGraph } from './entities.js';
import { clamp, dormant, initialState, isModuleEnabled, numericInput, numericRule, parseInput, schemaAt, unwrap, validateStored } from './schema.js';
import type { Batch, CompiledDefinition, ExecutionContext, ExecutionResult, Feedback, LogicalState, SettingsPatch } from './types.js';
import { applySettings, assertListCaps, isRoundPath, limitDelta, moveUniqueHolds, stampValue, switchExclusive } from './features.js';

export const OPERATORS = ['$createEntity', '$move', '$swap', '$set', '$inc', '$transfer', '$push', '$pull', '$unset', '$deleteEntity', '$group'] as const;
const MAX_STATEMENTS = 2000;
type Statement = { op: string; path: string; value?: unknown };
function entries(value: unknown): [string, unknown][] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('INVALID_ARGUMENT', '算子参数必须是对象');
  return Object.entries(value);
}
function targets(value: unknown): string[] {
  const values = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(values) || values.some(v => typeof v !== 'string')) fail('INVALID_ARGUMENT', '删除算子参数必须是一维路径数组');
  return values;
}
function number(value: unknown): number { if (typeof value !== 'number' || !Number.isFinite(value)) fail('INVALID_NUMBER', '需要有限数字'); return value; }
export class SolveCore {
  constructor(public readonly definition: CompiledDefinition) {}
  async initialize(initial?: unknown): Promise<LogicalState> {
    const state = await initialState(this.definition, initial);
    const graph = new EntityGraph(this.definition, state);
    for (const prefab of Object.keys(this.definition.prefabs ?? {})) if (graph.entities.has(prefab)) state.engineState.prefabLifecycle[prefab] = 'active';
    return state;
  }
  async execute(operations: Batch, state: LogicalState, context: ExecutionContext = {}): Promise<ExecutionResult> {
    assertJson(operations);
    if (JSON.stringify(operations).length > 1_000_000) fail('OPERATIONS_TOO_LARGE', '指令块超过 1 MB');
    const start = clone(state), notes: Feedback[] = [];
    const round = (context.authorInputs as any)?.solveRound;
    if (this.definition.round && context.source === 'model' && round !== undefined) {
      if (!Number.isInteger(round) || round < 0) fail('ROUND_INVALID', '轮次必须是非负整数');
      const parts = this.definition.round.split('.');
      write(start.data, parts, await parseInput(this.definition, start, parts, round, true, notes));
    }
    const runner = new Runner(this.definition, start, context);
    const blocks = context.source === 'model' ? (context.authorInputs as any)?.solveBlocks : undefined;
    if (Array.isArray(blocks?.skipped)) for (const skipped of blocks.skipped) {
      if (Number.isSafeInteger(skipped?.block) && typeof skipped.code === 'string') {
        notes.push({ level: 'L3', code: skipped.code, block: skipped.block, message: `第 ${skipped.block} 个模型操作块无法解析，已跳过` });
      }
    }
    await runner.run(operations, false, 0);
    // The migration instruction is shown to exactly one model action.
    if (context.source === 'model' && runner.state.engineState.migration) delete runner.state.engineState.migration;
    return { state: runner.state, feedback: [...notes, ...runner.feedback], aliases: runner.aliases, applied: runner.applied };
  }
  async setModule(name: string, enabled: boolean, state: LogicalState, context: ExecutionContext = {}): Promise<ExecutionResult> {
    const def = this.definition;
    if (typeof enabled !== 'boolean') fail('MODULE_VALUE', '模块开关必须为布尔值');
    if (!Object.hasOwn(def.modules ?? {}, name)) fail('MODULE_NOT_FOUND', `未知模块：${name}`);
    const next = clone(state), feedback: Feedback[] = [];
    switchExclusive(def, next, name, enabled);
    next.engineState.activeModules[name] = enabled;
    // Hydrate newly visible missing leaves only; never re-transform existing state.
    if (enabled) for (const [moduleName, spec] of Object.entries(def.modules ?? {})) {
      if (!isModuleEnabled(def, next, moduleName)) continue;
      for (const pattern of spec.paths) {
        const parts = pattern.split('.');
        const leaf = parts.pop()!;
        if (leaf === '*') fail('MODULE_PATTERN', '模块路径末段不能是通配符');
        const parents = parts.length ? expand(next.data, parts.join('.')) : [{ parts: [], value: next.data }];
        for (const parent of parents) {
          if (Object.hasOwn(parent.value, leaf)) continue;
          const path = [...parent.parts, leaf];
          if (dormant(def, next, path)) continue;
          const value = await parseInput(def, next, path, undefined, true, feedback);
          if (value === undefined) {
            // Optional fields may stay absent.
            if ((schemaAt(def.schema, path) as any)?.safeParse?.(undefined)?.success) continue;
            fail('MODULE_DEFAULT_REQUIRED', '模块启用缺少默认值', pointer(path));
          }
          write(next.data, path, value);
        }
      }
    }
    await validateStored(def, next, context); new EntityGraph(def, next);
    feedback.push({ level: 'L2', code: 'MODULE_CHANGED', message: `${name}: ${enabled ? '开启' : '关闭'}` });
    return { state: next, feedback, aliases: {}, applied: 1 };
  }
  /** Player settings (list caps, change limits) are recorded as actions so Replay stays deterministic. */
  async setSettings(patch: SettingsPatch, state: LogicalState, context: ExecutionContext = {}): Promise<ExecutionResult> {
    const next = clone(state);
    const feedback = applySettings(this.definition, next, patch);
    await validateStored(this.definition, next, context);
    return { state: next, feedback, aliases: {}, applied: 1 };
  }
}

/** Numeric increments never add keys or change references. Share untouched branches of our private state. */
function copyNumericPath(state: LogicalState, parts: string[]): LogicalState {
  const shallow = (v: any) => Array.isArray(v) ? v.slice() : { ...v };
  const data = shallow(state.data);
  let cursor: any = data;
  for (const key of parts.slice(0, -1)) {
    safeKey(key);
    if (!Object.hasOwn(cursor, key) || !cursor[key] || typeof cursor[key] !== 'object') return clone(state);
    cursor = cursor[key] = shallow(cursor[key]);
  }
  return { ...state, data };
}

class Runner {
  feedback: Feedback[] = [];
  aliases: Record<string, string> = {};
  applied = 0;
  count = 0;
  constructor(private def: CompiledDefinition, public state: LogicalState, private context: ExecutionContext) {}
  private partial = false;
  private index?: { state: LogicalState; graph: EntityGraph };
  private currentGraph(): EntityGraph {
    if (this.index?.state !== this.state) this.index = { state: this.state, graph: this.graph() };
    return this.index.graph;
  }
  private graph(state = this.state): EntityGraph { return new EntityGraph(this.def, state, this.partial); }
  private issue(error: unknown): void {
    const e = error instanceof SolveError ? error : new SolveError('AUTHOR_OR_EXECUTION_ERROR', error instanceof Error ? error.message : String(error));
    this.feedback.push({ level: 'L3', code: e.code, message: e.message, ...(e.path ? { path: e.path } : {}), statement: this.count });
  }
  async run(batch: Batch, strict: boolean, depth: number): Promise<boolean> {
    if (depth > 8) { this.issue(new SolveError('GROUP_DEPTH', '原子组最多嵌套 8 层')); return false; }
    const list = Array.isArray(batch) ? batch : [batch];
    let success = true;
    const sources = !depth && this.context.source === 'model' ? (this.context.authorInputs as any)?.solveBlocks?.sources : undefined;
    let operation = 0;
    for (const [index, object] of list.entries()) {
      const firstNote = this.feedback.length;
      const block = sources?.[index];
      operation = index && sources?.[index - 1] === block ? operation + 1 : 1;
      try {
        if (!object || typeof object !== 'object' || Array.isArray(object)) fail('INVALID_BATCH', '操作数组成员必须是对象');
        const keys = Object.keys(object);
        for (const key of keys) if (!OPERATORS.includes(key as any)) {
          this.issue(new SolveError('UNKNOWN_OPERATOR', '不支持的算子：' + key)); success = false;
          if (strict) return false;
        }
        const plan: Statement[] = [];
        const g = this.currentGraph();
        for (const op of OPERATORS.filter(o => o !== '$group')) {
          if (!Object.hasOwn(object, op)) continue;
          const value = object[op];
          try {
            if (op === '$unset' || op === '$deleteEntity') for (const path of targets(value)) plan.push({ op, path });
            else for (const [path, v] of entries(value)) plan.push({ op, path, value: v });
          } catch (error) { this.issue(error); success = false; if (strict) return false; }
        }
        // Normalize entity upgrades before assigning phase, not during execution.
        for (const s of plan) {
          if (s.op === '$set' && !s.path.startsWith('@')) {
            if (s.path.startsWith('/')) {
              try {
                const resolved = g.resolve(s.path, this.aliases);
                const parent = resolved.slice(0, -1);
                if (resolved.length && g.container(parent) && at(this.state.data, resolved, false) === undefined) s.op = '$createEntity';
              } catch { /* report at execution */ }
            } else {
              const p = s.path.split('.');
              const key = p.pop()!;
              if (g.container(p) && at(this.state.data, [...p, key.replace(/^@/u, '')], false) === undefined) s.op = '$createEntity';
            }
          }
          if (s.op === '$unset') {
            try { if (g.entityAt(g.resolve(s.path, this.aliases))) s.op = '$deleteEntity'; } catch { /* report at execution */ }
          }
        }
        const setDepth = (s: Statement): number => {
          if (s.op !== '$set') return 0;
          try { return g.resolve(s.path, this.aliases).length; } catch { return s.path.split('.').length; }
        };
        plan.sort((a, b) => OPERATORS.indexOf(a.op as any) - OPERATORS.indexOf(b.op as any) || setDepth(a) - setDepth(b));
        // Duplicate writes to the exact same path conflict; parent/child $set paths run shallow-to-deep.
        const sets = plan.filter(s => s.op === '$set');
        const conflicts = new Set<Statement>();
        const firstByPath = new Map<string, Statement>();
        for (const s of sets) {
          let path: string;
          try { path = pointer(g.resolve(s.path)); } catch { continue; }
          const first = firstByPath.get(path);
          if (first) { conflicts.add(first); conflicts.add(s); } else firstByPath.set(path, s);
        }
        // Entities created by one object may reference each other (a district and the house inside it).
        const creates = plan.filter(s => s.op === '$createEntity' && !conflicts.has(s));
        let rest = plan;
        if (creates.length > 1) {
          const together = await this.createTogether(creates, strict);
          if (together) { rest = plan.filter(s => !creates.includes(s)); if (!together.ok) { success = false; if (strict) return false; } }
        }
        for (const s of rest) {
          if (++this.count > MAX_STATEMENTS) fail('STATEMENT_LIMIT', '一次执行最多 2000 条操作');
          if (conflicts.has(s)) { this.issue(new SolveError('CONFLICTING_PATHS', '同一 $set 中父子路径冲突', s.path)); success = false; if (strict) return false; continue; }
          const notes: Feedback[] = [], aliases = { ...this.aliases };
          try {
            const beforeGraph = this.currentGraph();
            if (s.op === '$inc' && !this.def.uniqueHolds?.length && !Object.values(this.def.numeric ?? {}).some(rule => rule.destroyOnZero)) {
              const next = copyNumericPath(this.state, beforeGraph.resolve(s.path, aliases));
              await this.statement(s, next, strict, notes, aliases, beforeGraph);
              assertListCaps(this.def, this.state, next);
              await validateStored(this.def, next, this.context, strict);
              this.state = next; this.index = { state: next, graph: beforeGraph };
              this.feedback.push(...notes); this.applied++;
              continue;
            }
            const next = clone(this.state);
            await this.statement(s, next, strict, notes, aliases);
            const afterGraph = this.graph(next);
            for (const [entityId, old] of beforeGraph.entities) {
              const current = afterGraph.entities.get(entityId);
              if (current && current.type !== old.type) fail('ENTITY_TYPE', '结构搬移不能改变已有实体类型');
            }
            this.destroyZero(next, this.state, afterGraph, beforeGraph);
            moveUniqueHolds(this.def, next, this.state, notes);
            assertListCaps(this.def, this.state, next);
            await validateStored(this.def, next, this.context, strict); this.index = { state: next, graph: this.graph(next) };
            this.state = next; this.aliases = aliases; this.feedback.push(...notes); this.applied++;
          } catch (error) { this.issue(error); success = false; if (strict) return false; }
        }
        if (Object.hasOwn(object, '$group')) {
          if (!Array.isArray(object.$group) || object.$group.length === 0) fail('INVALID_GROUP', '$group 需要非空有序操作数组');
          const child = new Runner(this.def, clone(this.state), this.context);
          child.count = this.count; child.aliases = { ...this.aliases };
          let ok = await child.run(object.$group as Batch, true, depth + 1);
          if (ok && !strict) {
            try { await validateStored(this.def, child.state, this.context); this.graph(child.state); }
            catch (error) { child.issue(error); ok = false; }
          }
          this.count = child.count;
          if (ok) { this.state = child.state; this.aliases = child.aliases; this.applied += child.applied; this.feedback.push(...child.feedback); }
          else {
            this.feedback.push({ level: 'L3', code: 'GROUP_ROLLED_BACK', message: `整组撤回：${child.feedback.filter(f => f.level === 'L3').map(f => f.message).join('; ')}`, statement: this.count });
            success = false; if (strict) return false;
          }
        }
      } catch (error) { this.issue(error); success = false; if (strict) return false; }
      finally {
        if (Number.isSafeInteger(block)) for (const note of this.feedback.slice(firstNote)) {
          note.block = block; note.operation = operation;
          note.message = `第 ${block} 块第 ${operation} 项：${note.message}`;
        }
      }
    }
    return success;
  }
  /**
   * Applies every $createEntity of one object before checking references, so they may point at each other.
   * A statement that fails, or that the final check blames (by error path), is dropped and the rest retried.
   * Returns undefined when a failure cannot be pinned on one statement; the caller then runs them one by one.
   */
  private async createTogether(list: Statement[], strict: boolean): Promise<{ ok: boolean } | undefined> {
    const base = this.count;
    if (base + list.length > MAX_STATEMENTS) return undefined;
    const errors = new Map<Statement, unknown>();
    for (;;) {
      const live = list.filter(s => !errors.has(s));
      if (!live.length) break;
      const next = clone(this.state), notes: Feedback[] = [], aliases = { ...this.aliases }, owned: [string, Statement][] = [];
      let failed = false;
      this.partial = true;
      try {
        for (const s of live) {
          try { owned.push([pointer((await this.statement(s, next, strict, notes, aliases))!), s]); }
          catch (error) { errors.set(s, error); failed = true; break; }
        }
      } finally { this.partial = false; }
      if (failed) continue;
      try {
        const beforeGraph = this.graph(this.state), afterGraph = this.graph(next);
        for (const [entityId, old] of beforeGraph.entities) {
          const current = afterGraph.entities.get(entityId);
          if (current && current.type !== old.type) fail('ENTITY_TYPE', '结构搬移不能改变已有实体类型');
        }
        this.destroyZero(next, this.state, afterGraph, beforeGraph);
        moveUniqueHolds(this.def, next, this.state, notes);
        assertListCaps(this.def, this.state, next);
        await validateStored(this.def, next, this.context, strict); this.index = { state: next, graph: this.graph(next) };
      } catch (error) {
        const where = error instanceof SolveError ? error.path : undefined;
        const culprit = where ? [...owned].sort((a, b) => b[0].length - a[0].length).find(([p]) => where === p || where.startsWith(p + '/'))?.[1] : undefined;
        if (!culprit) return undefined;
        errors.set(culprit, error); continue;
      }
      this.state = next; this.aliases = aliases; this.feedback.push(...notes); this.applied += live.length;
      break;
    }
    list.forEach((s, i) => { if (errors.has(s)) { this.count = base + i + 1; this.issue(errors.get(s)); } });
    this.count = base + list.length;
    return { ok: !errors.size };
  }
  private writable(state: LogicalState, parts: string[]): void {
    if (this.context.source === 'model' && isRoundPath(this.def, parts)) fail('SYSTEM_FIELD', '轮次由引擎维护，模型不能修改', pointer(parts));
    if (dormant(this.def, state, parts)) fail('MODULE_DORMANT', '目标模块已休眠', pointer(parts));
    if (!parts.length) fail('ROOT_WRITE', '禁止修改根节点');
  }
  private destroyZero(next: LogicalState, previous: LogicalState, graph: EntityGraph, before: EntityGraph): void {
    const doomed = new Set<string>();
    for (const [pattern, rule] of Object.entries(this.def.numeric ?? {})) {
      if (!rule.destroyOnZero) continue;
      for (const found of expand(next.data, pattern)) {
        if (found.value !== 0) continue;
        const owner = [...graph.entities.values()].filter(e => pointer(found.parts).startsWith(e.pointer + '/')).sort((a, b) => b.pointer.length - a.pointer.length)[0];
        if (!owner) fail('DESTROY_TARGET', 'destroyOnZero 字段不属于实体');
        const oldOwner = before.entities.get(owner.id);
        const oldPath = oldOwner ? [...before.resolve('@' + owner.id), ...found.parts.slice(graph.resolve('@' + owner.id).length)] : found.parts;
        if (at(previous.data, oldPath, false) !== 0) doomed.add(owner.id);
      }
    }
    const roots = [...doomed].filter(entityId => ![...doomed].some(other => other !== entityId && graph.entities.get(entityId)!.pointer.startsWith(graph.entities.get(other)!.pointer + '/')));
    graph.deleteMany(roots);
  }
  private value(value: unknown, state: LogicalState, graph: EntityGraph): any {
    if (value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, '$valueOf')) {
      const v = value as Record<string, unknown>;
      if (Object.keys(v).some(k => !['$valueOf', '$mul'].includes(k))) fail('INVALID_VALUE_OF', '$valueOf 参数不合法');
      const parts = graph.resolve(String(v.$valueOf), this.aliases);
      if (dormant(this.def, state, parts)) fail('MODULE_DORMANT', '不能读取休眠字段');
      for (const [name, module] of Object.entries(this.def.modules ?? {})) {
        if (isModuleEnabled(this.def, state, name)) continue;
        for (const pattern of module.paths) if (expand(state.data, pattern).some(found => covered(pointer(parts), found.parts))) fail('MODULE_DORMANT', '父对象中含有休眠字段，不能整体读取');
      }
      const result = clone(at(state.data, parts));
      return v.$mul === undefined ? result : number(result) * number(v.$mul);
    }
    return clone(value);
  }
  private async patchSet(state: LogicalState, parts: string[], value: unknown, strict: boolean, notes: Feedback[]): Promise<void> {
    this.writable(state, parts);
    const current = at(state.data, parts, false);
    if (value && current && typeof value === 'object' && typeof current === 'object' && !Array.isArray(value) && !Array.isArray(current)) {
      for (const [key, v] of Object.entries(value)) await this.patchSet(state, [...parts, key], v, strict, notes);
    } else {
      let parsed = await parseInput(this.def, state, parts, stampValue(this.def, state, parts, value), strict, notes);
      if (parsed === undefined) fail('UNDEFINED_STATE', '不能写入 undefined');
      if (typeof parsed === 'number' && typeof current === 'number') parsed = limitDelta(this.def, state, parts, current, parsed, strict, notes);
      write(state.data, parts, parsed);
    }
  }
  /** Runs one statement; a $createEntity returns where the new entity lives. */
  private async statement(s: Statement, state: LogicalState, strict: boolean, notes: Feedback[], aliases: Record<string, string>, graph = this.graph(state)): Promise<string[] | void> {
    if (s.op === '$createEntity') {
      let parent: string[], requested: string;
      if (s.path.startsWith('/')) {
        const resolved = graph.resolve(s.path, aliases);
        if (!resolved.length) fail('INVALID_PATH', '创建目标路径不能为空', s.path);
        requested = resolved.pop()!;
        parent = resolved;
      } else {
        const marker = s.path.lastIndexOf('.@');
        const raw = s.path.split('.');
        requested = marker >= 0 ? s.path.slice(marker + 2) : raw.pop()!;
        parent = graph.resolve(marker >= 0 ? s.path.slice(0, marker) : raw.join('.'), aliases);
      }
      this.writable(state, [...parent, requested]);
      const spec = graph.container(parent);
      if (!spec) fail('NOT_ENTITY_CONTAINER', '创建目标必须是实体容器');
      let entityId = requested.replace(/\./g, '_'); safeKey(entityId);
      if (!entityId || entityId.includes('@')) fail('INVALID_ENTITY_ID', '非法实体 ID');
      if (entityId !== requested && graph.entities.has(entityId)) fail('KEY_COLLISION', '实体ID净化后与已有ID冲突');
      const prefabs = this.def.prefabs ?? {};
      const prefab = Object.hasOwn(prefabs, entityId) ? prefabs[entityId] : undefined;
      if (prefab && state.engineState.prefabLifecycle[entityId] !== 'dormant') fail('PREFAB_LIFECYCLE', '预制对象不能重复唤醒或复活');
      const baseId = entityId;
      if (graph.entities.has(entityId)) {
        for (let n = 2; ; n++) {
          const candidate = `${baseId}_${n}`;
          if (!graph.entities.has(candidate) && !Object.hasOwn(prefabs, candidate)) { entityId = candidate; break; }
        }
      }
      if (entityId !== requested) notes.push({ level: 'L1', code: 'ID_RENAMED', message: `${requested} → ${entityId}` });
      aliases[requested] = entityId;
      const input = Object.fromEntries(entries(s.value));
      const from = input.$from;
      delete input.$from;
      // A template, or a prefab used as a base: either way the result is a new, independent entity.
      const fromId = from === undefined ? undefined : String(from).replace(/^@/u, '');
      const templates = this.def.templates ?? {};
      const template = fromId === undefined ? undefined : Object.hasOwn(templates, fromId) ? templates[fromId] : Object.hasOwn(prefabs, fromId) ? prefabs[fromId] : undefined;
      if (from !== undefined && !template) fail('TEMPLATE_NOT_FOUND', '模板不存在');
      if ((template && template.type !== spec.type) || (prefab && prefab.type !== spec.type)) fail('ENTITY_TYPE', '模板或预制类型与目标不匹配');
      const value = merge(template?.data ?? prefab?.data ?? {}, input);
      const parts = [...parent, entityId];
      if (at(state.data, parts, false) !== undefined) fail('TARGET_OCCUPIED', '目标 Key 已存在');
      const parsed = await parseInput(this.def, state, parts, stampValue(this.def, state, parts, value), strict, notes);
      write(state.data, parts, parsed);
      if (prefab) state.engineState.prefabLifecycle[entityId] = 'active';
      return parts;
    }
    if (s.op === '$move' && s.path.startsWith('@') && !graph.entities.has(s.path.slice(1)) && Object.hasOwn(this.def.prefabs ?? {}, s.path.slice(1))) {
      if (typeof s.value !== 'string') fail('INVALID_TARGET', '目标路径必须为字符串');
      await this.statement({ op: '$createEntity', path: `${s.value}.${s.path}`, value: {} }, state, strict, notes, aliases);
      return;
    }
    const parts = graph.resolve(s.path, aliases);
    this.writable(state, parts);
    if (s.op === '$deleteEntity') {
      const entity = graph.entityAt(parts);
      if (!entity) fail('NOT_ENTITY', '删除目标不是注册实体');
      graph.delete(entity.id); return;
    }
    if (s.op === '$move' || s.op === '$swap') {
      if (typeof s.value !== 'string') fail('INVALID_TARGET', '目标路径必须为字符串');
      const target = graph.resolve(s.value, aliases);
      this.writable(state, target);
      const a = pointer(parts), b = pointer(target);
      if (a === b || a.startsWith(b + '/') || b.startsWith(a + '/')) fail('CYCLIC_MOVE', '不允许相同路径或父子包含');
      const source = clone(at(state.data, parts));
      if (s.op === '$swap') {
        const other = clone(at(state.data, target));
        const left = graph.entityAt(parts), right = graph.entityAt(target);
        if (Boolean(left) !== Boolean(right) || (left && right && left.type !== right.type)) fail('ENTITY_TYPE', '交换实体必须具有相同类型');
        if (left && right) {
          const aParent = parts.slice(0, -1), bParent = target.slice(0, -1);
          if (!graph.container(aParent) || !graph.container(bParent)) fail('SINGLETON_SWAP', '固定单例身份不能直接搬移交换');
          if (pointer(aParent) === pointer(bParent)) return; // ID-keyed records have no positional slots.
          write(state.data, parts, null, true); write(state.data, target, null, true);
          write(state.data, [...aParent, right.id], other); write(state.data, [...bParent, left.id], source);
          return;
        }
        // Values are already canonical output; enforce delta limits on direct numeric swaps.
        const nextLeft = typeof other === 'number' && typeof source === 'number' ? limitDelta(this.def, state, parts, source, other, true, notes) : other;
        const nextRight = typeof source === 'number' && typeof other === 'number' ? limitDelta(this.def, state, target, other, source, true, notes) : source;
        write(state.data, parts, nextLeft); write(state.data, target, nextRight);
      } else {
        const entity = graph.entityAt(parts);
        if (entity && !graph.container(parts.slice(0, -1))) fail('SINGLETON_MOVE', '固定单例身份不能直接搬移');
        const destination = entity ? [...target, entity.id] : target;
        if (entity && graph.container(target)?.type !== entity.type) fail('ENTITY_TYPE', '目标容器不接受此实体类型');
        const existingDest = at(state.data, destination, false);
        if (existingDest !== undefined) fail('TARGET_OCCUPIED', '移动不覆盖已有位置');
        at(state.data, destination.slice(0, -1));
        const moved = !entity && typeof source === 'number' ? limitDelta(this.def, state, destination, 0, source, true, notes) : source;
        write(state.data, parts, null, true); write(state.data, destination, moved);
      }
      return;
    }
    if (s.op === '$unset') {
      at(state.data, parts);
      const self = graph.entityAt(parts);
      if (self) { graph.delete(self.id); return; }
      const nested = [...graph.entities.values()].filter(e => e.pointer.startsWith(pointer(parts) + '/'));
      const roots = nested.filter(e => !nested.some(parent => e !== parent && e.pointer.startsWith(parent.pointer + '/')));
      graph.deleteMany(roots.map(root => root.id));
      write(state.data, parts, null, true); return;
    }
    const old = at(state.data, parts, s.op !== '$set');
    if (s.op === '$set') {
      const value = this.value(s.value, state, graph);
      if (!strict && old === undefined && parts.length > 1 && at(state.data, parts.slice(0, -1), false) === undefined) {
        // Build a missing ordinary record through its own schema so sibling defaults and required
        // fields still apply. Never invent an entity, an array element or a branch of a union.
        if (parts.length > 128) fail('DEPTH_LIMIT', '变量路径超过嵌套上限');
        const first = parts.findIndex((_, i) => at(state.data, parts.slice(0, i + 1), false) === undefined);
        const base = parts.slice(0, first + 1);
        for (let i = first; i < parts.length - 1; i++) {
          const path = parts.slice(0, i + 1);
          const kind = unwrap(schemaAt(this.def.schema, path))?._zod?.def?.type;
          if ((kind !== 'object' && kind !== 'record') || graph.container(path) || graph.container(path.slice(0, -1))
            || this.def.entities?.some(spec => spec.singletonId && matches(spec.path, path))) {
            fail('PATH_NOT_FOUND', '无法自动补建目标父路径', pointer(path));
          }
        }
        const nested = parts.slice(first + 1).reduceRight<unknown>((child, key) => ({ [key]: child }), value);
        await this.patchSet(state, base, nested, strict, notes);
        notes.push({ level: 'L1', code: 'PARENT_CREATED', message: '已按字段定义补建缺失的父对象', path: pointer(base) });
        return;
      }
      await this.patchSet(state, parts, value, strict, notes);
      return;
    }
    if (s.op === '$inc') {
      const raw = this.value(s.value, state, graph);
      const amount = number(strict ? raw : numericInput(this.def, parts, raw, notes));
      const limited = limitDelta(this.def, state, parts, number(old), number(old) + amount, strict, notes);
      const next = clamp(this.def, parts, limited, strict, notes);
      write(state.data, parts, next);
      return;
    }
    if (s.op === '$transfer') {
      const source = number(old), destinations = entries(s.value), changes: [string[], number, number][] = [];
      let total = 0;
      const seen = new Set<string>();
      for (const [path, raw] of destinations) {
        const destination = graph.resolve(path, aliases); this.writable(state, destination);
        const key = pointer(destination);
        if (key === pointer(parts) || seen.has(key)) fail('TRANSFER_TARGET', '转移目标不能重复或等于来源');
        seen.add(key);
        const amount = number(this.value(raw, state, graph));
        if (amount < 0) fail('TRANSFER_AMOUNT', '转移数量必须非负');
        total += amount;
        // A missing destination starts at 0 (paying someone who holds none of that coin yet); the schema still checks the path.
        const current = at(state.data, destination, false);
        const curNum = current === undefined ? 0 : number(current);
        changes.push([destination, curNum, curNum + amount]);
      }
      if (!Number.isFinite(total)) fail('INVALID_NUMBER', '转移总额溢出');
      changes.unshift([parts, source, source - total]);
      for (const [p, curVal, nextRaw] of changes) {
        const clean = Math.abs(nextRaw) < 1e-12 && numericRule(this.def, p)?.min === 0 ? 0 : nextRaw;
        const limited = limitDelta(this.def, state, p, curVal, clean, true, notes);
        const amount = clamp(this.def, p, limited, true, notes);
        const k = p.findIndex((_, i) => at(state.data, p.slice(0, i + 1), false) === undefined);
        if (k < 0 || k === p.length - 1) { write(state.data, p, amount); continue; }
        // The destination's container is missing: build it through the schema so its other fields get their defaults.
        const base = p.slice(0, k + 1), nested = p.slice(k + 1).reduceRight<unknown>((v, key) => ({ [key]: v }), amount);
        write(state.data, base, await parseInput(this.def, state, base, nested, strict, notes));
      }
      return;
    }
    if (!Array.isArray(old)) fail('NOT_ARRAY', '目标必须为数组');
    const value = this.value(s.value, state, graph);
    const isRef = this.def.refs?.some(r => r.kind === 'array' && matches(r.path, parts));
    if (s.op === '$push') {
      if (!isRef || !old.some(v => String(v).replace(/^@/u, '') === String(value).replace(/^@/u, ''))) {
        const schema = unwrap(schemaAt(this.def.schema, parts))?._zod?.def?.element;
        if (!schema) fail('NOT_ARRAY', '目标 Schema 不是数组');
        const index = [...parts, String(old.length)];
        const parsed = await parseInput(this.def, state, index, stampValue(this.def, state, index, value), strict, notes); assertJson(parsed); old.push(parsed);
      }
    } else if (s.op === '$pull') {
      const next = isRef && typeof value === 'string'
        ? old.filter(v => !(typeof v === 'string' && v.replace(/^@/u, '') === value.replace(/^@/u, '')))
        : old.filter(v => canonical(v) !== canonical(value));
      write(state.data, parts, next);
    }
  }
}
