/**
 * PageHold — Layout Stabilizer v1.4
 * Desktop + mobile (Chrome/Edge desktop, Edge Android, Firefox desktop/Android).
 *
 * Two parts:
 *   1. Hold   — loading overlay until the page is ready (unchanged behaviour from v1.3).
 *   2. Guard  — blocks a click/tap that lands where content just moved, so a late-loading
 *               banner or button can't steal the tap. Works for mouse, touch and pen.
 *
 * Settings live in extension storage (shared across all sites):
 *   pagehold_enabled  (default true)  — master switch
 *   pagehold_guard    (default true)  — tap guard on/off
 */

(function PageHold() {
  'use strict';

  // ── Skip non-content pages ──────────────────────────────────────────────
  const proto = location.protocol;
  if (proto !== 'http:' && proto !== 'https:') return;

  // ── Skip localhost / local dev automatically ────────────────────────────
  const host = location.hostname;
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host.endsWith('.local') ||
    host.endsWith('.localhost')
  ) return;

  const api = (typeof browser !== 'undefined' && browser.storage) ? browser : chrome;

  // ── Configuration ───────────────────────────────────────────────────────
  const TIMERS = {
    PRIMARY: 3000,      // Primary timeout (normal case)
    SECONDARY: 5000,    // Secondary safety net
    ABSOLUTE: 8000      // Absolute maximum hold time
  };

  const GUARD = {
    WINDOW_MS: 650,        // A tap this soon after a shift (at that spot) is blocked
    INPUT_GRACE_MS: 500,   // Shifts this soon after the user's own input are expected, not blocked
    MIN_MOVE_PX: 6,        // Smaller moves are ignored
    HIT_PAD_PX: 24,        // Finger-size padding around a shifted region
    TOAST_MS: 1600,
    SAMPLE_GRID_X: 4,      // Fallback sampler: points across the viewport
    SAMPLE_GRID_Y: 7,      // Fallback sampler: points down the viewport
    MAX_REGIONS: 12
  };

  // ── Shared state (declared up front so no handler hits an uninitialised binding) ──
  let revealed = false;
  let progress = 0;
  let rafId = null;
  let primaryTimer = null;
  let secondaryTimer = null;
  let absoluteTimer = null;
  let mutationObs = null;
  let perfObs = null;
  let interactionTimer = null;
  let holdStarted = false;

  let guardOn = false;
  let lastShiftTime = -Infinity;
  let shiftRegions = [];         // [{t, left, top, right, bottom}] in viewport coords at shift time
  let lastUserInputTime = -Infinity;
  let pointerDownTime = -Infinity;
  let guardStarted = false;

  // ── Read settings, then start ───────────────────────────────────────────
  function readSettings(cb) {
    let done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      cb({
        enabled: !res || res.pagehold_enabled !== false,
        guard: !res || res.pagehold_guard !== false
      });
    };
    try {
      const maybe = api.storage.local.get(['pagehold_enabled', 'pagehold_guard'], finish);
      if (maybe && typeof maybe.then === 'function') maybe.then(finish, () => finish(null));
    } catch (e) {
      finish(null);
    }
  }

  // Run once <html> exists (it can be missing for a moment at document_start)
  function whenRoot(fn) {
    if (document.documentElement) return fn();
    const obs = new MutationObserver(() => {
      if (document.documentElement) { obs.disconnect(); fn(); }
    });
    obs.observe(document, { childList: true });
  }

  readSettings((s) => {
    if (!s.enabled) return;
    whenRoot(() => {
      try { startHold(); } catch (e) { revealed = true; }
      if (s.guard) startGuard();
    });
  });

  // Live updates from the popup (replaces the v1.3 background broadcast)
  try {
    api.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.pagehold_enabled) {
        const on = changes.pagehold_enabled.newValue !== false;
        if (!on) {
          reveal('user-disabled');
          guardOn = false;
        } else {
          readSettings((s) => { if (s.guard) whenRoot(startGuard); guardOn = s.guard; });
        }
      }
      if (changes.pagehold_guard) {
        const g = changes.pagehold_guard.newValue !== false;
        if (g) whenRoot(startGuard);
        guardOn = g;
      }
    });
  } catch (e) { /* storage events unavailable */ }

  // ════════════════════════════════════════════════════════════════════════
  // PART 1 — HOLD
  // ════════════════════════════════════════════════════════════════════════

  const HOLD_CSS = `
    #pagehold-overlay {
      position: fixed;
      inset: 0;
      z-index: 2147483647;
      background: #2a2a2e;
      display: grid;
      place-items: center;
      opacity: 1;
      transition: opacity 0.4s ease;
    }
    #pagehold-overlay.pagehold-reveal { opacity: 0; pointer-events: none; }
    #pagehold-overlay .pagehold-inner { display: grid; justify-items: center; }
    .pagehold-logo {
      width: 56px; height: 56px;
      background: linear-gradient(135deg, #1e3a8a, #4c1d95);
      border-radius: 14px;
      display: grid; place-items: center;
      box-shadow: 0 0 40px rgba(99, 102, 241, 0.28);
      margin-bottom: 20px;
    }
    .pagehold-logo svg {
      width: 32px; height: 32px;
      stroke: #a5b4fc; fill: none; stroke-width: 2;
      stroke-linecap: round; stroke-linejoin: round;
      animation: pagehold-rock 3s ease-in-out infinite;
    }
    @keyframes pagehold-rock {
      0%, 40% { transform: rotate(0deg); }
      50%, 90% { transform: rotate(180deg); }
      100% { transform: rotate(180deg); }
    }
    .pagehold-bar-wrap {
      width: 160px; height: 3px;
      background: rgba(255, 255, 255, 0.12);
      border-radius: 99px; overflow: hidden; margin-bottom: 12px;
    }
    .pagehold-bar {
      height: 100%; width: 0%;
      background: linear-gradient(90deg, #6366f1, #a78bfa);
      border-radius: 99px; transition: width 0.3s ease;
    }
    .pagehold-label {
      font-family: 'Courier New', monospace;
      font-size: 11px; letter-spacing: 0.12em; text-transform: uppercase;
      color: rgba(255, 255, 255, 0.4);
    }
    #pagehold-toast {
      position: fixed;
      left: 50%; bottom: calc(24px + env(safe-area-inset-bottom, 0px));
      transform: translateX(-50%) translateY(8px);
      z-index: 2147483647;
      max-width: calc(100vw - 32px);
      padding: 10px 14px;
      border-radius: 10px;
      background: rgba(30, 27, 75, 0.94);
      color: #e0e7ff;
      font: 500 13px/1.35 -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      box-shadow: 0 6px 24px rgba(0, 0, 0, 0.35);
      opacity: 0;
      pointer-events: none;
      transition: opacity 0.18s ease, transform 0.18s ease;
    }
    #pagehold-toast.pagehold-show { opacity: 1; transform: translateX(-50%) translateY(0); }
  `;

  function injectStyles() {
    if (!document.documentElement || document.getElementById('pagehold-styles')) return;
    const styleElement = document.createElement('style');
    styleElement.id = 'pagehold-styles';
    styleElement.textContent = HOLD_CSS;
    (document.head || document.documentElement).appendChild(styleElement);
  }

  function createOverlay() {
    if (revealed || document.getElementById('pagehold-overlay')) return;
    const overlay = document.createElement('div');
    overlay.id = 'pagehold-overlay';
    overlay.innerHTML = `
      <div class="pagehold-inner">
        <div class="pagehold-logo">
          <svg viewBox="0 0 24 24">
            <path d="M5 2h14M5 22h14M7 2v5l5 5-5 5v5M17 2v5l-5 5 5 5v5"/>
          </svg>
        </div>
        <div class="pagehold-bar-wrap">
          <div class="pagehold-bar" id="pagehold-bar"></div>
        </div>
        <div class="pagehold-label" id="pagehold-label">Waiting for page…</div>
      </div>
    `;
    (document.body || document.documentElement).prepend(overlay);
  }

  function setProgress(pct, label) {
    progress = Math.max(progress, pct);
    const bar = document.getElementById('pagehold-bar');
    const lbl = document.getElementById('pagehold-label');
    if (bar) bar.style.width = progress + '%';
    if (lbl && label) lbl.textContent = label;
  }

  function startCrawl(target) {
    cancelAnimationFrame(rafId);
    let fake = progress;
    function tick() {
      if (fake < target && !revealed) {
        fake += (target - fake) * 0.05;
        setProgress(fake);
        rafId = requestAnimationFrame(tick);
      }
    }
    rafId = requestAnimationFrame(tick);
  }

  function reveal(reason) {
    if (revealed) return;
    revealed = true;

    cancelAnimationFrame(rafId);
    clearTimeout(primaryTimer);
    clearTimeout(secondaryTimer);
    clearTimeout(absoluteTimer);
    clearTimeout(interactionTimer);
    if (mutationObs) mutationObs.disconnect();
    if (perfObs) perfObs.disconnect();

    setProgress(100, 'Ready');

    setTimeout(() => {
      const overlay = document.getElementById('pagehold-overlay');
      if (!overlay) return;
      overlay.classList.add('pagehold-reveal');
      const remove = () => { if (overlay.parentNode) overlay.parentNode.removeChild(overlay); };
      overlay.addEventListener('transitionend', remove, { once: true });
      setTimeout(remove, 500); // backup if transitionend never fires
      // Styles stay: the tap-guard toast uses them.
    }, 180);
  }

  function startHold() {
    if (holdStarted) return;
    holdStarted = true;

    // Settings arrived after the DOM was already parsed → nothing left to hold.
    if (document.readyState !== 'loading') {
      revealed = true;
      injectStyles();
      return;
    }

    injectStyles();

    if (document.body) {
      createOverlay();
    } else {
      new MutationObserver((_, obs) => {
        if (document.body) {
          createOverlay();
          obs.disconnect();
        }
      }).observe(document.documentElement, { childList: true });
    }

    startCrawl(60);

    primaryTimer = setTimeout(() => reveal('primary-timeout'), TIMERS.PRIMARY);
    secondaryTimer = setTimeout(() => {
      if (!revealed) console.warn('[PageHold] Secondary timeout triggered');
      reveal('secondary-timeout');
    }, TIMERS.SECONDARY);
    absoluteTimer = setTimeout(() => {
      if (!revealed) console.error('[PageHold] Absolute timeout triggered - forcing reveal');
      reveal('absolute-timeout');
    }, TIMERS.ABSOLUTE);

    document.addEventListener('DOMContentLoaded', () => {
      setProgress(80, 'Almost ready…');
      reveal('dom-content-loaded');
    }, { once: true });

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) reveal('visibility-change');
    }, { once: true });

    // User is trying to interact during the hold — give the page 2 s more, then reveal
    function handleInteraction() {
      if (revealed || interactionTimer) return;
      interactionTimer = setTimeout(() => reveal('user-interaction'), 2000);
    }
    document.addEventListener('pointerdown', handleInteraction, { once: true, capture: true });
    document.addEventListener('keydown', handleInteraction, { once: true, capture: true });

    if (document.body) {
      let mutationCount = 0;
      mutationObs = new MutationObserver(() => {
        mutationCount++;
        if (mutationCount > 50 && !revealed) setProgress(70, 'Rendering…');
        if (mutationCount > 100 && !revealed) reveal('mutation-threshold');
      });
      mutationObs.observe(document.body, { childList: true, subtree: true });
    }

    if (supportsLayoutShift()) {
      try {
        perfObs = new PerformanceObserver((list) => {
          if (list.getEntries().length > 0 && !revealed) setProgress(75, 'Stabilizing…');
        });
        perfObs.observe({ type: 'layout-shift' });
      } catch (e) { perfObs = null; }
    }
  }

  // ════════════════════════════════════════════════════════════════════════
  // PART 2 — TAP GUARD
  // ════════════════════════════════════════════════════════════════════════

  function supportsLayoutShift() {
    try {
      return typeof PerformanceObserver !== 'undefined' &&
        Array.isArray(PerformanceObserver.supportedEntryTypes) &&
        PerformanceObserver.supportedEntryTypes.indexOf('layout-shift') !== -1;
    } catch (e) {
      return false;
    }
  }

  function now() { return performance.now(); }

  function recordShift(rects, t) {
    if (t - lastUserInputTime < GUARD.INPUT_GRACE_MS) return; // user caused it (opened a menu etc.)
    lastShiftTime = Math.max(lastShiftTime, t);
    for (const r of rects) {
      shiftRegions.push({ t, left: r.left, top: r.top, right: r.right, bottom: r.bottom });
    }
    const cutoff = now() - GUARD.WINDOW_MS * 2;
    shiftRegions = shiftRegions.filter((r) => r.t >= cutoff).slice(-GUARD.MAX_REGIONS);
  }

  function unionRect(a, b) {
    return {
      left: Math.min(a.left, b.left),
      top: Math.min(a.top, b.top),
      right: Math.max(a.right, b.right),
      bottom: Math.max(a.bottom, b.bottom)
    };
  }

  // Tap point is inside (or within finger-reach of) something that just moved
  function tapHitsShift(x, y, since) {
    for (const r of shiftRegions) {
      if (r.t < since) continue;
      if (
        x >= r.left - GUARD.HIT_PAD_PX && x <= r.right + GUARD.HIT_PAD_PX &&
        y >= r.top - GUARD.HIT_PAD_PX && y <= r.bottom + GUARD.HIT_PAD_PX
      ) return true;
    }
    return false;
  }

  // ── Detector A: Layout Instability API (Chromium: Chrome, Edge desktop + Android) ──
  function startLayoutShiftDetector() {
    try {
      const obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.hadRecentInput) continue;
          const rects = [];
          for (const src of entry.sources || []) {
            const cur = src.currentRect;
            const prev = src.previousRect;
            if (!cur || !prev) continue;
            const dx = Math.abs(cur.x - prev.x);
            const dy = Math.abs(cur.y - prev.y);
            if (dx < GUARD.MIN_MOVE_PX && dy < GUARD.MIN_MOVE_PX) continue;
            // Union of where it was (what the user aimed at) and where it went
            rects.push(unionRect(prev, cur));
          }
          if (rects.length) recordShift(rects, entry.startTime);
        }
      });
      obs.observe({ type: 'layout-shift' });
      return true;
    } catch (e) {
      return false;
    }
  }

  // ── Detector B: position sampler (Firefox, Safari — no Layout Instability API) ──
  // Tracks elements under a grid of viewport points. An element counts as shifted only if
  // it moved in BOTH viewport and page coordinates — so plain scrolling and fixed/sticky
  // headers during scrolling are ignored.
  function startSamplerDetector() {
    let tracked = new Map();   // Element -> {vx, vy, px, py}
    let scheduled = false;

    function gridElements() {
      const w = window.innerWidth;
      const h = window.innerHeight;
      const set = new Set();
      for (let i = 0; i < GUARD.SAMPLE_GRID_X; i++) {
        for (let j = 0; j < GUARD.SAMPLE_GRID_Y; j++) {
          const x = Math.round(((i + 0.5) / GUARD.SAMPLE_GRID_X) * w);
          const y = Math.round(((j + 0.5) / GUARD.SAMPLE_GRID_Y) * h);
          const el = document.elementFromPoint(x, y);
          if (!el || el === document.documentElement || el === document.body) continue;
          if (el.id === 'pagehold-overlay' || el.closest('#pagehold-overlay')) continue;
          set.add(el);
          const actionable = el.closest('a,button,[role="button"],input,select,textarea,label,summary,[onclick],[tabindex]');
          if (actionable && actionable !== el) set.add(actionable);
        }
      }
      return set;
    }

    function sample() {
      scheduled = false;
      if (!guardOn || !document.body) return;
      const sx = window.scrollX;
      const sy = window.scrollY;
      const t = now();
      const moved = [];
      const next = new Map();

      // Re-measure everything previously tracked, then add new grid hits
      const els = new Set(tracked.keys());
      for (const el of gridElements()) els.add(el);

      for (const el of els) {
        if (!el.isConnected) continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        const pos = { vx: r.left, vy: r.top, px: r.left + sx, py: r.top + sy, w: r.width, h: r.height };
        const prev = tracked.get(el);
        if (prev) {
          const vMove = Math.max(Math.abs(pos.vx - prev.vx), Math.abs(pos.vy - prev.vy));
          const pMove = Math.max(Math.abs(pos.px - prev.px), Math.abs(pos.py - prev.py));
          if (vMove >= GUARD.MIN_MOVE_PX && pMove >= GUARD.MIN_MOVE_PX) {
            // Union of where it was (what the user aimed at) and where it went
            moved.push(unionRect(
              { left: prev.vx, top: prev.vy, right: prev.vx + prev.w, bottom: prev.vy + prev.h },
              r
            ));
          }
        }
        // Keep only what is on or near the screen
        if (r.bottom > -200 && r.top < window.innerHeight + 200) next.set(el, pos);
      }
      tracked = next;
      if (moved.length) recordShift(moved, t);
    }

    function schedule() {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => requestAnimationFrame(sample)); // after layout + paint
    }

    const mo = new MutationObserver(schedule);
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null;

    function attach() {
      mo.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['style', 'class', 'src', 'srcset', 'width', 'height', 'hidden']
      });
      if (ro && document.body) ro.observe(document.body);
      // Image / iframe / font loads change layout without touching the DOM
      document.addEventListener('load', schedule, true);
      if (document.fonts && document.fonts.addEventListener) {
        document.fonts.addEventListener('loadingdone', schedule);
      }
      window.addEventListener('resize', schedule, { passive: true });
      // Scroll does not count as a shift, but refresh the baseline so new content is tracked
      window.addEventListener('scroll', schedule, { passive: true });
      schedule();
    }

    if (document.body) attach();
    else document.addEventListener('DOMContentLoaded', attach, { once: true });
  }

  // ── Toast ───────────────────────────────────────────────────────────────
  let toastTimer = null;
  function showToast(text) {
    injectStyles();
    let toast = document.getElementById('pagehold-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'pagehold-toast';
      toast.setAttribute('role', 'status');
      toast.setAttribute('aria-live', 'polite');
      (document.body || document.documentElement).appendChild(toast);
    }
    toast.textContent = text;
    // force reflow so the transition runs every time
    void toast.offsetWidth;
    toast.classList.add('pagehold-show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('pagehold-show'), GUARD.TOAST_MS);
  }

  // ── Guard handlers ──────────────────────────────────────────────────────
  function startGuard() {
    guardOn = true;
    if (guardStarted) return;
    guardStarted = true;

    if (!(supportsLayoutShift() && startLayoutShiftDetector())) {
      startSamplerDetector();
    }

    // Record the user's own input so shifts they caused (menus, accordions) are not blocked
    const markInput = () => { lastUserInputTime = now(); };
    window.addEventListener('keydown', markInput, true);
    window.addEventListener('pointerup', markInput, true);

    window.addEventListener('pointerdown', () => { pointerDownTime = now(); }, true);

    let blockedPointerUntil = 0;

    function shouldBlock(e) {
      if (!guardOn) return false;
      if (e.isTrusted === false) return false;       // page-generated events
      if (e.detail === 0 && e.type === 'click') return false; // keyboard-activated click
      const t = now();
      // Look back from the moment the finger/mouse went down (reaction time), or the click itself
      const anchor = Math.min(t, pointerDownTime > t - 1500 ? pointerDownTime : t);
      const since = anchor - GUARD.WINDOW_MS;
      if (lastShiftTime < since) return false;
      return tapHitsShift(e.clientX, e.clientY, since);
    }

    function block(e) {
      e.preventDefault();
      e.stopImmediatePropagation();
      e.stopPropagation();
    }

    // Some sites act on pointerup/touchend instead of click; guard those too.
    window.addEventListener('pointerup', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      if (shouldBlock(e)) {
        blockedPointerUntil = now() + 800;
        block(e);
      }
    }, true);

    window.addEventListener('click', (e) => {
      if (e.button !== 0) return;
      if (now() < blockedPointerUntil || shouldBlock(e)) {
        blockedPointerUntil = 0;
        block(e);
        // A fresh shift is now "old" for the next tap at this spot
        shiftRegions = [];
        lastShiftTime = -Infinity;
        showToast('PageHold blocked that tap — the page moved. Tap again.');
      }
    }, true);
  }
})();
