import { applyAction, buildCommit, headKey } from '../history.js';
import { assertJson, hash } from '../json.js';
import type { SolveRuntime } from '../runtime.js';
import type { Action, Binding, Commit, SaveDraft } from '../types.js';
import { VerifiedHistory } from '../verified-history.js';

/** Prepare concurrent local edits in isolation. Like submit(), revisions on the
 * same swipe share their original parent. Keep each intermediate revision so
 * undo and history inspection retain the same boundaries as separate writes. */
export async function prepareEdits(runtime: SolveRuntime, history: VerifiedHistory,
  binding: Binding, inputs: Action[], original: string, mutual: string | undefined,
  checkText: boolean): Promise<{ draft: SaveDraft; commits: Commit[] }> {
  const archive = runtime.archive, expectedHead = runtime.headId, owner = headKey(binding);
  const current = archive.commits[expectedHead]!;
  const revision = archive.heads[owner] === expectedHead && current.binding.messageId === binding.messageId &&
    current.binding.swipeId === binding.swipeId && current.actions.length > 0;
  const parentId = revision ? current.parentId : expectedHead;
  let state = runtime.getState();
  const base = !revision ? state : parentId ? await VerifiedHistory.recover(history, archive, parentId)
    : archive.geneses[current.genesisId]!.state;
  const actions = revision ? [...current.actions] : [];
  const feedback = revision ? [...current.feedback] : [];
  const aliases = revision ? { ...current.aliases } : {};
  const commits: Commit[] = [];
  const prefix = mutual ? original.replace(new RegExp('<' + mutual + '>[\\s\\S]*?</' + mutual + '>', 'gu'), '').trimEnd() : original;
  let text = original;
  for (const input of inputs) {
    assertJson(input);
    const result = await applyAction(runtime.core, input, state);
    state = result.state;
    actions.push(input);
    feedback.push(...result.feedback);
    Object.assign(aliases, result.aliases);
    if (mutual) text = prefix + '\n<' + mutual + '>\n' + JSON.stringify(actions.filter(a => a.source === 'user')) + '\n</' + mutual + '>';
    const commit = await buildCommit(archive, parentId, current.genesisId, base, state, binding, actions, feedback, aliases, text);
    archive.commits[commit.id] = commit;
    archive.heads[owner] = commit.id;
    commits.push(commit);
  }
  const draft: SaveDraft = { archive, commit: commits.at(-1)!, expectedHead, text, binding, prepared: true,
    ...(checkText ? { sourceTextDigest: await hash(original) } : {}) };
  return { draft, commits };
}
