// Testes do motor HLS. Rodam em Node puro: `npm test` (sem dependências).
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseAttributes, parsePlaylist, prepareMedia, downloadMedia,
} from '../hls.js';

const BASE = 'https://cdn.exemplo.com/video/master.m3u8';

// ------------------------------------------------------------ fetch falso

let routes;
let calls;
const realFetch = globalThis.fetch;

function mockFetch() {
  routes = new Map();
  calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url, init });
    const route = routes.get(url);
    if (!route) return new Response('não encontrado', { status: 404 });
    const { body, delay = 0, status = 200 } = route;
    if (delay) {
      await new Promise((res, rej) => {
        const t = setTimeout(res, delay);
        init.signal?.addEventListener('abort', () => {
          clearTimeout(t);
          const e = new Error('aborted'); e.name = 'AbortError'; rej(e);
        }, { once: true });
      });
    }
    return new Response(body, { status });
  };
}

function collector() {
  const chunks = [];
  return {
    chunks,
    write(c) { chunks.push(Uint8Array.from(c)); },
    bytes() { return Buffer.concat(chunks.map((c) => Buffer.from(c))); },
  };
}

async function aesEncrypt(keyBytes, iv, data) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['encrypt']);
  return new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CBC', iv }, key, data));
}

// IV implícito do HLS: número de sequência em big-endian nos 16 bytes.
function ivFromSeq(seq) {
  const iv = new Uint8Array(16);
  let n = BigInt(seq);
  for (let i = 15; i >= 0; i--) { iv[i] = Number(n & 0xffn); n >>= 8n; }
  return iv;
}

const hex = (bytes) => '0x' + Buffer.from(bytes).toString('hex');

// ------------------------------------------------------------------ parser

describe('parseAttributes', () => {
  test('lê valores com e sem aspas, inclusive vírgula dentro das aspas', () => {
    const a = parseAttributes('BANDWIDTH=1280000,CODECS="avc1.4d401f,mp4a.40.2",RESOLUTION=1280x720');
    assert.deepEqual(a, { BANDWIDTH: '1280000', CODECS: 'avc1.4d401f,mp4a.40.2', RESOLUTION: '1280x720' });
  });

  test('normaliza o nome do atributo para maiúsculas', () => {
    assert.equal(parseAttributes('method=AES-128').METHOD, 'AES-128');
  });
});

describe('parsePlaylist', () => {
  test('recusa arquivo sem #EXTM3U', () => {
    assert.throws(() => parsePlaylist('<html></html>', BASE), /HLS válida/);
  });

  test('master: resolve URLs relativas e ordena da maior para a menor qualidade', () => {
    const p = parsePlaylist([
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Português",LANGUAGE="pt",DEFAULT=YES,URI="audio/pt.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360',
      '360p/index.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,AUDIO="aud"',
      '1080p/index.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720',
      'https://outro.cdn/720p.m3u8',
    ].join('\n'), BASE);

    assert.equal(p.type, 'master');
    assert.deepEqual(p.variants.map((v) => v.height), [1080, 720, 360]);
    assert.equal(p.variants[0].url, 'https://cdn.exemplo.com/video/1080p/index.m3u8');
    assert.equal(p.variants[0].audio, 'aud');
    assert.equal(p.variants[1].url, 'https://outro.cdn/720p.m3u8');
    assert.deepEqual(p.audios, [{
      groupId: 'aud', name: 'Português', language: 'pt', isDefault: true,
      url: 'https://cdn.exemplo.com/video/audio/pt.m3u8',
    }]);
  });

  test('master: mesma resolução desempata pelo bitrate', () => {
    const p = parsePlaylist([
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=1000,RESOLUTION=1280x720', 'a.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=3000,RESOLUTION=1280x720', 'b.m3u8',
    ].join('\r\n'), BASE);
    assert.deepEqual(p.variants.map((v) => v.bandwidth), [3000, 1000]);
  });

  test('mídia: sequência, chave, duração, descontinuidade e fim da lista', () => {
    const p = parsePlaylist([
      '#EXTM3U',
      '#EXT-X-MEDIA-SEQUENCE:41',
      '#EXT-X-KEY:METHOD=AES-128,URI="chave.bin",IV=0x0000000000000000000000000000ABCD',
      '#EXTINF:4.0,', 's41.ts',
      '#EXT-X-DISCONTINUITY',
      '#EXTINF:6.5,', 's42.ts',
      '#EXT-X-KEY:METHOD=NONE',
      '#EXTINF:2,', 's43.ts',
      '#EXT-X-ENDLIST',
    ].join('\n'), BASE);

    assert.equal(p.type, 'media');
    assert.equal(p.endList, true);
    assert.equal(p.totalDuration, 12.5);
    assert.deepEqual(p.segments.map((s) => s.seq), [41, 42, 43]);
    assert.deepEqual(p.segments.map((s) => s.discontinuity), [false, true, false]);
    assert.equal(p.segments[0].key.url, 'https://cdn.exemplo.com/video/chave.bin');
    assert.equal(p.segments[1].key, p.segments[0].key, 'a chave vale até a próxima #EXT-X-KEY');
    assert.equal(p.segments[2].key, null, 'METHOD=NONE desliga a criptografia');
  });

  test('mídia: BYTERANGE sem offset continua de onde o anterior parou', () => {
    const p = parsePlaylist([
      '#EXTM3U',
      '#EXT-X-MAP:URI="init.mp4",BYTERANGE="720@0"',
      '#EXTINF:4,', '#EXT-X-BYTERANGE:1000@720', 'tudo.mp4',
      '#EXTINF:4,', '#EXT-X-BYTERANGE:500', 'tudo.mp4',
    ].join('\n'), BASE);

    assert.equal(p.hasMap, true);
    assert.deepEqual(p.segments[0].map.byterange, { offset: 0, length: 720 });
    assert.deepEqual(p.segments.map((s) => s.byterange), [
      { offset: 720, length: 1000 },
      { offset: 1720, length: 500 },
    ]);
  });
});

// ------------------------------------------------------------- rede e saída

describe('prepareMedia', () => {
  beforeEach(mockFetch);
  afterEach(() => { globalThis.fetch = realFetch; });

  test('recusa DRM (SAMPLE-AES) com mensagem clara', async () => {
    routes.set(BASE, { body: '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x"\n#EXTINF:4,\na.ts\n' });
    await assert.rejects(prepareMedia(BASE), /SAMPLE-AES \(DRM\)/);
  });

  test('escolhe o modo de saída: fmp4, conversão para MP4 ou .ts puro', async () => {
    routes.set(BASE, { body: '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:4,\na.m4s\n' });
    assert.deepEqual(
      (({ mode, ext }) => ({ mode, ext }))(await prepareMedia(BASE)),
      { mode: 'fmp4', ext: 'mp4' },
    );

    routes.set(BASE, { body: '#EXTM3U\n#EXTINF:4,\na.ts\n' });
    assert.equal((await prepareMedia(BASE)).mode, 'transmux');
    const semConversao = await prepareMedia(BASE, { transmux: false });
    assert.deepEqual([semConversao.mode, semConversao.ext], ['ts', 'ts']);
  });

  test('lista as origens de segmentos e chaves (para a regra de Referer)', async () => {
    routes.set(BASE, {
      body: '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://chaves.exemplo.com/k"\n#EXTINF:4,\nhttps://seg.exemplo.com/a.ts\n',
    });
    const { hosts } = await prepareMedia(BASE);
    assert.deepEqual(hosts.sort(), ['https://chaves.exemplo.com', 'https://seg.exemplo.com']);
  });

  test('erro 4xx não é repetido', async () => {
    await assert.rejects(prepareMedia('https://cdn.exemplo.com/nao-existe.m3u8'), /HTTP 404/);
    assert.equal(calls.length, 1);
  });
});

describe('downloadMedia', () => {
  beforeEach(mockFetch);
  afterEach(() => { globalThis.fetch = realFetch; });

  function mediaPlaylist(n, extra = '') {
    const lines = ['#EXTM3U', extra];
    for (let i = 0; i < n; i++) lines.push('#EXTINF:2,', `s${i}.ts`);
    lines.push('#EXT-X-ENDLIST');
    return lines.filter(Boolean).join('\n');
  }

  test('grava em ordem mesmo quando os segmentos chegam fora de ordem', async () => {
    const n = 12;
    routes.set(BASE, { body: mediaPlaylist(n) });
    for (let i = 0; i < n; i++) {
      // Os primeiros demoram mais: chegam por último.
      routes.set(new URL(`s${i}.ts`, BASE).href, { body: new Uint8Array([i, i, i]), delay: (n - i) * 3 });
    }
    const prepared = await prepareMedia(BASE, { transmux: false });
    const sink = collector();
    const progress = [];
    const res = await downloadMedia(prepared, { sink, concurrency: 4, onProgress: (p) => progress.push(p) });

    assert.deepEqual(sink.chunks.map((c) => c[0]), [...Array(n).keys()]);
    assert.equal(res.bytes, n * 3);
    assert.equal(progress.length, n);
    assert.deepEqual(progress.at(-1), {
      done: n, total: n, bytes: n * 3, fetchedBytes: n * 3, durationDone: n * 2, totalDuration: n * 2,
    });
  });

  test('AES-128 com IV explícito e com IV derivado da sequência; chave baixada uma vez', async () => {
    const keyBytes = crypto.getRandomValues(new Uint8Array(16));
    const ivExplicito = crypto.getRandomValues(new Uint8Array(16));
    const keyUrl = 'https://cdn.exemplo.com/video/chave.bin';
    routes.set(keyUrl, { body: keyBytes });

    const plain = [0, 1, 2].map((i) => new TextEncoder().encode(`segmento ${i} `.repeat(5)));
    routes.set(BASE, {
      body: [
        '#EXTM3U', '#EXT-X-MEDIA-SEQUENCE:7',
        `#EXT-X-KEY:METHOD=AES-128,URI="chave.bin",IV=${hex(ivExplicito)}`,
        '#EXTINF:2,', 's0.ts',
        '#EXT-X-KEY:METHOD=AES-128,URI="chave.bin"', // sem IV: usa a sequência
        '#EXTINF:2,', 's1.ts',
        '#EXTINF:2,', 's2.ts',
        '#EXT-X-ENDLIST',
      ].join('\n'),
    });
    routes.set(new URL('s0.ts', BASE).href, { body: await aesEncrypt(keyBytes, ivExplicito, plain[0]) });
    routes.set(new URL('s1.ts', BASE).href, { body: await aesEncrypt(keyBytes, ivFromSeq(8), plain[1]) });
    routes.set(new URL('s2.ts', BASE).href, { body: await aesEncrypt(keyBytes, ivFromSeq(9), plain[2]) });

    const prepared = await prepareMedia(BASE, { transmux: false });
    const sink = collector();
    await downloadMedia(prepared, { sink, concurrency: 3 });

    assert.equal(sink.bytes().toString(), plain.map((p) => new TextDecoder().decode(p)).join(''));
    assert.equal(calls.filter((c) => c.url === keyUrl).length, 1);
  });

  test('recusa chave AES com tamanho errado', async () => {
    routes.set('https://cdn.exemplo.com/video/k', { body: new Uint8Array(8) });
    routes.set(BASE, { body: mediaPlaylist(1, '#EXT-X-KEY:METHOD=AES-128,URI="k"') });
    routes.set(new URL('s0.ts', BASE).href, { body: new Uint8Array(16) });
    const prepared = await prepareMedia(BASE, { transmux: false });
    await assert.rejects(downloadMedia(prepared, { sink: collector() }), /Chave AES inválida \(8 bytes\)/);
  });

  test('fMP4: grava o segmento de inicialização uma vez, antes dos dados', async () => {
    routes.set(BASE, { body: mediaPlaylist(3, '#EXT-X-MAP:URI="init.mp4"') });
    routes.set(new URL('init.mp4', BASE).href, { body: new Uint8Array([0xaa]) });
    for (let i = 0; i < 3; i++) routes.set(new URL(`s${i}.ts`, BASE).href, { body: new Uint8Array([i]) });
    const prepared = await prepareMedia(BASE);
    const sink = collector();
    await downloadMedia(prepared, { sink });
    assert.deepEqual([...sink.bytes()], [0xaa, 0, 1, 2]);
  });

  test('BYTERANGE vira cabeçalho Range', async () => {
    routes.set(BASE, { body: '#EXTM3U\n#EXTINF:2,\n#EXT-X-BYTERANGE:100@50\ntudo.ts\n#EXT-X-ENDLIST' });
    routes.set(new URL('tudo.ts', BASE).href, { body: new Uint8Array(100) });
    await downloadMedia(await prepareMedia(BASE, { transmux: false }), { sink: collector() });
    const seg = calls.find((c) => c.url.endsWith('tudo.ts'));
    assert.equal(seg.init.headers.Range, 'bytes=50-149');
  });

  test('cancelar interrompe o download com AbortError', async () => {
    routes.set(BASE, { body: mediaPlaylist(5) });
    for (let i = 0; i < 5; i++) routes.set(new URL(`s${i}.ts`, BASE).href, { body: new Uint8Array([i]), delay: 200 });
    const prepared = await prepareMedia(BASE, { transmux: false });
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 20);
    await assert.rejects(downloadMedia(prepared, { sink: collector(), signal: ctrl.signal }), { name: 'AbortError' });
  });

  test('modo transmux sem mux.js falha com mensagem clara', async () => {
    routes.set(BASE, { body: mediaPlaylist(1) });
    const prepared = await prepareMedia(BASE);
    await assert.rejects(downloadMedia(prepared, { sink: collector() }), /mux\.js não carregado/);
  });
});
