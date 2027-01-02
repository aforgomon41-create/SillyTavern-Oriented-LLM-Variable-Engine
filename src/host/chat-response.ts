/** Express's default response validator. Used only for byte equivalence
 * with a known JSON response, never for authentication or archive integrity. */
export async function matchesChatResponse(response: Response, chat: unknown[]): Promise<boolean> {
  const tag = response.headers?.get('etag');
  if (!tag || !/^(?:W\/)?"[a-f0-9]+-[A-Za-z0-9+/]{27}"$/u.test(tag) || !globalThis.crypto?.subtle) return false;
  try {
    const bytes = new TextEncoder().encode(JSON.stringify(chat));
    const prefix = '"' + bytes.byteLength.toString(16) + '-';
    if (!tag.startsWith(prefix) && !tag.startsWith('W/' + prefix)) return false;
    const digest = await crypto.subtle.digest('SHA-1', bytes);
    const expected = prefix + btoa(String.fromCharCode(...new Uint8Array(digest))).slice(0, 27) + '"';
    return tag === expected || tag === 'W/' + expected;
  } catch { return false; }
}
