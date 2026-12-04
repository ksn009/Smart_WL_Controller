/* ============================================================================
 * Smart Water Level & Pump Monitor — Phase 3 GitHub Pages PWA
 * Contract Version : Interface Contract v1.0 (FROZEN)
 * Transport        : Adafruit IO MQTT over WSS (port 443) + HTTPS REST (443)
 * Security         : Credentials strictly in localStorage (never in repo)
 * ============================================================================ */

(() => {
  'use strict';

  // ---- Frozen Feed Keys (Section 3.3) ----
  const FEEDS = {
    tel: 'water-telemetry',
    evt: 'events',
    r1:  'relay1-cmd',
    r2:  'relay2-cmd',
    cfg: 'config-sync'
  };

  // ---- Frozen 18 Event Codes (Section 3.4.B) ----
  const FROZEN_EVENTS = [
    'motor_on', 'motor_off', 'timer_done',
    'aux_on', 'aux_off', 'aux_timer_done',
    'aux_curr_wait', 'aux_curr_off', 'aux_curr_cancelled',
    'fault_dry_run', 'fault_sump_low', 'fault_overcurrent',
    'fault_sensor', 'fault_cleared',
    'boot', 'config_applied', 'cal_zero_ok', 'cal_zero_err'
  ];

  const DEFAULT_CONFIG = {
    cfg_ver: 1,
    action: 'NONE',
    oh: {
      empty_raw: 102,
      full_raw: 920,
      capacity_liters: 1000,
      start_pct: 25,
      stop_pct: 95
    },
    sump: {
      empty_raw: 10000,
      full_raw: 90000,
      invert: false,
      capacity_liters: 2000,
      min_pct: 15,
      recover_pct: 30
    },
    curr: {
      zero_volt: 2.50,
      mv_per_a: 66.0,
      grace_sec: 5,
      min_run_curr_a: 1.2,
      low_curr_trip_sec: 10,
      max_curr_a: 12.0
    },
    r1_manual_safety: {
      stop_on_sump_empty: true,
      stop_on_oh_full: true,
      stop_on_dry_run: true,
      stop_on_overcurrent: true
    },
    r2_curr: {
      off_curr_a: 0.5,
      trigger_dir: 'BELOW',
      grace_sec: 5,
      debounce_sec: 3
    },
    timers_default: {
      r1_sec: 1800,
      r2_sec: 900
    },
    ntfy: {
      enabled: false,
      topic: '',
      events: [
        'motor_on', 'motor_off', 'timer_done',
        'aux_on', 'aux_off', 'aux_timer_done', 'aux_curr_off',
        'fault_dry_run', 'fault_sump_low', 'fault_overcurrent'
      ]
    }
  };

  // ---- LocalStorage Keys ----
  const LS_CREDS = 'waterctrl_creds_v1';
  const LS_PREFS = 'waterctrl_prefs_v1';
  const LS_CFG   = 'waterctrl_cfg_cache_v1';

  // ---- Application State ----
  const state = {
    creds: { user: '', key: '' },
    prefs: { theme: 'dark', staleSec: 30, browserNotif: false },
    cfg: structuredClone(DEFAULT_CONFIG),
    cfgDirty: false,
    tel: null,
    lastTelRxMs: 0,
    staleNotified: false,
    throttleUntilMs: 0,
    connStatus: 'disconnected', // disconnected | connecting | connected | demo
    events: [],
    eventFilter: 'all',
    activeTab: 'dashboard',
    r1UiTab: 'MANUAL',
    r2UiTab: 'MANUAL',
    r1TabPinned: false,
    r2TabPinned: false,
    lastCmdId: 0,
    mqttClient: null,
    demoMode: false,
    demoInterval: null
  };

  const $ = (id) => document.getElementById(id);

  // ==========================================================================
  // 1. PERSISTENCE & UTILITIES
  // ==========================================================================

  function loadLocalStorage() {
    try {
      const c = JSON.parse(localStorage.getItem(LS_CREDS) || 'null');
      if (c && typeof c === 'object') {
        state.creds.user = (c.user || '').trim();
        state.creds.key  = (c.key  || '').trim();
      }
      const p = JSON.parse(localStorage.getItem(LS_PREFS) || 'null');
      if (p && typeof p === 'object') {
        state.prefs.theme        = p.theme === 'light' ? 'light' : 'dark';
        state.prefs.staleSec     = Math.max(10, Math.min(300, Number(p.staleSec) || 30));
        state.prefs.browserNotif = Boolean(p.browserNotif);
      }
      const cfg = JSON.parse(localStorage.getItem(LS_CFG) || 'null');
      if (cfg && typeof cfg === 'object') {
        state.cfg = mergeConfig(cfg);
      }
    } catch (_) { /* ignore corrupt storage */ }
  }

  function saveCredsLocal() {
    localStorage.setItem(LS_CREDS, JSON.stringify(state.creds));
  }

  function savePrefsLocal() {
    localStorage.setItem(LS_PREFS, JSON.stringify(state.prefs));
  }

  function saveCfgLocal() {
    localStorage.setItem(LS_CFG, JSON.stringify(state.cfg));
  }

  function mergeConfig(incoming) {
    const d = structuredClone(DEFAULT_CONFIG);
    if (!incoming || typeof incoming !== 'object') return d;
    d.cfg_ver = Number(incoming.cfg_ver) || d.cfg_ver;
    d.action  = incoming.action || 'NONE';
    if (incoming.oh) Object.assign(d.oh, incoming.oh);
    if (incoming.sump) Object.assign(d.sump, incoming.sump);
    if (incoming.curr) Object.assign(d.curr, incoming.curr);
    if (incoming.r1_manual_safety) Object.assign(d.r1_manual_safety, incoming.r1_manual_safety);
    if (incoming.r2_curr) Object.assign(d.r2_curr, incoming.r2_curr);
    if (incoming.timers_default) Object.assign(d.timers_default, incoming.timers_default);
    if (incoming.ntfy) {
      d.ntfy.enabled = Boolean(incoming.ntfy.enabled);
      d.ntfy.topic   = String(incoming.ntfy.topic || '');
      if (Array.isArray(incoming.ntfy.events)) {
        d.ntfy.events = incoming.ntfy.events.filter((e) => FROZEN_EVENTS.includes(e));
      }
    }
    return d;
  }

  function nextCmdNonce() {
    const nowSec = Math.floor(Date.now() / 1000);
    state.lastCmdId = Math.max(nowSec, state.lastCmdId + 1);
    return state.lastCmdId;
  }

  function formatDuration(sec) {
    sec = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  function formatUptime(sec) {
    sec = Math.max(0, Math.floor(Number(sec) || 0));
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m ${sec % 60}s`;
  }

  function formatClockTime(isoOrMs) {
    const dt = isoOrMs ? new Date(isoOrMs) : new Date();
    if (Number.isNaN(dt.getTime())) return '--:--';
    return dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function toast(msg, level = 'ok') {
    const wrap = $('toastWrap');
    const el = document.createElement('div');
    el.className = `toast ${level}`;
    el.textContent = msg;
    wrap.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.25s ease';
      setTimeout(() => el.remove(), 260);
    }, 3200);
  }

  function raiseLocalBrowserNotif(title, body) {
    if (!state.prefs.browserNotif) return;
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    try {
      new Notification(title, { body, icon: './icon-192.png' });
    } catch (_) { /* iOS/browser fallback */ }
  }

  function applyTheme(theme) {
    state.prefs.theme = theme;
    document.documentElement.setAttribute('data-theme', theme);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'light' ? '#f1f5f9' : '#08101e');
    savePrefsLocal();
  }

  // ==========================================================================
  // 2. ADAFRUIT IO REST API (BOOTSTRAP & HISTORY — PORT 443)
  // ==========================================================================

  async function aioRestGet(path) {
    const { user, key } = state.creds;
    if (!user || !key) throw new Error('Missing credentials');
    const url = `https://io.adafruit.com/api/v2/${encodeURIComponent(user)}${path}`;
    const resp = await fetch(url, {
      headers: { 'X-AIO-Key': key }
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    return resp.json();
  }

  async function bootstrapFromRest() {
    if (state.demoMode || !state.creds.user || !state.creds.key) return;

    // 1. Latest telemetry snapshot
    try {
      const lastTel = await aioRestGet(`/feeds/${FEEDS.tel}/data/last`);
      if (lastTel && lastTel.value) {
        const parsed = JSON.parse(lastTel.value);
        const createdMs = lastTel.created_at ? Date.parse(lastTel.created_at) : Date.now();
        applyTelemetry(parsed, Number.isNaN(createdMs) ? Date.now() : createdMs);
      }
    } catch (_) { /* feed may be empty initially */ }

    // 2. Saved config-sync document
    try {
      const lastCfg = await aioRestGet(`/feeds/${FEEDS.cfg}/data/last`);
      if (lastCfg && lastCfg.value) {
        const parsed = JSON.parse(lastCfg.value);
        state.cfg = mergeConfig(parsed);
        state.cfgDirty = false;
        saveCfgLocal();
        populateSettingsForm();
        renderAll();
      }
    } catch (_) { /* feed may be empty initially */ }

    // 3. Last 50 events
    await loadEventsRest();
  }

  async function loadEventsRest() {
    if (state.demoMode) {
      renderEvents();
      return;
    }
    if (!state.creds.user || !state.creds.key) return;
    try {
      const list = await aioRestGet(`/feeds/${FEEDS.evt}/data?limit=50`);
      if (Array.isArray(list)) {
        state.events = list.map((row) => {
          let payload = {};
          try { payload = JSON.parse(row.value); } catch (_) { payload = { ev: 'unknown', msg: String(row.value) }; }
          return {
            id: row.id || String(Math.random()),
            ts: row.created_at ? Date.parse(row.created_at) : Date.now(),
            ...payload
          };
        });
        renderEvents();
      }
    } catch (err) {
      toast(`Could not load event history (${err.message})`, 'warn');
    }
  }

  // ==========================================================================
  // 3. ADAFRUIT IO MQTT OVER WEBSOCKETS (LIVE — PORT 443)
  // ==========================================================================

  function disconnectMqtt() {
    if (state.mqttClient) {
      try { state.mqttClient.end(true); } catch (_) {}
      state.mqttClient = null;
    }
  }

  function connectMqtt() {
    if (state.demoMode) return;
    disconnectMqtt();

    const { user, key } = state.creds;
    if (!user || !key) {
      state.connStatus = 'disconnected';
      renderHeaderStatus();
      $('bannerSetup').classList.remove('hidden');
      return;
    }

    $('bannerSetup').classList.add('hidden');
    if (typeof window.mqtt === 'undefined') {
      toast('MQTT library failed to load. Check internet connection.', 'err');
      return;
    }

    state.connStatus = 'connecting';
    renderHeaderStatus();

    const clientId = 'WaterPWA-' + Math.random().toString(16).slice(2, 10);
    const client = window.mqtt.connect('wss://io.adafruit.com:443', {
      username: user,
      password: key,
      clientId,
      protocolVersion: 4,
      keepalive: 30,
      reconnectPeriod: 5000,
      clean: true
    });

    state.mqttClient = client;

    client.on('connect', () => {
      state.connStatus = 'connected';
      renderHeaderStatus();
      client.subscribe([
        `${user}/feeds/${FEEDS.tel}`,
        `${user}/feeds/${FEEDS.evt}`,
        `${user}/feeds/${FEEDS.cfg}`,
        `${user}/throttle`
      ]);
      toast('Connected to Adafruit IO (WSS 443)', 'ok');
    });

    client.on('reconnect', () => {
      state.connStatus = 'connecting';
      renderHeaderStatus();
    });

    client.on('close', () => {
      if (!state.demoMode && state.connStatus !== 'connecting') {
        state.connStatus = 'disconnected';
        renderHeaderStatus();
      }
    });

    client.on('error', (err) => {
      toast(`MQTT Error: ${err.message || 'Auth/Network failed'}`, 'err');
    });

    client.on('message', (topic, message) => {
      const str = message.toString();
      if (topic === `${user}/throttle`) {
        state.throttleUntilMs = Date.now() + 60000;
        renderHeaderStatus();
        toast('Adafruit IO rate-limit notice received. Slowing down.', 'warn');
        return;
      }

      let parsed;
      try { parsed = JSON.parse(str); } catch (_) { return; }

      if (topic === `${user}/feeds/${FEEDS.tel}`) {
        applyTelemetry(parsed, Date.now());
      } else if (topic === `${user}/feeds/${FEEDS.evt}`) {
        handleLiveEvent(parsed);
      } else if (topic === `${user}/feeds/${FEEDS.cfg}`) {
        if (!state.cfgDirty) {
          state.cfg = mergeConfig(parsed);
          saveCfgLocal();
          populateSettingsForm();
          renderAll();
        }
      }
    });
  }

  function publishFeed(feedKey, objPayload) {
    const jsonStr = JSON.stringify(objPayload);

    if (state.demoMode) {
      handleDemoPublish(feedKey, objPayload);
      return true;
    }

    if (!state.mqttClient || !state.mqttClient.connected) {
      toast('Not connected to Adafruit IO. Check credentials/network.', 'err');
      return false;
    }

    const topic = `${state.creds.user}/feeds/${feedKey}`;
    state.mqttClient.publish(topic, jsonStr, { qos: 0, retain: false });
    return true;
  }

  function sendRelay1Cmd(cmd, sec = null) {
    const payload = { cmd, id: nextCmdNonce() };
    if (cmd === 'TIMER') {
      payload.sec = Math.max(60, Math.min(86400, Math.floor(sec)));
    }
    if (publishFeed(FEEDS.r1, payload)) {
      toast(`Sent Relay 1 → ${cmd}${cmd === 'TIMER' ? ' (' + formatDuration(payload.sec) + ')' : ''}`, 'ok');
    }
  }

  function sendRelay2Cmd(cmd, sec = null) {
    const payload = { cmd, id: nextCmdNonce() };
    if (cmd === 'TIMER') {
      payload.sec = Math.max(60, Math.min(86400, Math.floor(sec)));
    }
    if (publishFeed(FEEDS.r2, payload)) {
      toast(`Sent Relay 2 → ${cmd}${cmd === 'TIMER' ? ' (' + formatDuration(payload.sec) + ')' : ''}`, 'ok');
    }
  }

  // ==========================================================================
  // 4. TELEMETRY & EVENT HANDLING
  // ==========================================================================

  function applyTelemetry(data, rxMs) {
    state.tel = {
      oh_pct:      Number(data.oh_pct ?? 0),
      oh_liters:   Number(data.oh_liters ?? 0),
      sump_pct:    Number(data.sump_pct ?? 0),
      sump_liters: Number(data.sump_liters ?? 0),
      curr_a:      Number(data.curr_a ?? 0),
      r1:          Number(data.r1 ?? 0),
      r2:          Number(data.r2 ?? 0),
      r1_mode:     String(data.r1_mode || 'MANUAL'),
      r2_mode:     String(data.r2_mode || 'MANUAL'),
      r1_rem_s:    Number(data.r1_rem_s ?? 0),
      r2_rem_s:    Number(data.r2_rem_s ?? 0),
      fault:       String(data.fault || 'NONE'),
      uptime_s:    Number(data.uptime_s ?? 0),
      oh_raw:      Number(data.oh_raw ?? 0),
      sump_raw:    Number(data.sump_raw ?? 0),
      cfg_ver:     Number(data.cfg_ver ?? 0)
    };
    state.lastTelRxMs = rxMs;
    state.staleNotified = false;

    // Follow device mode on dashboard tabs unless user explicitly switched tabs recently
    if (!state.r1TabPinned) {
      state.r1UiTab = ['AUTO', 'MANUAL', 'TIMER'].includes(state.tel.r1_mode) ? state.tel.r1_mode : 'MANUAL';
    }
    if (!state.r2TabPinned) {
      const m2 = state.tel.r2_mode === 'CURRENT_WAIT' ? 'CURRENT' : state.tel.r2_mode;
      state.r2UiTab = ['MANUAL', 'TIMER', 'CURRENT'].includes(m2) ? m2 : 'MANUAL';
    }

    renderAll();
  }

  function handleLiveEvent(evObj) {
    const entry = {
      id: 'live-' + Date.now() + '-' + Math.random().toString(16).slice(2, 6),
      ts: Date.now(),
      ev: String(evObj.ev || 'unknown'),
      msg: String(evObj.msg || ''),
      r1: Number(evObj.r1 ?? 0),
      r2: Number(evObj.r2 ?? 0),
      curr_a: Number(evObj.curr_a ?? 0),
      oh_pct: Number(evObj.oh_pct ?? 0),
      sump_pct: Number(evObj.sump_pct ?? 0),
      uptime_s: Number(evObj.uptime_s ?? 0)
    };
    state.events.unshift(entry);
    if (state.events.length > 100) state.events.length = 100;
    renderEvents();

    // Browser-local alert (never posts to ntfy.sh — ESP-01S owns ntfy pushes)
    if (entry.ev.startsWith('fault_')) {
      toast(`FAULT: ${entry.msg || entry.ev}`, 'err');
      raiseLocalBrowserNotif(`WaterCtrl Alert: ${entry.ev}`, entry.msg);
    } else if (entry.ev === 'cal_zero_ok') {
      toast('WCS1800 zero calibration saved on Nano!', 'ok');
    } else if (entry.ev === 'cal_zero_err') {
      toast(`Zero calibration rejected: ${entry.msg}`, 'err');
    } else if (entry.ev === 'config_applied') {
      toast('Configuration synced & saved to Nano EEPROM', 'ok');
    }
  }

  // ==========================================================================
  // 5. RENDERING ENGINE
  // ==========================================================================

  function renderHeaderStatus() {
    const pill = $('pillConn');
    const txt  = $('pillConnTxt');
    pill.className = 'pill';

    if (state.demoMode) {
      pill.classList.add('demo');
      txt.textContent = 'Demo Mode';
    } else if (state.connStatus === 'connected') {
      pill.classList.add('connected');
      txt.textContent = 'MQTT Live';
    } else if (state.connStatus === 'connecting') {
      pill.classList.add('connecting');
      txt.textContent = 'Connecting...';
    } else {
      txt.textContent = 'Disconnected';
    }

    // Throttle badge
    const isThrottled = Date.now() < state.throttleUntilMs;
    $('pillThrottle').classList.toggle('hidden', !isThrottled);

    // Freshness & Stale check
    if (state.lastTelRxMs > 0) {
      const ageSec = Math.max(0, Math.floor((Date.now() - state.lastTelRxMs) / 1000));
      $('hdrLastUpdate').textContent = ageSec < 2 ? 'Updated just now' : `Updated ${ageSec}s ago`;

      const isStale = !state.demoMode && ageSec > state.prefs.staleSec;
      $('pillStale').classList.toggle('hidden', !isStale);
      $('bannerStale').classList.toggle('hidden', !isStale);
      if (isStale) {
        $('staleDesc').textContent = `No water-telemetry received for ${ageSec}s (threshold: ${state.prefs.staleSec}s).`;
        if (!state.staleNotified) {
          state.staleNotified = true;
          raiseLocalBrowserNotif('WaterCtrl Offline', `No telemetry received for over ${state.prefs.staleSec} seconds.`);
        }
      }
    } else {
      $('hdrLastUpdate').textContent = 'Waiting for telemetry';
      $('pillStale').classList.add('hidden');
      $('bannerStale').classList.add('hidden');
    }

    $('hdrUptime').textContent = state.tel ? `Up ${formatUptime(state.tel.uptime_s)}` : 'Up --';
  }

  function renderFaultBanner() {
    const banner = $('bannerFault');
    const btnClr = $('btnClearFault');
    const f = state.tel ? state.tel.fault : 'NONE';

    if (!f || f === 'NONE') {
      banner.classList.add('hidden');
      return;
    }

    const meta = {
      SUMP_LOW: {
        title: 'SUMP LOW — Dry-Run Guard Active',
        desc: `Sump dropped at or below ${state.cfg.sump.min_pct}%. Auto-clears when sump recovers to ${state.cfg.sump.recover_pct}%.`,
        latched: false
      },
      DRY_RUN: {
        title: 'DRY-RUN FAULT (LATCHED)',
        desc: `Motor drew below ${state.cfg.curr.min_run_curr_a} A for ${state.cfg.curr.low_curr_trip_sec} s. Check water supply & prime, then clear fault.`,
        latched: true
      },
      OVERCURRENT: {
        title: 'OVERCURRENT FAULT (HARD LOCK)',
        desc: `Motor exceeded ${state.cfg.curr.max_curr_a} A. Inspect pump/wiring before clearing lock.`,
        latched: true
      },
      SENSOR_ERR: {
        title: 'SENSOR ERROR — AUTO Paused',
        desc: 'Overhead ADC out-of-bounds or Sump HX710B timed out (>5 s). Auto-clears once valid readings resume.',
        latched: false
      }
    }[f] || { title: `FAULT: ${f}`, desc: 'Safety interlock engaged.', latched: true };

    $('faultTitle').textContent = meta.title;
    $('faultDesc').textContent  = meta.desc;
    btnClr.classList.toggle('hidden', !meta.latched);
    banner.classList.remove('hidden');
  }

  function renderTanksAndCurrent() {
    const t = state.tel;
    const c = state.cfg;

    // Tank rule labels & markers
    $('ohCapLbl').textContent    = c.oh.capacity_liters;
    $('sumpCapLbl').textContent  = c.sump.capacity_liters;
    $('ohRuleStart').textContent = c.oh.start_pct;
    $('ohRuleStop').textContent  = c.oh.stop_pct;
    $('sumpRuleMin').textContent = c.sump.min_pct;
    $('sumpRuleRec').textContent = c.sump.recover_pct;

    $('ohMarkStart').style.bottom = `${c.oh.start_pct}%`;
    $('ohMarkStart').querySelector('span').textContent = `ON ${c.oh.start_pct}%`;
    $('ohMarkStop').style.bottom = `${Math.min(97, c.oh.stop_pct)}%`;
    $('ohMarkStop').querySelector('span').textContent = `STOP ${c.oh.stop_pct}%`;

    $('sumpMarkMin').style.bottom = `${c.sump.min_pct}%`;
    $('sumpMarkMin').querySelector('span').textContent = `MIN ${c.sump.min_pct}%`;
    $('sumpMarkRec').style.bottom = `${c.sump.recover_pct}%`;
    $('sumpMarkRec').querySelector('span').textContent = `REC ${c.sump.recover_pct}%`;

    $('lblCurrMin').textContent = Number(c.curr.min_run_curr_a).toFixed(1);
    $('lblR2Off').textContent   = Number(c.r2_curr.off_curr_a).toFixed(2);
    $('lblCurrMax').textContent = Number(c.curr.max_curr_a).toFixed(1);

    if (!t) return;

    // Overhead
    const ohPct = Math.max(0, Math.min(100, t.oh_pct));
    $('ohPctVal').textContent    = ohPct.toFixed(1);
    $('ohLitersVal').textContent = t.oh_liters;
    $('ohRawDash').textContent   = t.oh_raw;
    $('calOhRaw').textContent    = t.oh_raw;

    const ohW = $('ohWater');
    ohW.style.height = `${ohPct}%`;
    ohW.className = 'tank-water' + (ohPct <= c.oh.start_pct ? ' low' : '');

    const ohPill = $('ohStatusPill');
    ohPill.className = 'pill';
    if (ohPct >= c.oh.stop_pct) { ohPill.classList.add('connected'); ohPill.textContent = 'Full'; }
    else if (ohPct <= c.oh.start_pct) { ohPill.classList.add('warn'); ohPill.textContent = 'Low'; }
    else { ohPill.textContent = 'Normal'; }

    // Sump
    const spPct = Math.max(0, Math.min(100, t.sump_pct));
    $('sumpPctVal').textContent    = spPct.toFixed(1);
    $('sumpLitersVal').textContent = t.sump_liters;
    $('sumpRawDash').textContent   = t.sump_raw;
    $('calSumpRaw').textContent    = t.sump_raw;

    const spW = $('sumpWater');
    spW.style.height = `${spPct}%`;
    spW.className = 'tank-water sump' + (spPct <= c.sump.min_pct ? ' crit' : spPct < c.sump.recover_pct ? ' low' : '');

    const spPill = $('sumpStatusPill');
    spPill.className = 'pill';
    if (spPct <= c.sump.min_pct) { spPill.classList.add('danger'); spPill.textContent = 'Empty Lock'; }
    else if (spPct < c.sump.recover_pct) { spPill.classList.add('warn'); spPill.textContent = 'Recovering'; }
    else { spPill.classList.add('connected'); spPill.textContent = 'Ready'; }

    // Current
    $('currVal').textContent      = t.curr_a.toFixed(2);
    $('calCurrAmps').textContent  = t.curr_a.toFixed(2);
    const maxScale = Math.max(1, Number(c.curr.max_curr_a) * 1.15);
    const barPct = Math.min(100, (t.curr_a / maxScale) * 100);
    $('ampBarFill').style.width = `${barPct.toFixed(1)}%`;
  }

  function renderRelays() {
    const t = state.tel || { r1: 0, r2: 0, r1_mode: 'MANUAL', r2_mode: 'MANUAL', r1_rem_s: 0, r2_rem_s: 0 };
    const c = state.cfg;

    // ---- RELAY 1 ----
    $('cardR1').classList.toggle('is-on', t.r1 === 1);
    $('r1ModeLbl').textContent = t.r1_mode;
    const r1Badge = $('r1StateBadge');
    r1Badge.className = 'relay-state-badge' + (t.r1 === 1 ? ' on' : '');
    $('r1StateTxt').textContent = t.r1 === 1 ? 'RUNNING' : 'OFF';

    // Tab highlights
    ['AUTO', 'MANUAL', 'TIMER'].forEach((m) => {
      const btn = $(`r1Tab${m[0] + m.slice(1).toLowerCase()}`);
      const panel = $(`r1Panel${m[0] + m.slice(1).toLowerCase()}`);
      btn.classList.toggle('active', state.r1UiTab === m);
      panel.classList.toggle('hidden', state.r1UiTab !== m);
    });

    $('r1AutoStart').textContent = `${c.oh.start_pct}%`;
    $('r1AutoRec').textContent   = `${c.sump.recover_pct}%`;
    $('r1AutoStop').textContent  = `${c.oh.stop_pct}%`;
    $('r1AutoDeferNote').classList.toggle('hidden', !(t.r1_mode === 'AUTO' && t.r2_mode === 'CURRENT'));

    // R1 Manual Safety chips
    const sf = c.r1_manual_safety;
    document.querySelectorAll('#r1ManualSafetyChips .safety-chip').forEach((chip) => {
      const k = chip.dataset.sf;
      const on = (k === 'sump' && sf.stop_on_sump_empty) ||
                 (k === 'oh'   && sf.stop_on_oh_full) ||
                 (k === 'dry'  && sf.stop_on_dry_run) ||
                 (k === 'oc'   && sf.stop_on_overcurrent);
      chip.classList.toggle('off', !on);
    });

    // R1 Timer countdown
    const r1TimerActive = t.r1_mode === 'TIMER' && t.r1 === 1 && t.r1_rem_s > 0;
    $('r1CountdownBox').classList.toggle('hidden', !r1TimerActive);
    if (r1TimerActive) {
      $('r1CountdownVal').textContent = formatDuration(t.r1_rem_s);
    }

    // ---- RELAY 2 ----
    const r2Wait = t.r2_mode === 'CURRENT_WAIT';
    $('cardR2').classList.toggle('is-on', t.r2 === 1);
    $('cardR2').classList.toggle('is-wait', r2Wait);
    $('r2ModeLbl').textContent = t.r2_mode;

    const r2Badge = $('r2StateBadge');
    r2Badge.className = 'relay-state-badge' + (t.r2 === 1 ? ' on' : r2Wait ? ' wait' : '');
    $('r2StateTxt').textContent = t.r2 === 1 ? 'ON' : r2Wait ? 'WAITING R1' : 'OFF';

    ['MANUAL', 'TIMER', 'CURRENT'].forEach((m) => {
      const btn = $(`r2Tab${m[0] + m.slice(1).toLowerCase()}`);
      const panel = $(`r2Panel${m[0] + m.slice(1).toLowerCase()}`);
      btn.classList.toggle('active', state.r2UiTab === m && !(m === 'CURRENT' && r2Wait));
      btn.classList.toggle('active-amber', state.r2UiTab === m && m === 'CURRENT' && r2Wait);
      panel.classList.toggle('hidden', state.r2UiTab !== m);
    });

    $('r2SimulWarn').classList.toggle('hidden', !(t.r1 === 1));
    $('r2WaitBanner').classList.toggle('hidden', !r2Wait);
    $('r2RuleSummary').textContent = `${c.r2_curr.trigger_dir} ${Number(c.r2_curr.off_curr_a).toFixed(2)} A`;
    $('r2RuleDb').textContent      = `${c.r2_curr.debounce_sec} s`;
    $('r2RuleGr').textContent      = `${c.r2_curr.grace_sec} s`;

    const r2TimerActive = t.r2_mode === 'TIMER' && t.r2 === 1 && t.r2_rem_s > 0;
    $('r2CountdownBox').classList.toggle('hidden', !r2TimerActive);
    if (r2TimerActive) {
      $('r2CountdownVal').textContent = formatDuration(t.r2_rem_s);
    }

    // ---- CAL_ZERO Safety Lock (Contract Section 1.2 & 6) ----
    const anyRelayOn = (t.r1 === 1 || t.r2 === 1);
    $('btnCalZero').disabled = anyRelayOn;
    $('calZeroBlockedNote').classList.toggle('hidden', !anyRelayOn);
  }

  function renderSyncStatus() {
    const desired = state.cfg.cfg_ver;
    const nanoVer = state.tel ? state.tel.cfg_ver : null;

    $('lblDesiredVer').textContent = `v${desired}`;
    $('lblNanoVer').textContent    = nanoVer !== null ? `v${nanoVer}` : 'v--';

    const pill = $('pillSyncStatus');
    const txt  = $('txtSyncStatus');
    pill.className = 'pill';

    if (state.cfgDirty) {
      pill.classList.add('warn');
      txt.textContent = 'Unsaved Edits';
    } else if (nanoVer !== null && nanoVer === desired) {
      pill.classList.add('connected');
      txt.textContent = 'Synced with Nano';
    } else if (nanoVer !== null) {
      pill.classList.add('connecting');
      txt.textContent = 'Pending Nano Sync';
    } else {
      txt.textContent = 'Waiting for Nano';
    }
  }

  function renderEvents() {
    const listEl = $('eventList');
    const f = state.eventFilter;

    const filtered = state.events.filter((e) => {
      const code = e.ev || '';
      if (f === 'all')   return true;
      if (f === 'fault') return code.startsWith('fault_');
      if (f === 'motor') return code.startsWith('motor_') || code === 'timer_done';
      if (f === 'aux')   return code.startsWith('aux_');
      if (f === 'sys')   return ['boot', 'config_applied', 'cal_zero_ok', 'cal_zero_err'].includes(code);
      return true;
    });

    $('eventCountPill').textContent = `${filtered.length} event${filtered.length === 1 ? '' : 's'}`;

    if (filtered.length === 0) {
      listEl.innerHTML = '<div class="empty-state">No events match this filter yet.</div>';
      return;
    }

    listEl.innerHTML = '';
    for (const ev of filtered) {
      const code = ev.ev || 'event';
      let icoCls = 'ev-sys', icoTxt = 'i';
      if (code === 'fault_cleared' || code === 'cal_zero_ok' || code === 'config_applied') {
        icoCls = 'ev-ok'; icoTxt = '✓';
      } else if (code.startsWith('fault_') || code === 'cal_zero_err') {
        icoCls = 'ev-fault'; icoTxt = '!';
      } else if (code.startsWith('motor_') || code === 'timer_done') {
        icoCls = 'ev-motor'; icoTxt = 'M';
      } else if (code.startsWith('aux_')) {
        icoCls = 'ev-aux'; icoTxt = 'A';
      }

      const row = document.createElement('div');
      row.className = 'event-row';
      row.innerHTML = `
        <div class="event-ico ${icoCls}">${icoTxt}</div>
        <div>
          <div class="event-top">
            <span class="event-code"></span>
            <span class="event-time"></span>
          </div>
          <div class="event-msg"></div>
          <div class="event-metrics"></div>
        </div>
      `;
      row.querySelector('.event-code').textContent = code;
      row.querySelector('.event-time').textContent = formatClockTime(ev.ts);
      row.querySelector('.event-msg').textContent  = ev.msg || code;
      row.querySelector('.event-metrics').textContent =
        `OH ${Number(ev.oh_pct || 0).toFixed(1)}% • Sump ${Number(ev.sump_pct || 0).toFixed(1)}% • ${Number(ev.curr_a || 0).toFixed(2)} A • R1:${ev.r1 ? 'ON' : 'OFF'} R2:${ev.r2 ? 'ON' : 'OFF'}`;
      listEl.appendChild(row);
    }
  }

  function renderAll() {
    renderHeaderStatus();
    renderFaultBanner();
    renderTanksAndCurrent();
    renderRelays();
    renderSyncStatus();
  }

  // ==========================================================================
  // 6. SETTINGS FORM POPULATION, VALIDATION & SYNC
  // ==========================================================================

  function buildNtfyCheckboxes() {
    const grid = $('ntfyEventsGrid');
    grid.innerHTML = '';
    for (const code of FROZEN_EVENTS) {
      const lbl = document.createElement('label');
      lbl.className = 'chk-card';
      lbl.innerHTML = `<input type="checkbox" data-ntfy-ev="${code}" /><span>${code}</span>`;
      grid.appendChild(lbl);
    }
  }

  function populateSettingsForm() {
    const c = state.cfg;
    $('credUser').value         = state.creds.user;
    $('credKey').value          = state.creds.key;
    $('prefStaleSec').value     = state.prefs.staleSec;
    $('prefBrowserNotif').checked = state.prefs.browserNotif;

    $('cfgOhEmpty').value       = c.oh.empty_raw;
    $('cfgOhFull').value        = c.oh.full_raw;
    $('cfgOhCap').value         = c.oh.capacity_liters;
    $('cfgOhStart').value       = c.oh.start_pct;
    $('cfgOhStop').value        = c.oh.stop_pct;

    $('cfgSumpEmpty').value     = c.sump.empty_raw;
    $('cfgSumpFull').value      = c.sump.full_raw;
    $('cfgSumpCap').value       = c.sump.capacity_liters;
    $('cfgSumpInvert').checked  = Boolean(c.sump.invert);
    $('cfgSumpMin').value       = c.sump.min_pct;
    $('cfgSumpRec').value       = c.sump.recover_pct;

    $('cfgCurrZero').value      = Number(c.curr.zero_volt).toFixed(2);
    $('cfgCurrMv').value        = Number(c.curr.mv_per_a).toFixed(1);
    $('cfgCurrGrace').value     = c.curr.grace_sec;
    $('cfgCurrMin').value       = c.curr.min_run_curr_a;
    $('cfgCurrTrip').value      = c.curr.low_curr_trip_sec;
    $('cfgCurrMax').value       = c.curr.max_curr_a;

    $('cfgSfSump').checked      = Boolean(c.r1_manual_safety.stop_on_sump_empty);
    $('cfgSfOh').checked        = Boolean(c.r1_manual_safety.stop_on_oh_full);
    $('cfgSfDry').checked       = Boolean(c.r1_manual_safety.stop_on_dry_run);
    $('cfgSfOc').checked        = Boolean(c.r1_manual_safety.stop_on_overcurrent);

    $('cfgR2OffCurr').value     = c.r2_curr.off_curr_a;
    $('cfgR2Dir').value         = c.r2_curr.trigger_dir;
    $('cfgR2Grace').value       = c.r2_curr.grace_sec;
    $('cfgR2Db').value          = c.r2_curr.debounce_sec;

    $('cfgDefR1Min').value      = Math.max(1, Math.round((c.timers_default.r1_sec || 1800) / 60));
    $('cfgDefR2Min').value      = Math.max(1, Math.round((c.timers_default.r2_sec || 900) / 60));

    $('cfgNtfyEnabled').checked = Boolean(c.ntfy.enabled);
    $('cfgNtfyTopic').value     = c.ntfy.topic || '';
    updateNtfyPreview();

    document.querySelectorAll('[data-ntfy-ev]').forEach((cb) => {
      cb.checked = c.ntfy.events.includes(cb.dataset.ntfyEv);
    });

    // Also prefill dashboard timer pickers from defaults
    const r1m = Math.round((c.timers_default.r1_sec || 1800) / 60);
    $('r1Hours').value = Math.floor(r1m / 60);
    $('r1Mins').value  = r1m % 60;

    const r2m = Math.round((c.timers_default.r2_sec || 900) / 60);
    $('r2Hours').value = Math.floor(r2m / 60);
    $('r2Mins').value  = r2m % 60;
  }

  function updateNtfyPreview() {
    const t = ($('cfgNtfyTopic').value || '').trim();
    $('ntfyUrlPreview').textContent = t ? `https://ntfy.sh/${t}` : 'https://ntfy.sh/<your-topic>';
  }

  function readAndValidateConfigForm(action = 'NONE') {
    const nextVer = Math.max(state.cfg.cfg_ver, state.tel ? state.tel.cfg_ver : 0) + 1;

    const cfg = {
      cfg_ver: nextVer,
      action,
      oh: {
        empty_raw:       Math.round(Number($('cfgOhEmpty').value)),
        full_raw:        Math.round(Number($('cfgOhFull').value)),
        capacity_liters: Math.round(Number($('cfgOhCap').value)),
        start_pct:       Math.round(Number($('cfgOhStart').value)),
        stop_pct:        Math.round(Number($('cfgOhStop').value))
      },
      sump: {
        empty_raw:       Math.round(Number($('cfgSumpEmpty').value)),
        full_raw:        Math.round(Number($('cfgSumpFull').value)),
        invert:          Boolean($('cfgSumpInvert').checked),
        capacity_liters: Math.round(Number($('cfgSumpCap').value)),
        min_pct:         Math.round(Number($('cfgSumpMin').value)),
        recover_pct:     Math.round(Number($('cfgSumpRec').value))
      },
      curr: {
        zero_volt:         Number(Number($('cfgCurrZero').value).toFixed(2)),
        mv_per_a:          Number(Number($('cfgCurrMv').value).toFixed(1)),
        grace_sec:         Math.round(Number($('cfgCurrGrace').value)),
        min_run_curr_a:    Number(Number($('cfgCurrMin').value).toFixed(2)),
        low_curr_trip_sec: Math.round(Number($('cfgCurrTrip').value)),
        max_curr_a:        Number(Number($('cfgCurrMax').value).toFixed(2))
      },
      r1_manual_safety: {
        stop_on_sump_empty:  Boolean($('cfgSfSump').checked),
        stop_on_oh_full:     Boolean($('cfgSfOh').checked),
        stop_on_dry_run:     Boolean($('cfgSfDry').checked),
        stop_on_overcurrent: Boolean($('cfgSfOc').checked)
      },
      r2_curr: {
        off_curr_a:   Number(Number($('cfgR2OffCurr').value).toFixed(2)),
        trigger_dir:  $('cfgR2Dir').value === 'ABOVE' ? 'ABOVE' : 'BELOW',
        grace_sec:    Math.round(Number($('cfgR2Grace').value)),
        debounce_sec: Math.round(Number($('cfgR2Db').value))
      },
      timers_default: {
        r1_sec: Math.max(60, Math.min(86400, Math.round(Number($('cfgDefR1Min').value) * 60))),
        r2_sec: Math.max(60, Math.min(86400, Math.round(Number($('cfgDefR2Min').value) * 60)))
      },
      ntfy: {
        enabled: Boolean($('cfgNtfyEnabled').checked),
        topic:   ($('cfgNtfyTopic').value || '').trim(),
        events:  Array.from(document.querySelectorAll('[data-ntfy-ev]:checked')).map((cb) => cb.dataset.ntfyEv)
      }
    };

    // Match Nano Phase 1 validateConfig() bounds strictly
    if (cfg.oh.empty_raw < 0 || cfg.oh.empty_raw > 1023 || cfg.oh.full_raw < 0 || cfg.oh.full_raw > 1023 || cfg.oh.empty_raw === cfg.oh.full_raw) {
      return { error: 'Overhead empty/full ADC must be 0–1023 and not equal.' };
    }
    if (cfg.oh.start_pct >= cfg.oh.stop_pct || cfg.oh.stop_pct > 100 || cfg.oh.start_pct < 0) {
      return { error: 'Overhead Start % must be strictly less than Stop % (0–100).' };
    }
    if (cfg.oh.capacity_liters < 1 || cfg.sump.capacity_liters < 1) {
      return { error: 'Tank & Sump capacities must be greater than 0 liters.' };
    }
    if (cfg.sump.empty_raw === cfg.sump.full_raw) {
      return { error: 'Sump empty and full raw counts cannot be equal.' };
    }
    if (cfg.sump.min_pct >= cfg.sump.recover_pct || cfg.sump.recover_pct > 100 || cfg.sump.min_pct < 0) {
      return { error: 'Sump Min % must be strictly less than Recover % (0–100).' };
    }
    if (cfg.curr.zero_volt < 0.5 || cfg.curr.zero_volt > 4.5) {
      return { error: 'WCS1800 Zero Voltage must be between 0.5 V and 4.5 V.' };
    }
    if (cfg.curr.mv_per_a < 5 || cfg.curr.mv_per_a > 500) {
      return { error: 'WCS1800 sensitivity must be between 5 and 500 mV/A.' };
    }
    if (cfg.curr.max_curr_a <= cfg.curr.min_run_curr_a || cfg.curr.max_curr_a > 100) {
      return { error: 'Overcurrent Max Amps must exceed Dry-Run Min Amps (<= 100 A).' };
    }
    return { cfg };
  }

  function pushConfigSync(action = 'NONE') {
    const res = readAndValidateConfigForm(action);
    if (res.error) {
      toast(res.error, 'err');
      return;
    }
    if (publishFeed(FEEDS.cfg, res.cfg)) {
      state.cfg = res.cfg;
      state.cfg.action = 'NONE';
      state.cfgDirty = false;
      saveCfgLocal();
      renderAll();
      toast(action === 'CAL_ZERO' ? `Zero calibration sent (v${res.cfg.cfg_ver})...` : `Config v${res.cfg.cfg_ver} published to controller`, 'ok');
    }
  }

  // ==========================================================================
  // 7. BUILT-IN CONTRACT v1.0 DEMO SIMULATOR (FOR INSTANT UI PREVIEW)
  // ==========================================================================

  const sim = {
    oh_pct: 58.0,
    sump_pct: 74.0,
    r1: 0,
    r2: 0,
    r1_mode: 'AUTO',
    r2_mode: 'MANUAL',
    r1_rem_s: 0,
    r2_rem_s: 0,
    fault: 'NONE',
    uptime_s: 1420,
    cfg_ver: 1,
    r2CurrTicks: 0
  };

  function toggleDemoMode(forceOn = null) {
    const next = forceOn !== null ? forceOn : !state.demoMode;
    if (next === state.demoMode) return;
    state.demoMode = next;

    if (next) {
      disconnectMqtt();
      $('bannerSetup').classList.add('hidden');
      sim.cfg_ver = state.cfg.cfg_ver;
      state.events = [
        { id: 'd1', ts: Date.now() - 180000, ev: 'boot', msg: 'Nano boot (Demo Simulator)', r1: 0, r2: 0, curr_a: 0.02, oh_pct: 52, sump_pct: 78, uptime_s: 1240 },
        { id: 'd2', ts: Date.now() - 95000, ev: 'motor_on', msg: 'AUTO start', r1: 1, r2: 0, curr_a: 4.35, oh_pct: 24.5, sump_pct: 76, uptime_s: 1325 },
        { id: 'd3', ts: Date.now() - 30000, ev: 'motor_off', msg: 'Overhead tank full', r1: 0, r2: 0, curr_a: 0.03, oh_pct: 95.1, sump_pct: 74, uptime_s: 1390 }
      ];
      emitSimTelemetry();
      renderEvents();
      state.demoInterval = setInterval(stepDemoTick, 1000);
      toast('Demo Simulator enabled — test all modes & interlocks live!', 'ok');
    } else {
      clearInterval(state.demoInterval);
      state.demoInterval = null;
      state.connStatus = 'disconnected';
      toast('Demo Simulator stopped.', 'warn');
      connectMqtt();
      bootstrapFromRest();
    }
    renderHeaderStatus();
  }

  function pushSimEvent(ev, msg) {
    handleLiveEvent({
      ev, msg,
      r1: sim.r1, r2: sim.r2,
      curr_a: state.tel ? state.tel.curr_a : 0,
      oh_pct: sim.oh_pct,
      sump_pct: sim.sump_pct,
      uptime_s: sim.uptime_s
    });
  }

  function emitSimTelemetry() {
    const c = state.cfg;
    const baseCurr = (sim.r1 ? 4.35 : 0) + (sim.r2 ? 1.45 : 0) + 0.02;
    const jitter = (Math.random() - 0.5) * 0.08;
    const ohRaw = Math.round(c.oh.empty_raw + (sim.oh_pct / 100) * (c.oh.full_raw - c.oh.empty_raw));
    const spRaw = Math.round(c.sump.empty_raw + (sim.sump_pct / 100) * (c.sump.full_raw - c.sump.empty_raw));
    applyTelemetry({
      oh_pct: Number(sim.oh_pct.toFixed(1)),
      oh_liters: Math.round((sim.oh_pct / 100) * c.oh.capacity_liters),
      sump_pct: Number(sim.sump_pct.toFixed(1)),
      sump_liters: Math.round((sim.sump_pct / 100) * c.sump.capacity_liters),
      curr_a: Math.max(0, Number((baseCurr + jitter).toFixed(2))),
      r1: sim.r1,
      r2: sim.r2,
      r1_mode: sim.r1_mode,
      r2_mode: sim.r2_mode,
      r1_rem_s: sim.r1_rem_s,
      r2_rem_s: sim.r2_rem_s,
      fault: sim.fault,
      uptime_s: sim.uptime_s,
      oh_raw: ohRaw,
      sump_raw: spRaw,
      cfg_ver: sim.cfg_ver
    }, Date.now());
  }

  function stepDemoTick() {
    const c = state.cfg;
    sim.uptime_s++;

    // Simulate filling / slow household draw
    if (sim.r1 === 1) {
      sim.oh_pct = Math.min(100, sim.oh_pct + 1.4);
      sim.sump_pct = Math.max(0, sim.sump_pct - 0.7);
      if (sim.oh_pct >= c.oh.stop_pct && (sim.r1_mode !== 'MANUAL' || c.r1_manual_safety.stop_on_oh_full)) {
        sim.r1 = 0;
        if (sim.r1_mode === 'TIMER') { sim.r1_mode = 'MANUAL'; sim.r1_rem_s = 0; }
        pushSimEvent('motor_off', 'Overhead tank full');
      }
      if (sim.sump_pct <= c.sump.min_pct && (sim.r1_mode !== 'MANUAL' || c.r1_manual_safety.stop_on_sump_empty)) {
        sim.r1 = 0;
        sim.fault = 'SUMP_LOW';
        if (sim.r1_mode === 'TIMER') { sim.r1_mode = 'MANUAL'; sim.r1_rem_s = 0; }
        pushSimEvent('fault_sump_low', 'Sump below min level');
        pushSimEvent('motor_off', 'Sump low cutoff');
      }
    } else {
      sim.oh_pct = Math.max(10, sim.oh_pct - 0.25);
      sim.sump_pct = Math.min(88, sim.sump_pct + 0.15);
      if (sim.fault === 'SUMP_LOW' && sim.sump_pct >= c.sump.recover_pct) {
        sim.fault = 'NONE';
        pushSimEvent('fault_cleared', 'Sump recovered');
      }
    }

    // R1 AUTO start (defers while R2 CURRENT active)
    if (sim.r1_mode === 'AUTO' && sim.r1 === 0 && sim.fault === 'NONE' &&
        sim.oh_pct <= c.oh.start_pct && sim.sump_pct >= c.sump.recover_pct && sim.r2_mode !== 'CURRENT') {
      sim.r1 = 1;
      pushSimEvent('motor_on', 'AUTO start');
    }

    // R1 Timer
    if (sim.r1_mode === 'TIMER' && sim.r1 === 1) {
      if (sim.r1_rem_s > 0) sim.r1_rem_s--;
      if (sim.r1_rem_s === 0) {
        sim.r1 = 0;
        sim.r1_mode = 'MANUAL';
        pushSimEvent('timer_done', 'Relay 1 timer finished');
        pushSimEvent('motor_off', 'Timer completed');
      }
    }

    // R2 Shared WCS1800 Interlock: CURRENT_WAIT -> CURRENT
    if (sim.r2_mode === 'CURRENT_WAIT' && sim.r1 === 0) {
      sim.r2_mode = 'CURRENT';
      sim.r2 = 1;
      sim.r2CurrTicks = 0;
      pushSimEvent('aux_on', 'CURRENT started after R1 OFF');
    }

    // R2 Timer
    if (sim.r2_mode === 'TIMER' && sim.r2 === 1) {
      if (sim.r2_rem_s > 0) sim.r2_rem_s--;
      if (sim.r2_rem_s === 0) {
        sim.r2 = 0;
        sim.r2_mode = 'MANUAL';
        pushSimEvent('aux_timer_done', 'Relay 2 timer finished');
        pushSimEvent('aux_off', 'Aux timer completed');
      }
    }

    emitSimTelemetry();
  }

  function handleDemoPublish(feedKey, payload) {
    if (feedKey === FEEDS.r1) {
      const cmd = payload.cmd;
      if (cmd === 'CLEAR_FAULT') {
        sim.fault = 'NONE';
        pushSimEvent('fault_cleared', 'Latched fault cleared');
      } else if (cmd === 'OFF') {
        if (sim.r1) pushSimEvent('motor_off', 'MANUAL off');
        sim.r1 = 0; sim.r1_mode = 'MANUAL'; sim.r1_rem_s = 0;
      } else if (cmd === 'AUTO') {
        sim.r1_mode = 'AUTO'; sim.r1_rem_s = 0;
      } else if (cmd === 'ON' || cmd === 'TIMER') {
        if (sim.r2_mode === 'CURRENT') {
          sim.r2 = 0; sim.r2_mode = 'MANUAL';
          pushSimEvent('aux_curr_cancelled', 'Cancelled by R1 priority');
          pushSimEvent('aux_off', 'R1 priority override');
        }
        sim.r1 = 1;
        sim.r1_mode = cmd === 'TIMER' ? 'TIMER' : 'MANUAL';
        sim.r1_rem_s = cmd === 'TIMER' ? (payload.sec || 1800) : 0;
        pushSimEvent('motor_on', cmd === 'TIMER' ? 'TIMER start' : 'MANUAL on');
      }
      emitSimTelemetry();
      return;
    }

    if (feedKey === FEEDS.r2) {
      const cmd = payload.cmd;
      if (cmd === 'OFF') {
        if (sim.r2) pushSimEvent('aux_off', 'MANUAL off');
        sim.r2 = 0; sim.r2_mode = 'MANUAL'; sim.r2_rem_s = 0;
      } else if (cmd === 'ON') {
        sim.r2 = 1; sim.r2_mode = 'MANUAL'; sim.r2_rem_s = 0;
        pushSimEvent('aux_on', 'MANUAL on');
      } else if (cmd === 'TIMER') {
        sim.r2 = 1; sim.r2_mode = 'TIMER'; sim.r2_rem_s = payload.sec || 900;
        pushSimEvent('aux_on', 'TIMER start');
      } else if (cmd === 'CURRENT') {
        if (sim.r1 === 1) {
          sim.r2 = 0; sim.r2_mode = 'CURRENT_WAIT';
          pushSimEvent('aux_curr_wait', 'Waiting for R1 OFF');
        } else {
          sim.r2 = 1; sim.r2_mode = 'CURRENT';
          pushSimEvent('aux_on', 'CURRENT start');
        }
      }
      emitSimTelemetry();
      return;
    }

    if (feedKey === FEEDS.cfg) {
      sim.cfg_ver = payload.cfg_ver;
      pushSimEvent('config_applied', 'Config saved to EEPROM');
      if (payload.action === 'CAL_ZERO') {
        if (sim.r1 || sim.r2) pushSimEvent('cal_zero_err', 'Rejected: relay energized');
        else pushSimEvent('cal_zero_ok', 'WCS1800 zero calibrated');
      }
      emitSimTelemetry();
    }
  }

  // ==========================================================================
  // 8. UI EVENT LISTENERS & NAVIGATION
  // ==========================================================================

  function switchTab(tab) {
    state.activeTab = tab;
    document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
    $(`view-${tab}`).classList.add('active');
    document.querySelectorAll('.nav-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === tab);
    });
  }

  function wireUiEvents() {
    // Navigation tabs
    document.querySelectorAll('.nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });
    $('btnGotoSetup').addEventListener('click', () => switchTab('settings'));
    $('btnStartDemoQuick').addEventListener('click', () => toggleDemoMode(true));
    $('btnDemoToggle').addEventListener('click', () => toggleDemoMode());

    // Theme switch
    $('btnTheme').addEventListener('click', () => {
      applyTheme(state.prefs.theme === 'dark' ? 'light' : 'dark');
    });

    // Fault & Stale actions
    $('btnClearFault').addEventListener('click', () => sendRelay1Cmd('CLEAR_FAULT'));
    $('btnRefreshRest').addEventListener('click', () => bootstrapFromRest());

    // Relay 1 Mode Tabs & Controls
    document.querySelectorAll('[data-r1tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.r1UiTab = btn.dataset.r1tab;
        state.r1TabPinned = true;
        renderRelays();
      });
    });
    $('btnR1SetAuto').addEventListener('click', () => { state.r1TabPinned = false; sendRelay1Cmd('AUTO'); });
    $('btnR1AutoStop').addEventListener('click', () => { state.r1TabPinned = false; sendRelay1Cmd('OFF'); });
    $('btnR1On').addEventListener('click', () => { state.r1TabPinned = false; sendRelay1Cmd('ON'); });
    $('btnR1Off').addEventListener('click', () => { state.r1TabPinned = false; sendRelay1Cmd('OFF'); });
    $('btnR1TimerStop').addEventListener('click', () => { state.r1TabPinned = false; sendRelay1Cmd('OFF'); });

    document.querySelectorAll('[data-preset-r1]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const [h, m] = btn.dataset.presetR1.split(',').map(Number);
        $('r1Hours').value = h;
        $('r1Mins').value  = m;
      });
    });

    $('btnR1StartTimer').addEventListener('click', () => {
      const h = Math.max(0, Math.min(23, Math.floor(Number($('r1Hours').value) || 0)));
      const m = Math.max(0, Math.min(59, Math.floor(Number($('r1Mins').value) || 0)));
      const sec = h * 3600 + m * 60;
      if (sec <= 0) { toast('Set at least 1 minute to start the motor timer.', 'warn'); return; }
      state.r1TabPinned = false;
      sendRelay1Cmd('TIMER', sec);
    });

    // Relay 2 Mode Tabs & Controls
    document.querySelectorAll('[data-r2tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.r2UiTab = btn.dataset.r2tab;
        state.r2TabPinned = true;
        renderRelays();
      });
    });
    $('btnR2On').addEventListener('click', () => { state.r2TabPinned = false; sendRelay2Cmd('ON'); });
    $('btnR2Off').addEventListener('click', () => { state.r2TabPinned = false; sendRelay2Cmd('OFF'); });
    $('btnR2TimerStop').addEventListener('click', () => { state.r2TabPinned = false; sendRelay2Cmd('OFF'); });
    $('btnR2StartCurr').addEventListener('click', () => { state.r2TabPinned = false; sendRelay2Cmd('CURRENT'); });
    $('btnR2StopCurr').addEventListener('click', () => { state.r2TabPinned = false; sendRelay2Cmd('OFF'); });

    document.querySelectorAll('[data-preset-r2]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const [h, m] = btn.dataset.presetR2.split(',').map(Number);
        $('r2Hours').value = h;
        $('r2Mins').value  = m;
      });
    });

    $('btnR2StartTimer').addEventListener('click', () => {
      const h = Math.max(0, Math.min(23, Math.floor(Number($('r2Hours').value) || 0)));
      const m = Math.max(0, Math.min(59, Math.floor(Number($('r2Mins').value) || 0)));
      const sec = h * 3600 + m * 60;
      if (sec <= 0) { toast('Set at least 1 minute to start the aux timer.', 'warn'); return; }
      state.r2TabPinned = false;
      sendRelay2Cmd('TIMER', sec);
    });

    // Events Filters
    document.querySelectorAll('[data-evfilter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.eventFilter = btn.dataset.evfilter;
        document.querySelectorAll('[data-evfilter]').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        renderEvents();
      });
    });
    $('btnReloadEvents').addEventListener('click', () => loadEventsRest());

    // Settings — Credentials & Preferences
    $('btnToggleKey').addEventListener('click', () => {
      const inp = $('credKey');
      const isPass = inp.type === 'password';
      inp.type = isPass ? 'text' : 'password';
      $('btnToggleKey').textContent = isPass ? 'Hide' : 'Show';
    });

    $('prefBrowserNotif').addEventListener('change', async (e) => {
      if (e.target.checked && 'Notification' in window && Notification.permission !== 'granted') {
        const perm = await Notification.requestPermission();
        if (perm !== 'granted') {
          e.target.checked = false;
          toast('Browser notification permission was not granted.', 'warn');
        }
      }
      state.prefs.browserNotif = e.target.checked;
      savePrefsLocal();
    });

    $('btnSaveCreds').addEventListener('click', () => {
      state.creds.user = ($('credUser').value || '').trim();
      state.creds.key  = ($('credKey').value  || '').trim();
      state.prefs.staleSec = Math.max(10, Math.min(300, Number($('prefStaleSec').value) || 30));
      saveCredsLocal();
      savePrefsLocal();
      if (state.demoMode) toggleDemoMode(false);
      else {
        connectMqtt();
        bootstrapFromRest();
      }
      toast('Credentials saved locally in browser.', 'ok');
    });

    $('btnLoadCloudCfg').addEventListener('click', () => {
      state.cfgDirty = false;
      bootstrapFromRest();
      toast('Reloading latest config from Adafruit IO...', 'ok');
    });

    // One-Tap Calibration Captures
    $('btnCapOhEmpty').addEventListener('click', () => {
      if (!state.tel) { toast('Waiting for live oh_raw telemetry.', 'warn'); return; }
      $('cfgOhEmpty').value = state.tel.oh_raw;
      markConfigDirty();
      toast(`Captured OH Empty ADC: ${state.tel.oh_raw}`, 'ok');
    });
    $('btnCapOhFull').addEventListener('click', () => {
      if (!state.tel) { toast('Waiting for live oh_raw telemetry.', 'warn'); return; }
      $('cfgOhFull').value = state.tel.oh_raw;
      markConfigDirty();
      toast(`Captured OH Full ADC: ${state.tel.oh_raw}`, 'ok');
    });
    $('btnCapSumpEmpty').addEventListener('click', () => {
      if (!state.tel) { toast('Waiting for live sump_raw telemetry.', 'warn'); return; }
      $('cfgSumpEmpty').value = state.tel.sump_raw;
      markConfigDirty();
      toast(`Captured Sump Empty raw: ${state.tel.sump_raw}`, 'ok');
    });
    $('btnCapSumpFull').addEventListener('click', () => {
      if (!state.tel) { toast('Waiting for live sump_raw telemetry.', 'warn'); return; }
      $('cfgSumpFull').value = state.tel.sump_raw;
      markConfigDirty();
      toast(`Captured Sump Full raw: ${state.tel.sump_raw}`, 'ok');
    });

    $('btnCalZero').addEventListener('click', () => {
      if (state.tel && (state.tel.r1 === 1 || state.tel.r2 === 1)) {
        toast('Turn both Relay 1 and Relay 2 OFF before calibrating zero.', 'err');
        return;
      }
      pushConfigSync('CAL_ZERO');
    });

    $('btnSaveConfigSync').addEventListener('click', () => pushConfigSync('NONE'));
    $('cfgNtfyTopic').addEventListener('input', () => { updateNtfyPreview(); markConfigDirty(); });

    // Mark dirty on any config input edit
    document.querySelectorAll('#view-settings input, #view-settings select').forEach((el) => {
      if (['credUser', 'credKey', 'prefStaleSec', 'prefBrowserNotif'].includes(el.id)) return;
      el.addEventListener('change', markConfigDirty);
    });
  }

  function markConfigDirty() {
    state.cfgDirty = true;
    renderSyncStatus();
  }

  // ==========================================================================
  // 9. LOCAL 1-SECOND TICKER (SMOOTH COUNTDOWNS & FRESHNESS CLOCK)
  // ==========================================================================

  function startUiTicker() {
    setInterval(() => {
      if (state.tel && !state.demoMode) {
        let changed = false;
        if (state.tel.r1 === 1 && state.tel.r1_mode === 'TIMER' && state.tel.r1_rem_s > 0) {
          state.tel.r1_rem_s--;
          changed = true;
        }
        if (state.tel.r2 === 1 && state.tel.r2_mode === 'TIMER' && state.tel.r2_rem_s > 0) {
          state.tel.r2_rem_s--;
          changed = true;
        }
        if (changed) renderRelays();
      }
      renderHeaderStatus();
    }, 1000);
  }

  // ==========================================================================
  // 10. INIT & SERVICE WORKER REGISTRATION
  // ==========================================================================

  function init() {
    loadLocalStorage();
    applyTheme(state.prefs.theme);
    buildNtfyCheckboxes();
    populateSettingsForm();
    wireUiEvents();
    renderAll();
    startUiTicker();

    if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }

    if (state.creds.user && state.creds.key) {
      bootstrapFromRest();
      connectMqtt();
    } else {
      $('bannerSetup').classList.remove('hidden');
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
