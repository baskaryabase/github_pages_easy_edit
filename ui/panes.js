'use strict';
// Resizable panes (sidebar | editor | preview) and the preview's screen sizes and full screen mode.
// Sizes are remembered per computer in localStorage.
(() => {
  const $ = (id) => document.getElementById(id);
  const layout = $('layout');
  const load = (k, d) => { try { return { ...d, ...JSON.parse(localStorage.getItem(k) || '{}') }; } catch { return d; } };
  const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } };
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  // Drag helper: onMove(dx, dy) while the pointer is down. Iframes ignore the mouse meanwhile,
  // otherwise the preview would swallow the drag.
  function draggable(el, { start, move, end, cls = '' }) {
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      const x0 = e.clientX, y0 = e.clientY;
      const ctx = start ? start(e) : {};
      document.body.classList.add('resizing', ...(cls ? [cls] : []));
      el.classList.add('dragging');
      const onMove = (ev) => move(ev.clientX - x0, ev.clientY - y0, ctx);
      const onUp = () => {
        el.removeEventListener('pointermove', onMove);
        el.removeEventListener('pointerup', onUp);
        el.removeEventListener('pointercancel', onUp);
        document.body.classList.remove('resizing', 'resizing-dev');
        el.classList.remove('dragging');
        if (end) end(ctx);
      };
      el.addEventListener('pointermove', onMove);
      el.addEventListener('pointerup', onUp);
      el.addEventListener('pointercancel', onUp);
    });
  }

  // ---------- panes ----------
  const SIDE = [170, 420], ED_MIN = 300, PREVIEW_MIN = 260, SPLITTERS = 10;
  const panes = load('pk.panes', { side: null, ed: null, edWide: null });
  const isWide = () => layout.classList.contains('wide');

  function applyPanes() {
    const total = layout.clientWidth;
    const side = panes.side ? clamp(panes.side, SIDE[0], Math.min(SIDE[1], total - SPLITTERS - ED_MIN - PREVIEW_MIN)) : null;
    const room = total - (side || 240) - SPLITTERS - PREVIEW_MIN;
    const fit = (w) => (w ? `${clamp(w, ED_MIN, Math.max(ED_MIN, room))}px` : '');
    layout.style.setProperty('--side-w', side ? `${side}px` : '');
    layout.style.setProperty('--ed-w', fit(panes.ed));
    layout.style.setProperty('--ed-wide', fit(panes.edWide));
    for (const n of ['--side-w', '--ed-w', '--ed-wide']) if (!layout.style.getPropertyValue(n)) layout.style.removeProperty(n);
  }

  const sidebar = document.querySelector('.sidebar');
  const editor = document.querySelector('.editor');
  draggable($('split-side'), {
    start: () => ({ w: sidebar.getBoundingClientRect().width }),
    move: (dx, _dy, c) => { panes.side = Math.round(c.w + dx); applyPanes(); },
    end: () => save('pk.panes', panes),
  });
  draggable($('split-editor'), {
    start: () => ({ w: editor.getBoundingClientRect().width, key: isWide() ? 'edWide' : 'ed' }),
    move: (dx, _dy, c) => { panes[c.key] = Math.round(c.w + dx); applyPanes(); },
    end: () => save('pk.panes', panes),
  });
  // Double-click: back to the default width.
  $('split-side').addEventListener('dblclick', () => { panes.side = null; applyPanes(); save('pk.panes', panes); });
  $('split-editor').addEventListener('dblclick', () => { panes[isWide() ? 'edWide' : 'ed'] = null; applyPanes(); save('pk.panes', panes); });
  window.addEventListener('resize', applyPanes);
  applyPanes();

  // ---------- preview screen size ----------
  // mode 'fit': the page fills the pane. 'responsive': any size, dragged at the edges or typed in.
  // 'WxH': a fixed device size. Sizes bigger than the pane are shrunk to fit, like Chrome DevTools.
  const dev = load('pk.preview', { mode: 'fit', w: 390, h: 844, rotated: false });
  const stage = $('preview-stage'), box = $('device-box'), device = $('device');
  const sel = $('dev-select'), inW = $('dev-w'), inH = $('dev-h');
  let scale = 1, frozenScale = null;

  function size() {
    if (dev.mode === 'responsive') return { w: dev.w, h: dev.h };
    const [w, h] = dev.mode.split('x').map(Number);
    return dev.rotated ? { w: h, h: w } : { w, h };
  }

  function layoutDevice() {
    const fit = dev.mode === 'fit';
    stage.classList.toggle('framed', !fit);
    stage.classList.toggle('resizable', dev.mode === 'responsive');
    inW.disabled = inH.disabled = dev.mode !== 'responsive';
    $('dev-rotate').disabled = fit;
    if (fit) {
      box.style.width = box.style.height = device.style.width = device.style.height = device.style.transform = '';
      inW.value = stage.clientWidth; inH.value = stage.clientHeight;
      $('dev-zoom').textContent = '';
      return;
    }
    const { w, h } = size();
    const availW = stage.clientWidth - 32 - 12, availH = stage.clientHeight - 32 - 12;
    scale = frozenScale || clamp(Math.min(availW / w, availH / h, 1), 0.1, 1);
    device.style.width = `${w}px`;
    device.style.height = `${h}px`;
    device.style.transform = scale < 1 ? `scale(${scale})` : '';
    box.style.width = `${Math.round(w * scale)}px`;
    box.style.height = `${Math.round(h * scale)}px`;
    if (document.activeElement !== inW) inW.value = w;
    if (document.activeElement !== inH) inH.value = h;
    $('dev-zoom').textContent = scale < 1 ? `${Math.round(scale * 100)}%` : '';
  }

  function setMode(mode) {
    if (mode === 'responsive' && dev.mode !== 'responsive' && dev.mode !== 'fit') Object.assign(dev, size()); // start from the device shown
    if (mode === 'responsive' && dev.mode === 'fit') Object.assign(dev, { w: Math.min(stage.clientWidth - 44, 1280), h: Math.min(stage.clientHeight - 44, 900) });
    if (mode !== dev.mode) dev.rotated = false;
    dev.mode = mode;
    sel.value = mode;
    save('pk.preview', dev);
    layoutDevice();
  }
  sel.addEventListener('change', () => setMode(sel.value));
  $('dev-rotate').addEventListener('click', () => {
    if (dev.mode === 'responsive') Object.assign(dev, { w: dev.h, h: dev.w }); else dev.rotated = !dev.rotated;
    save('pk.preview', dev);
    layoutDevice();
  });
  for (const [input, key] of [[inW, 'w'], [inH, 'h']]) {
    input.addEventListener('change', () => {
      const v = Number(input.value);
      if (v >= 200 && v <= 3840) { dev[key] = Math.round(v); save('pk.preview', dev); }
      layoutDevice();
    });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') input.blur(); });
  }

  // Responsive mode: drag the right edge, bottom edge or corner. The page is centred, so the
  // right edge moves by half the width change, as in Chrome.
  for (const handle of document.querySelectorAll('.dev-handle')) {
    const edge = handle.dataset.edge;
    draggable(handle, {
      cls: 'resizing-dev',
      start: () => { frozenScale = scale; return { w: dev.w, h: dev.h }; },
      move: (dx, dy, c) => {
        if (edge.includes('r')) dev.w = Math.round(clamp(c.w + (2 * dx) / scale, 200, 3840));
        if (edge.includes('b')) dev.h = Math.round(clamp(c.h + dy / scale, 200, 3840));
        layoutDevice();
      },
      end: () => { frozenScale = null; save('pk.preview', dev); layoutDevice(); },
    });
  }

  new ResizeObserver(() => { if (!frozenScale) layoutDevice(); }).observe(stage);
  sel.value = dev.mode;
  if (sel.value !== dev.mode) dev.mode = 'fit'; // a size from an older version that is not in the list
  layoutDevice();

  // ---------- full screen ----------
  const pane = $('preview-pane'), full = $('preview-full');
  full.addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else pane.requestFullscreen().catch(() => { /* not allowed */ });
  });
  document.addEventListener('fullscreenchange', () => {
    const on = document.fullscreenElement === pane;
    full.textContent = on ? '✕ Exit full screen' : '⛶ Full screen';
    full.title = on ? 'Back to the editor (Esc)' : 'Show the preview on the whole screen (Esc to leave)';
  });
})();
