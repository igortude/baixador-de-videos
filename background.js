import { classifyMedia, extFromUrl } from './common.js';

// Vídeos detectados por aba. O service worker pode ser suspenso a qualquer
// momento, então espelhamos o estado em chrome.storage.session.
// Guardamos a *promessa* do estado: assim, vários vídeos detectados ao mesmo
// tempo numa aba nova compartilham o mesmo objeto (sem um sobrescrever o outro).
const cache = new Map(); // tabId -> Promise<{ items: {url: item}, title, pageUrl }>

const key = (tabId) => `tab_${tabId}`;

function getTab(tabId) {
  let p = cache.get(tabId);
  if (!p) {
    p = chrome.storage.session.get(key(tabId))
      .then((r) => r[key(tabId)] || { items: {} })
      .catch(() => ({ items: {} }));
    cache.set(tabId, p);
  }
  return p;
}

const saveTimers = new Map();
function scheduleSave(tabId) {
  clearTimeout(saveTimers.get(tabId));
  saveTimers.set(tabId, setTimeout(async () => {
    const p = cache.get(tabId);
    if (p) chrome.storage.session.set({ [key(tabId)]: await p }).catch(() => {});
  }, 300));
}

function clearTab(tabId, { removed = false } = {}) {
  clearTimeout(saveTimers.get(tabId));
  if (removed) cache.delete(tabId);
  else cache.set(tabId, Promise.resolve({ items: {} }));
  chrome.storage.session.remove(key(tabId)).catch(() => {});
  if (!removed) updateBadge(tabId, 0);
}

function updateBadge(tabId, count) {
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#e5383b' }).catch(() => {});
  chrome.action.setBadgeText({ tabId, text: count ? String(count) : '' }).catch(() => {});
}

function headerValue(headers, name) {
  const h = (headers || []).find((x) => x.name.toLowerCase() === name);
  return h ? h.value : '';
}

function sizeFromHeaders(headers) {
  const range = headerValue(headers, 'content-range'); // bytes 0-100/12345
  const m = range.match(/\/(\d+)\s*$/);
  if (m) return Number(m[1]);
  const len = Number(headerValue(headers, 'content-length'));
  return len || 0;
}

async function addItem(tabId, data) {
  if (tabId < 0) return;
  const state = await getTab(tabId);
  const existing = state.items[data.url];
  if (existing) {
    // Atualiza informações que possam ter faltado na primeira vez.
    if (!existing.size && data.size) existing.size = data.size;
    if (!existing.referer && data.referer) existing.referer = data.referer;
  } else {
    // Arquivos muito pequenos costumam ser prévias/anúncios/pedaços.
    if (data.type === 'file' && data.size && data.size < 100 * 1024) return;
    state.items[data.url] = { ...data, detectedAt: Date.now() };
  }
  try {
    const tab = await chrome.tabs.get(tabId);
    state.title = tab.title;
    state.pageUrl = tab.url;
  } catch { /* aba fechada */ }
  scheduleSave(tabId);
  updateBadge(tabId, Object.keys(state.items).length);
}

// Limpa a lista quando a aba navega para outra página.
chrome.webRequest.onBeforeRequest.addListener(
  (details) => { if (details.tabId >= 0) clearTab(details.tabId); },
  { urls: ['<all_urls>'], types: ['main_frame'] },
);

// Detecta vídeos pelo tráfego de rede (vale para iframes também).
chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0 || details.statusCode >= 400) return;
    const ct = headerValue(details.responseHeaders, 'content-type');
    const type = classifyMedia(details.url, ct);
    if (!type) return;
    addItem(details.tabId, {
      url: details.url,
      type,
      size: type === 'file' ? sizeFromHeaders(details.responseHeaders) : 0,
      contentType: ct,
      referer: details.initiator ? `${details.initiator}/` : '',
      frameId: details.frameId,
      source: 'network',
    });
  },
  { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other', 'object'] },
  ['responseHeaders'],
);

chrome.tabs.onRemoved.addListener((tabId) => clearTab(tabId, { removed: true }));

// Mantém o selo correto ao trocar de aba / recarregar o worker.
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  const state = await getTab(tabId);
  updateBadge(tabId, Object.keys(state.items).length);
});

// ---------------------------------------------------------------------------
// Mensagens do popup / página de download
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handle(msg, sender).then(sendResponse, (err) => sendResponse({ error: String(err?.message || err) }));
  return true; // resposta assíncrona
});

async function openDownloader(item, title, pageUrl, openerTab) {
  const jobId = crypto.randomUUID();
  await chrome.storage.session.set({
    [`job_${jobId}`]: {
      type: item.type,
      url: item.url,
      size: item.size || 0,
      ext: item.type === 'file' ? extFromUrl(item.url, 'mp4') : 'mp4',
      referer: item.referer || pageUrl,
      title,
      pageUrl,
    },
  });
  const props = { url: chrome.runtime.getURL(`downloader.html?job=${jobId}`) };
  if (openerTab) {
    props.index = openerTab.index + 1;
    props.openerTabId = openerTab.id;
  }
  await chrome.tabs.create(props);
  return { jobId };
}

/**
 * Descobre qual vídeo baixar quando o usuário clica no botão flutuante.
 * 1) <video src="http..."> direto → usa esse endereço.
 * 2) Senão (players com blob:/MSE, ex.: HLS) → usa o que foi detectado na rede
 *    pelo MESMO frame do vídeo; se não houver, qualquer um da aba.
 *    Preferência: HLS detectado primeiro (normalmente a playlist master, que
 *    traz todas as qualidades); depois o maior arquivo.
 */
function pickForVideo(items, src, frameId, frameUrl) {
  if (src && /^https?:/i.test(src)) {
    const known = items.find((i) => i.url === src);
    if (known) return known;
    return { url: src, type: classifyMedia(src) || 'file', size: 0, referer: frameUrl };
  }
  const usable = items.filter((i) => i.type !== 'dash');
  const sameFrame = usable.filter((i) => i.frameId === frameId);
  const pool = sameFrame.length ? sameFrame : usable;
  const hls = pool.filter((i) => i.type === 'hls').sort((a, b) => a.detectedAt - b.detectedAt);
  if (hls.length) return hls[0];
  const files = pool.filter((i) => i.type === 'file').sort((a, b) => (b.size || 0) - (a.size || 0));
  return files[0] || null;
}

async function handle(msg, sender = {}) {
  switch (msg.cmd) {
    case 'getItems': {
      const state = await getTab(msg.tabId);
      const items = Object.values(state.items).sort((a, b) => a.detectedAt - b.detectedAt);
      return { items, title: state.title, pageUrl: state.pageUrl };
    }
    case 'addScanned': {
      for (const it of msg.items) {
        const type = classifyMedia(it.url);
        if (type) {
          await addItem(msg.tabId, {
            url: it.url, type, size: 0, contentType: '', referer: it.referer, source: 'scan',
          });
        }
      }
      return handle({ cmd: 'getItems', tabId: msg.tabId });
    }
    // Os dois tipos abrem a página de download da extensão. Arquivos diretos
    // não usam chrome.downloads porque o gerenciador de downloads do Chrome
    // ignora as regras de Referer, e muitos sites bloqueiam sem ele.
    case 'downloadFile':
    case 'downloadHls': {
      const { item, title, pageUrl } = msg;
      return openDownloader(item, title, pageUrl);
    }
    // Clique no botão flutuante (content.js) sobre um <video>.
    case 'floatDownload': {
      const tab = sender.tab;
      if (!tab) throw new Error('Aba desconhecida.');
      const state = await getTab(tab.id);
      const items = Object.values(state.items);
      const item = pickForVideo(items, msg.src, sender.frameId, sender.url);
      if (!item) return { error: 'Dê play no vídeo primeiro e tente de novo.' };
      return openDownloader(item, tab.title || state.title || 'video', tab.url, tab);
    }
    default:
      throw new Error(`Comando desconhecido: ${msg.cmd}`);
  }
}
