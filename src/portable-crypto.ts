import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex } from '@noble/hashes/utils';

/** Keep the exact archive and executable digests on plain HTTP LAN origins. */
export async function sha256Hex(bytes: Uint8Array, api: Crypto | undefined = globalThis.crypto): Promise<string> {
  if (!api?.subtle?.digest) return bytesToHex(sha256(bytes));
  // Make a local ArrayBuffer for cross-realm views and SharedArrayBuffer-backed inputs.
  return bytesToHex(new Uint8Array(await api.subtle.digest('SHA-256', new Uint8Array(bytes))));
}

export function randomId(api: Crypto | undefined = globalThis.crypto): string {
  if (api?.randomUUID) return api.randomUUID();
  if (!api?.getRandomValues) throw new Error('浏览器缺少安全随机数接口，无法创建 SOLVE 编号');
  const b = api.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 15) | 64;
  b[8] = (b[8]! & 63) | 128;
  const hex = bytesToHex(b);
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}
