import { formatBytes } from './common.js';

const $ = (id) => document.getElementById(id);
let tab;
let pageTitle = '';
let pageUrl = '';

function shortName(url) {
  try {
    const u = new URL(url);
    const file = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || u.hostname);
    return `${u.hostname} › ${file}`;
  } catch {
    return url;
  }
}

function render(items) {
  const list = $('list');
  list.textContent = '';
  $('empty').hidden = items.length > 0;

  for (const item of items) {
    const li = document.createElement('li');

    const row = document.createElement('div');
    row.className = 'row';
    const tag = document.createElement('span');
    tag.className = `tag ${item.type}`;
    tag.textContent = item.type === 'hls' ? 'HLS' : item.type === 'dash' ? 'DASH' : 'ARQUIVO';
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = shortName(item.url);
    name.title = item.url;
    row.append(tag, name);

    const meta = document.createElement('div');
    meta.className = 'meta';
    const bits = [];
    if (item.size) bits.push(formatBytes(item.size));
    if (item.type === 'hls') bits.push('stream (será convertido para MP4)');
    if (item.type === 'file' && item.contentType) bits.push(item.contentType.split(';')[0]);
    if (item.type === 'dash') bits.push('DASH ainda não é suportado — copie o link e use yt-dlp');
    meta.textContent = bits.join(' · ');

    const actions = document.createElement('div');
    actions.className = 'actions';
    const dl = document.createElement('button');
    dl.className = 'primary';
    dl.textContent = 'Baixar';
    dl.disabled = item.type === 'dash';
    dl.addEventListener('click', () => download(item, dl));
    const copy = document.createElement('button');
    copy.className = 'ghost';
    copy.textContent = 'Copiar link';
    copy.addEventListener('click', async () => {
      await navigator.clipboard.writeText(item.url);
      copy.textContent = 'Copiado!';
      setTimeout(() => { copy.textContent = 'Copiar link'; }, 1200);
    });
    actions.append(dl, copy);

    li.append(row, meta, actions);
    list.append(li);
  }
}

async function download(item, button) {
  $('status').textContent = '';
  button.disabled = true;
  const cmd = item.type === 'hls' ? 'downloadHls' : 'downloadFile';
  const res = await chrome.runtime.sendMessage({ cmd, item, title: pageTitle, pageUrl });
  if (res?.error) {
    $('status').textContent = `Erro: ${res.error}`;
    button.disabled = false;
    return;
  }
  window.close();
}

// Procura <video>/<source> e recursos já carregados (performance API) em
// todos os frames da página.
function scanFrame() {
  const urls = new Set();
  document.querySelectorAll('video, source, audio').forEach((el) => {
    [el.currentSrc, el.src, el.getAttribute('src')].forEach((u) => {
      if (u) { try { urls.add(new URL(u, location.href).href); } catch { /* ignora */ } }
    });
  });
  performance.getEntriesByType('resource').forEach((e) => {
    if (/\.(m3u8|mp4|webm|m4v|mov)(\?|#|$)/i.test(e.name)) urls.add(e.name);
  });
  return [...urls]
    .filter((u) => /^https?:/i.test(u))
    .map((url) => ({ url, referer: location.href }));
}

async function scan() {
  $('scan').disabled = true;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: scanFrame,
    });
    const items = results.flatMap((r) => r.result || []);
    const res = await chrome.runtime.sendMessage({ cmd: 'addScanned', tabId: tab.id, items });
    render(res.items || []);
    if (!res.items?.length) $('status').textContent = 'Nada encontrado. Dê play no vídeo e tente de novo.';
  } catch (e) {
    $('status').textContent = `Não foi possível escanear esta página: ${e.message}`;
  } finally {
    $('scan').disabled = false;
  }
}

async function init() {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  pageTitle = tab?.title || 'video';
  pageUrl = tab?.url || '';
  $('page').textContent = pageTitle;
  $('page').title = pageUrl;
  $('scan').addEventListener('click', scan);
  const { floatButton } = await chrome.storage.local.get({ floatButton: true });
  $('floatButton').checked = floatButton !== false;
  $('floatButton').addEventListener('change', (e) => {
    chrome.storage.local.set({ floatButton: e.target.checked });
  });
  const res = await chrome.runtime.sendMessage({ cmd: 'getItems', tabId: tab.id });
  render(res.items || []);
}

init();
