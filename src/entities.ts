import { at, covered, expand, fail, pointer, safeKey, segments, write } from './json.js';
import type { CompiledDefinition, Data, EntityEntry, EntitySpec, LogicalState, RefEntry } from './types.js';

function addEntity(entities: Map<string, EntityEntry>, byPointer: Map<string, EntityEntry>, id: string, parts: string[], value: unknown, spec: EntitySpec): void {
  safeKey(id);
  if (!id || /[.@]/u.test(id)) fail('INVALID_ENTITY_ID', '实体 ID 不含点号或 @', pointer(parts));
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('ENTITY_TYPE', '实体必须是对象', pointer(parts));
  if (entities.has(id)) fail('DUPLICATE_ENTITY_ID', `实体 ID 重复：${id}`, pointer(parts));
  const entry = { id, pointer: pointer(parts), type: spec.type };
  entities.set(id, entry); byPointer.set(entry.pointer, entry);
}

/** Entity declarations only. References are intentionally not validated by read paths. */
function collectEntities(definition: CompiledDefinition, state: LogicalState): { entities: Map<string, EntityEntry>; byPointer: Map<string, EntityEntry> } {
  const entities = new Map<string, EntityEntry>(), byPointer = new Map<string, EntityEntry>();
  for (const spec of definition.entities ?? []) {
    const locations = expand(state.data, spec.path);
    if (spec.singletonId && !spec.nullable && !locations.length) fail('REQUIRED_ENTITY', `缺少必需单例：${spec.singletonId}`);
    for (const found of locations) {
      if (spec.singletonId) {
        if (found.value === null && spec.nullable) continue;
        addEntity(entities, byPointer, spec.singletonId, found.parts, found.value, spec);
      } else {
        if (!found.value || typeof found.value !== 'object' || Array.isArray(found.value)) fail('ENTITY_CONTAINER', '实体集合必须是 Record', pointer(found.parts));
        for (const [key, value] of Object.entries(found.value)) addEntity(entities, byPointer, key, [...found.parts, key], value, spec);
      }
    }
  }
  return { entities, byPointer };
}

function resolveEntityPath(entities: Map<string, EntityEntry>, path: string, aliases: Record<string, string> = {}): string[] {
  if (typeof path !== 'string' || !path) fail('INVALID_PATH', '路径必须是非空字符串');
  if (path.startsWith('/')) return segments(path);
  const parts = path.split('.');
  if (parts.some(p => !p)) fail('INVALID_PATH', '路径不能有空片段', path);
  if (parts[0]!.startsWith('@')) {
    const id = parts[0]!.slice(1);
    if (Object.hasOwn(aliases, id) && aliases[id] !== id) fail('AMBIGUOUS_ALIAS', `ID ${id} 已重命名为 ${aliases[id]}；请使用实际 ID`, path);
    const entity = entities.get(id);
    if (!entity) fail('ENTITY_NOT_FOUND', `实体不存在：${id}`, path);
    return [...segments(entity.pointer), ...parts.slice(1).map(k => { safeKey(k); return k; })];
  }
  if (parts[0] === '$self') fail('SELF_UNBOUND', '$self 只能由绑定上下文的调用方展开');
  return parts.map(k => { safeKey(k); return k; });
}

export class EntityGraph {
  private byPointer: Map<string, EntityEntry>;
  readonly entities: Map<string, EntityEntry>;
  readonly refs: RefEntry[] = [];
  /** `partial`: references to missing entities are skipped instead of rejected (mid-way through creating several at once). */
  constructor(public readonly definition: CompiledDefinition, public readonly state: LogicalState, private readonly partial = false) {
    const collected = collectEntities(definition, state);
    this.entities = collected.entities; this.byPointer = collected.byPointer;
    for (const entity of this.entities.values()) {
      let ancestor = entity.pointer.slice(0, entity.pointer.lastIndexOf('/'));
      while (ancestor) {
        const owner = this.byPointer.get(ancestor);
        if (owner) { entity.owner = owner.id; break; }
        ancestor = ancestor.slice(0, ancestor.lastIndexOf('/'));
      }
    }
    for (const spec of definition.refs ?? []) for (const found of expand(state.data, spec.path)) {
      const refPath = pointer(found.parts);
      if (spec.kind === 'single') {
        if (found.value !== null) this.addRef(found.value, found.parts, spec);
      } else if (spec.kind === 'array') {
        if (!Array.isArray(found.value)) fail('REF_TYPE', '数组引用字段必须为数组', refPath);
        const ids = new Set<string>();
        found.value.forEach((value, i) => {
          const itemPath = [...found.parts, String(i)];
          const target = this.refId(value, pointer(itemPath));
          if (ids.has(target)) fail('DUPLICATE_REFERENCE', '引用数组有重复目标', pointer(itemPath));
          ids.add(target); this.addRef(value, itemPath, spec);
        });
      } else {
        if (!found.value || Array.isArray(found.value) || typeof found.value !== 'object') fail('REF_TYPE', '字典引用必须为对象', refPath);
        for (const key of Object.keys(found.value)) this.addRef(key, [...found.parts, key], spec);
      }
    }
  }
  private refId(value: unknown, path?: string): string {
    if (typeof value !== 'string' || !value) fail('REF_TYPE', '引用必须是实体 ID 字符串', path);
    return value.startsWith('@') ? value.slice(1) : value;
  }
  private addRef(value: unknown, parts: string[], spec: RefEntry['spec']): void {
    const target = this.refId(value, pointer(parts));
    if (!this.entities.has(target)) { if (this.partial) return; fail('DANGLING_REFERENCE', `引用目标不存在：${target}`, pointer(parts)); }
    this.refs.push({ pointer: pointer(parts), target, spec });
  }
  container(parts: string[]): EntitySpec | undefined {
    return this.definition.entities?.find(s => !s.singletonId && covered(s.path, parts) && s.path.split('.').length === parts.length);
  }
  entityAt(parts: string[]): EntityEntry | undefined { return this.byPointer.get(pointer(parts)); }
  resolve(path: string, aliases: Record<string, string> = {}): string[] { return resolveEntityPath(this.entities, path, aliases); }
  delete(id: string): void {
    this.deleteMany([id]);
  }
  deleteMany(requestedIds: string[]): void {
    const roots = requestedIds.map(id => {
      const entity = this.entities.get(id);
      if (!entity) fail('ENTITY_NOT_FOUND', `实体不存在：${id}`);
      const spec = this.definition.entities?.find(s => s.singletonId === id);
      if (spec && !spec.nullable) fail('REQUIRED_ENTITY', '不可删除必需单例');
      return entity;
    });
    const inside = (path: string): boolean => roots.some(e => path === e.pointer || path.startsWith(e.pointer + '/'));
    const victims = [...this.entities.values()].filter(e => inside(e.pointer));
    const ids = new Set(victims.map(e => e.id));
    const external = this.refs.filter(r => ids.has(r.target) && !inside(r.pointer));
    if (external.some(r => r.spec.onDelete === 'restrict')) fail('DELETE_RESTRICTED', '外部引用禁止删除');
    // Descending numeric indices prevent array-remove shifts.
    external.sort((a, b) => {
      const x = segments(a.pointer), y = segments(b.pointer);
      if (pointer(x.slice(0, -1)) === pointer(y.slice(0, -1)) && /^\d+$/u.test(x.at(-1)!) && /^\d+$/u.test(y.at(-1)!)) return Number(y.at(-1)) - Number(x.at(-1));
      return b.pointer.length - a.pointer.length || b.pointer.localeCompare(a.pointer);
    });
    for (const ref of external) write(this.state.data, segments(ref.pointer), null, ref.spec.onDelete !== 'null');
    for (const root of roots) {
      const nullable = this.definition.entities?.find(s => s.singletonId === root.id)?.nullable;
      write(this.state.data, segments(root.pointer), null, !nullable);
    }
    for (const victim of victims) if (Object.hasOwn(this.state.engineState.prefabLifecycle, victim.id)) this.state.engineState.prefabLifecycle[victim.id] = 'destroyed';
  }
}

/**
 * Lightweight, read-only entity lookup. It validates the same entity declarations and
 * returns the same @entity errors as EntityGraph, but does not build references or owners.
 * Ordinary reads never construct it; @entity reads construct it at most once per state.
 */
export class EntityLocator {
  private readonly entities: Map<string, EntityEntry>;
  constructor(public readonly definition: CompiledDefinition, public readonly state: LogicalState) {
    this.entities = collectEntities(definition, state).entities;
  }
  get(id: string): EntityEntry | undefined { return this.entities.get(id); }
  resolve(path: string, aliases: Record<string, string> = {}): string[] { return resolveEntityPath(this.entities, path, aliases); }
}

/** Locate one entity in a state without building the complete graph. Used by on-demand history indexes. */
export function locateEntity(definition: CompiledDefinition, data: Data, requestedId: string): string[] | undefined {
  const id = requestedId.startsWith('@') ? requestedId.slice(1) : requestedId;
  safeKey(id);
  if (!id || /[.@]/u.test(id)) fail('INVALID_ENTITY_ID', '实体 ID 不含点号或 @');
  let found: string[] | undefined;
  for (const spec of definition.entities ?? []) {
    const locations = expand(data, spec.path);
    if (spec.singletonId) {
      if (spec.singletonId !== id) {
        // Required singletons are still checked by EntityGraph, not by read-only lookups.
        continue;
      }
      for (const location of locations) {
        if (location.value === null && spec.nullable) continue;
        if (!location.value || typeof location.value !== 'object' || Array.isArray(location.value)) fail('ENTITY_TYPE', '实体必须是对象', pointer(location.parts));
        if (found) fail('DUPLICATE_ENTITY_ID', `实体 ID 重复：${id}`, pointer(location.parts));
        found = location.parts;
      }
      continue;
    }
    for (const location of locations) {
      if (!location.value || typeof location.value !== 'object' || Array.isArray(location.value)) fail('ENTITY_CONTAINER', '实体集合必须是 Record', pointer(location.parts));
      if (!Object.hasOwn(location.value, id)) continue;
      const value = location.value[id];
      const parts = [...location.parts, id];
      if (!value || typeof value !== 'object' || Array.isArray(value)) fail('ENTITY_TYPE', '实体必须是对象', pointer(parts));
      if (found) fail('DUPLICATE_ENTITY_ID', `实体 ID 重复：${id}`, pointer(parts));
      found = parts;
    }
  }
  return found;
}
