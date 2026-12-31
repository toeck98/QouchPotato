/**
 * Experimental transparent HTML/CSS/JS player overlay (Option B / Weg 2).
 * Served at `GET /api/v1/player/overlay` and enabled via `experimental.player_html_overlay`.
 *
 * Uses a transparent root background so a WebView2 host (`WS_EX_LAYERED | WS_EX_NOACTIVATE`) can float it
 * directly on top of mpv while keeping mpv's HDR10 / Dolby Vision tone-mapping and audio bitstreaming intact.
 * Can also be opened standalone in any browser for quick visual inspection.
 */

export const HTML_OVERLAY_CSP =
  "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'";

export const HTML_OVERLAY_PAGE = `<!DOCTYPE html>
<html lang="de">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>QouchPotato HTML Player Overlay</title>
  <style>
    :root {
      --accent: #00A4DC;
      --accent-glow: rgba(0, 164, 220, 0.45);
      --surface-panel: rgba(14, 14, 16, 0.88);
      --text-primary: #F1F1F1;
      --text-secondary: #AAAAAA;
      --safe-x: clamp(20px, 4vw, 52px);
      --safe-y: clamp(16px, 3.4vh, 42px);
      --radius-pill: 9999px;
      --radius-card: 12px;
      --font-sans: system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    *, *::before, *::after { box-sizing: border-box; user-select: none; }
    html, body {
      margin: 0; padding: 0; width: 100%; height: 100%;
      background: transparent;
      color: var(--text-primary);
      font-family: var(--font-sans);
      overflow: hidden;
    }
    button { font: inherit; color: inherit; border: none; background: transparent; padding: 0; cursor: pointer; }
    .tabular-nums { font-variant-numeric: tabular-nums; }
    .hud {
      position: fixed; inset: 0;
      display: flex; flex-direction: column; justify-content: space-between;
      transition: opacity 240ms ease-out;
    }
    .hud.is-hidden { opacity: 0; pointer-events: none; }
    .hud-top {
      background: linear-gradient(180deg, rgba(0,0,0,0.84) 0%, rgba(0,0,0,0.4) 60%, transparent 100%);
      padding: var(--safe-y) var(--safe-x) 64px var(--safe-x);
      display: flex; align-items: flex-start; justify-content: space-between; gap: 20px;
    }
    .title-row { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
    .series-title { margin: 0; font-size: clamp(22px, 2.8vw, 34px); font-weight: 600; letter-spacing: -0.02em; }
    .ep-badge {
      padding: 4px 10px; border-radius: var(--radius-pill);
      background: rgba(255,255,255,0.14); border: 1px solid rgba(255,255,255,0.2);
      font-size: 12px; font-weight: 700;
    }
    .episode-subtitle { margin: 6px 0 0 0; font-size: clamp(13px, 1.4vw, 17px); color: #CCCCCC; }
    .clock-box { text-align: right; flex-shrink: 0; }
    .clock-time { font-size: clamp(18px, 2vw, 24px); font-weight: 600; }
    .clock-finish { margin-top: 4px; font-size: 12px; color: var(--text-secondary); }
    .hud-bottom {
      background: linear-gradient(0deg, rgba(0,0,0,0.92) 0%, rgba(0,0,0,0.6) 58%, transparent 100%);
      padding: 68px var(--safe-x) var(--safe-y) var(--safe-x);
      display: flex; flex-direction: column; gap: 14px;
    }
    .timeline-track {
      position: relative; width: 100%; height: 5px; border-radius: var(--radius-pill);
      background: rgba(255,255,255,0.24); transition: height 150ms ease-out;
    }
    .timeline-track.is-focused { height: 9px; }
    .timeline-buffer { position: absolute; inset: 0 auto 0 0; border-radius: var(--radius-pill); background: rgba(255,255,255,0.3); }
    .timeline-progress { position: absolute; inset: 0 auto 0 0; border-radius: var(--radius-pill); background: var(--accent); }
    .timeline-thumb {
      position: absolute; top: 50%; width: 15px; height: 15px; border-radius: 50%;
      background: var(--accent); transform: translate(-50%, -50%) scale(0);
      box-shadow: 0 0 0 4px rgba(255,255,255,0.92), 0 0 18px var(--accent-glow);
      transition: transform 150ms ease-out;
    }
    .timeline-track.is-focused .timeline-thumb { transform: translate(-50%, -50%) scale(1.08); }
    .timeline-times { display: flex; justify-content: space-between; font-size: clamp(12px, 1.3vw, 14px); color: #DDDDDD; }
    .controls-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
    .controls-group { display: flex; align-items: center; gap: clamp(6px, 1vw, 12px); }
    .tv-btn {
      display: inline-flex; align-items: center; justify-content: center; gap: 7px;
      height: 46px; min-width: 46px; padding: 0 16px; border-radius: var(--radius-pill);
      background: rgba(255,255,255,0.1); border: 1px solid rgba(255,255,255,0.14);
      backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px);
      font-size: 13.5px; font-weight: 600;
      transition: transform 160ms ease-out, background 160ms ease-out, color 160ms ease-out, box-shadow 160ms ease-out;
    }
    .tv-btn.icon-only { width: 46px; padding: 0; }
    .tv-btn.is-primary { width: 52px; height: 52px; padding: 0; }
    .tv-btn.is-focused, .tv-btn:hover {
      background: #F1F1F1; color: #0F0F0F; transform: scale(1.06);
      box-shadow: 0 10px 28px rgba(0,0,0,0.65);
    }
    .context-pill {
      position: fixed; right: var(--safe-x); bottom: 162px;
      display: none; align-items: center; gap: 10px; padding: 11px 22px;
      border-radius: var(--radius-pill); background: rgba(18,18,22,0.82);
      backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px);
      border: 1.5px solid rgba(255,255,255,0.28); font-size: 15px; font-weight: 600;
    }
    .context-pill.is-visible { display: inline-flex; }
    .side-panel {
      position: fixed; top: 0; right: 0; height: 100%; width: min(360px, 100vw);
      background: var(--surface-panel); backdrop-filter: blur(22px); -webkit-backdrop-filter: blur(22px);
      border-left: 1px solid rgba(255,255,255,0.12); box-shadow: -20px 0 60px rgba(0,0,0,0.72);
      transform: translateX(100%); transition: transform 220ms cubic-bezier(0.22, 1, 0.36, 1);
      padding: 28px 20px; display: flex; flex-direction: column; gap: 10px; overflow-y: auto;
    }
    .side-panel.is-open { transform: translateX(0); }
    .panel-title { margin: 0 0 8px 0; font-size: 20px; font-weight: 600; }
    .panel-item {
      display: flex; align-items: center; justify-content: space-between; gap: 12px;
      padding: 13px 15px; border-radius: 14px; background: rgba(255,255,255,0.06);
      text-align: left;
    }
    .panel-item.is-focused, .panel-item:hover { background: #F1F1F1; color: #0F0F0F; }
    .panel-badge { padding: 3px 10px; border-radius: var(--radius-pill); background: rgba(255,255,255,0.14); font-size: 11px; font-weight: 700; }
  </style>
</head>
<body>
  <div id="hud" class="hud">
    <header class="hud-top">
      <div>
        <div class="title-row">
          <h1 id="titleMain" class="series-title">QouchPotato</h1>
          <span id="epBadge" class="ep-badge" style="display:none;"></span>
        </div>
        <p id="titleSub" class="episode-subtitle"></p>
      </div>
      <div class="clock-box">
        <div id="liveClock" class="clock-time tabular-nums"></div>
        <div id="finishClock" class="clock-finish tabular-nums"></div>
      </div>
    </header>
    <footer class="hud-bottom">
      <div>
        <div id="track" class="timeline-track">
          <div id="bufferBar" class="timeline-buffer" style="width:0%"></div>
          <div id="progressBar" class="timeline-progress" style="width:0%"></div>
          <div id="thumb" class="timeline-thumb" style="left:0%"></div>
        </div>
        <div class="timeline-times tabular-nums" style="margin-top:8px;">
          <span id="timeCur">00:00</span>
          <span id="timeEnd">-00:00 / 00:00</span>
        </div>
      </div>
      <div class="controls-row">
        <div class="controls-group">
          <button class="tv-btn is-primary" data-action="play_pause" title="Play/Pause">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>
          </button>
          <button class="tv-btn" data-action="seek_back">-10s</button>
          <button class="tv-btn" data-action="seek_forward">+30s</button>
        </div>
        <div class="controls-group">
          <button class="tv-btn" data-panel="subtitles">Untertitel</button>
          <button class="tv-btn" data-panel="audio">Audio</button>
          <button class="tv-btn icon-only" data-panel="settings" title="Einstellungen">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M12 2v3m0 14v3M4.9 4.9l2.1 2.1m10 10l2.1 2.1M2 12h3m14 0h3M4.9 19.1L7 17m10-10l2.1-2.1"/></svg>
          </button>
        </div>
      </div>
    </footer>
  </div>
  <button id="contextPill" class="context-pill"></button>
  <aside id="sidePanel" class="side-panel">
    <h2 id="panelTitle" class="panel-title">Einstellungen</h2>
    <div id="panelList" style="display:flex;flex-direction:column;gap:8px;"></div>
  </aside>
  <script>
    (function () {
      const fmt = (s) => {
        s = Math.max(0, Math.floor(s || 0));
        const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
        const p = (n) => String(n).padStart(2, '0');
        return h > 0 ? h + ':' + p(m) + ':' + p(r) : p(m) + ':' + p(r);
      };
      const clock = (ms) => {
        const d = new Date(ms);
        return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
      };
      const post = (action) => fetch('/api/v1/player/overlay/action', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(action)
      }).catch(() => {});
      let lastState = null, openPanel = null;
      const renderPanel = () => {
        const el = document.getElementById('sidePanel');
        el.classList.toggle('is-open', !!openPanel);
        if (!openPanel || !lastState) return;
        document.getElementById('panelTitle').textContent = openPanel === 'audio' ? 'Audio-Spur' : openPanel === 'subtitles' ? 'Untertitel (CC)' : 'Einstellungen';
        const list = document.getElementById('panelList');
        list.innerHTML = '';
        const tracks = (lastState.tracks || []).filter((t) => t.kind === (openPanel === 'audio' ? 'audio' : 'sub'));
        tracks.forEach((t) => {
          const btn = document.createElement('button');
          btn.className = 'panel-item';
          btn.innerHTML = '<span>' + (t.title || t.lang || 'Spur ' + t.id) + '</span><span class="panel-badge">' + (t.selected ? 'Aktiv' : (t.codec || '').toUpperCase()) + '</span>';
          btn.onclick = () => post({ type: 'select_track', kind: t.kind, id: t.id });
          list.appendChild(btn);
        });
      };
      const apply = (s) => {
        lastState = s;
        const hud = document.getElementById('hud');
        hud.classList.toggle('is-hidden', !s || !s.active);
        if (!s || !s.active) return;
        document.documentElement.style.setProperty('--accent', s.accent === 'youtube' ? '#FF0033' : '#00A4DC');
        document.getElementById('titleMain').textContent = s.seriesTitle || s.title || 'Wiedergabe';
        document.getElementById('titleSub').textContent = s.seriesTitle ? (s.title || '') : '';
        const badge = document.getElementById('epBadge');
        badge.textContent = s.episodeBadge || '';
        badge.style.display = s.episodeBadge ? 'inline-block' : 'none';
        const dur = Math.max(0, s.durationSec || 0), pos = Math.max(0, s.positionSec || 0);
        const pct = dur > 0 ? Math.min(100, (pos / dur) * 100) : 0;
        const bufPct = dur > 0 ? Math.min(100, Math.max(pct, ((s.bufferSec || pos) / dur) * 100)) : 0;
        document.getElementById('progressBar').style.width = pct + '%';
        document.getElementById('bufferBar').style.width = bufPct + '%';
        document.getElementById('thumb').style.left = pct + '%';
        document.getElementById('timeCur').textContent = fmt(pos);
        document.getElementById('timeEnd').textContent = dur > 0 ? '-' + fmt(dur - pos) + ' / ' + fmt(dur) : '';
        const now = Date.now();
        document.getElementById('liveClock').textContent = clock(now);
        document.getElementById('finishClock').textContent = dur > 0 ? 'Endet um ' + clock(now + ((dur - pos) / Math.max(0.25, s.speed || 1)) * 1000) : '';
        const pill = document.getElementById('contextPill');
        const inIntro = s.intro && pos >= s.intro.startSec && pos < s.intro.endSec;
        pill.classList.toggle('is-visible', !!inIntro);
        if (inIntro) { pill.textContent = 'Intro überspringen'; pill.onclick = () => post({ type: 'skip_intro' }); }
        if (openPanel) renderPanel();
      };
      document.querySelectorAll('[data-action]').forEach((b) => {
        b.onclick = () => {
          const a = b.dataset.action;
          if (a === 'play_pause') post({ type: 'play_pause' });
          else if (a === 'seek_back') post({ type: 'seek_relative', deltaSec: -10 });
          else if (a === 'seek_forward') post({ type: 'seek_relative', deltaSec: 30 });
        };
      });
      document.querySelectorAll('[data-panel]').forEach((b) => {
        b.onclick = () => { openPanel = openPanel === b.dataset.panel ? null : b.dataset.panel; renderPanel(); };
      });
      const poll = () => fetch('/api/v1/player/overlay/state').then((r) => r.json()).then(apply).catch(() => {});
      poll();
      setInterval(poll, 500);
    })();
  </script>
</body>
</html>
`;
