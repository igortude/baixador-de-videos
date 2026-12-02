// Botão flutuante "Baixar vídeo" que aparece ao passar o mouse sobre um <video>.
// Roda em todas as páginas e em todos os iframes (players embutidos).
(() => {
  if (window.__baixadorFloat) return;
  window.__baixadorFloat = true;

  const MIN_W = 200;   // ignora vídeos pequenos (miniaturas, anúncios)
  const MIN_H = 110;
  const MARGIN = 10;
  const HIDE_DELAY = 700;
  const IDLE_MS = 2500;  // some após o mouse ficar parado (como os controles do player)

  let enabled = true;
  let host = null;
  let btn = null;
  let label = null;
  let current = null;   // <video> sob o mouse
  let hideTimer = 0;
  let resetTimer = 0;
  let idleTimer = 0;
  let overButton = false;
  let busy = false;
  let mouseX = -1;
  let mouseY = -1;
  let frameRequested = false;
  let pointerInside = false;

  // ------------------------------------------------------------ preferências
  chrome.storage.local.get({ floatButton: true }).then((v) => {
    enabled = v.floatButton !== false;
    if (!enabled) hide(true);
  }).catch(() => {});
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.floatButton) {
      enabled = changes.floatButton.newValue !== false;
      if (!enabled) hide(true);
    }
  });

  // ---------------------------------------------------------------- interface
  const ICON = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M11 3h2v9.6l3.3-3.3 1.4 1.4L12 16.4l-5.7-5.7 1.4-1.4L11 12.6V3zM5 19h14v2H5z"/></svg>';

  function build() {
    host = document.createElement('baixador-de-videos-btn');
    host.style.cssText = 'all:initial;position:fixed;top:0;left:0;z-index:2147483647;display:none;pointer-events:auto;';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        button {
          all: initial;
          display: inline-flex;
          align-items: center;
          gap: 6px;
          padding: 7px 12px 7px 10px;
          border-radius: 999px;
          background: rgba(229, 56, 59, .95);
          color: #fff;
          font: 600 13px/1 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
          box-shadow: 0 2px 10px rgba(0,0,0,.35);
          cursor: pointer;
          user-select: none;
          white-space: nowrap;
          opacity: 0;
          transform: translateY(-4px);
          transition: opacity .15s, transform .15s, background .15s;
        }
        button.show { opacity: 1; transform: none; }
        button:hover { background: #c92a2d; }
        button.busy { background: #555; cursor: progress; }
        button.ok { background: #2f9e44; }
        button.err { background: #333; }
        svg { flex: none; }
      </style>
      <button type="button" title="Baixar este vídeo (Baixador de Vídeos)">${ICON}<span>Baixar vídeo</span></button>`;
    btn = root.querySelector('button');
    label = root.querySelector('span');

    // Impede que o player receba o clique (pausar/tela cheia etc.).
    for (const ev of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'dblclick', 'touchstart', 'contextmenu']) {
      btn.addEventListener(ev, (e) => e.stopPropagation());
    }
    btn.addEventListener('click', onClick);
    btn.addEventListener('mouseenter', () => { overButton = true; clearTimeout(hideTimer); });
    btn.addEventListener('mouseleave', () => { overButton = false; armIdle(); });
    attachHost();
  }

  function attachHost() {
    // Em tela cheia só o elemento em tela cheia é desenhado: o botão precisa
    // estar dentro dele (não funciona quando o próprio <video> é a tela cheia).
    const fs = document.fullscreenElement;
    const parent = fs && fs.tagName !== 'VIDEO' ? fs : document.documentElement;
    if (host && host.parentNode !== parent) parent.appendChild(host);
  }

  function setState(text, cls = '') {
    label.textContent = text;
    btn.className = `show ${cls}`.trim();
  }

  function position(rect) {
    const w = btn.offsetWidth || 130;
    let left = rect.right - w - MARGIN;
    let top = rect.top + MARGIN;
    left = Math.max(4, Math.min(left, window.innerWidth - w - 4));
    top = Math.max(4, Math.min(top, window.innerHeight - 40));
    host.style.left = `${Math.round(left)}px`;
    host.style.top = `${Math.round(top)}px`;
  }

  function show(video) {
    if (!host) build();
    attachHost();
    clearTimeout(hideTimer);
    if (current !== video && !busy) {
      label.textContent = 'Baixar vídeo';
      btn.className = '';
    }
    current = video;
    announceToParent();
    host.style.display = 'block';
    position(video.getBoundingClientRect());
    requestAnimationFrame(() => btn.classList.add('show'));
    armIdle();
  }

  // Esconde o botão se o mouse ficar parado. Essencial em tela cheia, onde o
  // vídeo ocupa a tela toda e o mouse nunca "sai" dele. Mexeu o mouse, volta.
  function armIdle() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (busy || overButton) { armIdle(); return; }
      hide(true);
    }, IDLE_MS);
  }

  function hide(now = false) {
    if (!host) return;
    clearTimeout(hideTimer);
    if (now) clearTimeout(idleTimer);
    const doHide = () => {
      if (busy) return;
      btn.classList.remove('show'); // anima a saída (opacity)
      current = null;
      overButton = false;
      announced = false;
      setTimeout(() => { if (!current) host.style.display = 'none'; }, 180);
    };
    if (now) doHide();
    else hideTimer = setTimeout(doHide, HIDE_DELAY);
  }

  // ------------------------------------------------------------- detecção
  function videoAt(x, y) {
    let best = null;
    let bestArea = Infinity;
    const videos = document.getElementsByTagName('video');
    for (let i = 0; i < videos.length; i++) {
      const v = videos[i];
      const r = v.getBoundingClientRect();
      if (r.width < MIN_W || r.height < MIN_H) continue;
      if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
      const area = r.width * r.height;
      if (area < bestArea) {
        const cs = getComputedStyle(v);
        if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) continue;
        best = v;
        bestArea = area;
      }
    }
    return best;
  }

  function check() {
    frameRequested = false;
    if (!enabled) return;
    if (!pointerInside) { if (current) hide(); return; }
    const video = videoAt(mouseX, mouseY);
    if (video) show(video);
    else if (current) hide();
  }

  function scheduleCheck() {
    if (!frameRequested) {
      frameRequested = true;
      requestAnimationFrame(check);
    }
  }

  // Iframes (players embutidos) nem sempre recebem eventos de "mouse saiu".
  // Por isso, quando um iframe mostra o botão, ele avisa a página-mãe; ao ver
  // o mouse andando FORA do iframe, a mãe manda o iframe esconder o botão.
  const MSG = '__baixadorDeVideos';
  const activeChildren = new Set();
  let announced = false;

  function announceToParent() {
    if (announced || window.parent === window) return;
    announced = true;
    try { window.parent.postMessage({ [MSG]: 'shown' }, '*'); } catch { /* ignora */ }
  }

  window.addEventListener('message', (e) => {
    const type = e.data && e.data[MSG];
    if (!type) return;
    if (type === 'shown' && e.source && e.source !== window) {
      activeChildren.add(e.source);
    } else if (type === 'hide' && e.source === window.parent) {
      announced = false; // se o mouse voltar, avisa a mãe de novo
      pointerInside = false;
      if (current) hide();
    }
  });

  window.addEventListener('mousemove', (e) => {
    mouseX = e.clientX;
    mouseY = e.clientY;
    pointerInside = true;
    if (activeChildren.size) {
      for (const w of activeChildren) {
        try { w.postMessage({ [MSG]: 'hide' }, '*'); } catch { /* ignora */ }
      }
      activeChildren.clear();
    }
    scheduleCheck();
  }, { capture: true, passive: true });

  // Mouse saiu da página/iframe. A flag evita que um mousemove processado
  // logo depois (no próximo quadro) mostre o botão de novo.
  const onLeave = () => {
    pointerInside = false;
    if (current) hide();
  };
  document.addEventListener('mouseout', (e) => { if (!e.relatedTarget) onLeave(); }, true);
  document.documentElement.addEventListener('mouseleave', onLeave);
  window.addEventListener('blur', () => { if (current && !busy) hide(); });

  window.addEventListener('scroll', () => { if (current) scheduleCheck(); }, { capture: true, passive: true });
  window.addEventListener('resize', () => { if (current) scheduleCheck(); }, { passive: true });
  document.addEventListener('fullscreenchange', () => { attachHost(); if (current) scheduleCheck(); });

  // ------------------------------------------------------------------ ação
  async function onClick(e) {
    e.preventDefault();
    e.stopPropagation();
    if (busy || !current) return;
    busy = true;
    clearTimeout(resetTimer);
    setState('Preparando…', 'busy');
    const src = current.currentSrc || current.src || current.querySelector('source')?.src || '';
    let res;
    try {
      res = await chrome.runtime.sendMessage({ cmd: 'floatDownload', src });
    } catch {
      res = { error: 'Extensão atualizada: recarregue a página (F5).' };
    }
    busy = false;
    if (res?.error) setState(res.error, 'err');
    else setState('Download aberto em nova aba ✓', 'ok');
    if (current) position(current.getBoundingClientRect());
    resetTimer = setTimeout(() => {
      if (!busy && label) { label.textContent = 'Baixar vídeo'; btn.className = current ? 'show' : ''; }
    }, 3000);
  }
})();
