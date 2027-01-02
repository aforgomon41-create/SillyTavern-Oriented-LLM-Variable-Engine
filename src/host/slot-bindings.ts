import { canonical, fail } from '../json.js';
import { floorBinding, type ReadableStorage } from './storage.js';
import { readToken } from './storage-tokens.js';
import type { HostMessage } from './sillytavern.js';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex } from '@noble/hashes/utils';

export function textDigest(text: string) {
  return 'sha256:' + bytesToHex(sha256(new TextEncoder().encode(canonical(text))));
}

// A variable slot owns its complete binding. Expose it to synchronous host
// consumers, without putting it in JSON, structuredClone or another namespace.
export function exposeBinding(extra: Record<string, any>, key: string, value: any) {
  const carried = extra[key]?.commits;
  if (carried && Object.keys(carried).length && extra[key]?.headId === value.headId) {
    value = { ...value, commits: carried };
  }
  Object.defineProperty(extra, key, { value, configurable: true, writable: true, enumerable: !!value.commits });
}

type Slots = Record<string, any>[];
const digests = new WeakMap<object, { text: string; digest: string }>();
function digestFor(floor: object, text: string) {
  const last = digests.get(floor);
  if (last?.text === text) return last.digest;
  const digest = textDigest(text);
  digests.set(floor, { text, digest });
  return digest;
}

// Never move an entire variables[i] bag. Other extensions may have already
// handled the host event. A partial or ambiguous permutation is not proof.
function align(row: HostMessage, key: string, slots: Slots, storage?: ReadableStorage): Slots {
  const choices = row.swipes;
  if (!choices?.length || !storage || storage.version === 2 || (choices.length === 1 && slots.length <= 1)) return slots;
  const records = new Map<string, number[]>();
  const expected = new Map<number, string>();
  let mismatch = false;
  let owner: string | undefined;
  const candidates = new Set<string>();
  for (let i = 0; i < slots.length; i++) {
    const f = slots[i]?.[key];
    if (!f || f.version !== storage.version) continue;
    const id = f.commit?.id;
    const checksum = f.commit?.checks?.[3];
    if (typeof id !== 'string' || !Number.isInteger(checksum) || !storage.hashes?.[checksum])
      fail('STORAGE_INVALID', '楼层缺少提交编号或正文校验索引');
    const indices = records.get(id);
    if (indices) { indices.push(i); mismatch = true; continue; }
    const binding = floorBinding(f);
    if ((owner && owner !== binding.messageId) || candidates.has(binding.swipeId))
      fail('STORAGE_HEAD_MISMATCH', '同楼候选身份冲突，保留原记录');
    owner = binding.messageId;
    candidates.add(binding.swipeId);
    records.set(id, [i]);
    const hash = readToken(storage.hashes[checksum]!);
    expected.set(i, hash);
    if (typeof choices[i] !== 'string' || digestFor(f, choices[i]!) !== hash) mismatch = true;
  }
  if (!mismatch) return slots;

  const byText = new Map<string, number[]>();
  for (const [i, text] of choices.entries()) {
    if (typeof text !== 'string') continue;
    const hash = slots[i]?.[key] ? digestFor(slots[i]![key], text) : textDigest(text);
    const indices = byText.get(hash) ?? [];
    indices.push(i); byText.set(hash, indices);
  }
  const assigned = new Map<number, number>();
  const removed: number[] = [];
  for (const indices of records.values()) {
    const from = indices[0]!, matches = byText.get(expected.get(from)!) ?? [];
    // A reply can be edited in place. Never infer movement from an edit alone.
    let to = from;
    if (indices.length > 1) {
      if (matches.length !== 1 || !indices.includes(matches[0]!) ||
          indices.some(i => canonical(slots[i]![key]) !== canonical(slots[from]![key])))
        fail('STORAGE_HEAD_MISMATCH', '无法确认克隆候选的原始记录');
      to = matches[0]!;
      removed.push(...indices.filter(i => i !== to));
    } else if (!matches.includes(from)) {
      if (matches.length > 1 || (!matches.length && from >= choices.length))
        fail('STORAGE_HEAD_MISMATCH', '候选正文无法唯一定位，保留原记录');
      if (matches.length === 1) to = matches[0]!;
    }
    if (assigned.has(to)) fail('STORAGE_HEAD_MISMATCH', '多个记录指向同一候选');
    assigned.set(to, indices.length > 1 ? to : from);
  }
  if (!removed.length && [...assigned].every(([i, j]) => i === j)) return slots;
  if (row.mes !== choices[row.swipe_id ?? 0]) fail('STORAGE_HEAD_MISMATCH', '切换候选尚未完成，暂不调整变量');
  const copy = slots.map(s => ({ ...s }));
  for (const i of removed) delete copy[i]![key];
  for (const [to, from] of assigned) if (to !== from) delete copy[from]![key];
  for (const [to, from] of assigned) if (to !== from) {
    if (copy[to]?.[key]) fail('STORAGE_HEAD_MISMATCH', '目标位置已有其他记录');
    (copy[to] ??= {})[key] = slots[from]![key];
  }
  return copy;
}

export function bindSlots(row: HostMessage, key: string, storage?: ReadableStorage) {
  if (row.is_user || row.is_system || storage?.version === 2 || !Array.isArray(row.variables)) return;
  const selected = row.swipe_id ?? 0;
  const slots = align(row, key, row.variables, storage);
  if (slots !== row.variables) row.variables = slots;
  for (let i = 0; i < slots.length; i++) {
    const floor = slots[i]?.[key];
    let info = row.swipe_info?.[i];
    if (!info && floor && row.swipes?.[i] !== undefined) {
      const list = row.swipe_info ??= [];
      while (list.length <= i) list.push({});
      info = list[i] ??= {};
    }
    if (floor?.version === 2) continue;
    if (!floor || (floor.version !== 3 && floor.version !== 4)) {
      if (info?.extra?.[key]?.headId && !info.extra[key].commits) delete info.extra[key];
      if (i === selected && row.extra?.[key]?.headId && !row.extra[key].commits) delete row.extra[key];
      continue;
    }
    const meta = { ...floorBinding(floor), nativeIndex: i, headId: readToken(floor.commit?.id) };
    if (i === selected) exposeBinding(row.extra ??= {}, key, meta);
    if (info) {
      // Some third-party writers reuse message.extra as a swipe_info bag.
      if (info.extra && info.extra === row.extra) info.extra = { ...info.extra };
      exposeBinding(info.extra ??= {}, key, { ...meta });
    }
  }
}
