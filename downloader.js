import { ensureRefererRule, sanitizeFilename, formatBytes, formatDuration } from './common.js';
import { parsePlaylist, fetchText, prepareMedia, downloadMedia } from './hls.js';

const $ = (id) => document.getElementById(id);
const Transmuxer = window.muxjs?.mp4?.Transmuxer || window.muxjs?.Transmuxer;

let job;
let myTabId;
let master = null;
let prepared = null;
let controller = null;
let downloading = false;

function setInfo(text) { $('info').textContent = text; }
function setWarn(text) { $('warn').hidden = !text; $('warn').textContent = text || ''; }
function setState(text, cls = '') { $('state').textContent = text; $('state').className = `state ${cls}`; }

function currentMode() {
  if (!prepared) return null;
  if (prepared.file) return 'file';
  if (prepared.playlist.hasMap) return 'fmp4';
  return $('convert').checked && Transmuxer ? 'transmux' : 'ts';
}

function currentExt() {
  const mode = currentMode();
  if (mode === 'file') return job.ext || 'mp4';
  return mode === 'ts' ? 'ts' : 'mp4';
}

function refreshButton() {
  const mode = currentMode();
  $('convertRow').hidden = mode === 'fmp4' || mode === 'file';
  $('start').disabled = !prepared || downloading;
  $('start').textContent = prepared ? `Baixar (.${currentExt()})` : 'Carregando…';
}

// Download de arquivo direto (MP4/WebM…), gravando em disco conforme chega.
async function downloadDirect(sink, onProgress, signal) {
  const res = await fetch(job.url, { signal, credentials: 'include' });
  if (!res.ok) throw new Error(`O servidor respondeu HTTP ${res.status}.`);
  const total = Number(res.headers.get('content-length')) || job.size || 0;
  const reader = res.body.getReader();
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    await sink.write(value);
    bytes += value.byteLength;
    onProgress({ pct: total ? (bytes / total) * 100 : 0, bytes, fetchedBytes: bytes, detail: total ? `de ${formatBytes(total)}` : '' });
  }
  if (total && bytes < total) throw new Error('A conexão caiu antes do fim do arquivo.');
}

async function allowHosts(urls) {
  for (const u of urls) await ensureRefererRule(u, job.referer, [myTabId]);
}

async function loadMedia(mediaUrl) {
  prepared = null;
  refreshButton();
  setInfo('Lendo a playlist…');
  await allowHosts([mediaUrl]);
  const p = await prepareMedia(mediaUrl, { transmux: true });
  await allowHosts(p.hosts);
  prepared = p;
  const pl = p.playlist;
  setInfo(`${pl.segments.length} segmentos · duração ${formatDuration(pl.totalDuration)}`
    + (pl.segments.some((s) => s.key) ? ' · criptografado (AES-128)' : ''));
  const warns = [];
  if (!pl.endList) warns.push('Esta é uma transmissão ao vivo: só os segmentos disponíveis agora serão baixados.');
  const variant = master?.variants.find((v) => v.url === mediaUrl);
  if (variant?.audio && master.audios.some((a) => a.groupId === variant.audio && a.url)) {
    warns.push('O áudio deste vídeo vem numa trilha separada; o arquivo baixado pode ficar sem som.');
  }
  setWarn(warns.join(' '));
  refreshButton();
}

function describeVariant(v) {
  const parts = [];
  if (v.height) parts.push(`${v.height}p`);
  else if (v.resolution) parts.push(v.resolution);
  if (v.bandwidth) parts.push(`${(v.bandwidth / 1e6).toFixed(1)} Mbps`);
  return parts.join(' · ') || v.url.split('/').pop();
}

async function init() {
  const jobId = new URLSearchParams(location.search).get('job');
  job = (await chrome.storage.session.get(`job_${jobId}`))[`job_${jobId}`];
  if (!job) {
    setState('Tarefa não encontrada. Volte ao vídeo e clique em “Baixar” novamente.', 'err');
    $('progressCard').hidden = false;
    return;
  }
  myTabId = (await chrome.tabs.getCurrent())?.id;
  document.title = `Baixar: ${job.title}`;
  $('name').value = sanitizeFilename(job.title);
  $('src').textContent = job.url;

  $('convert').addEventListener('change', refreshButton);
  $('start').addEventListener('click', start);
  $('cancel').addEventListener('click', () => controller?.abort());
  $('quality').addEventListener('change', () => {
    loadMedia($('quality').value).catch(showError);
  });
  if (!Transmuxer) $('convert').checked = false;

  try {
    await allowHosts([job.url]);
    if (job.type === 'file') {
      prepared = { file: true };
      setInfo(job.size ? `Arquivo de vídeo · ${formatBytes(job.size)}` : 'Arquivo de vídeo');
      refreshButton();
      return;
    }
    const text = await fetchText(job.url);
    const parsed = parsePlaylist(text, job.url);
    if (parsed.type === 'master') {
      master = parsed;
      if (!parsed.variants.length) throw new Error('Playlist master sem qualidades disponíveis.');
      const sel = $('quality');
      for (const v of parsed.variants) {
        const opt = document.createElement('option');
        opt.value = v.url;
        opt.textContent = describeVariant(v);
        sel.append(opt);
      }
      $('qualityRow').hidden = parsed.variants.length < 2;
      await loadMedia(parsed.variants[0].url); // melhor qualidade primeiro
    } else {
      await loadMedia(job.url);
    }
  } catch (e) {
    showError(e);
  }
}

function showError(e) {
  console.error(e);
  $('progressCard').hidden = false;
  setInfo('');
  setState(`Erro: ${e.message || e}`, 'err');
}

async function openSink(filename, mime) {
  if (window.showSaveFilePicker) {
    const ext = filename.split('.').pop();
    const handle = await window.showSaveFilePicker({
      suggestedName: filename,
      types: [{ description: 'Vídeo', accept: { [mime]: [`.${ext}`] } }],
    });
    const writable = await handle.createWritable();
    return {
      write: (chunk) => writable.write(chunk),
      finish: () => writable.close(),
      fail: () => writable.abort().catch(() => {}),
      label: handle.name,
    };
  }
  // Alternativa: junta tudo na memória e entrega ao gerenciador de downloads.
  const chunks = [];
  return {
    write: (chunk) => { chunks.push(chunk); },
    finish: async () => {
      const url = URL.createObjectURL(new Blob(chunks, { type: mime }));
      await chrome.downloads.download({ url, filename, saveAs: true });
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    },
    fail: () => { chunks.length = 0; },
    label: filename,
  };
}

async function start() {
  if (!prepared || downloading) return;
  const mode = currentMode();
  const ext = currentExt();
  const filename = `${sanitizeFilename($('name').value, 'video')}.${ext}`;
  const mime = { ts: 'video/mp2t', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska' }[ext] || 'video/mp4';

  let sink;
  try {
    sink = await openSink(filename, mime);
  } catch (e) {
    if (e.name === 'AbortError') return; // usuário fechou a janela de salvar
    showError(e);
    return;
  }

  downloading = true;
  controller = new AbortController();
  refreshButton();
  $('quality').disabled = true;
  $('convert').disabled = true;
  $('name').disabled = true;
  $('cancel').hidden = false;
  $('progressCard').hidden = false;
  $('bar').parentElement.classList.remove('done');
  setState(`Baixando para “${sink.label}”…`);

  const t0 = performance.now();
  const samples = [[t0, 0]];
  const onProgress = (p) => {
    let pct = p.pct;
    if (pct === undefined) {
      pct = p.totalDuration ? (p.durationDone / p.totalDuration) * 100 : (p.done / p.total) * 100;
    }
    $('bar').style.width = `${pct.toFixed(1)}%`;
    $('pct').textContent = `${pct.toFixed(1)}%`;
    document.title = `${Math.floor(pct)}% · ${job.title}`;
    $('segs').textContent = p.total ? `${p.done}/${p.total} segmentos` : (p.detail || '');
    $('size').textContent = formatBytes(p.bytes);
    const now = performance.now();
    samples.push([now, p.fetchedBytes]);
    while (samples.length > 2 && now - samples[0][0] > 5000) samples.shift();
    const [ts, bs] = samples[0];
    if (now > ts) $('speed').textContent = `${formatBytes(((p.fetchedBytes - bs) / (now - ts)) * 1000)}/s`;
    const elapsed = (now - t0) / 1000;
    const frac = pct / 100;
    if (frac > 0.01) $('eta').textContent = `faltam ${formatDuration(elapsed * (1 - frac) / frac)}`;
  };

  try {
    if (mode === 'file') {
      await downloadDirect(sink, onProgress, controller.signal);
    } else {
      await downloadMedia({ ...prepared, mode }, {
        sink, onProgress, signal: controller.signal, Transmuxer, concurrency: 6,
      });
    }
    await sink.finish();
    $('bar').style.width = '100%';
    $('bar').parentElement.classList.add('done');
    $('pct').textContent = '100%';
    $('eta').textContent = '';
    document.title = `✔ ${job.title}`;
    setState(`Concluído! Arquivo salvo: ${sink.label}`, 'ok');
  } catch (e) {
    await sink.fail();
    if (e.name === 'AbortError') setState('Download cancelado.', 'err');
    else showError(e);
    document.title = `✖ ${job.title}`;
  } finally {
    downloading = false;
    $('cancel').hidden = true;
    $('quality').disabled = false;
    $('convert').disabled = false;
    $('name').disabled = false;
    refreshButton();
  }
}

window.addEventListener('beforeunload', (e) => {
  if (downloading) { e.preventDefault(); e.returnValue = ''; }
});

init();
