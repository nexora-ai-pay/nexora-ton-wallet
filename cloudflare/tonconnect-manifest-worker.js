const ALLOWED_ORIGIN = 'https://nexora-ai-pay.github.io';
const MAX_BYTES = 128 * 1024;
const MAX_REDIRECTS = 3;

function cors(origin) {
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
}

function json(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...cors(origin),
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    }
  });
}

function validateUrl(value) {
  let u;
  try { u = new URL(value); } catch { throw new Error('Invalid manifest URL.'); }
  const h = u.hostname.toLowerCase();
  if (u.protocol !== 'https:' || u.username || u.password ||
      !h.includes('.') || h === 'localhost' ||
      h.endsWith('.localhost') || h.endsWith('.local') ||
      h.endsWith('.internal') || /^\d+(\.\d+){3}$/.test(h) ||
      h.startsWith('[')) {
    throw new Error('Only public HTTPS manifest URLs are allowed.');
  }
  return u;
}

async function readLimited(response) {
  if (!response.body) throw new Error('Manifest response is empty.');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      throw new Error('Manifest is larger than 128 KB.');
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { all.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(all);
}

async function fetchManifest(rawUrl) {
  let current = validateUrl(rawUrl);
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const upstream = await fetch(current.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: { 'Accept': 'application/json' },
      signal: AbortSignal.timeout(10000)
    });
    if ([301, 302, 303, 307, 308].includes(upstream.status)) {
      const location = upstream.headers.get('Location');
      if (!location || i === MAX_REDIRECTS) throw new Error('Too many or invalid manifest redirects.');
      current = validateUrl(new URL(location, current).toString());
      continue;
    }
    if (!upstream.ok) throw new Error('dApp manifest returned HTTP ' + upstream.status + '.');
    const type = (upstream.headers.get('Content-Type') || '').toLowerCase();
    if (!type.includes('json')) throw new Error('dApp manifest server did not return JSON.');
    let manifest;
    try { manifest = JSON.parse(await readLimited(upstream)); }
    catch (e) {
      if (e instanceof SyntaxError) throw new Error('dApp manifest is not valid JSON.');
      throw e;
    }
    const name = manifest.name || manifest.app_name;
    if (typeof name !== 'string' || !name.trim() ||
        typeof manifest.url !== 'string' ||
        !(manifest.iconUrl || manifest.icon_url)) {
      throw new Error('Manifest must contain name, url and iconUrl.');
    }
    const appUrl = validateUrl(manifest.url);
    const icon = new URL(manifest.iconUrl || manifest.icon_url);
    if (icon.protocol !== 'https:') throw new Error('Manifest icon URL must use HTTPS.');
    return {
      name: name.trim(),
      url: appUrl.toString(),
      iconUrl: icon.toString()
    };
  }
  throw new Error('Could not fetch dApp manifest.');
}

export default {
  async fetch(request) {
    const origin = request.headers.get('Origin') || '';
    if (request.method === 'OPTIONS') {
      if (origin !== ALLOWED_ORIGIN) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers: cors(origin) });
    }
    if (origin !== ALLOWED_ORIGIN) return json({ error: 'Origin not allowed.' }, 403, origin);
    if (request.method !== 'GET') return json({ error: 'Method not allowed.' }, 405, origin);
    const rawUrl = new URL(request.url).searchParams.get('url');
    if (!rawUrl) return json({ error: 'Missing url parameter.' }, 400, origin);
    try {
      return json(await fetchManifest(rawUrl), 200, origin);
    } catch (error) {
      return json({ error: error?.message || 'Manifest fetch failed.' }, 502, origin);
    }
  }
};
