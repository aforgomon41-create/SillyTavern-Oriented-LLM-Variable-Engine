/** In-realm routing only; never sent as a header or treated as a security credential. */
export const engineRequest = Symbol.for('SOLVE.engineRequest');

export async function nativeSaveBody(input: RequestInfo | URL, init: RequestInit | undefined, url: URL): Promise<any> {
  const method = (init?.method ?? (typeof input === 'object' && 'method' in input ? input.method : 'GET')).toUpperCase();
  if (method !== 'POST') return undefined;
  const rawBody = init?.body;
  if (typeof rawBody === 'string') {
    try { return JSON.parse(rawBody); } catch { return undefined; }
  }
  // Avoid consuming a caller-provided ReadableStream so upstream.call still receives an unlocked stream.
  if (typeof ReadableStream !== 'undefined' && rawBody instanceof ReadableStream) return undefined;
  try {
    const request = new Request(typeof input === 'object' && 'clone' in input ? input.clone() : url.href, init);
    let stream = request.body;
    if (!stream) return undefined;
    const encoding = request.headers.get('Content-Encoding')?.toLowerCase();
    if (encoding === 'gzip') stream = stream.pipeThrough(new DecompressionStream('gzip'));
    else if (encoding === 'deflate') stream = stream.pipeThrough(new DecompressionStream('deflate'));
    const text = await new Response(stream).text();
    return text ? JSON.parse(text) : undefined;
  } catch { return undefined; }
}
