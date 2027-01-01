import jsonpatch from 'fast-json-patch';
import { assertJson, canonical, clone, fail, hash, id } from './json.js';
import type { Action, Archive, Binding, Commit, ExecutionResult, Genesis, LogicalState } from './types.js';
import { SolveCore } from './engine.js';
import { nextRound } from './features.js';
import { verifyDefinitionSnapshot } from './definition-snapshot.js';
import { VerifiedHistory } from './verified-history.js';
import { captureRestorePath, materializePath } from './history-restore.js';

const { compare } = jsonpatch;
export const SEMANTICS = '0.5.0';
export const headKey = (binding: Pick<Binding, 'messageId' | 'swipeId'>): string => JSON.stringify([binding.messageId, binding.swipeId]);
/** Transient index for one synchronous packing pass; never a source of history authority. */
export function commitsByOwner(archive: Archive): Map<string, Commit[]> {
  const owners = new Map<string, Commit[]>();
  for (const commit of Object.values(archive.commits)) {
    const key = headKey(commit.binding), records = owners.get(key);
    if (records) records.push(commit); else owners.set(key, [commit]);
  }
  return owners;
}
// Heads are scoped by the Archive/session, not the host filename: copied branch files
// intentionally retain immutable ancestor message/swipe identities.
export async function archiveProof(archive: Archive, targetId: string): Promise<string> {
  const chain: Commit[] = [], seen = new Set<string>();
  let current: string | null = targetId;
  while (current) {
    if (seen.has(current)) fail('HISTORY_CYCLE', '历史父链循环');
    seen.add(current);
    const commit: Commit | undefined = archive.commits[current];
    if (!commit) fail('BROKEN_HISTORY', '归档缺少父提交');
    chain.push(commit); current = commit.parentId;
  }
  const genesis = archive.geneses[chain.at(-1)?.genesisId ?? ''];
  if (!genesis) fail('GENESIS_CORRUPT', '归档缺少开局');
  return hash({ version: archive.version, sessionId: archive.sessionId, definitionHash: archive.definitionHash, genesis, chain,
    ...(archive.authoring ? { authoring: archive.authoring } : {}) });
}
export async function createArchive(core: SolveCore, binding: Binding, initial?: unknown): Promise<{ archive: Archive; headId: string }> {
  const authoring = core.definition.authoringSnapshot ? await verifyDefinitionSnapshot(core.definition.authoringSnapshot, core.definition.fingerprint) : undefined;
  const state = await core.initialize(initial);
  const genesis: Genesis = { id: id('genesis'), definitionHash: core.definition.fingerprint, state, stateHash: await hash(state) };
  const archive: Archive = { version: '0.5', sessionId: id('session'), definitionHash: core.definition.fingerprint,
    geneses: { [genesis.id]: genesis }, commits: {}, heads: {}, ...(authoring ? { authoring } : {}) };
  const root = await buildCommit(archive, null, genesis.id, state, state, binding, [], [], {}, '');
  archive.commits[root.id] = root; archive.heads[headKey(binding)] = root.id;
  return { archive, headId: root.id };
}
export async function addGenesisVariant(archive: Archive, core: SolveCore, binding: Binding, initial: unknown): Promise<string> {
  if (archive.definitionHash !== core.definition.fingerprint) fail('DEFINITION_MISMATCH', '不能给旧会话替换作者定义');
  const variant = await createArchive(core, binding, initial);
  Object.assign(archive.geneses, variant.archive.geneses);
  Object.assign(archive.commits, variant.archive.commits);
  archive.heads[headKey(binding)] = variant.headId;
  return variant.headId;
}
export async function buildCommit(archive: Archive, parentId: string | null, genesisId: string, before: LogicalState, after: LogicalState,
  binding: Binding, actions: Action[], feedback: ExecutionResult['feedback'], aliases: Record<string, string>, text: string): Promise<Commit> {
  assertJson(after); assertJson(actions);
  const baseHash = await hash(before);
  if (parentId && archive.commits[parentId]?.stateHash !== baseHash) fail('PARENT_MISMATCH', '父提交与执行前状态不一致');
  if (!parentId && archive.geneses[genesisId]?.stateHash !== baseHash) fail('GENESIS_MISMATCH', '根提交与开局状态不一致');
  const { generationToken: _generationToken, ...storedBinding } = binding;
  return { id: id('commit'), parentId, genesisId, baseHash, stateHash: await hash(after), semantics: SEMANTICS,
    binding: clone(storedBinding), dataPatch: compare(before.data, after.data), enginePatch: compare(before.engineState, after.engineState),
    actions: clone(actions), opsDigest: await hash(actions), feedback: clone(feedback), aliases: clone(aliases), textDigest: await hash(text) };
}
export async function restore(archive: Archive, targetId: string): Promise<LogicalState> {
  // Public recovery always checks the complete chain. Shared certificates live
  // in VerifiedHistory and never turn this entry point into a cache lookup.
  return materializePath(captureRestorePath(archive, targetId));
}
export function serializeArchive(archive: Archive): string { assertJson(archive); return JSON.stringify(archive); }
export function parseArchive(text: string): Archive {
  const archive: unknown = JSON.parse(text); assertJson(archive);
  const a = archive as unknown as Archive;
  if (a.version !== '0.5' || !a.sessionId || !a.geneses || !a.commits || !a.heads) fail('ARCHIVE_INVALID', '归档结构无效');
  return a;
}
export async function applyAction(core: SolveCore, action: Action, state: LogicalState): Promise<ExecutionResult> {
  if (action.kind === 'module') return core.setModule(action.module, action.enabled, state, { source: action.source, authorInputs: action.authorInputs });
  if (action.kind === 'settings') return core.setSettings(action.settings, state, { source: action.source, authorInputs: action.authorInputs });
  return core.execute(action.operations, state, { source: action.source, authorInputs: action.authorInputs });
}
// Detached, in-memory only. A different session or a changed input invalidates the prefix.
const interrupted = new WeakMap<VerifiedHistory, { session: string; core: SolveCore; revisions: Commit[] }>();
export interface ReplayOptions {
  signal?: AbortSignal;
  onProgress?: (completed: number, total: number) => void;
  history?: VerifiedHistory;
  reuseUnchanged?: boolean;
}
/** A previously plain reply can acquire its first model block during an edit. */
type NewReply = { binding: Binding; action: Action; floor: number };
export async function replay(core: SolveCore, archive: Archive, oldIds: (string | NewReply)[], newParent: string,
  replacements: Record<string, Action[]> = {}, options: ReplayOptions = {}): Promise<{ archive: Archive; headId: string }> {
  if (core.definition.fingerprint !== archive.definitionHash) fail('DEFINITION_MISMATCH', '重放必须使用原会话固定定义');
  const next = clone(archive);
  options.signal?.throwIfAborted();
  let parent = newParent, state = options.history ? await VerifiedHistory.recover(options.history, next, parent) : await restore(next, parent);
  const history = options.history, checkpoint = history && interrupted.get(history);
  if (history) interrupted.delete(history);
  const prefix = checkpoint?.core === core && checkpoint.session === next.sessionId ? checkpoint.revisions : [];
  const completed: Commit[] = [];
  let lastYield = performance.now();
  for (const [index, oldId] of oldIds.entries()) {
    options.signal?.throwIfAborted();
    const old = typeof oldId === 'string' ? next.commits[oldId] : undefined;
    if (typeof oldId === 'string' && !old) fail('BROKEN_HISTORY', `缺少历史：${oldId}`);
    const binding = typeof oldId === 'string' ? old!.binding : oldId.binding;
    const anchor = next.commits[parent]!;
    if (headKey(anchor.binding) === headKey(binding) && anchor.actions.length) fail('REPLAY_SAME_SWIPE_PARENT', '重放必须从该Swipe前的父状态开始，不能叠加同Swipe累计修订');
    if (old && old.semantics !== SEMANTICS) fail('SEMANTICS_MISMATCH', '引擎语义版本不同，不能自动重放');
    const actions = typeof oldId === 'string' ? replacements[oldId] ?? old!.actions : [oldId.action];
    if (typeof oldId !== 'string' && core.definition.round) {
      const inputs = oldId.action.authorInputs;
      actions[0] = { ...oldId.action, authorInputs: {
        ...(inputs && typeof inputs === 'object' && !Array.isArray(inputs) ? inputs : {}),
        solveRound: nextRound(core.definition, state, oldId.floor),
      } };
    }
    const cached = prefix[index];
    const reusable = cached && cached.parentId === parent && canonical(cached.binding) === canonical(binding)
      ? cached : options.reuseUnchanged && index > 0 && old && old.parentId === oldIds[index - 1] ? old : undefined;
    let commit: Commit;
    if (reusable && reusable.genesisId === anchor.genesisId && reusable.baseHash === anchor.stateHash
        && canonical(actions) === canonical(reusable.actions)) {
      // A matching input is insufficient on its own. Verify the stored patch and action digest against the actual state.
      state = await materializePath({ ...next, genesis: next.geneses[anchor.genesisId]!, chain: [anchor, reusable] }, 1, state);
      commit = { ...clone(reusable), id: reusable === cached ? reusable.id : id('commit'), parentId: parent };
    } else {
      const before = state, feedback: ExecutionResult['feedback'] = [], aliases: Record<string, string> = {};
      for (const action of actions) {
        const result = await applyAction(core, clone(action), state);
        state = result.state; feedback.push(...result.feedback); Object.assign(aliases, result.aliases);
      }
      commit = await buildCommit(next, parent, anchor.genesisId, before, state, binding, actions, feedback, aliases, '');
    }
    if (old) commit.textDigest = old.textDigest;
    completed.push(commit);
    next.commits[commit.id] = commit; next.heads[headKey(commit.binding)] = commit.id; parent = commit.id;
    options.onProgress?.(index + 1, oldIds.length);
    if (performance.now() - lastYield >= 16) {
      await new Promise(resolve => setTimeout(resolve, 0));
      lastYield = performance.now();
    }
    if (options.signal?.aborted && history && JSON.stringify(completed).length <= 4_000_000) {
      interrupted.set(history, { session: next.sessionId, core, revisions: completed });
    }
    options.signal?.throwIfAborted();
  }
  return { archive: next, headId: parent };
}
