(function orbit(Terminal, SearchAddon, WebglAddon) {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const os = navigator.platform || '';
  const apple = /iPad|iPhone|Mac/.test(os);
  const win = /Win/.test(os);
  const platforms = {
    mac: { font: "Menlo, Monaco, 'Courier New', monospace", size: 12, line: 1 },
    win: { font: "Consolas, 'Courier New', monospace", size: 14, line: 1 },
    linux: { font: "'Droid Sans Mono', monospace", size: 14, line: 1.1 },
  };
  const platform = apple ? 'mac' : win ? 'win' : 'linux';

  const SETTINGS_KEY = 'orbit_xterm_settings';
  const FULLSCREEN_KEY = 'xterm_fullscreen';
  const SESSION_KEY = 'orbit_active_session';

  const basePath = location.pathname.endsWith('/')
    ? location.pathname
    : location.pathname.replace(/\/[^/]*$/, '/');

  function loadSettings() {
    const defaults = {
      profile: platform,
      size: platforms[platform].size,
      keep: true,
      auto: true,
      interval: 60,
      count: 25,
    };
    try {
      const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
      if (saved && typeof saved === 'object') {
        if (saved.profile && platforms[saved.profile]) defaults.profile = saved.profile;
        const size = Number(saved.size);
        if (Number.isFinite(size) && size >= 6 && size <= 100) defaults.size = size;
        const interval = Number(saved.interval);
        if (Number.isFinite(interval) && interval >= 1 && interval <= 3600) defaults.interval = interval;
        const count = Number(saved.count);
        if (Number.isFinite(count) && count >= 1 && count <= 100) defaults.count = count;
        if (typeof saved.keep === 'boolean') defaults.keep = saved.keep;
        if (typeof saved.auto === 'boolean') defaults.auto = saved.auto;
      }
    } catch {}
    return defaults;
  }

  function persistSettings() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch {}
  }

  const settings = loadSettings();
  const activeFont = platforms[settings.profile] || platforms[platform];

  const theme = {
    background: '#181818',
    foreground: '#cccccc',
    cursor: '#cccccc',
    cursorAccent: '#181818',
    selectionBackground: '#264f78',
    selectionInactiveBackground: '#264f7880',
    black: '#000000',
    red: '#cd3131',
    green: '#0dbc79',
    yellow: '#e5e510',
    blue: '#2472c8',
    magenta: '#bc3fbc',
    cyan: '#11a8cd',
    white: '#e5e5e5',
    brightBlack: '#666666',
    brightRed: '#f14c4c',
    brightGreen: '#23d18b',
    brightYellow: '#f5f543',
    brightBlue: '#3b8eea',
    brightMagenta: '#d670d6',
    brightCyan: '#29b8db',
    brightWhite: '#e5e5e5',
  };

  const t = new Terminal({
    theme,
    allowProposedApi: true,
    fontSize: settings.size,
    fontFamily: activeFont.font,
    fontWeight: 'normal',
    fontWeightBold: 'bold',
    lineHeight: activeFont.line,
    letterSpacing: 0,
    cursorStyle: 'block',
    cursorWidth: 1,
    cursorInactiveStyle: 'outline',
    cursorBlink: false,
    minimumContrastRatio: 4.5,
    drawBoldTextInBrightColors: true,
    tabStopWidth: 8,
    scrollback: 10000,
    scrollOnUserInput: true,
    macOptionIsMeta: false,
    overviewRulerWidth: 0,
  });

  const mount = $('terminal');
  const search = new SearchAddon.SearchAddon();
  t.loadAddon(search);

  const state = {
    authenticated: false,
    totpEnabled: false,
    totpRequired: false,
    trustDays: 7,
    hostname: '',
    user: '',
    shell: '/bin/bash',
    sessions: [],
    activeId: null,
    ws: null,
    conn: 'offline', // 'connecting' | 'online' | 'waiting' | 'offline' | 'exited'
    manualDisconnect: false,
    reconnectAttempts: 0,
    reconnectTimer: null,
    noticeTimer: null,
    lastPingAt: 0,
    missedPongs: 0,
    lastSentCols: 0,
    lastSentRows: 0,
    replayDepth: 0,
  };

  // --- OSC 633 shell integration marks & overview ruler ---
  let marks = [];
  let chosen = null;
  let lastMarker = null;
  let redrawId = 0;

  function absCursorLine() {
    return t.buffer.active.baseY + t.buffer.active.cursorY;
  }

  function readBufferRange(startLine, endLine) {
    const buf = t.buffer.active;
    if (startLine == null || endLine == null || endLine < startLine) return '';
    const clampedEnd = Math.min(endLine, buf.length - 1);
    const lines = [];
    for (let y = Math.max(0, startLine); y <= clampedEnd; y++) {
      const line = buf.getLine(y);
      if (!line) continue;
      const text = line.translateToString(true);
      if (line.isWrapped && lines.length) {
        lines[lines.length - 1] += text;
      } else {
        lines.push(text);
      }
    }
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    return lines.join('\n');
  }

  t.parser.registerOscHandler(633, (v) => {
    if (v === 'A') {
      const anchor = t.registerMarker(0);
      if (anchor) {
        // Avoid accumulating empty prompt anchors when pressing Enter on blank lines
        if (lastMarker && !lastMarker.completed && !lastMarker.cmd) {
          lastMarker.b?.remove();
          lastMarker.anchor?.dispose?.();
          marks = marks.filter((m) => m !== lastMarker);
        }
        lastMarker = { anchor, completed: false, bad: false, cmd: '', outputStart: null, outputEnd: null, b: null };
        marks.push(lastMarker);
        if (marks.length > 600) {
          const old = marks.shift();
          old.b?.remove();
          old.anchor?.dispose?.();
        }
        paintMarks();
      }
    } else if (v.startsWith('E;') && lastMarker) {
      lastMarker.cmd = v.slice(2).trim();
      paintMarks();
    } else if (v === 'C' && lastMarker) {
      lastMarker.outputStart = absCursorLine() + 1;
    } else if (v.startsWith('D;') && lastMarker) {
      const code = Number(v.slice(2));
      lastMarker.completed = true;
      lastMarker.exitCode = Number.isFinite(code) ? code : 0;
      lastMarker.bad = lastMarker.exitCode !== 0;
      const cur = absCursorLine();
      lastMarker.outputEnd = cur > 0 ? cur - 1 : 0;
      paintMarks();
    }
    return true;
  });

  function paintMarks() {
    if (redrawId) return;
    redrawId = requestAnimationFrame(() => {
      redrawId = 0;
      const el = mount.querySelector('.xterm-screen');
      if (!el) return;
      const { viewportY } = t.buffer.active;
      const lh = el.offsetHeight / Math.max(1, t.rows);
      marks = marks.filter((m) => m.anchor && !m.anchor.isDisposed);
      const gutter = $('marks');

      for (const m of marks) {
        const row = m.anchor.line - viewportY;
        if (row < 0 || row >= t.rows) {
          m.b?.remove();
          m.b = null;
        } else {
          if (!m.b) {
            m.b = document.createElement('button');
            gutter.append(m.b);
            m.b.onclick = () => commandPopup(m, m.b);
          }
          const b = m.b;
          b.style.top = row * lh + 'px';
          b.style.height = lh + 'px';
          const ready = m.completed && Boolean(m.cmd);
          b.disabled = !ready;
          b.className = m.completed && m.bad ? 'failed' : '';
          b.title = m.completed
            ? (m.bad ? `Command failed (${m.exitCode})` : 'Command succeeded') + (m.cmd ? ' • ' + m.cmd : '')
            : m.cmd
              ? 'Running • ' + m.cmd
              : 'Current command';
          b.setAttribute('aria-label', b.title);
          b.innerHTML = '<i>&#' + (!m.completed ? 60092 : m.bad ? 60411 : 60017) + ';</i>';
        }
      }
      const seen = new Set(marks.map((m) => m.b));
      for (const b of [...gutter.children]) {
        if (!seen.has(b)) b.remove();
      }
    });
  }

  function resetTerminalDisplay() {
    for (const m of marks) {
      m.b?.remove();
      m.anchor?.dispose?.();
    }
    marks = [];
    lastMarker = null;
    chosen = null;
    t.reset();
    paintMarks();
  }

  // --- API helper ---
  async function api(path, opts = {}) {
    const res = await fetch(basePath + path, {
      credentials: 'same-origin',
      headers: opts.body ? { 'Content-Type': 'application/json', ...(opts.headers || {}) } : opts.headers,
      ...opts,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && path !== 'api/login' && path !== 'api/auth/status') {
      handleUnauthorized();
      throw new Error('Authentication required');
    }
    if (!res.ok) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function handleUnauthorized() {
    state.authenticated = false;
    closeWebSocket();
    clearTimeout(state.reconnectTimer);
    state.conn = 'offline';
    showLogin();
  }

  // --- WebSocket & PTY ---
  function wsUrl(sessionId) {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${location.host}${basePath}ws?sessionId=${encodeURIComponent(sessionId)}`;
  }

  function sendWs(payload) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }

  function sendInput(data) {
    if (state.conn !== 'online') return;
    sendWs({ type: 'input', data });
  }

  function sendResize(force = false) {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
    if (!force && t.cols === state.lastSentCols && t.rows === state.lastSentRows) return;
    state.lastSentCols = t.cols;
    state.lastSentRows = t.rows;
    sendWs({ type: 'resize', cols: t.cols, rows: t.rows });
  }

  function closeWebSocket() {
    if (state.ws) {
      const old = state.ws;
      state.ws = null;
      old.onopen = old.onmessage = old.onerror = old.onclose = null;
      try {
        old.close(1000, 'Switching');
      } catch {}
    }
  }

  function activeSession() {
    return state.sessions.find((s) => s.id === state.activeId) || null;
  }

  function updateProfileUI() {
    const sess = activeSession();
    const label = sess ? sess.name : 'bash';
    $('profileLabel').textContent = label;
    const hostSuffix = state.hostname ? ` — ${state.user ? state.user + '@' : ''}${state.hostname}` : '';
    $('profile').title = `Active terminal (${label})${hostSuffix}`;
  }

  function connectWebSocket(sessionId, { replayClear = true } = {}) {
    clearTimeout(state.reconnectTimer);
    closeWebSocket();
    if (!sessionId || !state.authenticated) return;

    state.activeId = sessionId;
    try {
      localStorage.setItem(SESSION_KEY, sessionId);
    } catch {}
    updateProfileUI();

    if (replayClear) resetTerminalDisplay();

    state.conn = 'connecting';
    state.manualDisconnect = false;
    state.missedPongs = 0;
    state.lastPingAt = Date.now();
    state.lastSentCols = 0;
    state.lastSentRows = 0;
    state.replayDepth = 0;

    const ws = new WebSocket(wsUrl(sessionId));
    state.ws = ws;

    ws.onopen = () => {
      if (state.ws !== ws) return;
      state.conn = 'online';
      const hadReconnect = state.reconnectAttempts > 0;
      state.reconnectAttempts = 0;
      state.missedPongs = 0;
      state.lastPingAt = Date.now();
      clearTimeout(state.noticeTimer);
      $('message').hidden = true;
      t.write('\x1b[?25h');
      fit();
      sendResize(true);
      if (hadReconnect) message('Reconnected');
      focusTerminal();
    };

    ws.onmessage = (ev) => {
      if (state.ws !== ws) return;
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'output' && typeof msg.data === 'string') {
        if (msg.replay) {
          state.replayDepth += 1;
          t.write(msg.data, () => {
            state.replayDepth = Math.max(0, state.replayDepth - 1);
            paintMarks();
          });
        } else {
          t.write(msg.data, paintMarks);
        }
      } else if (msg.type === 'pong') {
        state.missedPongs = 0;
        state.lastPingAt = Date.now();
      } else if (msg.type === 'exit') {
        state.conn = 'exited';
        const sess = activeSession();
        if (sess) {
          sess.alive = false;
          sess.exitCode = msg.exitCode;
        }
        const codeText = msg.exitCode != null ? ` (exit ${msg.exitCode})` : '';
        message(`Session ended${codeText}`, 'New Terminal', () => createAndAttachSession());
      }
    };

    ws.onerror = () => {
      // Handled by onclose
    };

    ws.onclose = () => {
      if (state.ws !== ws) return;
      state.ws = null;
      if (!state.authenticated) return;
      if (state.conn === 'exited') return;
      if (state.manualDisconnect) {
        state.conn = 'offline';
        t.write('\x1b[?25l');
        message('Disconnected', 'Reconnect', () => reconnectCurrent());
        return;
      }
      if (settings.auto) {
        scheduleReconnect();
      } else {
        state.conn = 'offline';
        t.write('\x1b[?25l');
        message('Disconnected', 'Reconnect', () => reconnectCurrent());
      }
    };
  }

  function scheduleReconnect() {
    clearTimeout(state.reconnectTimer);
    state.conn = 'waiting';
    state.reconnectAttempts += 1;
    const delay = Math.min(10000, Math.round(1500 * Math.pow(1.4, Math.min(state.reconnectAttempts - 1, 5))));
    message('Reconnecting…', 'Cancel', () => {
      state.manualDisconnect = true;
      clearTimeout(state.reconnectTimer);
      state.conn = 'offline';
      message('Disconnected', 'Reconnect', () => reconnectCurrent());
    });
    state.reconnectTimer = setTimeout(() => {
      if (state.authenticated && !state.manualDisconnect && state.activeId) {
        connectWebSocket(state.activeId, { replayClear: true });
      }
    }, delay);
  }

  async function refreshSessions() {
    const data = await api('api/sessions');
    state.sessions = Array.isArray(data.sessions) ? data.sessions : [];
    updateProfileUI();
    return state.sessions;
  }

  async function createAndAttachSession(name) {
    closeFind();
    show();
    try {
      const cols = Math.max(20, Math.min(400, t.cols || 100));
      const rows = Math.max(5, Math.min(200, t.rows || 30));
      const payload = { cols, rows };
      if (name) payload.name = name;
      const { session } = await api('api/sessions', { method: 'POST', body: payload });
      state.sessions.push(session);
      connectWebSocket(session.id, { replayClear: true });
    } catch (err) {
      message(err.message || 'Could not create terminal');
    }
  }

  async function killActiveSession() {
    closeFind();
    const id = state.activeId;
    if (!id) {
      message('No active terminal', 'New Terminal', () => createAndAttachSession());
      return;
    }
    state.manualDisconnect = true;
    clearTimeout(state.reconnectTimer);
    closeWebSocket();
    try {
      await api(`api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
    } catch {}
    state.sessions = state.sessions.filter((s) => s.id !== id);
    if (state.sessions.length) {
      const next = state.sessions.find((s) => s.alive) || state.sessions[0];
      connectWebSocket(next.id, { replayClear: true });
    } else {
      state.activeId = null;
      try {
        localStorage.removeItem(SESSION_KEY);
      } catch {}
      resetTerminalDisplay();
      state.conn = 'offline';
      updateProfileUI();
      message('Disconnected', 'New Terminal', () => createAndAttachSession());
    }
  }

  async function reconnectCurrent() {
    show();
    await refreshSessions().catch(() => {});
    const sess = activeSession();
    if (sess && sess.alive) {
      connectWebSocket(sess.id, { replayClear: true });
    } else {
      await createAndAttachSession();
    }
  }

  function disconnectCurrent() {
    state.manualDisconnect = true;
    clearTimeout(state.reconnectTimer);
    closeWebSocket();
    state.conn = 'offline';
    t.write('\x1b[?25l');
    show();
    t.blur();
    message('Disconnected', 'Reconnect', () => reconnectCurrent());
  }

  async function bootSessions() {
    try {
      await refreshSessions();
      let savedId = null;
      try {
        savedId = localStorage.getItem(SESSION_KEY);
      } catch {}
      const target =
        state.sessions.find((s) => s.id === savedId && s.alive) ||
        state.sessions.find((s) => s.alive) ||
        state.sessions[0];
      if (target) {
        connectWebSocket(target.id, { replayClear: true });
      } else {
        await createAndAttachSession();
      }
    } catch (err) {
      if (state.authenticated) message(err.message || 'Failed to load sessions');
    }
  }

  // --- Launch dropdown with live sessions ---
  function renderLaunchPopup(anchor) {
    const list = $('sessionList');
    list.innerHTML = '';
    for (const sess of state.sessions) {
      const btn = document.createElement('button');
      if (sess.id === state.activeId) btn.className = 'activeSession';
      const title = document.createElement('span');
      title.textContent = sess.name;
      const meta = document.createElement('span');
      meta.className = 'sessionMeta';
      meta.textContent = sess.id === state.activeId ? '●' : sess.alive ? '' : 'exited';
      btn.append(title, meta);
      btn.onclick = () => {
        show();
        if (sess.id !== state.activeId) {
          connectWebSocket(sess.id, { replayClear: true });
        } else {
          focusTerminal();
        }
      };
      list.append(btn);
    }
    $('sessionSep').hidden = state.sessions.length === 0;
    popup('launch', anchor);
  }

  // --- Panel mode (CSS focus / maximize, persisted in localStorage) ---
  function panelMode(max, { persist = true, focus = true } = {}) {
    document.body.classList.toggle('focus', max);
    $('topbar').hidden = max;
    $('restore').hidden = !max;
    if (persist) {
      try {
        localStorage.setItem(FULLSCREEN_KEY, max ? '1' : '0');
      } catch {}
    }
    closeFind();
    resize();
    if (focus) focusTerminal();
  }

  // --- Popups & dialogs ---
  function popup(id, anchor) {
    closeFind();
    show(id);
    const dialog = $(id);
    const box = anchor.getBoundingClientRect();
    const r = dialog.getBoundingClientRect();
    dialog.style.left = Math.max(5, Math.min(box.left < 30 ? box.right : box.right - r.width, innerWidth - r.width - 7)) + 'px';
    dialog.style.top = Math.max(4, Math.min(box.bottom + 3, document.body.offsetHeight - r.height - 7)) + 'px';
    dialog.querySelector('button:not(:disabled)')?.focus({ preventScroll: true });
  }

  function commandPopup(marker, btn) {
    chosen = marker;
    const out = readBufferRange(marker.outputStart, marker.outputEnd);
    marker._lastOut = out;
    $('copyCommand').disabled = !marker.cmd;
    $('copyResult').disabled = !out;
    $('rerun').disabled = state.conn !== 'online' || !marker.cmd;
    popup('commandMenu', btn);
  }

  async function copyText(text) {
    show();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      message('Copied');
    } catch {
      const a = document.createElement('textarea');
      a.value = text;
      a.style.cssText = 'position:fixed;top:0;opacity:0';
      document.body.append(a);
      a.select();
      let ok = false;
      try {
        ok = document.execCommand('copy');
      } catch {}
      a.remove();
      focusTerminal();
      message(ok ? 'Copied' : 'Clipboard access unavailable');
    }
  }

  function closeFind() {
    if (!$('find').hidden) {
      $('find').hidden = true;
      t.clearSelection();
      search.clearDecorations();
    }
  }

  function showFind() {
    show();
    $('find').hidden = false;
    $('query').focus();
    $('query').select();
  }

  const findOpts = {
    decorations: {
      matchBackground: '#ea5c0055',
      matchOverviewRuler: '#d18616',
      activeMatchBackground: '#9e6a03',
      activeMatchColorOverviewRuler: '#f8f8f8',
    },
  };

  function findMatch(back) {
    const q = $('query').value;
    if (!q) {
      t.clearSelection();
      search.clearDecorations();
      $('countText').textContent = '';
      return;
    }
    const ok = back ? search.findPrevious(q, findOpts) : search.findNext(q, findOpts);
    if (!ok) $('countText').textContent = 'No results';
  }

  search.onDidChangeResults((r) => {
    $('countText').textContent = r.resultCount ? r.resultIndex + 1 + ' of ' + r.resultCount : 'No results';
  });

  function clearTerminal() {
    show();
    t.write('\x1b[2J\x1b[3J\x1b[H');
    for (const m of marks) {
      m.b?.remove();
      m.anchor?.dispose?.();
    }
    marks = [];
    lastMarker = null;
    paintMarks();
    if (state.conn === 'online') sendInput('\x0c');
  }

  function fit() {
    const el = mount.querySelector('.xterm-screen');
    if (!el || !el.offsetWidth) return;
    const cols = Math.max(20, Math.min(400, Math.floor(((mount.clientWidth - 12) * t.cols) / el.offsetWidth)));
    const rows = Math.max(5, Math.min(200, Math.floor(((mount.clientHeight - 1) * t.rows) / el.offsetHeight)));
    if (t.cols !== cols || t.rows !== rows) {
      t.resize(cols, rows);
    }
    sendResize(false);
    paintMarks();
  }

  function resize() {
    const viewport = window.visualViewport;
    if (viewport && viewport.scale === 1) {
      document.body.style.height = viewport.height + 'px';
    }
    requestAnimationFrame(fit);
  }

  function focusTerminal() {
    if (state.authenticated && !document.querySelector('dialog[open]') && state.conn === 'online') {
      t.focus();
    }
  }

  function show(id) {
    for (const dialog of document.querySelectorAll('dialog[open]')) {
      if (id !== 'login' && dialog.id === 'login' && !state.authenticated) continue;
      dialog.close();
    }
    $('more').setAttribute('aria-expanded', String(id === 'menu'));
    if (id) {
      if (!$(id).open) $(id).showModal();
    } else if (state.authenticated) {
      focusTerminal();
    }
  }

  function updateTotpUI() {
    const totpRow = $('totpRow');
    const totpInput = $('totp');
    const trustRow = $('trustRow');
    const hasPw = Boolean($('password') && $('password').value.length > 0);
    const showTotp = state.totpRequired && hasPw;
    if (totpRow && totpInput) {
      totpRow.hidden = !showTotp;
      totpInput.required = showTotp;
      if (!showTotp) totpInput.value = '';
    }
    if (trustRow) {
      trustRow.hidden = !state.totpEnabled;
    }
  }

  function showLogin() {
    closeFind();
    $('loginError').hidden = true;
    $('password').value = '';
    $('password').type = 'password';
    if ($('totp')) $('totp').value = '';
    const toggle = $('togglePassword');
    if (toggle) {
      toggle.innerHTML = '<i>&#60016;</i>';
      toggle.title = 'Show password';
      toggle.setAttribute('aria-label', 'Show password');
    }
    updateTotpUI();
    const hostEl = $('loginHost');
    const userEl = $('loginUser');
    const shellEl = $('loginShell');
    if (hostEl) hostEl.textContent = state.hostname || location.hostname || '—';
    if (userEl) userEl.textContent = state.user || '—';
    if (shellEl) shellEl.textContent = state.shell || '/bin/bash';
    const meta = state.hostname
      ? `Protected by password${state.totpEnabled ? ' + TOTP' : ''} authentication · ${state.user ? state.user + '@' : ''}${state.hostname}`
      : 'Protected by password authentication';
    $('loginMeta').textContent = meta;
    show('login');
    requestAnimationFrame(() => $('password').focus());
  }

  function message(str, label, fn) {
    clearTimeout(state.noticeTimer);
    const msg = $('message');
    msg.textContent = str;
    msg.hidden = false;
    if (label) {
      const b = document.createElement('button');
      b.textContent = label;
      b.onclick = fn;
      msg.append(b);
    } else {
      state.noticeTimer = setTimeout(() => {
        msg.hidden = true;
      }, 2100);
    }
  }

  function openSettings() {
    $('profileName').value = settings.profile;
    $('size').value = settings.size;
    for (const k of ['interval', 'count']) $(k).value = settings[k];
    for (const k of ['keep', 'auto']) $(k).checked = settings[k];
    const where = state.hostname ? `${state.user ? state.user + '@' : ''}${state.hostname}` : location.host;
    $('hostInfo').textContent = `Connected to ${where} via authenticated WebSocket PTY (${state.shell}).`;
    show('settings');
  }

  function saveSettings() {
    if (!$('prefForm').reportValidity()) return false;
    for (const k of ['interval', 'count', 'size']) settings[k] = +$(k).value;
    for (const k of ['keep', 'auto']) settings[k] = $(k).checked;
    settings.profile = $('profileName').value;
    const font = platforms[settings.profile] || platforms[platform];
    t.options.fontFamily = font.font;
    t.options.lineHeight = font.line;
    t.options.fontSize = settings.size;
    persistSettings();
    show();
    resize();
    return true;
  }

  // --- Wire UI controls ---
  $('copyCommand').onclick = () => copyText(chosen?.cmd || '');
  $('copyResult').onclick = () => copyText(chosen?._lastOut || '');
  $('rerun').onclick = () => {
    const cmd = chosen?.cmd;
    show();
    if (cmd && state.conn === 'online') sendInput(cmd + '\r');
  };
  $('copy').onclick = () => {
    t.selectAll();
    const text = t.getSelection();
    t.clearSelection();
    copyText(text);
  };
  $('sendEsc').onclick = () => {
    show();
    sendInput('\x1b');
  };
  $('sendCtrlQ').onclick = () => {
    show();
    sendInput('\x11');
  };
  $('query').oninput = () => findMatch(false);
  $('prev').onclick = () => findMatch(true);
  $('next').onclick = () => findMatch(false);
  $('end').onclick = () => {
    closeFind();
    focusTerminal();
  };
  $('query').onkeydown = (e) => {
    if (e.key === 'Enter') findMatch(e.shiftKey);
    if (e.key === 'Escape') $('end').click();
  };
  $('search').onclick = showFind;
  if (apple) $('search').querySelector('kbd').textContent = '⌘F';

  $('fresh').onclick = $('plain').onclick = () => createAndAttachSession();
  $('kill').onclick = () => killActiveSession();
  $('profile').onclick = $('dropdown').onclick = (e) => {
    if (!state.authenticated) return;
    renderLaunchPopup(e.currentTarget);
  };
  $('maximize').onclick = () => panelMode(true);
  $('restore').onclick = () => panelMode(false);
  $('close').onclick = () => {
    closeFind();
    t.blur();
    $('hiddenPanel').hidden = false;
    $('reopen').focus();
  };
  $('reopen').onclick = () => {
    $('hiddenPanel').hidden = true;
    focusTerminal();
  };
  $('selectHost').onclick = () => $('new').click();
  $('profileName').onchange = () => {
    $('size').value = platforms[$('profileName').value].size;
  };
  $('defaults').onclick = () => {
    $('profileName').value = platform;
    $('size').value = platforms[platform].size;
  };

  $('more').onclick = () => {
    $('disconnect').hidden = state.conn !== 'online';
    popup('menu', $('more'));
  };
  $('prefs').onclick = openSettings;
  $('new').onclick = () => {
    $('hostForm').elements.host.value = '';
    $('hostForm').elements.user.value = state.user || 'ubuntu';
    $('hostForm').elements.port.value = 22;
    show('connect');
  };
  $('clean').onclick = clearTerminal;
  $('again').onclick = () => reconnectCurrent();
  $('disconnect').onclick = disconnectCurrent;
  $('logout').onclick = async () => {
    show();
    state.manualDisconnect = true;
    clearTimeout(state.reconnectTimer);
    closeWebSocket();
    try {
      await api('api/logout', { method: 'POST' });
    } catch {}
    resetTerminalDisplay();
    state.sessions = [];
    state.activeId = null;
    state.authenticated = false;
    state.conn = 'offline';
    updateProfileUI();
    showLogin();
  };

  $('hostForm').onsubmit = (e) => {
    e.preventDefault();
    const a = Object.fromEntries(new FormData(e.target));
    const port = Number(a.port) || 22;
    const sshCmd = port === 22 ? `ssh ${a.user}@${a.host}` : `ssh -p ${port} ${a.user}@${a.host}`;
    show();
    if (state.conn === 'online') {
      sendInput(sshCmd + '\r');
    } else {
      createAndAttachSession(a.host).then(() => {
        const waitOpen = setInterval(() => {
          if (state.conn === 'online') {
            clearInterval(waitOpen);
            sendInput(sshCmd + '\r');
          }
        }, 120);
        setTimeout(() => clearInterval(waitOpen), 4000);
      });
    }
  };

  $('prefForm').onsubmit = (e) => {
    e.preventDefault();
    saveSettings();
  };

  $('password')?.addEventListener('input', updateTotpUI);
  $('password')?.addEventListener('change', updateTotpUI);

  if ($('togglePassword')) {
    $('togglePassword').onclick = () => {
      const pw = $('password');
      const showing = pw.type === 'text';
      pw.type = showing ? 'password' : 'text';
      const btn = $('togglePassword');
      btn.innerHTML = showing ? '<i>&#60016;</i>' : '<i>&#60135;</i>';
      btn.title = showing ? 'Show password' : 'Hide password';
      btn.setAttribute('aria-label', btn.title);
      pw.focus();
    };
  }

  $('loginForm').onsubmit = async (e) => {
    e.preventDefault();
    const btn = $('loginSubmit');
    const errEl = $('loginError');
    errEl.hidden = true;
    btn.disabled = true;
    try {
      const payload = {
        password: $('password').value,
        trustDevice: $('trustDevice') ? $('trustDevice').checked : true,
      };
      if (state.totpRequired && $('totp')) {
        payload.totp = $('totp').value.replace(/\s+/g, '');
      }
      await api('api/login', { method: 'POST', body: payload });
      $('password').value = '';
      if ($('totp')) $('totp').value = '';
      state.authenticated = true;
      state.totpRequired = false;
      $('login').close();
      await bootSessions();
    } catch (err) {
      errEl.textContent = err.message || 'Sign in failed';
      errEl.hidden = false;
      if (state.totpRequired && /authenticator|code/i.test(err.message || '') && $('totp')) {
        $('totp').select();
      } else {
        $('password').select();
      }
    } finally {
      btn.disabled = false;
    }
  };

  document.addEventListener(
    'keydown',
    (e) => {
      if (document.querySelector('dialog[open]')) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        showFind();
      }
      if (e.key === 'Escape' && document.body.classList.contains('focus') && $('find').hidden) {
        panelMode(false);
      }
    },
    true
  );

  for (const dialog of document.querySelectorAll('dialog')) {
    dialog.addEventListener('cancel', (e) => {
      e.preventDefault();
      if (dialog.id === 'login' && !state.authenticated) return;
      show();
    });
    dialog.addEventListener('click', (e) => {
      if (dialog.id === 'login' && !state.authenticated) return;
      const r = dialog.getBoundingClientRect();
      if (
        e.target === dialog &&
        (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)
      ) {
        show();
      }
    });
  }

  // --- Mount xterm ---
  t.open(mount);
  if (!navigator.maxTouchPoints && devicePixelRatio === 1) {
    try {
      const gl = new WebglAddon.WebglAddon();
      gl.onContextLoss(() => gl.dispose());
      t.loadAddon(gl);
    } catch {}
  }

  t.onRender(paintMarks);
  t.onScroll(paintMarks);
  t.onData((d) => {
    if (state.replayDepth > 0) return;
    if (state.conn === 'online') {
      sendInput(d);
    } else if (d === '\r' && (state.conn === 'offline' || state.conn === 'exited') && state.authenticated) {
      reconnectCurrent();
    }
  });
  t.attachCustomKeyEventHandler((e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') return false;
    if (e.metaKey && e.key.toLowerCase() === 'k') {
      if (e.type === 'keydown') clearTerminal();
      return false;
    }
    return true;
  });

  document.body.addEventListener('click', (e) => {
    if (e.target === document.body || e.target === mount) focusTerminal();
  });

  new ResizeObserver(fit).observe(mount);
  window.addEventListener('resize', resize);
  window.visualViewport?.addEventListener('resize', resize);
  document.fonts?.ready?.then(() => {
    resize();
    paintMarks();
  });

  // Restore persisted fullscreen / focus mode without native iOS requestFullscreen()
  try {
    if (localStorage.getItem(FULLSCREEN_KEY) === '1') {
      panelMode(true, { persist: false, focus: false });
    }
  } catch {}

  resize();
  fit();

  // Keepalive heartbeat based on Orbit settings
  setInterval(() => {
    if (state.conn !== 'online' || !settings.keep) return;
    const now = Date.now();
    if (now - state.lastPingAt >= settings.interval * 1000) {
      state.lastPingAt = now;
      state.missedPongs += 1;
      if (state.missedPongs > settings.count) {
        closeWebSocket();
        if (settings.auto) {
          scheduleReconnect();
        } else {
          state.conn = 'offline';
          message('Connection lost', 'Reconnect', () => reconnectCurrent());
        }
        return;
      }
      sendWs({ type: 'ping' });
    }
  }, 1000);

  // Initial auth check
  (async () => {
    try {
      const status = await api('api/auth/status');
      state.hostname = status.hostname || '';
      state.user = status.user || '';
      state.shell = status.shell || '/bin/bash';
      state.totpEnabled = Boolean(status.totpEnabled);
      state.totpRequired = Boolean(status.totpRequired);
      if (typeof status.trustDays === 'number') state.trustDays = status.trustDays;
      state.authenticated = Boolean(status.authenticated);
      if (state.authenticated) {
        await bootSessions();
      } else {
        showLogin();
      }
    } catch {
      showLogin();
    }
  })();
})(window.Terminal, window.SearchAddon, window.WebglAddon);
