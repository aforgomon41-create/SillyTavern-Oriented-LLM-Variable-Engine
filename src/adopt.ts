/**
 * 换用新版定义继续旧聊天。
 *
 * 聊天锁定在开局时那一版定义的指纹上。作者发了新版（或者指纹算法变了）而旧版不再注册时，
 * 只有在新版下把整段历史（所有分支、所有楼层）逐个提交重新执行，结果与存档完全一致，
 * 才允许把聊天改记到新版名下：状态摘要、反馈、改名记录都必须一样。
 * 有一处不同就拒绝，并说明是哪一楼、哪里不同；不会用新规则去改动已有的历史。
 */
import { assertJson, canonical, clone, fail, hash, id } from './json.js';
import { applyAction, buildCommit, headKey, restore, SEMANTICS } from './history.js';
import { EntityGraph } from './entities.js';
import { schemaAt, unwrap, validateStored } from './schema.js';
import type { Archive, Binding, Commit, LogicalState } from './types.js';
import type { SolveCore } from './engine.js';

export interface AdoptionResult { commits: number }
export interface AdoptionMismatch { stage: 'genesis' | 'commit'; commitId?: string; genesisId?: string }

/** Re-executes every commit with `core`; throws DEFINITION_MISMATCH naming the first difference. */
export async function verifyAdoption(
  core: SolveCore,
  archive: Archive,
  floorOf: (commit: Commit) => string = c => c.id,
  onMismatch?: (info: AdoptionMismatch) => void,
): Promise<AdoptionResult> {
  if (archive.authoring) fail('DEFINITION_MISMATCH', '这个聊天的结构来自世界书声明快照，不能换用其他版本');
  const children = new Map<string | null, Commit[]>();
  for (const commit of Object.values(archive.commits)) {
    const list = children.get(commit.parentId) ?? []; list.push(commit); children.set(commit.parentId, list);
  }
  const checkedGeneses = new Set<string>();
  let checked = 0;
  const walk = async (parentId: string | null, base: LogicalState | undefined): Promise<void> => {
    for (const commit of children.get(parentId) ?? []) {
      const where = floorOf(commit);
      if (commit.semantics !== SEMANTICS) fail('DEFINITION_MISMATCH', `${where} 用的是另一版引擎语义，不能换用当前结构`);
      let state = base ?? archive.geneses[commit.genesisId]?.state;
      if (!state) fail('GENESIS_CORRUPT', '归档缺少开局');
      if (!base && !checkedGeneses.has(commit.genesisId)) {
        checkedGeneses.add(commit.genesisId);
        try { await validateStored(core.definition, state, {}); new EntityGraph(core.definition, state); }
        catch (error) {
          onMismatch?.({ stage: 'genesis', genesisId: commit.genesisId });
          fail('DEFINITION_MISMATCH', `开局状态不符合当前结构：${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const feedback: unknown[] = [], aliases: Record<string, string> = {};
      try {
        for (const action of commit.actions) {
          const result = await applyAction(core, structuredClone(action), state);
          state = result.state; feedback.push(...result.feedback); Object.assign(aliases, result.aliases);
        }
      } catch (error) {
        onMismatch?.({ stage: 'commit', commitId: commit.id, genesisId: commit.genesisId });
        fail('DEFINITION_MISMATCH', `${where} 在当前结构下执行出错：${error instanceof Error ? error.message : String(error)}`);
      }
      if (await hash(state) !== commit.stateHash) {
        onMismatch?.({ stage: 'commit', commitId: commit.id, genesisId: commit.genesisId });
        fail('DEFINITION_MISMATCH', `${where} 在当前结构下算出的变量和存档不同`);
      }
      if (canonical(feedback as never) !== canonical(commit.feedback as never)) {
        onMismatch?.({ stage: 'commit', commitId: commit.id, genesisId: commit.genesisId });
        fail('DEFINITION_MISMATCH', `${where} 在当前结构下的执行反馈和存档不同`);
      }
      if (canonical(aliases) !== canonical(commit.aliases)) {
        onMismatch?.({ stage: 'commit', commitId: commit.id, genesisId: commit.genesisId });
        fail('DEFINITION_MISMATCH', `${where} 在当前结构下的实体改名和存档不同`);
      }
      checked++;
      await walk(commit.id, state);
    }
  };
  await walk(null, undefined);
  if (!checked) fail('BROKEN_HISTORY', '归档里没有提交');
  return { commits: checked };
}

/** The same history recorded under `fingerprint`. Commit contents are unchanged. */
export function adoptArchive(archive: Archive, fingerprint: string): Archive {
  const next = structuredClone(archive);
  next.definitionHash = fingerprint;
  for (const genesis of Object.values(next.geneses)) genesis.definitionHash = fingerprint;
  return next;
}
/** Restores the head to make sure the adopted archive is internally consistent before saving it. */
export async function checkAdopted(archive: Archive, head: string): Promise<void> { await restore(archive, head); }

function hasDefault(schema: any, depth = 0): boolean {
  if (!schema || depth > 32) return false;
  const d = schema._zod?.def ?? schema._def;
  if (!d) return false;
  if (d.type === 'default' || d.type === 'prefault') return true;
  if (d.type === 'optional' || d.type === 'nullable' || d.type === 'readonly') return hasDefault(d.innerType, depth + 1);
  if (d.type === 'pipe') return hasDefault(d.in, depth + 1);
  if (d.type === 'lazy') return hasDefault(d.getter(), depth + 1);
  return false;
}

function defaultFromSchema(fieldSchema: any): { ok: true; value: unknown } | { ok: false } {
  if (!hasDefault(fieldSchema)) return { ok: false };
  try {
    const parsed = fieldSchema.safeParse(undefined);
    if (!parsed.success || parsed.data === undefined) return { ok: false };
    assertJson(parsed.data);
    return { ok: true, value: clone(parsed.data) };
  } catch {
    return { ok: false };
  }
}

export function mergeDataWithDefaults(def: SolveCore['definition'], parts: string[], oldVal: unknown, defaultVal: unknown): unknown {
  if (oldVal === undefined) return clone(defaultVal);
  const schema = unwrap(schemaAt(def.schema, parts));
  const d = schema?._zod?.def;
  if (d?.type === 'object' && oldVal && typeof oldVal === 'object' && !Array.isArray(oldVal)) {
    const out: Record<string, unknown> = {};
    const shape = schema.shape ?? {};
    const defObj = defaultVal && typeof defaultVal === 'object' && !Array.isArray(defaultVal) ? defaultVal as Record<string, unknown> : {};
    for (const key of Object.keys(shape)) {
      if (Object.hasOwn(oldVal, key) && (oldVal as Record<string, unknown>)[key] !== undefined) {
        out[key] = mergeDataWithDefaults(def, [...parts, key], (oldVal as Record<string, unknown>)[key], defObj[key]);
      } else if (Object.hasOwn(defObj, key) && defObj[key] !== undefined) {
        out[key] = clone(defObj[key]);
      } else {
        const fallback = defaultFromSchema(shape[key]);
        if (fallback.ok) {
          out[key] = fallback.value && typeof fallback.value === 'object'
            ? mergeDataWithDefaults(def, [...parts, key], fallback.value, undefined)
            : fallback.value;
        }
      }
    }
    if (d.catchall) {
      for (const [key, v] of Object.entries(oldVal)) {
        if (!Object.hasOwn(shape, key)) out[key] = mergeDataWithDefaults(def, [...parts, key], v, undefined);
      }
    }
    return out;
  }
  if (d?.type === 'record' && oldVal && typeof oldVal === 'object' && !Array.isArray(oldVal)) {
    const out: Record<string, unknown> = {};
    const defRec = defaultVal && typeof defaultVal === 'object' && !Array.isArray(defaultVal) ? defaultVal as Record<string, unknown> : undefined;
    for (const [key, v] of Object.entries(oldVal)) {
      out[key] = mergeDataWithDefaults(def, [...parts, key], v, defRec && Object.hasOwn(defRec, key) ? defRec[key] : undefined);
    }
    return out;
  }
  if ((d?.type === 'array' || d?.type === 'tuple') && Array.isArray(oldVal)) {
    return oldVal.map((item, i) => mergeDataWithDefaults(
      def,
      [...parts, String(i)],
      item,
      d.type === 'tuple' && Array.isArray(defaultVal) ? defaultVal[i] : undefined,
    ));
  }
  return clone(oldVal);
}

/**
 * Smooth upgrade: preserves existing state values, fills defaults for newly added fields,
 * drops obsolete undeclared keys, and creates a compatible baseline commit under the new definition.
 */
export async function compatibleAdoption(core: SolveCore, oldArchive: Archive, headId: string, binding: Binding, text: string): Promise<{ archive: Archive; commit: Commit }> {
  if (oldArchive.authoring) fail('DEFINITION_MISMATCH', '这个聊天的结构来自世界书声明快照，不能换用其他版本');
  const oldState = await restore(oldArchive, headId);
  const fresh = await core.initialize();
  const nextState: LogicalState = {
    data: mergeDataWithDefaults(core.definition, [], oldState.data, fresh.data) as Record<string, any>,
    engineState: {
      activeModules: { ...fresh.engineState.activeModules },
      prefabLifecycle: { ...fresh.engineState.prefabLifecycle },
      ...(oldState.engineState.settings ? { settings: clone(oldState.engineState.settings) } : {}),
    },
  };
  for (const [k, v] of Object.entries(oldState.engineState.activeModules ?? {})) {
    if (Object.hasOwn(core.definition.modules ?? {}, k)) nextState.engineState.activeModules[k] = v;
  }
  for (const [k, v] of Object.entries(oldState.engineState.prefabLifecycle ?? {})) {
    if (Object.hasOwn(core.definition.prefabs ?? {}, k)) nextState.engineState.prefabLifecycle[k] = v;
  }
  try {
    await validateStored(core.definition, nextState, {});
    const graph = new EntityGraph(core.definition, nextState);
    for (const prefab of Object.keys(core.definition.prefabs ?? {})) {
      if (graph.entities.has(prefab)) nextState.engineState.prefabLifecycle[prefab] = 'active';
    }
  } catch (error) {
    fail('DEFINITION_MISMATCH', `现有数据无法平滑迁移到当前结构：${error instanceof Error ? error.message : String(error)}`);
  }
  const genesisId = id('genesis');
  const cleanBinding = { chatId: binding.chatId, messageId: binding.messageId, swipeId: binding.swipeId };
  const archive: Archive = {
    version: '0.5',
    sessionId: oldArchive.sessionId,
    definitionHash: core.definition.fingerprint,
    geneses: { [genesisId]: { id: genesisId, definitionHash: core.definition.fingerprint, stateHash: await hash(nextState), state: clone(nextState) } },
    commits: {},
    heads: {},
  };
  const commit = await buildCommit(archive, null, genesisId, nextState, nextState, cleanBinding, [], [], {}, text);
  archive.commits[commit.id] = commit;
  archive.heads[headKey(cleanBinding)] = commit.id;
  return { archive, commit };
}
