// Funções compartilhadas entre o service worker, o popup e a página de download.

const VIDEO_EXT = /\.(mp4|m4v|webm|mov|mkv|flv|ogv|3gp)(?:$|[?#])/i;
const HLS_EXT = /\.m3u8(?:$|[?#])/i;
const DASH_EXT = /\.mpd(?:$|[?#])/i;
// Pedaços de streams: não interessam como "vídeo" isolado.
const SEGMENT_EXT = /\.(ts|m4s|aac|vtt|key)(?:$|[?#])/i;

/**
 * Classifica uma URL (e opcionalmente seu Content-Type) como vídeo.
 * Retorna 'hls' | 'dash' | 'file' | null.
 */
export function classifyMedia(url, contentType = '') {
  if (!/^https?:/i.test(url)) return null;
  const ct = contentType.toLowerCase();
  let path = url;
  try { path = new URL(url).pathname; } catch { /* mantém url */ }

  if (HLS_EXT.test(path) || ct.includes('mpegurl')) return 'hls';
  if (DASH_EXT.test(path) || ct.includes('dash+xml')) return 'dash';
  if (SEGMENT_EXT.test(path) || ct.includes('mp2t')) return null;
  if (VIDEO_EXT.test(path)) return 'file';
  if (ct.startsWith('video/')) return 'file';
  return null;
}

export function sanitizeFilename(name, fallback = 'video') {
  const clean = String(name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 120)
    .trim();
  return clean || fallback;
}

export function extFromUrl(url, fallback = 'mp4') {
  try {
    const m = new URL(url).pathname.match(/\.([a-z0-9]{2,4})$/i);
    if (m) return m[1].toLowerCase();
  } catch { /* ignora */ }
  return fallback;
}

export function formatBytes(n) {
  if (!n && n !== 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
}

export function formatDuration(sec) {
  if (!isFinite(sec) || sec < 0) return '--:--';
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

// ---------------------------------------------------------------------------
// Referer/Origin: muitos servidores de vídeo bloqueiam pedidos sem o Referer
// do site original (proteção contra hotlink). Usamos regras de sessão do
// declarativeNetRequest para injetar esses cabeçalhos nos pedidos feitos pela
// própria extensão (downloads e página de download).
// ---------------------------------------------------------------------------

const RULE_BASE_ID = 1000;

function hashString(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}

/**
 * Garante que pedidos da extensão para `mediaUrl` (e para o host de onde o
 * vídeo vem) levem o Referer/Origin informado.
 * @param {string} mediaUrl  URL do vídeo/playlist
 * @param {string} referer   URL a ser usada como Referer
 * @param {number[]} extraTabIds  abas de páginas da extensão que farão fetch
 */
export async function ensureRefererRule(mediaUrl, referer, extraTabIds = []) {
  if (!referer) return;
  let host;
  let origin;
  try {
    host = new URL(mediaUrl).hostname;
    origin = new URL(referer).origin;
  } catch {
    return;
  }
  // Inclui o domínio "pai" (ex.: cdn.site.com -> site.com) para cobrir
  // segmentos servidos por subdomínios irmãos.
  const parts = host.split('.');
  const domains = [host];
  if (parts.length > 2) domains.push(parts.slice(-2).join('.'));

  const headers = [
    { header: 'referer', operation: 'set', value: referer },
    { header: 'origin', operation: 'set', value: origin },
  ];
  const baseId = RULE_BASE_ID + (hashString(host) % 100000) * 3;
  const rules = [
    {
      id: baseId,
      priority: 1,
      action: { type: 'modifyHeaders', requestHeaders: headers },
      condition: { requestDomains: domains, tabIds: [-1, ...extraTabIds] },
    },
    {
      id: baseId + 1,
      priority: 1,
      action: { type: 'modifyHeaders', requestHeaders: headers },
      condition: { requestDomains: domains, initiatorDomains: [chrome.runtime.id] },
    },
  ];
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: rules.map((r) => r.id),
    addRules: rules,
  });
}
