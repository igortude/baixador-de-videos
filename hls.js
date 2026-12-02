// Motor de download HLS (m3u8): parser de playlist, download paralelo dos
// segmentos com escrita em ordem, descriptografia AES-128 e conversão
// opcional de MPEG-TS para MP4 (via mux.js).
// Sem dependência de DOM: roda na página da extensão e também em Node (testes).

// ----------------------------------------------------------------- parser

export function parseAttributes(str) {
  const attrs = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/gi;
  let m;
  while ((m = re.exec(str))) {
    let v = m[2];
    if (v.startsWith('"')) v = v.slice(1, -1);
    attrs[m[1].toUpperCase()] = v;
  }
  return attrs;
}

function resolve(uri, base) {
  return new URL(uri, base).href;
}

/**
 * Interpreta uma playlist m3u8.
 * Master: { type:'master', variants:[{url,bandwidth,resolution,height,codecs,audio}], audios:[...] }
 * Mídia:  { type:'media', segments:[{url,duration,seq,key,map,byterange}], endList, totalDuration, hasMap }
 */
export function parsePlaylist(text, baseUrl) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length || !lines[0].startsWith('#EXTM3U')) {
    throw new Error('O arquivo não é uma playlist HLS válida (#EXTM3U ausente).');
  }

  if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'))) {
    const variants = [];
    const audios = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.startsWith('#EXT-X-STREAM-INF:')) {
        const a = parseAttributes(line.slice(18));
        let j = i + 1;
        while (j < lines.length && lines[j].startsWith('#')) j++;
        if (j >= lines.length) break;
        const res = a.RESOLUTION || '';
        variants.push({
          url: resolve(lines[j], baseUrl),
          bandwidth: Number(a['AVERAGE-BANDWIDTH'] || a.BANDWIDTH || 0),
          resolution: res,
          height: Number(res.split('x')[1] || 0),
          codecs: a.CODECS || '',
          audio: a.AUDIO || '',
        });
        i = j;
      } else if (line.startsWith('#EXT-X-MEDIA:')) {
        const a = parseAttributes(line.slice(13));
        if (a.TYPE === 'AUDIO') {
          audios.push({
            groupId: a['GROUP-ID'],
            name: a.NAME,
            language: a.LANGUAGE || '',
            isDefault: a.DEFAULT === 'YES',
            url: a.URI ? resolve(a.URI, baseUrl) : '',
          });
        }
      }
    }
    variants.sort((x, y) => (y.height - x.height) || (y.bandwidth - x.bandwidth));
    return { type: 'master', variants, audios };
  }

  const segments = [];
  let seq = 0;
  let key = null;
  let map = null;
  let duration = 0;
  let byterange = null;
  let lastByteEnd = 0;
  let endList = false;
  let discontinuity = false;

  for (const line of lines) {
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      seq = Number(line.split(':')[1]) || 0;
    } else if (line.startsWith('#EXTINF:')) {
      duration = parseFloat(line.slice(8)) || 0;
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const a = parseAttributes(line.slice(11));
      key = a.METHOD === 'NONE' ? null : {
        method: a.METHOD,
        url: a.URI ? resolve(a.URI, baseUrl) : '',
        iv: a.IV || '',
        keyFormat: a.KEYFORMAT || 'identity',
      };
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const a = parseAttributes(line.slice(11));
      let br = null;
      if (a.BYTERANGE) {
        const [len, off] = a.BYTERANGE.split('@').map(Number);
        br = { offset: off || 0, length: len };
      }
      map = { url: resolve(a.URI, baseUrl), byterange: br };
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      const [len, off] = line.slice(17).split('@');
      const offset = off !== undefined ? Number(off) : lastByteEnd;
      byterange = { offset, length: Number(len) };
      lastByteEnd = offset + Number(len);
    } else if (line.startsWith('#EXT-X-DISCONTINUITY')) {
      discontinuity = true;
    } else if (line.startsWith('#EXT-X-ENDLIST')) {
      endList = true;
    } else if (!line.startsWith('#')) {
      segments.push({
        url: resolve(line, baseUrl), duration, seq, key, map, byterange, discontinuity,
      });
      seq++;
      duration = 0;
      byterange = null;
      discontinuity = false;
    }
  }

  return {
    type: 'media',
    segments,
    endList,
    hasMap: segments.some((s) => s.map),
    totalDuration: segments.reduce((t, s) => t + s.duration, 0),
  };
}

// ---------------------------------------------------------------- rede

function abortError() {
  const e = new Error('Download cancelado.');
  e.name = 'AbortError';
  return e;
}

const sleep = (ms, signal) => new Promise((res, rej) => {
  const t = setTimeout(res, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); rej(abortError()); }, { once: true });
});

async function fetchWithRetry(url, { signal, byterange, fetchInit = {}, retries = 4, as = 'bytes' } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal?.aborted) throw abortError();
    try {
      const headers = { ...(fetchInit.headers || {}) };
      if (byterange) headers.Range = `bytes=${byterange.offset}-${byterange.offset + byterange.length - 1}`;
      const res = await fetch(url, { ...fetchInit, headers, signal, credentials: 'include' });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status} ao baixar ${url}`);
        err.status = res.status;
        // 4xx (exceto 408/429) não adianta repetir.
        if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
          err.fatal = true;
        }
        throw err;
      }
      if (as === 'text') return await res.text();
      return new Uint8Array(await res.arrayBuffer());
    } catch (e) {
      if (e.name === 'AbortError' || signal?.aborted) throw abortError();
      lastErr = e;
      if (e.fatal) break;
      await sleep(500 * 2 ** attempt, signal);
    }
  }
  throw lastErr;
}

export function fetchText(url, opts = {}) {
  return fetchWithRetry(url, { ...opts, as: 'text' });
}

// ------------------------------------------------------------ criptografia

function hexToBytes(hex) {
  const h = hex.replace(/^0x/i, '').padStart(32, '0');
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
  return out;
}

function seqToIv(seq) {
  const iv = new Uint8Array(16);
  const view = new DataView(iv.buffer);
  view.setUint32(8, Math.floor(seq / 2 ** 32));
  view.setUint32(12, seq >>> 0);
  return iv;
}

// ---------------------------------------------------------------- download

/**
 * Lê a playlist de mídia e decide o formato de saída.
 * @returns {{playlist, ext:'mp4'|'ts', mode:'fmp4'|'transmux'|'ts', hosts:string[]}}
 */
export async function prepareMedia(mediaUrl, { transmux = true, signal, fetchInit } = {}) {
  const text = await fetchText(mediaUrl, { signal, fetchInit });
  const playlist = parsePlaylist(text, mediaUrl);
  if (playlist.type !== 'media') throw new Error('Esperava uma playlist de mídia, recebi uma master.');
  if (!playlist.segments.length) throw new Error('A playlist não tem segmentos.');

  const unsupported = playlist.segments.find((s) => s.key && s.key.method !== 'AES-128');
  if (unsupported) {
    throw new Error(`Este vídeo usa proteção ${unsupported.key.method} (DRM) e não pode ser baixado.`);
  }

  let mode = 'ts';
  if (playlist.hasMap) mode = 'fmp4';
  else if (transmux) mode = 'transmux';

  const hosts = new Set();
  for (const s of playlist.segments) {
    hosts.add(new URL(s.url).origin);
    if (s.key?.url) hosts.add(new URL(s.key.url).origin);
    if (s.map?.url) hosts.add(new URL(s.map.url).origin);
  }
  return { playlist, mode, ext: mode === 'ts' ? 'ts' : 'mp4', hosts: [...hosts] };
}

/**
 * Baixa todos os segmentos e escreve no `sink` em ordem.
 * sink: { write(Uint8Array): Promise|void }
 * onProgress({done,total,bytes,fetchedBytes,durationDone,totalDuration})
 * Transmuxer: construtor do mux.js (obrigatório quando mode === 'transmux').
 */
export async function downloadMedia(prepared, {
  sink, onProgress = () => {}, signal, concurrency = 6, fetchInit, Transmuxer,
} = {}) {
  const { playlist, mode } = prepared;
  const segs = playlist.segments;
  const total = segs.length;

  const inner = new AbortController();
  const onAbort = () => inner.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const sig = inner.signal;

  // --- chaves AES
  const keyCache = new Map();
  async function getKey(url) {
    if (!keyCache.has(url)) {
      keyCache.set(url, (async () => {
        const raw = await fetchWithRetry(url, { signal: sig, fetchInit });
        if (raw.length !== 16) throw new Error(`Chave AES inválida (${raw.length} bytes).`);
        return crypto.subtle.importKey('raw', raw, { name: 'AES-CBC' }, false, ['decrypt']);
      })());
    }
    return keyCache.get(url);
  }

  async function decrypt(data, key, seq) {
    if (!key) return data;
    const cryptoKey = await getKey(key.url);
    const iv = key.iv ? hexToBytes(key.iv) : seqToIv(seq);
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, cryptoKey, data));
  }

  async function fetchSegment(i) {
    const s = segs[i];
    const data = await fetchWithRetry(s.url, { signal: sig, byterange: s.byterange, fetchInit });
    return decrypt(data, s.key, s.seq);
  }

  // --- escrita (com conversão opcional)
  let transmuxer = null;
  let wroteInit = false;
  let pendingOut = [];
  if (mode === 'transmux') {
    if (!Transmuxer) throw new Error('mux.js não carregado.');
    transmuxer = new Transmuxer({ remux: true });
    transmuxer.on('data', (seg) => {
      if (!wroteInit && seg.initSegment?.byteLength) {
        pendingOut.push(new Uint8Array(seg.initSegment));
        wroteInit = true;
      }
      if (seg.data?.byteLength) pendingOut.push(new Uint8Array(seg.data));
    });
  }

  let lastMapUrl = null;
  let bytesWritten = 0;
  async function writeSegment(i, data) {
    const s = segs[i];
    if (mode === 'fmp4' && s.map && s.map.url !== lastMapUrl && !wroteInit) {
      let init = await fetchWithRetry(s.map.url, { signal: sig, byterange: s.map.byterange, fetchInit });
      init = await decrypt(init, s.key, s.seq);
      await sink.write(init);
      bytesWritten += init.byteLength;
      lastMapUrl = s.map.url;
      wroteInit = true;
    }
    if (transmuxer) {
      transmuxer.push(data);
      transmuxer.flush();
      const out = pendingOut;
      pendingOut = [];
      for (const chunk of out) {
        await sink.write(chunk);
        bytesWritten += chunk.byteLength;
      }
      if (i === 0 && !out.length) {
        throw new Error('Não foi possível converter para MP4. Desmarque “Converter para MP4” e tente de novo (salvará em .ts).');
      }
    } else {
      await sink.write(data);
      bytesWritten += data.byteLength;
    }
  }

  // --- pipeline: N workers baixam em paralelo, 1 escritor grava em ordem.
  const results = new Map();
  let nextToFetch = 0;
  let writeIdx = 0;
  let fetchedBytes = 0;
  let durationDone = 0;
  const windowSize = concurrency * 2; // limita memória usada à frente da escrita
  let waiters = [];
  const notify = () => { const w = waiters; waiters = []; w.forEach((fn) => fn()); };
  const waitChange = () => new Promise((res) => { waiters.push(res); });

  async function worker() {
    while (!sig.aborted) {
      if (nextToFetch >= total) return;
      if (nextToFetch - writeIdx >= windowSize) { await waitChange(); continue; }
      const i = nextToFetch++;
      const data = await fetchSegment(i);
      fetchedBytes += data.byteLength;
      results.set(i, data);
      notify();
    }
    throw abortError();
  }

  async function writer() {
    while (writeIdx < total) {
      if (sig.aborted) throw abortError();
      if (!results.has(writeIdx)) { await waitChange(); continue; }
      const data = results.get(writeIdx);
      results.delete(writeIdx);
      await writeSegment(writeIdx, data);
      durationDone += segs[writeIdx].duration;
      writeIdx++;
      onProgress({
        done: writeIdx, total, bytes: bytesWritten, fetchedBytes,
        durationDone, totalDuration: playlist.totalDuration,
      });
      notify();
    }
  }

  try {
    await Promise.all([
      writer(),
      ...Array.from({ length: Math.min(concurrency, total) }, worker),
    ]);
  } catch (e) {
    inner.abort();
    notify();
    throw e;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  return { bytes: bytesWritten };
}
