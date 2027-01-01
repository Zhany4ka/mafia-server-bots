'use strict';
// Local dashboard for a game server and its bot process.
const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const { testProvider, providerAvailable } = require('./deepseek');
const {
  BOT_NAMES,
  MODEL_CATALOG,
  DEFAULT_BOT_MODELS,
  normalizeBotModels,
  normalizeLang,
} = require('./models');
const { panelMessages, serializePanelI18nForBrowser } = require('./panel-i18n');
const Benchmark = require('./benchmark');

const ROOT = path.join(__dirname, '..');
const SETTINGS_FILE = path.join(ROOT, 'panel-settings.json');
const LOG_FILE = path.join(ROOT, 'logs', 'botgame.log');
const PANEL_PORT = Number(process.env.PANEL_PORT || 8787);
const BOT_PORT = Number(process.env.BOT_PORT || 3000);
const BOT_HOST = process.env.BOT_HOST === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1';
if ([PANEL_PORT, BOT_PORT].some(port => !Number.isInteger(port) || port < 1 || port > 65535) || PANEL_PORT === BOT_PORT) {
  throw new Error('Set PANEL_PORT and BOT_PORT to distinct ports between 1 and 65535.');
}

const DEFAULT_SETTINGS = {
  maxPlayers: 10,
  realPlayers: 0,
  botCount: 10,
  rolePool: '1,1,2,2,2,2,3,4,6,7',
  appRole: 0,
  safeApp: false,
  autoBots: true,
  speechGapMs: 3000,
  balaganMs: 30000,
  mafiaDiscussMs: 25000,
  language: normalizeLang(process.env.GAME_LANG || 'en'),
  promptCache: process.env.PROMPT_CACHE !== '0',
  showNightActions: false,
  manualBotStart: process.env.MANUAL_BOT_START !== '0',
  botModels: normalizeBotModels(process.env.BOT_MODELS),
};

let settings = { ...DEFAULT_SETTINGS };
try {
  const loaded = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
  settings = normalizeSettings(loaded);
} catch (_) {}

function normalizeSettings(raw) {
  // Only persist known game options. Provider credentials stay in the environment.
  const s = { ...settings };
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (Object.hasOwn(raw, key)) s[key] = raw[key];
  }
  s.maxPlayers = Math.max(10, Math.min(20, Math.floor(Number(s.maxPlayers) || 10)));
  if (raw.realPlayers === undefined) {
    if (raw.withPlayer !== undefined) s.realPlayers = raw.withPlayer ? 1 : 0;
    else if (raw.botCount !== undefined) s.realPlayers = s.maxPlayers - Number(raw.botCount);
  }
  s.realPlayers = Math.max(0, Math.min(s.maxPlayers, Math.floor(Number(s.realPlayers) || 0)));
  s.botCount = s.maxPlayers - s.realPlayers;
  s.rolePool = typeof s.rolePool === 'string'
    ? s.rolePool.split(',').map((x) => Number(x.trim())).filter((n) => n >= 1 && n <= 16).join(',')
    : settings.rolePool;
  s.appRole = Math.max(0, Math.min(16, Math.floor(Number(s.appRole) || 0)));
  s.safeApp = Boolean(s.safeApp);
  s.autoBots = Boolean(s.autoBots);
  s.speechGapMs = Math.max(500, Math.min(10000, Math.floor(Number(s.speechGapMs) || 3000)));
  s.balaganMs = Math.max(5000, Math.min(90000, Math.floor(Number(s.balaganMs) || 30000)));
  s.mafiaDiscussMs = Math.max(5000, Math.min(60000, Math.floor(Number(s.mafiaDiscussMs) || 25000)));
  s.language = normalizeLang(raw.language !== undefined ? raw.language : s.language);
  s.promptCache = raw.promptCache !== undefined ? Boolean(raw.promptCache) : (s.promptCache !== undefined ? Boolean(s.promptCache) : true);
  s.showNightActions = Boolean(raw.showNightActions !== undefined ? raw.showNightActions : s.showNightActions);
  s.manualBotStart = raw.manualBotStart !== undefined ? Boolean(raw.manualBotStart) : (s.manualBotStart !== undefined ? Boolean(s.manualBotStart) : true);
  s.botModels = normalizeBotModels(raw.botModels !== undefined ? raw.botModels : s.botModels);
  return s;
}

const PMSG = panelMessages(BOT_PORT);
const pm = () => PMSG[settings.language] || PMSG.en;

let serverProc = null;
let botsProc = null;
let lastAutoBotAt = 0;
let autoBotsPaused = false;
let commandQueue = Promise.resolve();
function runInOrder(command) {
  const result = commandQueue.then(command);
  commandQueue = result.catch((e) => pushRecent('server', e.message));
  return result;
}
const recent = { server: [], bots: [] };

function pushRecent(key, chunk) {
  for (const l of String(chunk).split(/\r?\n/).filter(Boolean)) {
    recent[key].push(l.slice(0, 350));
  }
  while (recent[key].length > 250) recent[key].shift();
}

function getGameAddresses() {
  if (BOT_HOST === '127.0.0.1') return [BOT_HOST];
  const scored = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    const isVirt = /vethernet|wsl|docker|virtual|vmware|vbox|radmin|hamachi|tailscale|zerotier|loopback/i.test(name);
    for (const info of ifaces[name] || []) {
      if (info.family === 'IPv4' && !info.internal) {
        const ip = info.address;
        let score = isVirt ? 0 : 10;
        if (/^192\.168\./.test(ip) && !ip.endsWith('.1')) score += 20;
        else if (/^10\./.test(ip) && !ip.endsWith('.1')) score += 10;
        else if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip) && !ip.endsWith('.1')) score += 5;
        scored.push({ ip, score });
      }
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map((x) => x.ip);
}

function httpReq(urlPath, method = 'GET', bodyObj = null, timeout = 2000) {
  if (!serverProc || serverProc.killed) return Promise.resolve(null);
  return new Promise((resolve) => {
    const body = bodyObj ? JSON.stringify(bodyObj) : null;
    const headers = body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {};
    const req = http.request({ host: '127.0.0.1', port: BOT_PORT, path: urlPath, method, headers, timeout }, (res) => {
      res.setEncoding('utf8');
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(d)); } catch (_) { resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, raw: d }); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    if (body) req.write(body);
    req.end();
  });
}

// A busy port may belong to another dashboard or an unrelated service.
async function probeStatus() {
  const proc = serverProc;
  if (!proc?.pid) return null;
  const status = await httpReq('/status', 'GET', null, 1500);
  return proc === serverProc && status?.pid === proc.pid ? status : null;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function buildServerEnv() {
  const env = {
    ...process.env,
    BOT_HOST,
    BOT_PORT: String(BOT_PORT),
    MAX_PLAYERS: String(settings.maxPlayers),
    REAL_PLAYERS: String(settings.realPlayers),
    ROLE_POOL: String(settings.rolePool || ''),
    SPEECH_GAP_MS: String(settings.speechGapMs),
    BALAGAN_MS: String(settings.balaganMs),
    MAFIA_DISCUSS_MS: String(settings.mafiaDiscussMs),
    GAME_LANG: String(settings.language || 'en'),
    PROMPT_CACHE: settings.promptCache ? '1' : '0',
    MANUAL_BOT_START: settings.manualBotStart ? '1' : '0',
    BOT_MODELS: JSON.stringify(settings.botModels || DEFAULT_BOT_MODELS),
  };
  if (settings.appRole > 0) env.APP_ROLE = String(settings.appRole); else delete env.APP_ROLE;
  if (settings.safeApp) env.SAFE_APP = '1'; else delete env.SAFE_APP;
  return env;
}

function spawnServer() {
  if (serverProc) return { ok: false, msg: pm().srvAlready };
  try {
    serverProc = cp.spawn(process.execPath, [path.join(ROOT, 'unifiedserver.js')], {
      cwd: ROOT,
      env: buildServerEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const proc = serverProc;
    serverProc.on('error', (err) => pushRecent('server', err.message));
    serverProc.stdout.setEncoding('utf8');
    serverProc.stderr.setEncoding('utf8');
    serverProc.stdout.on('data', (d) => pushRecent('server', d));
    serverProc.stderr.on('data', (d) => pushRecent('server', d));
    serverProc.on('close', (code) => {
      if (serverProc === proc) serverProc = null;
      recent.server.push('--- server exited (code ' + code + ') ---');
    });
    return { ok: true, msg: pm().srvStarting };
  } catch (e) {
    return { ok: false, msg: pm().srvStartErr(e.message) };
  }
}

function killProc(p) {
  if (!p) return;
  try { p.kill(); } catch (_) {}
}

function stopBotProcess() {
  killProc(botsProc);
  botsProc = null;
  lastAutoBotAt = 0;
}

async function stopServer() {
  stopBotProcess();
  autoBotsPaused = false;
  const proc = serverProc;
  if (proc && await probeStatus()) {
    // Give the managed server time to finalize its match report.
    await httpReq('/admin/shutdown', 'POST', {}, 1500);
    for (let i = 0; i < 20 && serverProc === proc; i++) await sleep(100);
  }
  if (proc && proc === serverProc) {
    killProc(proc);
    serverProc = null;
  }
  return { ok: true, msg: pm().srvStopped };
}

function botLimit(st) {
  return Math.max(0, st.max - st.realPlayers);
}

function hasPendingSettings(st) {
  if (!st) return false;
  if (st.max !== settings.maxPlayers || st.realPlayers !== settings.realPlayers) return true;
  if (st.rolePool && st.rolePool !== settings.rolePool) return true;
  if (st.language && st.language !== settings.language) return true;
  if (typeof st.promptCache === 'boolean' && st.promptCache !== settings.promptCache) return true;
  if (typeof st.manualBotStart === 'boolean' && st.manualBotStart !== settings.manualBotStart) return true;
  if (Array.isArray(st.botModels) && JSON.stringify(st.botModels.slice(0, 20)) !== JSON.stringify((settings.botModels || []).slice(0, 20))) return true;
  return ['appRole', 'safeApp', 'speechGapMs', 'balaganMs', 'mafiaDiscussMs']
    .some(key => st.config?.[key] !== undefined && st.config[key] !== settings[key]);
}

async function spawnBots(explicitCount, rebuild = false) {
  let st = await probeStatus();
  if (!st) return { ok: false, msg: pm().startFirst };
  if (st.phase !== 'lobby') return { ok: false, msg: pm().botsLobbyOnly };
  if (!Number.isInteger(st.realPlayers)) return { ok: false, msg: pm().restartMp };

  const limit = botLimit(st);
  const total = explicitCount ? Math.min(limit, st.bots + Math.floor(explicitCount)) : limit;
  if (!limit) return { ok: true, msg: pm().allHumanSeats };
  if (!rebuild && total <= st.bots) {
    return { ok: true, msg: pm().enoughBots(st.bots) };
  }
  if (botsProc || st.bots > 0) {
    const stopped = await stopBots();
    if (!stopped.ok) return stopped;
    st = await probeStatus();
    if (!st || st.phase !== 'lobby' || st.bots !== 0) {
      return { ok: false, msg: pm().roomChanged };
    }
  }
  const needed = Math.min(total, botLimit(st), st.max - st.players);
  if (needed <= 0) return { ok: false, msg: pm().noBotSeats };
  lastAutoBotAt = Date.now();
  autoBotsPaused = false;

  const env = {
    ...process.env,
    BOT_COUNT: String(needed),
    BOT_URL: 'http://127.0.0.1:' + BOT_PORT,
    BOT_TIMEOUT: process.env.BOT_TIMEOUT || '10800000',
    GAME_LANG: String(settings.language || 'en'),
    PROMPT_CACHE: settings.promptCache ? '1' : '0',
    MANUAL_BOT_START: settings.manualBotStart ? '1' : '0',
    BOT_MODELS: JSON.stringify(settings.botModels || DEFAULT_BOT_MODELS),
  };
  if (settings.safeApp) env.SAFE_APP = '1'; else delete env.SAFE_APP;

  try {
    botsProc = cp.spawn(process.execPath, [path.join(ROOT, 'bots.js')], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const proc = botsProc;
    botsProc.on('error', (err) => pushRecent('bots', err.message));
    botsProc.stdout.setEncoding('utf8');
    botsProc.stderr.setEncoding('utf8');
    botsProc.stdout.on('data', (d) => pushRecent('bots', d));
    botsProc.stderr.on('data', (d) => pushRecent('bots', d));
    botsProc.on('close', (code) => {
      if (botsProc === proc) botsProc = null;
      recent.bots.push('--- bots exited (code ' + code + ') ---');
    });
    return { ok: true, msg: pm().botsStarted(needed) };
  } catch (e) {
    return { ok: false, msg: pm().botsStartErr(e.message) };
  }
}

async function stopBots() {
  const st = await probeStatus();
  if (!st || !Number.isInteger(st.realPlayers) || !['lobby', 'ready', 'staging'].includes(st.phase)) {
    return { ok: false, msg: pm().kickLobbyOnly };
  }
  const k = await httpReq('/admin/kickbots', 'POST', {}, 2000);
  if (!k || !k.ok) return { ok: false, msg: k?.msg || pm().kickFail };
  stopBotProcess();
  autoBotsPaused = true;
  return { ok: true, msg: pm().botsKicked(k.kicked, k.left) };
}

function configPayload() {
  return {
    max: settings.maxPlayers,
    realPlayers: settings.realPlayers,
    rolePool: settings.rolePool,
    appRole: settings.appRole,
    safeApp: settings.safeApp,
    speechGapMs: settings.speechGapMs,
    balaganMs: settings.balaganMs,
    mafiaDiscussMs: settings.mafiaDiscussMs,
    language: settings.language,
    promptCache: settings.promptCache,
    manualBotStart: settings.manualBotStart,
    botModels: settings.botModels,
  };
}

async function applyConfigToServer() {
  const st = await probeStatus();
  if (!st) return null;
  if (!Number.isInteger(st.realPlayers)) return { ok: false, msg: pm().restartMp };
  return httpReq('/admin/config', 'POST', configPayload(), 2000);
}

async function startServerOnly() {
  let st = await probeStatus();
  if (st) {
    const applied = await applyConfigToServer();
    if (!applied?.ok) return { ok: false, msg: applied?.msg || pm().srvNoReply };
    return { ok: true, msg: pm().srvUpdated };
  }
  autoBotsPaused = false;
  const sp = spawnServer();
  if (!sp.ok) return sp;
  for (let i = 0; i < 25 && serverProc && !st; i++) {
    await sleep(300);
    st = await probeStatus();
  }
  if (!st) return { ok: false, msg: pm().srvTimeout };
  return { ok: true, msg: pm().srvStarted(settings.maxPlayers) };
}

async function startAll(withBotsNow = false) {
  const sr = await startServerOnly();
  if (!sr.ok) return sr;
  const autoSpawnZero = settings.realPlayers === 0 && !settings.manualBotStart;
  if (settings.botCount && (withBotsNow || autoSpawnZero)) {
    const br = await spawnBots();
    return { ok: br.ok, msg: pm().srvRunningPlus(br.msg) };
  }
  return sr;
}

// Reset the match without restarting the server.
async function newGame(summonBots = false) {
  stopBotProcess();
  autoBotsPaused = false;
  const st = await probeStatus();
  if (!st) return startAll(summonBots);

  const reset = await httpReq('/admin/newmatch', 'POST', configPayload(), 3000);
  if (reset && reset.ok) {
    let msg = pm().newMatchReady;
    const shouldSpawn = summonBots || (settings.realPlayers === 0 && !settings.manualBotStart);
    if (shouldSpawn && settings.botCount > 0) {
      await sleep(150);
      const br = await spawnBots();
      msg += ' ' + br.msg;
      if (!br.ok) return { ok: false, msg };
    }
    return { ok: true, msg };
  }
  return { ok: false, msg: reset?.msg || pm().srvNoReply };
}

// Start a 0-human match after spectators have joined (or seat bots & launch immediately)
async function startMatch() {
  let st = await probeStatus();
  if (!st) {
    const sr = await startServerOnly();
    if (!sr.ok) return sr;
    st = await probeStatus();
  }
  if (!st) return { ok: false, msg: pm().srvNoReply };
  if (st.phase === 'lobby' && st.realPlayers === 0) {
    const br = await spawnBots();
    if (!br.ok) return br;
    for (let i = 0; i < 30; i++) {
      await sleep(250);
      st = await probeStatus();
      if (st && (st.phase === 'staging' || st.phase === 'ready' || st.phase === 'speech')) break;
    }
  }
  if (st && st.phase === 'speech') {
    return { ok: true, msg: pm().matchStarted };
  }
  if (!st) return { ok: false, msg: pm().srvNoReply };
  const r = await httpReq('/admin/startmatch', 'POST', {}, 2500);
  if (!r || !r.ok) return { ok: false, msg: r?.msg || pm().matchNotReady };
  return { ok: true, msg: pm().matchStarted };
}

async function changeSettings(body) {
  const next = normalizeSettings(body);
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(next, null, 2) + '\n');
  settings = next;
  if (body.autoBots) autoBotsPaused = false;
  const keys = Object.keys(body);
  if (keys.length === 1 && 'autoBots' in body) {
    return { ok: true, settings, msg: pm().autoBotsSaved };
  }
  if (keys.length === 1 && 'showNightActions' in body) {
    return { ok: true, settings };
  }
  if (keys.length === 1 && 'language' in body) {
    const st = await probeStatus();
    if (st && st.phase === 'lobby') {
      await httpReq('/admin/config', 'POST', { language: settings.language }, 1500);
    }
    return { ok: true, settings, msg: pm().langSaved(settings.language) };
  }
  const applied = await applyConfigToServer();
  if (!applied?.ok) {
    const reason = applied?.msg || pm().willApplyStart;
    return { ok: true, settings, applied: false, msg: pm().savedNext(reason) };
  }
  autoBotsPaused = false;
  let msg = pm().applied(settings.realPlayers, settings.botCount);
  if (settings.botCount === 0) {
    stopBotProcess();
  } else if (body.repopulateBots || (settings.realPlayers === 0 && !settings.manualBotStart)) {
    const st = await probeStatus();
    if (st?.phase === 'lobby') {
      const br = await spawnBots(0, Boolean(body.repopulateBots));
      msg += ' ' + br.msg;
      if (!br.ok) return { ok: false, settings, applied: true, msg };
    }
  }
  return { ok: true, settings, applied: true, msg };
}

// Auto-fill bots in mixed rooms when humans join; in 0-human rooms, respect manualBotStart so spectators can enter first.
async function autoFillBots() {
  const st = await probeStatus();
  if (!st || st.phase !== 'lobby' || !Number.isInteger(st.realPlayers)) return;
  if (st.realPlayers === 0 && (st.manualBotStart || settings.manualBotStart)) return;
  if (st.realPlayers > 0 && !st.humans) autoBotsPaused = false;
  if (autoBotsPaused || (st.realPlayers > 0 && (!settings.autoBots || !st.humans))) return;
  if (st.bots >= botLimit(st) || Date.now() - lastAutoBotAt < 6000) return;
  await spawnBots();
}
const autoFillTimer = setInterval(() => runInOrder(autoFillBots), 1500);

function tailLog(n) {
  try {
    return fs.readFileSync(LOG_FILE, 'utf8').split(/\r?\n/).filter(Boolean).slice(-n);
  } catch (_) {
    return [];
  }
}

function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

const HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Mafia Server — Director Desk</title>
<link rel="icon" href="data:,">
<style>
  :root {
    --bg: #07060a;
    --bg2: #110e15;
    --card: rgba(18, 15, 22, 0.90);
    --card-solid: #141119;
    --card2: #1e1925;
    --border: rgba(212, 175, 55, 0.24);
    --border-soft: rgba(255, 236, 189, 0.10);
    --border-bright: rgba(243, 207, 122, 0.56);
    --gold: #d4af37;
    --gold-bright: #f6dc8d;
    --gold-deep: #8c6a1f;
    --gold-glow: rgba(212, 175, 55, 0.16);
    --text: #f3ead8;
    --text-soft: #d5cab6;
    --muted: #9b8e78;
    --crimson: #dc2626;
    --crimson-d: #88131d;
    --crimson-glow: rgba(220, 38, 38, 0.22);
    --emerald: #10b981;
    --emerald-d: #0f6b4a;
    --amber: #f59e0b;
    --purple: #a855f7;
    --blue: #3b82f6;
    --radius: 14px;
    --serif: Georgia, 'Times New Roman', serif;
    --sans: 'Segoe UI', system-ui, -apple-system, sans-serif;
    --mono: Consolas, 'Cascadia Code', monospace;
    --ambient-glow: rgba(212, 175, 55, 0.11);
    --ambient-accent: rgba(153, 27, 27, 0.12);
  }
  body[data-phase="day"] {
    --ambient-glow: rgba(245, 185, 66, 0.15);
    --ambient-accent: rgba(180, 83, 9, 0.12);
  }
  body[data-phase="night"] {
    --ambient-glow: rgba(99, 102, 241, 0.16);
    --ambient-accent: rgba(185, 28, 28, 0.18);
  }
  body[data-phase="over"] {
    --ambient-glow: rgba(212, 175, 55, 0.20);
    --ambient-accent: rgba(185, 28, 28, 0.22);
  }

  * { box-sizing: border-box; }
  html { scroll-behavior: smooth; }
  body {
    margin: 0;
    font-family: var(--sans);
    color: var(--text);
    min-height: 100vh;
    background:
      radial-gradient(ellipse 80% 45% at 50% -8%, var(--ambient-glow), transparent 68%),
      radial-gradient(ellipse 65% 40% at 88% 12%, var(--ambient-accent), transparent 62%),
      linear-gradient(180deg, rgba(7, 6, 10, 0.78) 0%, rgba(7, 6, 10, 0.94) 55%, rgba(6, 5, 8, 0.98) 100%),
      #100e16;
    background-attachment: fixed;
    transition: background-color .4s ease;
  }

  /* Custom scrollbars */
  ::-webkit-scrollbar { width: 8px; height: 8px; }
  ::-webkit-scrollbar-track { background: rgba(10, 8, 13, 0.7); border-radius: 6px; }
  ::-webkit-scrollbar-thumb { background: rgba(212, 175, 55, 0.30); border-radius: 6px; border: 1px solid rgba(0,0,0,0.4); }
  ::-webkit-scrollbar-thumb:hover { background: rgba(246, 220, 141, 0.52); }

  /* Card symbols and status markers */
  .sp-logo::before {
    content: '♠'; font: 36px/1 var(--serif); color: var(--gold-bright);
  }
  .sp-silence::before { content: '🤐'; font-size: 38px; }
  .sp-shuriken::before { content: '✦'; font-size: 24px; color: #fcb649; }
  .sp-skull::before { content: '☠'; font: 52px/1 var(--serif); color: #fee2e2; }

  .app { max-width: 1240px; margin: 0 auto; padding: 18px 18px 56px; position: relative; }

  /* Art Deco Topbar */
  .topbar {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
    gap: 14px; margin-bottom: 18px; padding: 14px 18px;
    background: linear-gradient(135deg, rgba(22, 18, 28, 0.94) 0%, rgba(12, 10, 16, 0.94) 100%);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55), inset 0 1px 0 rgba(246, 220, 141, 0.16);
    position: relative;
  }
  .topbar::after {
    content: ''; position: absolute; left: 24px; right: 24px; bottom: -1px; height: 1px;
    background: linear-gradient(90deg, transparent, var(--gold), transparent);
    opacity: .65;
  }
  .brand { display: flex; align-items: center; gap: 13px; }
  .brand-logo {
    width: 50px; height: 50px; border-radius: 13px;
    background: radial-gradient(circle at 30% 25%, #3b1218 0%, #17090c 72%);
    border: 1.5px solid rgba(246, 220, 141, 0.62);
    display: grid; place-items: center;
    box-shadow: 0 0 22px rgba(212, 175, 55, 0.24), inset 0 0 14px rgba(0, 0, 0, 0.7);
    position: relative; overflow: hidden;
  }
  .brand-title-row { display: flex; align-items: center; gap: 9px; flex-wrap: wrap; }
  .brand h1 {
    margin: 0; font-family: var(--serif); font-size: 21px; font-weight: 800; letter-spacing: 0.7px;
    background: linear-gradient(180deg, #fff5d6 0%, #f3cf7a 48%, #c6962b 100%);
    -webkit-background-clip: text; background-clip: text; color: transparent;
    text-transform: uppercase;
  }
  .brand-tag {
    font-size: 10px; font-weight: 800; letter-spacing: 1.2px; text-transform: uppercase;
    padding: 3px 8px; border-radius: 4px;
    background: rgba(212, 175, 55, 0.13); border: 1px solid rgba(212, 175, 55, 0.36);
    color: var(--gold-bright);
  }
  .brand small { display: block; color: var(--muted); font-size: 12px; margin-top: 2px; letter-spacing: .2px; }

  .pills { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .pill {
    display: inline-flex; align-items: center; gap: 7px;
    padding: 6px 12px; border-radius: 999px; font-size: 12px; font-weight: 700;
    background: rgba(12, 10, 16, 0.85); border: 1px solid rgba(212, 175, 55, 0.22);
    color: var(--text-soft); box-shadow: inset 0 1px 0 rgba(255,255,255,0.05);
  }
  .pill.ok { border-color: rgba(16, 185, 129, 0.48); color: #86efac; background: rgba(16, 185, 129, 0.11); }
  .pill.err { border-color: rgba(220, 38, 38, 0.50); color: #fca5a5; background: rgba(220, 38, 38, 0.12); }
  .pill.info { border-color: rgba(212, 175, 55, 0.45); color: var(--gold-bright); background: rgba(212, 175, 55, 0.11); }
  .pill.warn { border-color: rgba(245, 158, 11, 0.50); color: #fde68a; background: rgba(245, 158, 11, 0.12); }
  .pill.clickable { cursor: pointer; transition: .15s; }
  .pill.clickable:hover { border-color: var(--gold-bright); background: rgba(212, 175, 55, 0.20); transform: translateY(-1px); }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: currentColor; box-shadow: 0 0 8px currentColor; }

  /* Art Deco Navigation Tabs */
  .tabs {
    display: inline-flex; gap: 6px; padding: 5px; border-radius: 12px;
    background: rgba(14, 12, 19, 0.90); border: 1px solid var(--border);
    margin-bottom: 18px; max-width: 100%; overflow-x: auto;
    box-shadow: 0 8px 22px rgba(0, 0, 0, 0.42);
  }
  .tab {
    border: 1px solid transparent; background: transparent; color: var(--muted);
    font-family: var(--sans); font-size: 13.5px; font-weight: 700;
    padding: 9px 18px; border-radius: 9px; cursor: pointer; transition: .18s; white-space: nowrap;
    display: inline-flex; align-items: center; gap: 7px; letter-spacing: .2px;
  }
  .tab:hover { color: var(--text); background: rgba(212, 175, 55, 0.08); }
  .tab.active {
    background: linear-gradient(180deg, rgba(163, 30, 44, 0.88) 0%, rgba(102, 16, 26, 0.96) 100%);
    border-color: rgba(246, 220, 141, 0.55);
    color: #fff8e7;
    box-shadow: 0 4px 16px rgba(185, 28, 28, 0.35), inset 0 1px 0 rgba(255, 232, 173, 0.35);
  }
  .tab-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--amber); box-shadow: 0 0 8px var(--amber); display: none; }
  .tab-dot.show { display: inline-block; }
  .view { display: none; }
  .view.active { display: block; animation: viewFade .22s ease; }
  @keyframes viewFade { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: translateY(0); } }

  /* Art Deco Dossier Cards */
  .card {
    background: var(--card);
    backdrop-filter: blur(8px);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 18px;
    margin-bottom: 16px;
    box-shadow: 0 14px 36px rgba(0, 0, 0, 0.48), inset 0 1px 0 rgba(246, 220, 141, 0.12);
    position: relative;
  }
  .card-head {
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    margin-bottom: 14px; padding-bottom: 10px;
    border-bottom: 1px solid rgba(212, 175, 55, 0.16);
    flex-wrap: wrap;
  }
  .card-title {
    font-family: var(--serif); font-size: 17px; font-weight: 700; letter-spacing: .3px;
    color: var(--gold-bright); display: flex; align-items: center; gap: 8px; margin: 0;
  }
  .card-controls { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }

  /* 4-Stage Noir Timeline Stepper */
  .stepper {
    display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin-bottom: 16px;
  }
  .step {
    background: rgba(15, 12, 20, 0.88); border: 1px solid rgba(212, 175, 55, 0.16);
    border-radius: 11px; padding: 10px 12px; font-size: 12.5px; color: var(--muted);
    display: flex; align-items: center; gap: 10px; position: relative; transition: .2s;
  }
  .step b { font-size: 12px; letter-spacing: .6px; text-transform: uppercase; color: var(--text-soft); }
  .step-num {
    width: 28px; height: 28px; border-radius: 50%;
    background: rgba(212, 175, 55, 0.08); border: 1px solid rgba(212, 175, 55, 0.25);
    color: var(--muted); font-family: var(--serif); font-weight: 700; font-size: 12px;
    display: grid; place-items: center; flex-shrink: 0;
  }
  .step.done {
    border-color: rgba(16, 185, 129, 0.36); color: #bbf7d0;
    background: linear-gradient(135deg, rgba(16, 185, 129, 0.10), rgba(14, 12, 19, 0.90));
  }
  .step.done b { color: #d1fae5; }
  .step.done .step-num {
    background: linear-gradient(135deg, #10b981, #047857); border-color: #6ee7b7; color: #fff;
  }
  .step.now {
    border-color: var(--gold); color: var(--text);
    background: linear-gradient(135deg, rgba(212, 175, 55, 0.15), rgba(20, 15, 24, 0.94));
    box-shadow: 0 0 20px rgba(212, 175, 55, 0.14);
  }
  .step.now b { color: var(--gold-bright); }
  .step.now .step-num {
    background: linear-gradient(135deg, #f6dc8d, #b8871f); border-color: #fff1c2; color: #161006;
    box-shadow: 0 0 12px rgba(246, 220, 141, 0.45);
  }

  /* Cinematic Noir Hero Banner */
  .hero {
    position: relative; overflow: hidden;
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
    gap: 20px; padding: 24px 26px; border-radius: 16px;
    background: #100c14;
    border: 1.5px solid rgba(212, 175, 55, 0.42);
    box-shadow: 0 18px 46px rgba(0, 0, 0, 0.62), inset 0 0 40px rgba(0, 0, 0, 0.55);
    margin-bottom: 14px;
  }
  .hero::before {
    content: ''; position: absolute; inset: 0;
    background-image:
      linear-gradient(100deg, #100c14 5%, transparent 75%),
      repeating-linear-gradient(45deg, transparent 0 13px, #ffdc8d08 13px 14px),
      repeating-linear-gradient(-45deg, transparent 0 13px, #ffdc8d08 13px 14px),
      radial-gradient(ellipse at 77% 55%, var(--ambient-glow), transparent 75%),
      linear-gradient(110deg, #100c14, var(--ambient-accent));
    opacity: .95; pointer-events: none; z-index: 0;
  }
  .hero::after {
    content: ''; position: absolute; inset: 7px; border-radius: 11px;
    border: 1px solid rgba(246, 220, 141, 0.16);
    pointer-events: none; z-index: 1;
  }
  .hero-left { position: relative; z-index: 2; flex: 1 1 360px; }
  .hero-win-art {
    display: none; position: relative; z-index: 2;
    width: 220px; flex-shrink: 0; border-radius: 10px; overflow: hidden;
    border: 1.5px solid rgba(246, 220, 141, 0.55);
    box-shadow: 0 12px 30px rgba(0, 0, 0, 0.72), 0 0 24px rgba(212, 175, 55, 0.24);
    background: #09070b;
  }
  .hero-win-art.show { display: block; }
  .hero-win-art {
    text-align: center; padding: 15px; font-size: 42px;
    background: radial-gradient(ellipse, var(--gold-glow), transparent);
  }
  .hero-status {
    font-family: var(--serif); font-size: 27px; font-weight: 800; line-height: 1.18;
    margin: 0 0 8px; color: #fff6df; text-shadow: 0 2px 14px rgba(0, 0, 0, 0.8);
  }
  .hero-sub { font-size: 14.5px; color: #dcd0bc; line-height: 1.48; max-width: 680px; }
  .hero-tip {
    margin-top: 12px; display: inline-block; padding: 9px 14px; border-radius: 10px;
    background: rgba(8, 6, 11, 0.76); backdrop-filter: blur(6px);
    border: 1px solid rgba(212, 175, 55, 0.28);
    border-left: 3px solid var(--gold);
    font-size: 13px; color: #e6dac5; line-height: 1.45;
  }
  .hero-tip b { color: var(--gold-bright); }
  .hero-actions {
    position: relative; z-index: 2; display: flex; flex-direction: column; gap: 9px; min-width: 250px;
  }

  /* Brass-Trimmed Casino & Speakeasy Buttons */
  .btn {
    font-family: var(--sans); border: 1px solid rgba(212, 175, 55, 0.28);
    background: linear-gradient(180deg, #25202e 0%, #17131e 100%);
    color: var(--text); padding: 10px 14px; border-radius: 10px;
    font-size: 13.5px; font-weight: 700; cursor: pointer; transition: .15s;
    display: inline-flex; align-items: center; justify-content: center; gap: 7px;
    box-shadow: 0 3px 10px rgba(0, 0, 0, 0.35), inset 0 1px 0 rgba(255, 240, 200, 0.10);
  }
  .btn:hover:not(:disabled) { border-color: var(--gold-bright); filter: brightness(1.10); transform: translateY(-1px); }
  .btn:active:not(:disabled) { transform: translateY(1px); }
  .btn:disabled { opacity: .40; cursor: not-allowed; transform: none; }
  .btn-lg {
    padding: 14px 22px; font-size: 15.5px; font-weight: 800; border-radius: 12px;
    letter-spacing: .3px;
  }
  .btn-green {
    background: linear-gradient(180deg, #1b8c5a 0%, #0e5938 100%);
    border-color: rgba(110, 231, 183, 0.55); color: #f0fdf4;
    box-shadow: 0 6px 18px rgba(16, 185, 129, 0.26), inset 0 1px 0 rgba(255,255,255,0.22);
  }
  .btn-blue {
    background: linear-gradient(180deg, #2557a7 0%, #18366b 100%);
    border-color: rgba(147, 197, 253, 0.45); color: #eff6ff;
    box-shadow: 0 6px 18px rgba(37, 99, 235, 0.24), inset 0 1px 0 rgba(255,255,255,0.20);
  }
  .btn-gold {
    background: linear-gradient(180deg, #e0bb53 0%, #a57a1c 100%);
    border-color: #ffedb3; color: #191104;
    box-shadow: 0 6px 18px rgba(212, 175, 55, 0.30), inset 0 1px 0 rgba(255,255,255,0.45);
  }
  .btn-amber {
    background: linear-gradient(180deg, #c97f10 0%, #8a5009 100%);
    border-color: rgba(253, 230, 138, 0.55); color: #fffbeb;
    box-shadow: 0 6px 18px rgba(217, 119, 6, 0.26), inset 0 1px 0 rgba(255,255,255,0.24);
  }
  .btn-red {
    background: linear-gradient(180deg, rgba(163, 24, 34, 0.45) 0%, rgba(92, 14, 21, 0.55) 100%);
    color: #fecaca; border-color: rgba(239, 68, 68, 0.48);
  }
  .btn-red:hover:not(:disabled) { background: linear-gradient(180deg, rgba(190, 28, 40, 0.72) 0%, rgba(120, 18, 28, 0.80) 100%); }
  .btn-sm { padding: 6px 11px; font-size: 12.5px; border-radius: 8px; }
  .btn-seg { padding: 5px 10px; font-size: 12px; border-radius: 7px; }
  .btn-seg.active {
    background: linear-gradient(180deg, rgba(212, 175, 55, 0.30), rgba(140, 106, 31, 0.35));
    border-color: var(--gold-bright); color: var(--gold-bright);
  }

  /* Quick Command Deck */
  .toolbar {
    display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
    padding: 11px 14px; background: rgba(16, 13, 21, 0.90);
    border: 1px solid var(--border); border-radius: 12px; margin-bottom: 16px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.42);
  }
  .toolbar-spacer { flex: 1; }

  /* Brass Toggle Switch */
  .switch-wrap {
    display: inline-flex; align-items: center; gap: 9px; cursor: pointer;
    font-size: 13px; font-weight: 600; color: var(--text-soft); user-select: none;
  }
  .switch {
    position: relative; width: 42px; height: 22px; background: #262030;
    border: 1px solid rgba(212, 175, 55, 0.30); border-radius: 999px; transition: .2s; flex-shrink: 0;
  }
  .switch::after {
    content: ''; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px;
    border-radius: 50%; background: linear-gradient(180deg, #fff6db, #d4af37);
    box-shadow: 0 1px 4px rgba(0,0,0,0.6); transition: .2s;
  }
  .switch-wrap input { display: none; }
  .switch-wrap input:checked + .switch { background: var(--emerald-d); border-color: #6ee7b7; }
  .switch-wrap input:checked + .switch::after { transform: translateX(20px); }

  /* Main 2-column Arena + Chronicle */
  .grid-2 { display: grid; grid-template-columns: 1.28fr 0.92fr; gap: 16px; align-items: start; }
  @media (max-width: 960px) {
    .grid-2 { grid-template-columns: 1fr; }
    .stepper { grid-template-columns: repeat(2, 1fr); }
  }

  /* Game table */
  .table-arena {
    position: relative;
    border-radius: 12px;
    padding: 14px;
    min-height: 320px;
    max-height: 610px;
    overflow-y: auto;
    border: 1px solid rgba(212, 175, 55, 0.30);
    background:
      radial-gradient(ellipse 85% 65% at 50% 28%, rgba(212, 175, 55, 0.08), rgba(6, 5, 9, 0.78) 82%),
      linear-gradient(180deg, rgba(10, 8, 13, 0.46) 0%, rgba(7, 6, 10, 0.76) 100%),
      #132621;
    background-size: cover;
    background-position: center top;
    box-shadow: inset 0 0 36px rgba(0, 0, 0, 0.82);
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(112px, 1fr));
    gap: 11px;
    align-content: start;
  }

  .mcard {
    position: relative;
    display: flex; flex-direction: column;
    border-radius: 10px;
    background: rgba(12, 10, 16, 0.94);
    border: 1.5px solid rgba(212, 175, 55, 0.30);
    overflow: hidden;
    box-shadow: 0 10px 22px rgba(0, 0, 0, 0.68);
    transition: transform .18s ease, border-color .18s ease, box-shadow .18s ease;
  }
  .mcard:hover {
    transform: translateY(-3px);
    border-color: rgba(246, 220, 141, 0.72);
    box-shadow: 0 14px 28px rgba(0, 0, 0, 0.78), 0 0 16px rgba(212, 175, 55, 0.20);
  }
  .mcard.me {
    border-color: rgba(246, 220, 141, 0.85);
    box-shadow: 0 10px 24px rgba(0, 0, 0, 0.72), 0 0 18px rgba(212, 175, 55, 0.28);
  }
  .mcard.speaking {
    border-color: #fde047;
    box-shadow: 0 0 0 2px rgba(250, 204, 21, 0.45), 0 0 26px rgba(245, 158, 11, 0.55);
    animation: speakPulse 1.6s ease-in-out infinite;
  }
  @keyframes speakPulse {
    0%, 100% { box-shadow: 0 0 0 2px rgba(250, 204, 21, 0.42), 0 0 22px rgba(245, 158, 11, 0.45); }
    50% { box-shadow: 0 0 0 3px rgba(253, 224, 71, 0.75), 0 0 32px rgba(245, 158, 11, 0.75); }
  }
  .mcard.dead { border-color: rgba(220, 38, 38, 0.45); }
  .mcard.dead .mcard-icon { filter: grayscale(0.92) brightness(0.46) contrast(1.15); }
  .mcard.ghost {
    background: rgba(12, 10, 16, 0.45);
    border: 1.5px dashed rgba(212, 175, 55, 0.22);
    box-shadow: none;
  }
  .mcard.ghost:hover { transform: none; border-color: rgba(212, 175, 55, 0.30); box-shadow: none; }
  .mcard.ghost .mcard-icon { opacity: .40; filter: grayscale(0.28); }

  .mcard-art {
    position: relative; width: 100%; aspect-ratio: 7 / 10;
    background: #140f18; overflow: hidden;
  }
  .mcard-icon {
    width: 100%; height: 100%; display: grid; place-items: center;
    font-family: var(--serif); font-size: 42px; color: var(--gold-bright);
    background:
      radial-gradient(ellipse, #251b28 14%, transparent 70%),
      repeating-linear-gradient(45deg, transparent 0 9px, #ddb7500e 9px 10px),
      repeating-linear-gradient(-45deg, transparent 0 9px, #ddb7500e 9px 10px),
      #16151d;
    outline: 1px solid #f6dc8d30; outline-offset: -7px;
    text-shadow: 0 2px 8px #0007;
    transition: filter .25s ease, transform .25s ease;
  }
  .mcard-icon.maf { background: radial-gradient(ellipse, #642331, #210e16); }
  .mcard-icon.town { background: radial-gradient(ellipse, #1b5244, #0b1d22); }
  .mcard-icon.neu { background: radial-gradient(ellipse, #4d3469, #1b1329); }
  .mcard:not(.ghost):hover .mcard-icon { transform: scale(1.03); }

  .mcard-seat {
    position: absolute; top: 5px; left: 5px; z-index: 3;
    min-width: 24px; height: 22px; padding: 0 6px; border-radius: 6px;
    background: linear-gradient(180deg, rgba(22, 17, 27, 0.94), rgba(10, 8, 13, 0.94));
    border: 1px solid rgba(246, 220, 141, 0.55);
    color: var(--gold-bright); font-family: var(--serif); font-weight: 800; font-size: 12px;
    display: inline-flex; align-items: center; justify-content: center;
    box-shadow: 0 2px 6px rgba(0, 0, 0, 0.75);
  }
  .mcard.me .mcard-seat {
    background: linear-gradient(180deg, #f6dc8d, #b8871f);
    border-color: #fff6d1; color: #191104;
  }
  .mcard-kind {
    position: absolute; top: 5px; right: 5px; z-index: 3;
    font-size: 9.5px; font-weight: 800; letter-spacing: .4px; text-transform: uppercase;
    padding: 2px 6px; border-radius: 5px;
    background: rgba(9, 8, 13, 0.88); border: 1px solid rgba(255,255,255,0.16); color: #cbd5e1;
    box-shadow: 0 2px 6px rgba(0, 0, 0, 0.7);
  }
  .mcard-kind.human {
    background: linear-gradient(180deg, #16a34a, #0e6036);
    border-color: #86efac; color: #fff;
  }

  /* Player status overlays */
  .mcard-silence {
    position: absolute; left: 50%; top: 50%; transform: translate(-50%, -46%); z-index: 4;
    filter: drop-shadow(0 4px 10px rgba(0, 0, 0, 0.85));
  }
  .mcard-shuriken {
    position: absolute; right: 3px; top: 27px; z-index: 5;
    filter: drop-shadow(0 3px 6px rgba(0, 0, 0, 0.9));
  }
  .mcard-skull {
    position: absolute; left: 50%; top: 46%; transform: translate(-50%, -50%); z-index: 4;
    filter: drop-shadow(0 4px 12px rgba(220, 38, 38, 0.75));
  }
  .mcard-ribbon {
    position: absolute; left: 4px; right: 4px; bottom: 5px; z-index: 5;
    text-align: center; font-size: 10px; font-weight: 800; letter-spacing: .4px;
    padding: 3px 5px; border-radius: 5px; text-transform: uppercase;
    box-shadow: 0 3px 10px rgba(0, 0, 0, 0.8);
  }
  .mcard-ribbon.speak {
    background: linear-gradient(90deg, #d97706, #f59e0b, #d97706); color: #191003;
    border: 1px solid #fef08a;
  }
  .mcard-ribbon.ready {
    background: rgba(15, 107, 74, 0.92); color: #d1fae5; border: 1px solid #6ee7b7;
  }
  .mcard-ribbon.hidden {
    background: rgba(12, 10, 16, 0.82); color: var(--gold-bright); border: 1px solid rgba(212, 175, 55, 0.35);
    bottom: 50%; transform: translateY(50%);
  }
  .mcard-ribbon.offline {
    background: rgba(153, 27, 27, 0.94); color: #fee2e2; border: 1px solid #fca5a5;
  }

  .mcard-foot {
    padding: 6px 7px 7px;
    background: linear-gradient(180deg, #17131e 0%, #0e0b13 100%);
    border-top: 1px solid rgba(212, 175, 55, 0.22);
    display: flex; flex-direction: column; gap: 4px;
  }
  .mcard-name {
    font-size: 12px; font-weight: 700; color: var(--text);
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis; text-align: center;
  }
  .mcard-fx {
    display: flex; flex-wrap: wrap; justify-content: center; gap: 3px; min-height: 16px;
  }

  /* Compact Dossier List Mode (.plist) */
  .plist { display: flex; flex-direction: column; gap: 7px; max-height: 610px; overflow-y: auto; padding-right: 2px; }
  .prow {
    display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
    padding: 7px 11px; border-radius: 10px;
    background: rgba(15, 12, 20, 0.88); border: 1px solid rgba(212, 175, 55, 0.16);
    font-size: 13.5px; transition: .15s;
  }
  .prow:hover { border-color: rgba(212, 175, 55, 0.40); }
  .prow.me { border-color: rgba(246, 220, 141, 0.65); background: rgba(212, 175, 55, 0.08); }
  .prow.dead { opacity: .58; border-color: rgba(220, 38, 38, 0.28); }
  .prow.speaking { border-color: var(--amber); background: rgba(245, 158, 11, 0.12); box-shadow: 0 0 14px rgba(245, 158, 11, 0.2); }
  .p-left { display: flex; align-items: center; gap: 9px; min-width: 0; }
  .p-thumb {
    width: 30px; height: 42px; border-radius: 5px; object-fit: cover;
    border: 1px solid rgba(212, 175, 55, 0.42); flex-shrink: 0; background: #140f18;
  }
  .prow.dead .p-thumb { filter: grayscale(0.95) brightness(0.55); }
  .seat {
    min-width: 28px; height: 25px; padding: 0 6px; border-radius: 7px;
    background: rgba(212, 175, 55, 0.10); border: 1px solid rgba(212, 175, 55, 0.28);
    color: var(--gold-bright); font-family: var(--serif); font-weight: 800; font-size: 12px;
    display: grid; place-items: center; flex-shrink: 0;
  }
  .pname { font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

  .tag {
    font-size: 10.5px; font-weight: 700; padding: 2px 7px; border-radius: 5px; white-space: nowrap;
  }
  .tag-me { background: var(--emerald-d); color: #fff; border: 1px solid #6ee7b7; }
  .tag-maf { background: rgba(220, 38, 38, 0.20); color: #fca5a5; border: 1px solid rgba(239, 68, 68, 0.42); }
  .tag-town { background: rgba(16, 185, 129, 0.17); color: #86efac; border: 1px solid rgba(16, 185, 129, 0.36); }
  .tag-neu { background: rgba(168, 85, 247, 0.22); color: #e9d5ff; border: 1px solid rgba(168, 85, 247, 0.42); }
  .tag-hid { background: rgba(255, 255, 255, 0.06); color: var(--muted); border: 1px solid rgba(255, 255, 255, 0.09); }
  .tag-fx { background: rgba(245, 158, 11, 0.18); color: #fde68a; border: 1px solid rgba(245, 158, 11, 0.38); }
  .tag-ready { background: rgba(59, 130, 246, 0.18); color: #93c5fd; border: 1px solid rgba(59, 130, 246, 0.36); }

  /* ===== SPEAKEASY LIVE CHRONICLE (CHAT FEED) ===== */
  .chatbox {
    display: flex; flex-direction: column; gap: 8px;
    min-height: 320px; max-height: 610px; overflow-y: auto;
    padding: 12px; border-radius: 12px;
    background:
      linear-gradient(180deg, rgba(8, 7, 11, 0.94) 0%, rgba(12, 10, 16, 0.96) 100%);
    border: 1px solid rgba(212, 175, 55, 0.26);
    box-shadow: inset 0 0 24px rgba(0, 0, 0, 0.72);
  }
  .cmsg {
    display: flex; gap: 10px; align-items: flex-start;
    padding: 9px 11px; border-radius: 10px;
    background: rgba(24, 20, 30, 0.84); border: 1px solid rgba(212, 175, 55, 0.14);
    font-size: 13.5px; line-height: 1.44;
  }
  .cmsg-ava {
    width: 28px; height: 40px; border-radius: 5px; flex-shrink: 0;
    border: 1px solid rgba(212, 175, 55, 0.42); background: #140f18; margin-top: 1px;
  }
  .cmsg-body { min-width: 0; flex: 1; }
  .cmsg.note {
    display: block; text-align: center;
    background: linear-gradient(90deg, rgba(212, 175, 55, 0.05), rgba(212, 175, 55, 0.14), rgba(212, 175, 55, 0.05));
    border: 1px solid rgba(212, 175, 55, 0.34); color: #f8e7be; font-size: 12.5px;
  }
  .cmsg.note .cmeta { justify-content: center; }
  .cmsg.balagan { border-left: 3px solid var(--amber); background: rgba(34, 24, 14, 0.72); }
  .cmsg.lastword { border-left: 3px solid var(--crimson); background: rgba(45, 14, 19, 0.78); }
  .cmeta { font-size: 11.5px; color: var(--muted); margin-bottom: 3px; display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .cmeta b { color: var(--gold-bright); }
  .cempty {
    margin: auto; text-align: center; color: var(--muted); padding: 28px 14px; font-size: 13.5px; line-height: 1.5;
  }

  /* ===== SHOWSTOPPER 2: TAROT DECK ROLE CONSTRUCTOR (TAB 2) ===== */
  .presets { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 10px; margin-bottom: 18px; }
  .preset-btn {
    position: relative; overflow: hidden;
    display: flex; align-items: center; gap: 11px;
    padding: 11px 12px; border-radius: 12px;
    border: 1px solid rgba(212, 175, 55, 0.24);
    background: linear-gradient(145deg, rgba(25, 20, 32, 0.94), rgba(13, 11, 18, 0.96));
    color: var(--text); cursor: pointer; font-family: var(--sans);
    font-size: 13px; font-weight: 700; transition: .18s; text-align: left;
    box-shadow: 0 6px 16px rgba(0, 0, 0, 0.38);
  }
  .preset-btn:hover {
    border-color: var(--gold-bright);
    background: linear-gradient(145deg, rgba(42, 31, 20, 0.92), rgba(18, 13, 22, 0.96));
    transform: translateY(-2px);
    box-shadow: 0 10px 24px rgba(0, 0, 0, 0.50), 0 0 16px rgba(212, 175, 55, 0.16);
  }
  .preset-fan { position: relative; width: 48px; height: 48px; flex-shrink: 0; }
  .preset-fan span, .p-thumb, .cmsg-ava, .approle-preview, .rchip-art {
    display: grid; place-items: center; color: var(--gold-bright);
    font-size: 17px; background: linear-gradient(135deg, #37232c, #140e17);
  }
  .approle-preview, .rchip-art { font-size: 26px; }
  .preset-fan span {
    position: absolute; width: 28px; height: 40px; border-radius: 4px;
    border: 1px solid rgba(246, 220, 141, 0.55); box-shadow: 0 3px 8px rgba(0, 0, 0, 0.75);
    top: 4px; left: 10px; transition: .2s;
  }
  .preset-fan span:nth-child(1) { transform: rotate(-14deg) translateX(-8px); z-index: 1; }
  .preset-fan span:nth-child(2) { transform: rotate(0deg); z-index: 2; }
  .preset-fan span:nth-child(3) { transform: rotate(14deg) translateX(8px); z-index: 3; }
  .preset-btn:hover .preset-fan span:nth-child(1) { transform: rotate(-20deg) translateX(-10px); }
  .preset-btn:hover .preset-fan span:nth-child(3) { transform: rotate(20deg) translateX(10px); }
  .preset-btn small { display: block; font-weight: 400; color: var(--muted); font-size: 11px; margin-top: 3px; line-height: 1.3; }

  .settings-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 14px; margin-bottom: 16px; }
  .field {
    background: rgba(14, 11, 19, 0.90); border: 1px solid rgba(212, 175, 55, 0.20);
    border-radius: 12px; padding: 14px 15px;
    box-shadow: inset 0 1px 0 rgba(255, 240, 200, 0.05);
  }
  .field label.flab {
    display: block; font-size: 12px; letter-spacing: .5px; text-transform: uppercase;
    color: var(--gold-bright); font-weight: 700; margin-bottom: 9px;
  }
  .stepper-num { display: flex; align-items: center; gap: 10px; }
  .stepper-num button {
    width: 32px; height: 32px; border-radius: 8px; border: 1px solid rgba(212, 175, 55, 0.34);
    background: #1f1928; color: var(--gold-bright); font-size: 17px; font-weight: 700; cursor: pointer;
    transition: .14s;
  }
  .stepper-num button:hover { background: rgba(212, 175, 55, 0.18); border-color: var(--gold-bright); }
  .stepper-num input[type=range] { flex: 1; min-width: 0; accent-color: var(--gold); }
  .stepper-num .val {
    font-family: var(--serif); font-size: 21px; font-weight: 800; color: var(--gold-bright);
    min-width: 32px; text-align: center;
  }
  .approle-row { display: flex; gap: 11px; align-items: center; }
  .approle-preview {
    width: 48px; height: 68px; border-radius: 7px; flex-shrink: 0;
    border: 1.5px solid rgba(246, 220, 141, 0.55); box-shadow: 0 6px 14px rgba(0, 0, 0, 0.65);
    background: #140f18;
  }

  select, input[type=text] {
    width: 100%; background: #191421; color: var(--text);
    border: 1px solid rgba(212, 175, 55, 0.28); border-radius: 8px;
    padding: 8px 10px; font-family: var(--sans); font-size: 13.5px; outline: none; transition: .15s;
  }
  select:focus, input[type=text]:focus { border-color: var(--gold-bright); box-shadow: 0 0 0 2px rgba(212, 175, 55, 0.18); }

  /* Visual Faction Balance Bar */
  .balance {
    display: flex; flex-direction: column; gap: 10px;
    padding: 14px 16px; border-radius: 12px;
    background: rgba(14, 11, 19, 0.92); border: 1px solid var(--border); margin-bottom: 16px;
    font-size: 13.5px; font-weight: 700;
  }
  .balance.ok { border-color: rgba(16, 185, 129, 0.48); }
  .balance.bad { border-color: rgba(220, 38, 38, 0.60); background: rgba(45, 14, 19, 0.72); }
  .bal-top { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
  .bal-stats { display: flex; flex-wrap: wrap; gap: 14px; align-items: center; }
  .bal-meter {
    height: 8px; border-radius: 999px; overflow: hidden; display: flex; gap: 2px;
    background: rgba(255, 255, 255, 0.06); border: 1px solid rgba(212, 175, 55, 0.16);
  }
  .bal-seg { height: 100%; transition: width .25s ease; }
  .bal-seg.maf { background: linear-gradient(90deg, #b91c1c, #ef4444); }
  .bal-seg.town { background: linear-gradient(90deg, #059669, #34d399); }
  .bal-seg.neu { background: linear-gradient(90deg, #7e22ce, #c084fc); }

  /* Illustrated Tarot Role Cards */
  .faction-title {
    font-family: var(--serif); font-size: 14px; font-weight: 700; letter-spacing: .8px;
    text-transform: uppercase; color: var(--gold-bright);
    margin: 18px 0 10px; display: flex; align-items: center; gap: 10px;
  }
  .faction-title::after {
    content: ''; flex: 1; height: 1px;
    background: linear-gradient(90deg, rgba(212, 175, 55, 0.35), transparent);
  }
  .role-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 10px; }
  .rchip {
    display: flex; align-items: center; gap: 11px;
    padding: 8px 11px 8px 8px; border-radius: 11px;
    border: 1px solid rgba(212, 175, 55, 0.16);
    background: rgba(15, 12, 20, 0.86);
    cursor: pointer; user-select: none; transition: .18s ease;
  }
  .rchip:hover { border-color: rgba(246, 220, 141, 0.45); transform: translateY(-2px); background: rgba(24, 19, 31, 0.94); }
  .rchip-art {
    width: 52px; height: 74px; border-radius: 7px; flex-shrink: 0;
    border: 1.5px solid rgba(255, 255, 255, 0.14);
    filter: grayscale(0.85) brightness(0.55);
    transition: .22s ease; background: #120e17;
  }
  .rchip:hover .rchip-art { filter: grayscale(0.25) brightness(0.88); }
  .rchip.on-maf {
    border-color: rgba(239, 68, 68, 0.65);
    background: linear-gradient(135deg, rgba(136, 19, 29, 0.34), rgba(18, 12, 18, 0.94));
    box-shadow: 0 6px 18px rgba(185, 28, 28, 0.18);
  }
  .rchip.on-maf .rchip-art { filter: none; border-color: #f87171; box-shadow: 0 0 12px rgba(239, 68, 68, 0.35); }
  .rchip.on-town {
    border-color: rgba(16, 185, 129, 0.58);
    background: linear-gradient(135deg, rgba(15, 107, 74, 0.28), rgba(14, 18, 20, 0.94));
    box-shadow: 0 6px 18px rgba(16, 185, 129, 0.14);
  }
  .rchip.on-town .rchip-art { filter: none; border-color: #6ee7b7; box-shadow: 0 0 12px rgba(16, 185, 129, 0.32); }
  .rchip.on-neu {
    border-color: rgba(168, 85, 247, 0.64);
    background: linear-gradient(135deg, rgba(107, 33, 168, 0.34), rgba(18, 13, 24, 0.94));
    box-shadow: 0 6px 18px rgba(168, 85, 247, 0.20);
  }
  .rchip.on-neu .rchip-art { filter: none; border-color: #d8b4fe; box-shadow: 0 0 12px rgba(168, 85, 247, 0.38); }

  .rchip-info { min-width: 0; flex: 1; }
  .rchip-name { font-size: 14px; font-weight: 800; color: var(--text); margin-bottom: 3px; }
  .rchip-desc { font-size: 11.5px; color: var(--muted); line-height: 1.32; }
  .rcnt { display: flex; align-items: center; gap: 5px; flex-shrink: 0; }
  .rcnt button {
    width: 26px; height: 26px; border-radius: 7px; border: 1px solid rgba(212, 175, 55, 0.34);
    background: #1a1522; color: var(--gold-bright); font-weight: 800; cursor: pointer; line-height: 1;
  }
  .rcnt button:hover { background: rgba(212, 175, 55, 0.20); border-color: var(--gold-bright); }
  .rcnt span { min-width: 20px; text-align: center; font-family: var(--serif); font-weight: 800; font-size: 16px; color: var(--gold-bright); }
  .rtoggle {
    width: 26px; height: 26px; border-radius: 50%; border: 1.5px solid rgba(212, 175, 55, 0.26);
    display: grid; place-items: center; font-size: 13px; font-weight: 800; flex-shrink: 0;
    background: rgba(10, 8, 14, 0.78); color: transparent; transition: .15s;
  }
  .on-maf .rtoggle { background: linear-gradient(135deg, #ef4444, #991b1b); border-color: #fecaca; color: #fff; }
  .on-town .rtoggle { background: linear-gradient(135deg, #10b981, #047857); border-color: #a7f3d0; color: #fff; }
  .on-neu .rtoggle { background: linear-gradient(135deg, #a855f7, #6b21a8); border-color: #e9d5ff; color: #fff; }

  .savebar {
    position: sticky; bottom: 14px; z-index: 20;
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px;
    padding: 13px 18px; border-radius: 13px;
    background: rgba(14, 11, 19, 0.95); backdrop-filter: blur(10px);
    border: 1.5px solid rgba(212, 175, 55, 0.45);
    box-shadow: 0 12px 34px rgba(0, 0, 0, 0.65);
    margin-top: 18px;
  }

  /* ===== TAB 3: WIRETAP TERMINAL & LAN DOSSIER ===== */
  .lan-grid { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
  .lan-plaque {
    display: inline-flex; align-items: center; gap: 8px;
    padding: 9px 13px; border-radius: 10px;
    background: rgba(12, 10, 17, 0.90); border: 1px solid rgba(212, 175, 55, 0.26);
    font-size: 13px; color: var(--text-soft);
  }
  .lan-plaque b { color: var(--gold-bright); font-family: var(--mono); }
  .lan-plaque a { color: #93c5fd; font-weight: 700; text-decoration: none; }
  .lan-plaque a:hover { text-decoration: underline; color: var(--gold-bright); }

  .log-controls { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 10px; }
  .logpre {
    background: #060508; border: 1px solid rgba(212, 175, 55, 0.24); border-radius: 11px;
    padding: 14px; font-family: var(--mono); font-size: 12px;
    line-height: 1.52; max-height: 540px; overflow: auto; white-space: pre-wrap; color: #c7bda8; margin: 0;
    box-shadow: inset 0 0 28px rgba(0, 0, 0, 0.8);
  }

  /* Language Switcher, Cache Telemetry Bar & Per-Bot AI Model Grid */
  .lang-sw {
    display: inline-flex; padding: 3px; border-radius: 999px; gap: 2px;
    background: rgba(12, 10, 16, 0.90); border: 1px solid rgba(212, 175, 55, 0.34);
  }
  .lang-btn {
    border: none; background: transparent; color: var(--muted); cursor: pointer;
    font-family: var(--sans); font-size: 11.5px; font-weight: 800; letter-spacing: .5px;
    padding: 4px 10px; border-radius: 999px; transition: .15s;
  }
  .lang-btn:hover { color: var(--text); }
  .lang-btn.active {
    background: linear-gradient(180deg, #e0bb53 0%, #a57a1c 100%);
    color: #191104; box-shadow: 0 2px 8px rgba(212, 175, 55, 0.32);
  }

  .cache-bar {
    display: flex; flex-wrap: wrap; align-items: center; gap: 10px 16px;
    padding: 9px 14px; border-radius: 11px; margin-bottom: 16px;
    background: linear-gradient(90deg, rgba(16, 13, 21, 0.94), rgba(22, 17, 29, 0.90));
    border: 1px solid rgba(212, 175, 55, 0.24);
    font-size: 12.5px; color: var(--text-soft);
  }
  .cb-item { display: inline-flex; align-items: center; gap: 6px; }
  .cb-item b { color: var(--gold-bright); font-family: var(--mono); font-size: 12px; }
  .cb-badge {
    padding: 2px 7px; border-radius: 5px; font-size: 11px; font-weight: 800; letter-spacing: .3px;
  }
  .cb-badge.ok { background: rgba(16, 185, 129, 0.18); color: #86efac; border: 1px solid rgba(16, 185, 129, 0.42); }
  .cb-badge.warn { background: rgba(245, 158, 11, 0.18); color: #fde68a; border: 1px solid rgba(245, 158, 11, 0.42); }
  .cb-badge.off { background: rgba(220, 38, 38, 0.18); color: #fca5a5; border: 1px solid rgba(220, 38, 38, 0.40); }
  .cb-sep { color: rgba(212, 175, 55, 0.30); }

  .tag-model {
    background: rgba(212, 175, 55, 0.14); color: var(--gold-bright);
    border: 1px solid rgba(212, 175, 55, 0.38); font-size: 9.5px; padding: 1px 6px;
    max-width: 100%; overflow: hidden; text-overflow: ellipsis;
  }
  .tag-model.ds {
    background: rgba(16, 185, 129, 0.15); color: #86efac;
    border-color: rgba(16, 185, 129, 0.42);
  }
  .mcard-model {
    font-size: 9.5px; font-weight: 700; text-align: center;
    padding: 2px 5px; border-radius: 4px;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    background: rgba(212, 175, 55, 0.11); border: 1px solid rgba(212, 175, 55, 0.30);
    color: var(--gold-bright);
  }
  .mcard-model.ds {
    background: rgba(16, 185, 129, 0.13); border-color: rgba(16, 185, 129, 0.38);
    color: #86efac;
  }

  .bot-models-wrap {
    margin-top: 22px; padding-top: 16px;
    border-top: 1px solid rgba(212, 175, 55, 0.22);
  }
  .bm-head {
    display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between;
    gap: 12px; margin-bottom: 12px;
  }
  .bm-sub { font-size: 12.5px; color: var(--muted); margin-top: 3px; }
  .bm-tools { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .bm-tools select { width: auto; min-width: 195px; padding: 6px 9px; font-size: 12.5px; }
  .bm-grid {
    display: grid; grid-template-columns: repeat(auto-fill, minmax(248px, 1fr)); gap: 10px;
  }
  .bm-card {
    background: rgba(14, 11, 19, 0.90); border: 1px solid rgba(212, 175, 55, 0.22);
    border-radius: 11px; padding: 10px 12px;
    display: flex; flex-direction: column; gap: 8px; transition: .16s;
  }
  .bm-card:hover { border-color: rgba(246, 220, 141, 0.50); }
  .bm-card.ds { border-color: rgba(16, 185, 129, 0.34); }
  .bm-card-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .bm-bot { display: inline-flex; align-items: center; gap: 7px; font-weight: 800; font-size: 13.5px; color: var(--text); }
  .bm-num {
    min-width: 24px; height: 22px; padding: 0 6px; border-radius: 6px;
    background: rgba(212, 175, 55, 0.14); border: 1px solid rgba(212, 175, 55, 0.35);
    color: var(--gold-bright); font-family: var(--serif); font-size: 12px;
    display: inline-flex; align-items: center; justify-content: center;
  }
  .bm-prov {
    font-size: 10px; font-weight: 800; text-transform: uppercase; letter-spacing: .4px;
    padding: 2px 7px; border-radius: 999px;
    background: rgba(212, 175, 55, 0.14); border: 1px solid rgba(212, 175, 55, 0.38); color: var(--gold-bright);
  }
  .bm-prov.ds {
    background: rgba(16, 185, 129, 0.16); border-color: rgba(16, 185, 129, 0.45); color: #86efac;
  }
  .bm-card select { font-size: 12.5px; padding: 7px 9px; }
  .bm-meta {
    display: flex; align-items: center; justify-content: space-between; gap: 6px;
    font-size: 11px; color: var(--muted); font-family: var(--mono);
  }

  /* Compact Chronicle Toggle & Nocturnal Action Entries */
  .switch-wrap.sm { font-size: 12px; gap: 7px; }
  .switch-wrap.sm .switch { width: 34px; height: 18px; }
  .switch-wrap.sm .switch::after { width: 12px; height: 12px; top: 2px; left: 2px; }
  .switch-wrap.sm input:checked + .switch::after { transform: translateX(16px); }
  .cmsg.night-act {
    border-left: 3px solid #818cf8;
    background: linear-gradient(90deg, rgba(49, 46, 129, 0.34), rgba(18, 16, 30, 0.90));
    border-color: rgba(129, 140, 248, 0.28);
  }
  .cmsg.night-vote {
    border-left: 3px solid #f87171;
    background: linear-gradient(90deg, rgba(127, 29, 29, 0.32), rgba(22, 14, 22, 0.90));
    border-color: rgba(248, 113, 113, 0.28);
  }
  .cmsg.mafia-chat {
    border-left: 3px solid #dc2626;
    background: linear-gradient(90deg, rgba(153, 27, 27, 0.36), rgba(24, 13, 18, 0.92));
    border-color: rgba(220, 38, 38, 0.34);
  }
  .cmsg.night-res {
    display: block; text-align: center;
    background: linear-gradient(90deg, rgba(79, 70, 229, 0.08), rgba(99, 102, 241, 0.20), rgba(79, 70, 229, 0.08));
    border: 1px solid rgba(129, 140, 248, 0.42);
    color: #e0e7ff; font-size: 12.5px;
  }
  .cmsg.night-res .cmeta { justify-content: center; color: #a5b4fc; }
  .cmsg.night-act .cmeta span, .cmsg.night-vote .cmeta span, .cmsg.mafia-chat .cmeta span { color: #c7d2fe; }
  .cmsg-role-pill {
    font-size: 10px; font-weight: 800; padding: 1px 6px; border-radius: 4px;
    background: rgba(129, 140, 248, 0.18); border: 1px solid rgba(129, 140, 248, 0.38); color: #c7d2fe;
  }
  .cmsg-role-pill.maf { background: rgba(220, 38, 38, 0.22); border-color: rgba(239, 68, 68, 0.45); color: #fecaca; }
  .cmsg-role-pill.neu { background: rgba(168, 85, 247, 0.22); border-color: rgba(168, 85, 247, 0.45); color: #e9d5ff; }

  /* ===== TAB 4: BENCHMARK TRANSPARENCY & VERBATIM TRACE ===== */
  .bench-reqs { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 10px; margin-top: 10px; }
  .breq {
    background: rgba(14, 11, 19, 0.90); border: 1px solid rgba(212, 175, 55, 0.22);
    border-radius: 11px; padding: 11px 13px; display: flex; flex-direction: column; gap: 5px;
  }
  .breq.pass { border-color: rgba(16, 185, 129, 0.42); }
  .breq.warn { border-color: rgba(245, 158, 11, 0.45); }
  .breq-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 13px; font-weight: 800; color: var(--text); }
  .breq-desc { font-size: 11.5px; color: var(--muted); line-height: 1.4; }
  .btable-wrap { overflow-x: auto; border-radius: 10px; border: 1px solid rgba(212, 175, 55, 0.22); background: rgba(10, 8, 15, 0.88); }
  .btable { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  .btable th {
    text-align: left; padding: 9px 10px; font-size: 11px; text-transform: uppercase; letter-spacing: .5px;
    color: var(--gold-bright); background: rgba(212, 175, 55, 0.09); border-bottom: 1px solid rgba(212, 175, 55, 0.24);
    white-space: nowrap;
  }
  .btable td { padding: 8px 10px; border-bottom: 1px solid rgba(255, 255, 255, 0.05); color: var(--text-soft); white-space: nowrap; }
  .btable tr:hover td { background: rgba(212, 175, 55, 0.05); }
  .btable td.num { font-family: var(--mono); text-align: right; }
  .btable th.num { text-align: right; }
  .bgrade {
    display: inline-block; padding: 2px 7px; border-radius: 5px; font-size: 10.5px; font-weight: 800; letter-spacing: .4px;
    white-space: nowrap; flex-shrink: 0;
  }
  .bgrade.CERTIFIED { background: rgba(16, 185, 129, 0.18); color: #86efac; border: 1px solid rgba(16, 185, 129, 0.45); }
  .bgrade.MIXED { background: rgba(245, 158, 11, 0.18); color: #fde68a; border: 1px solid rgba(245, 158, 11, 0.45); }
  .bgrade.LOCAL, .bgrade.LIVE { background: rgba(59, 130, 246, 0.18); color: #93c5fd; border: 1px solid rgba(59, 130, 246, 0.45); }
  .bgrade.ABORTED { background: rgba(220, 38, 38, 0.18); color: #fca5a5; border: 1px solid rgba(220, 38, 38, 0.45); }
  .run-list { display: flex; flex-direction: column; gap: 8px; max-height: 360px; overflow-y: auto; }
  .run-row {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px;
    padding: 10px 13px; border-radius: 10px; background: rgba(15, 12, 20, 0.88);
    border: 1px solid rgba(212, 175, 55, 0.18); font-size: 12.5px;
  }
  .run-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; color: var(--text-soft); }
  .run-meta code { font-family: var(--mono); color: var(--gold-bright); font-size: 12px; }
  .trace-panel {
    margin-top: 14px; border: 1px solid rgba(212, 175, 55, 0.36); border-radius: 12px;
    padding: 14px; background: rgba(8, 7, 12, 0.94); display: none;
  }
  .trace-panel.open { display: block; }
  .trace-list { display: flex; flex-direction: column; gap: 9px; max-height: 520px; overflow-y: auto; margin-top: 10px; }
  .trace-item {
    border: 1px solid rgba(212, 175, 55, 0.18); border-radius: 10px; padding: 10px 12px;
    background: rgba(18, 15, 24, 0.90); font-size: 12.5px;
  }
  .trace-item.err { border-color: rgba(239, 68, 68, 0.55); background: rgba(45, 14, 19, 0.72); }
  .trace-top { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 6px; font-size: 12px; }
  .trace-kv { color: var(--muted); font-family: var(--mono); font-size: 11.5px; }
  .trace-thought { padding: 6px 9px; border-radius: 7px; background: rgba(99, 102, 241, 0.14); border-left: 3px solid #818cf8; color: #e0e7ff; margin: 5px 0; font-size: 12px; }
  .trace-raw { padding: 6px 9px; border-radius: 7px; background: rgba(0, 0, 0, 0.45); font-family: var(--mono); font-size: 11.5px; color: #d6cbb5; white-space: pre-wrap; word-break: break-word; }
  details.prompt-box { margin-top: 6px; }
  details.prompt-box summary { cursor: pointer; font-size: 11.5px; color: var(--gold-bright); font-weight: 700; }
  details.prompt-box pre { margin: 6px 0 0; padding: 8px; border-radius: 7px; background: #050408; border: 1px solid rgba(212, 175, 55, 0.18); font-family: var(--mono); font-size: 11px; max-height: 260px; overflow: auto; white-space: pre-wrap; color: #bcb29e; }

  /* Toasts */
  .toasts { position: fixed; right: 18px; top: 18px; z-index: 999; display: flex; flex-direction: column; gap: 8px; max-width: 390px; pointer-events: none; }
  .toast {
    pointer-events: auto;
    padding: 12px 16px; border-radius: 11px; font-size: 13.5px; font-weight: 700;
    background: #1a1522; border: 1px solid rgba(212, 175, 55, 0.55); color: var(--text);
    box-shadow: 0 10px 28px rgba(0, 0, 0, 0.72); animation: fadeIn .18s ease;
  }
  .toast.ok { border-color: rgba(16, 185, 129, 0.60); background: #0f241c; color: #bbf7d0; }
  .toast.err { border-color: rgba(239, 68, 68, 0.65); background: #2d1116; color: #fecaca; }
  @keyframes fadeIn { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }
</style>
</head>
<body data-phase="offline">
<div class="app">
  <header class="topbar">
    <div class="brand">
      <div class="brand-logo"><span class="sp-logo" aria-hidden="true"></span></div>
      <div>
        <div class="brand-title-row">
          <h1 id="t-brand-title">Mafia Server</h1>
          <span class="brand-tag" id="t-brand-tag">Director Desk</span>
        </div>
        <small id="t-brand-sub">Local Server + Multi-Model AI Arena (OpenRouter &amp; DeepSeek)</small>
      </div>
    </div>
    <div class="pills">
      <div class="lang-sw" id="lang-picker" role="group" aria-label="Language">
        <button class="lang-btn active" id="lang-en" onclick="setUiLang('en')">EN</button>
        <button class="lang-btn" id="lang-kk" onclick="setUiLang('kk')">KK</button>
        <button class="lang-btn" id="lang-ru" onclick="setUiLang('ru')">RU</button>
      </div>
      <div class="pill" id="p-srv"><span class="dot"></span> Server: …</div>
      <div class="pill" id="p-bots"><span class="dot"></span> Bots: …</div>
      <div class="pill" id="p-humans"><span class="dot"></span> Players …</div>
      <div class="pill" id="p-viewers"><span class="dot"></span> Viewers …</div>
      <div class="pill info clickable" id="p-lan" style="display:none" title="Click to copy LAN IP" onclick="copyLanIp()"></div>
    </div>
  </header>

  <nav class="tabs">
    <button class="tab active" data-tab="main" id="tab-main" onclick="setTab('main')">🃏 Game Table</button>
    <button class="tab" data-tab="settings" id="tab-settings" onclick="setTab('settings')"><span id="t-tab-settings">⚙️ Match &amp; Models</span> <span class="tab-dot" id="dirty-dot"></span></button>
    <button class="tab" data-tab="bench" id="tab-bench" onclick="setTab('bench')">📊 Benchmark</button>
    <button class="tab" data-tab="logs" id="tab-logs" onclick="setTab('logs')">📜 Logs &amp; Network</button>
  </nav>

  <!-- ==================== TAB 1: GAME TABLE ==================== -->
  <section id="view-main" class="view active">
    <div class="stepper">
      <div class="step" id="st-1"><div class="step-num">I</div><div><b id="t-step1">Server</b><br><span id="st-1-s">offline</span></div></div>
      <div class="step" id="st-2"><div class="step-num">II</div><div><b id="t-step2">Room</b><br><span id="st-2-s">0 / 10</span></div></div>
      <div class="step" id="st-3"><div class="step-num">III</div><div><b id="t-step3">Ready</b><br><span id="st-3-s">waiting</span></div></div>
      <div class="step" id="st-4"><div class="step-num">IV</div><div><b id="t-step4">Match</b><br><span id="st-4-s">not started</span></div></div>
    </div>

    <div class="hero">
      <div class="hero-win-art" id="hero-win-art"></div>
      <div class="hero-left">
        <div class="hero-status" id="hero-title">Loading status…</div>
        <div class="hero-sub" id="hero-sub"></div>
        <div class="hero-tip" id="hero-tip">Connecting to control panel…</div>
      </div>
      <div class="hero-actions" id="hero-actions"></div>
    </div>

    <div class="toolbar">
      <button class="btn btn-green btn-sm" id="tb-start" onclick="runCmd('/api/start')">▶ Start Server</button>
      <button class="btn btn-red btn-sm" id="tb-stop" onclick="runCmd('/api/stop')">⏹ Stop Server</button>
      <button class="btn btn-blue btn-sm" id="tb-bots" onclick="runCmd('/api/bots')">🤖 Summon Bots</button>
      <button class="btn btn-sm" id="tb-kick" onclick="runCmd('/api/bots/stop')">🧹 Kick Bots</button>
      <button class="btn btn-amber btn-sm" id="tb-new" onclick="confirmNewGame()">🔄 New Match</button>
      <div class="toolbar-spacer"></div>
      <label class="switch-wrap" id="lbl-autobots-wrap" title="Bots fill remaining seats once the first human joins.">
        <input type="checkbox" id="tb-autobots" onchange="toggleAutoBots(this.checked)">
        <span class="switch"></span>
        <span id="t-autobots">⚡ Auto-fill bots on join</span>
      </label>
    </div>

    <div class="cache-bar" id="cache-bar"></div>

    <div class="grid-2">
      <div class="card">
        <div class="card-head">
          <h2 class="card-title"><span id="t-table-title">🃏 Game Table</span> <span id="tbl-count" style="color:var(--muted);font-family:var(--sans);font-size:13.5px;font-weight:600"></span></h2>
          <div class="card-controls">
            <button class="btn btn-seg active" id="btn-view-cards" onclick="setTableView('cards')">🃏 Cards</button>
            <button class="btn btn-seg" id="btn-view-list" onclick="setTableView('list')">📋 List</button>
            <button class="btn btn-sm" id="btn-spoilers" onclick="toggleSpoilers()">🙈 Roles Hidden</button>
          </div>
        </div>
        <div class="table-arena" id="players-list"></div>
      </div>

      <div class="card">
        <div class="card-head">
          <h2 class="card-title" id="t-chronicle-title">💬 Table Chronicle</h2>
          <div class="card-controls" style="gap:12px">
            <label class="switch-wrap sm" id="lbl-shownight-wrap" title="Show players' night actions, Mafia night chat, and night outcomes inside the Table Chronicle.">
              <input type="checkbox" id="tb-shownight" onchange="toggleNightActions(this.checked)">
              <span class="switch"></span>
              <span id="t-shownight">🌙 Night actions</span>
            </label>
            <span id="phase-mini" style="font-size:12px;font-weight:700;color:var(--gold-bright)">—</span>
          </div>
        </div>
        <div class="chatbox" id="chat-feed"></div>
      </div>
    </div>
  </section>

  <!-- ==================== TAB 2: MATCH & MODELS ==================== -->
  <section id="view-settings" class="view">
    <div class="card">
      <div class="card-head">
        <h2 class="card-title" id="t-presets-title">⚡ Quick Decks (One Click)</h2>
      </div>
      <div class="presets">
        <button class="preset-btn" onclick="applyPreset('classic10')">
          <span class="preset-fan" aria-hidden="true">
            <span aria-hidden="true">🎩</span>
            <span aria-hidden="true">⭐</span>
            <span aria-hidden="true">💊</span>
          </span>
          <span><span id="pr-classic10-t">🏛 Classic (10)</span><small id="pr-classic10-d">2 Mafia, Don, Sheriff, Doctor, Escort, 4 Civilians</small></span>
        </button>
        <button class="preset-btn" onclick="applyPreset('extended12')">
          <span class="preset-fan" aria-hidden="true">
            <span aria-hidden="true">🔪</span>
            <span aria-hidden="true">🧤</span>
            <span aria-hidden="true">🎩</span>
          </span>
          <span><span id="pr-extended12-t">⚔️ Extended (12)</span><small id="pr-extended12-d">Classic + Maniac &amp; Thief</small></span>
        </button>
        <button class="preset-btn" onclick="applyPreset('combat16')">
          <span class="preset-fan" aria-hidden="true">
            <span aria-hidden="true">🧛</span>
            <span aria-hidden="true">✦</span>
            <span aria-hidden="true">🏹</span>
          </span>
          <span><span id="pr-combat16-t">🔥 Combat Roster (16)</span><small id="pr-combat16-d">Special Mafia roles + Thief + Immortal</small></span>
        </button>
        <button class="preset-btn" onclick="applyPreset('all20')">
          <span class="preset-fan" aria-hidden="true">
            <span aria-hidden="true">🐾</span>
            <span aria-hidden="true">⚖️</span>
            <span aria-hidden="true">🚩</span>
          </span>
          <span><span id="pr-all20-t">🌌 All 16 Roles (20)</span><small id="pr-all20-d">Full 20-seat table with every role</small></span>
        </button>
        <button class="preset-btn" onclick="applyPreset('botsOnly10')">
          <span class="preset-fan" aria-hidden="true">
            <span aria-hidden="true">♠</span>
            <span aria-hidden="true">🎭</span>
            <span aria-hidden="true">🔫</span>
          </span>
          <span><span id="pr-botsOnly10-t">🤖 10-AI Arena (10)</span><small id="pr-botsOnly10-d">All 10 AI models play; humans can spectate</small></span>
        </button>
      </div>

      <div class="settings-grid">
        <div class="field">
          <label class="flab" for="f-max-range" id="t-lbl-max">Total room seats (10–20)</label>
          <div class="stepper-num">
            <button onclick="changeMax(-1)">−</button>
            <input type="range" id="f-max-range" min="10" max="20" oninput="setMax(this.value)">
            <button onclick="changeMax(1)">+</button>
            <div class="val" id="f-max-val">10</div>
          </div>
          <label class="flab" style="margin-top:14px" for="f-real-range" id="t-lbl-real">Human players</label>
          <div class="stepper-num">
            <button id="human-minus" aria-label="Decrease human players" onclick="setRealPlayers(draft.realPlayers-1)">−</button>
            <input type="range" id="f-real-range" min="0" max="10" step="1" oninput="setRealPlayers(this.value)">
            <button id="human-plus" aria-label="Increase human players" onclick="setRealPlayers(draft.realPlayers+1)">+</button>
            <div class="val" id="f-real-val">1</div>
          </div>
          <div id="f-bots-label" aria-live="polite" style="margin-top:10px;font-size:12.5px;color:var(--muted);line-height:1.48"></div>
        </div>

        <div class="field">
          <label class="flab" for="f-approle" id="t-lbl-approle">🎭 First human player role</label>
          <div class="approle-row">
            <span id="approle-preview" class="approle-preview" aria-hidden="true">♠</span>
            <div style="flex:1;min-width:0">
              <select id="f-approle" onchange="markDirty()"></select>
              <div style="margin-top:12px">
                <label class="switch-wrap" id="lbl-safeapp-wrap" title="Bots avoid voting out or killing real human players at night.">
                  <input type="checkbox" id="f-safeapp" onchange="markDirty()">
                  <span class="switch"></span>
                  <span id="t-lbl-safeapp">🛡️ Protect humans from bots</span>
                </label>
              </div>
            </div>
          </div>
        </div>

        <div class="field">
          <label class="flab" id="t-lbl-tempo">⏱️ Match Tempo</label>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;font-size:12.5px">
            <div>
              <div style="color:var(--muted);margin-bottom:4px" id="t-lbl-speechgap">Speech gap</div>
              <select id="f-speechgap" onchange="markDirty()">
                <option value="1200" id="opt-gap-1200">Fast (1.2s)</option>
                <option value="2000" id="opt-gap-2000">Brisk (2s)</option>
                <option value="3000" id="opt-gap-3000">Normal (3s)</option>
                <option value="5000" id="opt-gap-5000">Relaxed (5s)</option>
              </select>
            </div>
            <div>
              <div style="color:var(--muted);margin-bottom:4px" id="t-lbl-balagan">Open chat</div>
              <select id="f-balagan" onchange="markDirty()">
                <option value="15000">15 sec</option>
                <option value="30000">30 sec</option>
                <option value="45000">45 sec</option>
                <option value="60000">60 sec</option>
              </select>
            </div>
          </div>
          <div style="margin-top:10px;font-size:12.5px">
            <div style="color:var(--muted);margin-bottom:4px" id="t-lbl-mafiadiscuss">Mafia night chat</div>
            <select id="f-mafiadiscuss" onchange="markDirty()">
              <option value="15000">15 sec</option>
              <option value="25000">25 sec</option>
              <option value="35000">35 sec</option>
            </select>
          </div>
        </div>

        <div class="field">
          <label class="flab" id="t-lbl-langcache">🌐 Language &amp; Prompt Caching</label>
          <div style="color:var(--muted);font-size:12.5px;margin-bottom:4px" id="t-lbl-language">UI &amp; Bot Gameplay Language</div>
          <select id="f-lang" onchange="onDraftLangChange(this.value)">
            <option value="en">English</option>
            <option value="kk">Kazakh</option>
            <option value="ru">Russian</option>
          </select>
          <div style="margin-top:13px">
            <label class="switch-wrap" id="lbl-cache-wrap" title="Caches static match rules &amp; board prefixes on OpenRouter and DeepSeek API.">
              <input type="checkbox" id="f-promptcache" onchange="markDirty()">
              <span class="switch"></span>
              <span id="t-lbl-promptcache">⚡ Enable Prompt Caching</span>
            </label>
          </div>
          <div style="margin-top:10px">
            <label class="switch-wrap" id="lbl-shownight2-wrap" title="Show players' night actions, Mafia night chat, and night outcomes inside the Table Chronicle.">
              <input type="checkbox" id="f-shownight" onchange="markDirty()">
              <span class="switch"></span>
              <span id="t-lbl-shownight2">🌙 Night actions</span>
            </label>
          </div>
          <div style="margin-top:10px">
            <label class="switch-wrap" id="lbl-manualstart-wrap" title="When 0 humans are configured, bots wait in Staging so spectators can join the table before Day 1 starts.">
              <input type="checkbox" id="f-manualstart" onchange="markDirty()">
              <span class="switch"></span>
              <span id="t-lbl-manualstart">⏳ Wait for manual Start in 0-human mode</span>
            </label>
          </div>
        </div>
      </div>

      <div class="balance" id="balance-bar">
        <div class="bal-top">
          <div class="bal-stats" id="bal-stats"></div>
          <div style="display:flex;gap:6px;flex-wrap:wrap" id="bal-fix"></div>
        </div>
        <div class="bal-meter" id="bal-meter">
          <div class="bal-seg maf" id="bm-maf" style="width:30%"></div>
          <div class="bal-seg town" id="bm-town" style="width:70%"></div>
          <div class="bal-seg neu" id="bm-neu" style="width:0%"></div>
        </div>
      </div>

      <div class="faction-title" id="t-fac-maf">🔴 Mafia Syndicate</div>
      <div class="role-grid" id="roles-maf"></div>

      <div class="faction-title" id="t-fac-town">🟢 Town &amp; Active Citizens</div>
      <div class="role-grid" id="roles-town"></div>

      <div class="faction-title" id="t-fac-neu">🟣 Neutral Roles</div>
      <div class="role-grid" id="roles-neu"></div>

      <div class="bot-models-wrap" id="bot-models-section">
        <div class="bm-head">
          <div>
            <h2 class="card-title" id="t-bm-title">🤖 Per-Bot AI Model Assignment</h2>
            <div class="bm-sub" id="t-bm-sub">Customize the model and provider (OpenRouter or DeepSeek API) individually for each bot seat.</div>
          </div>
          <div class="bm-tools">
            <button class="btn btn-sm btn-gold" id="btn-reset-arena10" onclick="resetArena10Models()">🏆 10-Model Arena (1–10)</button>
            <span style="font-size:12px;color:var(--muted)" id="t-bm-applyall">Set all bots:</span>
            <select id="f-bulk-model"></select>
            <button class="btn btn-sm" id="btn-apply-all" onclick="applyBulkModel()">Apply to All</button>
          </div>
        </div>
        <div class="bm-grid" id="bot-models-grid"></div>
      </div>

      <div class="savebar">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <span id="dirty-text" style="font-size:13.5px;color:var(--muted)">All settings saved</span>
          <button class="btn btn-sm" id="btn-ping-or" onclick="pingOpenRouter()">🔌 Test OpenRouter API</button>
          <button class="btn btn-sm" id="btn-ping-ds" onclick="pingDeepSeek()">🔌 Test DeepSeek API</button>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn btn-gold" id="btn-save-apply" onclick="saveSettings(false)">💾 Save &amp; Apply</button>
          <button class="btn btn-green" id="btn-save-respawn" onclick="saveSettings(true)">💾 Apply &amp; Rebuild Bots</button>
        </div>
      </div>
    </div>
  </section>

  <!-- ==================== TAB 3: BENCHMARK TRANSPARENCY ==================== -->
  <section id="view-bench" class="view">
    <div class="card">
      <div class="card-head" style="align-items:flex-start">
        <div style="flex:1;min-width:260px">
          <h2 class="card-title" id="t-bench-title">📊 Benchmark Transparency &amp; Standards</h2>
          <div style="font-size:12.5px;color:var(--muted);margin-top:4px" id="t-bench-sub">Live compliance audit against scientific LLM evaluation standards.</div>
        </div>
        <button class="btn btn-sm btn-gold" style="flex-shrink:0" id="btn-bench-refresh" onclick="loadBenchmark()">🔄 Refresh</button>
      </div>
      <div class="bench-reqs" id="bench-reqs"></div>
    </div>

    <div class="card">
      <div class="card-head">
        <div>
          <h2 class="card-title" id="t-bench-lead-title">🏆 Cross-Match Model Leaderboard</h2>
          <div style="font-size:12px;color:var(--muted);margin-top:3px" id="bench-lead-meta">—</div>
        </div>
        <div class="card-controls" style="gap:10px">
          <label class="switch-wrap sm">
            <input type="checkbox" id="bench-only-cert" onchange="loadBenchmark()">
            <span class="switch"></span>
            <span id="t-bench-only-cert">Certified Pure-AI Only</span>
          </label>
          <a class="btn btn-sm btn-green" id="btn-bench-csv" href="/api/benchmark/leaderboard?format=csv" download="mafia-benchmark-leaderboard.csv" style="text-decoration:none">⬇ Export CSV</a>
        </div>
      </div>
      <div class="btable-wrap" id="bench-lead-box"></div>
    </div>

    <div class="card">
      <div class="card-head">
        <h2 class="card-title" id="t-bench-runs-title">🗂️ Recorded Match Archives &amp; Verbatim Trace</h2>
      </div>
      <div class="run-list" id="bench-runs-list"></div>

      <div class="trace-panel" id="bench-trace-panel">
        <div class="card-head" style="margin-bottom:8px;padding-bottom:8px">
          <h3 class="card-title" style="font-size:15px" id="bench-trace-title">🔍 Verbatim Trace</h3>
          <div class="card-controls" style="gap:8px">
            <select id="bench-trace-model" style="width:auto;min-width:170px;padding:5px 8px;font-size:12px" onchange="reloadActiveTrace()"></select>
            <label class="switch-wrap sm">
              <input type="checkbox" id="bench-trace-err" onchange="reloadActiveTrace()">
              <span class="switch"></span>
              <span id="t-bench-trace-err">Errors only</span>
            </label>
            <button class="btn btn-sm" id="btn-bench-trace-close" onclick="closeTraceInspector()">✕ Close</button>
          </div>
        </div>
        <div class="trace-list" id="bench-trace-list"></div>
      </div>
    </div>
  </section>

  <!-- ==================== TAB 4: LOGS & NETWORK ==================== -->
  <section id="view-logs" class="view">
    <div class="card">
      <div class="card-head">
        <h2 class="card-title" id="t-lan-title">📡 Server addresses</h2>
      </div>
      <div id="lan-box" style="font-size:13.5px;color:var(--text-soft);line-height:1.6">Loading…</div>
    </div>

    <div class="card">
      <div class="card-head">
        <h2 class="card-title" id="t-logs-title">📜 Event Teletype</h2>
        <div class="log-controls" style="margin:0">
          <button class="btn btn-sm btn-gold" id="ls-game" onclick="setLogSrc('game')">Match Log</button>
          <button class="btn btn-sm" id="ls-server" onclick="setLogSrc('server')">Server</button>
          <button class="btn btn-sm" id="ls-bots" onclick="setLogSrc('bots')">Bots</button>
          <select id="log-limit" style="width:auto;padding:5px 8px;font-size:12.5px" onchange="refresh()">
            <option value="60">60 lines</option>
            <option value="150" selected>150 lines</option>
            <option value="300">300 lines</option>
          </select>
          <input type="text" id="log-filter" placeholder="Filter (e.g. VOTE, SHERIFF, MAFIA)…" style="width:220px;padding:6px 9px;font-size:12.5px" oninput="renderLogs()">
          <button class="btn btn-sm" id="btn-copy-logs" onclick="copyLogs()">📋 Copy</button>
        </div>
      </div>
      <pre class="logpre" id="log-pre">…</pre>
    </div>
  </section>
</div>

<div class="toasts" id="toasts"></div>

<script>
const I18N = ${serializePanelI18nForBrowser()};
const MODEL_CATALOG = ${JSON.stringify(MODEL_CATALOG)};
const BOT_NAMES = ${JSON.stringify(BOT_NAMES)};
const DEFAULT_BOT_MODELS = ${JSON.stringify(DEFAULT_BOT_MODELS)};
const MODEL_BY_ID = Object.fromEntries(MODEL_CATALOG.map(m => [m.id, m]));

const CARD_BACK = '♠';
const ROLES = [
  { id: 1, icon: '🔫', fac: 'maf', multi: true },
  { id: 6, icon: '🎩', fac: 'maf' },
  { id: 11, icon: '🧛', fac: 'maf' },
  { id: 12, icon: '✦', fac: 'maf' },
  { id: 13, icon: '⚖️', fac: 'maf' },
  { id: 15, icon: '🏹', fac: 'maf' },
  { id: 9, icon: '🎭', fac: 'maf' },

  { id: 2, icon: '👤', fac: 'town', multi: true },
  { id: 4, icon: '⭐', fac: 'town' },
  { id: 3, icon: '💊', fac: 'town' },
  { id: 7, icon: '💋', fac: 'town' },
  { id: 10, icon: '🧤', fac: 'town' },
  { id: 8, icon: '🛡️', fac: 'town' },
  { id: 14, icon: '🚩', fac: 'town' },
  { id: 16, icon: '🐾', fac: 'town' },

  { id: 5, icon: '🔪', fac: 'neu' },
];
const ROLE_BY_ID = Object.fromEntries(ROLES.map(r => [r.id, r]));
const MAFIA_IDS = new Set([1, 6, 9, 11, 12, 13, 15]);

const PRESETS = {
  classic10: { maxPlayers: 10, counts: { 1:2, 6:1, 4:1, 3:1, 7:1, 2:4 } },
  extended12: { maxPlayers: 12, counts: { 1:2, 6:1, 5:1, 4:1, 3:1, 7:1, 10:1, 2:4 } },
  combat16: { maxPlayers: 16, counts: { 1:2, 6:1, 11:1, 12:1, 13:1, 15:1, 4:1, 3:1, 7:1, 10:1, 8:1, 2:4 } },
  all20: { maxPlayers: 20, counts: { 1:2, 2:4, 3:1, 4:1, 5:1, 6:1, 7:1, 8:1, 9:1, 10:1, 11:1, 12:1, 13:1, 14:1, 15:1, 16:1 } },
  botsOnly10: { maxPlayers: 10, realPlayers: 0, counts: { 1:2, 6:1, 4:1, 3:1, 7:1, 2:4 } },
};

let S = null;
let busy = false;
let currentTab = 'main';
let uiLang = 'en';
let showRoles = null;
let tableViewMode = 'cards';
try {
  const savedMode = localStorage.getItem('mafiaPanelTableView');
  if (savedMode === 'list' || savedMode === 'cards') tableViewMode = savedMode;
} catch (_) {}
let logSrc = 'game';
let formReady = false;
let formDirty = false;
let draft = {
  maxPlayers: 10,
  realPlayers: 0,
  counts: {},
  appRole: 0,
  safeApp: false,
  speechGapMs: 3000,
  balaganMs: 30000,
  mafiaDiscussMs: 25000,
  language: 'en',
  promptCache: true,
  showNightActions: false,
  manualBotStart: true,
  botModels: DEFAULT_BOT_MODELS.slice(),
};
let benchData = { requirements: [], runs: [], leaderboard: null };
let activeTraceMatchId = '';
let activeTraceReport = null;

// Flicker-free DOM render caches for 2-second polling
let lastHeroActionsHtml = '';
let lastWinArtHtml = '';
let lastPlayersHtml = '';
let lastChatHtml = '';
let lastLanHtml = '';
let lastCacheHtml = '';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
const T = () => I18N[uiLang] || I18N.en;
const roleLabel = (id) => (T().roles[id]?.name || I18N.en.roles[id]?.name || ('#' + id));
const roleDesc = (id) => (T().roles[id]?.desc || I18N.en.roles[id]?.desc || '');
const phaseLabel = (ph) => (T().phases[ph] || ph || '');

function modelMeta(id) {
  const m = MODEL_BY_ID[id];
  if (m) return m;
  const s = String(id || 'deepseek:deepseek-flash');
  const isDs = s.startsWith('deepseek:');
  const short = isDs ? s.slice('deepseek:'.length) : (s.includes('/') ? s.split('/').slice(1).join('/') : s);
  return { id: s, name: short, shortName: short, provider: isDs ? 'deepseek' : 'openrouter', vendor: isDs ? 'DeepSeek' : 'OpenRouter', inPerM: null, outPerM: null };
}

function modelForBotLogin(login, botModels) {
  const base = String(login || '').trim().replace(/_\\d+$/, '');
  const idx = BOT_NAMES.findIndex(n => n.toLowerCase() === base.toLowerCase());
  const arr = Array.isArray(botModels) && botModels.length ? botModels : DEFAULT_BOT_MODELS;
  const id = idx >= 0 ? (arr[idx % arr.length] || DEFAULT_BOT_MODELS[idx % 20]) : DEFAULT_BOT_MODELS[0];
  return modelMeta(id);
}

function toast(msg, kind = 'ok') {
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.textContent = msg;
  $('toasts').appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = '.25s'; setTimeout(() => el.remove(), 260); }, 3600);
}

function copyLanIp() {
  const ip = S?.lanIps?.[0];
  if (!ip) return;
  navigator.clipboard.writeText(ip).then(() => toast(T().ipCopied + ip, 'ok')).catch(() => toast('IP: ' + ip, 'ok'));
}

function applyStaticI18n() {
  const t = T();
  document.documentElement.lang = uiLang;
  document.title = t.pageTitle;
  $('lang-picker').ariaLabel = t.lblLanguage;
  $('human-minus').ariaLabel = '− ' + t.lblRealPlayers;
  $('human-plus').ariaLabel = '+ ' + t.lblRealPlayers;
  ['en', 'kk', 'ru'].forEach(k => {
    const b = $('lang-' + k);
    if (b) {
      b.classList.toggle('active', k === uiLang);
      b.title = I18N[k].languageName;
      b.lang = k;
    }
  });

  for (const opt of $('f-lang').options) {
    opt.textContent = I18N[opt.value].languageName;
    opt.lang = opt.value;
  }
  $('t-brand-title').textContent = t.brandTitle;
  $('t-brand-tag').textContent = t.brandTag;
  $('t-brand-sub').textContent = t.brandSub;
  $('p-lan').title = t.copyIpHint;

  $('tab-main').textContent = t.tabMain;
  $('t-tab-settings').textContent = t.tabSettings;
  $('tab-bench').textContent = t.tabBench;
  $('tab-logs').textContent = t.tabLogs;

  $('t-step1').textContent = t.step1;
  $('t-step2').textContent = t.step2;
  $('t-step3').textContent = t.step3;
  $('t-step4').textContent = t.step4;

  $('tb-start').textContent = t.btnStart;
  $('tb-stop').textContent = t.btnStop;
  $('tb-bots').textContent = t.btnCallBots;
  $('tb-kick').textContent = t.btnKickBots;
  $('tb-new').textContent = t.btnNewGame;
  $('t-autobots').textContent = t.autoBotsLbl;
  $('lbl-autobots-wrap').title = t.autoBotsTitle;

  $('t-table-title').textContent = t.tableTitle;
  $('btn-view-cards').textContent = t.viewCards;
  $('btn-view-list').textContent = t.viewList;
  $('t-chronicle-title').textContent = t.chronicleTitle;

  $('t-presets-title').textContent = t.presetsTitle;
  for (const key of ['classic10', 'extended12', 'combat16', 'all20', 'botsOnly10']) {
    const pr = t.presets[key];
    if (pr) {
      $('pr-' + key + '-t').textContent = pr.title;
      $('pr-' + key + '-d').textContent = pr.desc;
    }
  }

  $('t-lbl-max').textContent = t.lblMaxSeats;
  $('t-lbl-real').textContent = t.lblRealPlayers;
  $('t-lbl-approle').textContent = t.lblAppRole;
  $('t-lbl-safeapp').textContent = t.lblSafeApp;
  $('lbl-safeapp-wrap').title = t.lblSafeAppTitle;
  $('t-lbl-tempo').textContent = t.lblTempo;
  $('t-lbl-speechgap').textContent = t.lblSpeechGap;
  $('t-lbl-balagan').textContent = t.lblBalagan;
  $('t-lbl-mafiadiscuss').textContent = t.lblMafiaDiscuss;
  $('opt-gap-1200').textContent = t.optGap1200;
  $('opt-gap-2000').textContent = t.optGap2000;
  $('opt-gap-3000').textContent = t.optGap3000;
  $('opt-gap-5000').textContent = t.optGap5000;
  for (const opt of $('f-balagan').options) opt.textContent = (Number(opt.value) / 1000) + ' ' + t.secUnit;
  for (const opt of $('f-mafiadiscuss').options) opt.textContent = (Number(opt.value) / 1000) + ' ' + t.secUnit;

  $('t-lbl-langcache').textContent = t.lblLangCache;
  $('t-lbl-language').textContent = t.lblLanguage;
  $('t-lbl-promptcache').textContent = t.lblPromptCache;
  $('lbl-cache-wrap').title = t.lblPromptCacheTitle;
  $('t-shownight').textContent = t.showNightLbl;
  $('lbl-shownight-wrap').title = t.showNightTitle;
  $('t-lbl-shownight2').textContent = t.showNightLbl;
  $('lbl-shownight2-wrap').title = t.showNightTitle;
  $('t-lbl-manualstart').textContent = t.lblManualBotStart;
  $('lbl-manualstart-wrap').title = t.lblManualBotStartTitle;

  $('t-bench-title').textContent = t.benchTitle;
  $('t-bench-sub').textContent = t.benchSub;
  $('btn-bench-refresh').textContent = t.benchRefresh;
  $('t-bench-lead-title').textContent = t.benchLeadTitle;
  $('t-bench-only-cert').textContent = t.benchOnlyCert;
  $('btn-bench-csv').textContent = t.benchExportCsv;
  $('t-bench-runs-title').textContent = t.benchRunsTitle;
  $('t-bench-trace-err').textContent = t.benchTraceErrOnly;
  $('btn-bench-trace-close').textContent = t.benchTraceClose;

  $('t-fac-maf').textContent = t.facMafia;
  $('t-fac-town').textContent = t.facTown;
  $('t-fac-neu').textContent = t.facNeutral;

  $('t-bm-title').textContent = t.botModelsTitle;
  $('t-bm-sub').textContent = t.botModelsSub;
  $('btn-reset-arena10').textContent = t.btnResetArena10;
  $('t-bm-applyall').textContent = t.lblApplyAll;
  $('btn-apply-all').textContent = t.btnApplyAll;

  $('btn-ping-or').textContent = t.btnTestOpenRouter;
  $('btn-ping-ds').textContent = t.btnTestDeepSeek;
  $('btn-save-apply').textContent = t.btnSaveApply;
  $('btn-save-respawn').textContent = t.btnSaveRespawn;

  $('t-lan-title').textContent = t.lanTitle;
  $('t-logs-title').textContent = t.logsTitle;
  $('ls-game').textContent = t.logSrcGame;
  $('ls-server').textContent = t.logSrcServer;
  $('ls-bots').textContent = t.logSrcBots;
  for (const opt of $('log-limit').options) opt.textContent = opt.value + ' ' + t.linesUnit;
  $('log-filter').placeholder = t.logFilterPlaceholder;
  $('btn-copy-logs').textContent = t.btnCopyLogs;

  initAppRoleSelect();
  initBulkModelSelect();
}

async function setUiLang(lang) {
  if (!I18N[lang]) return;
  uiLang = lang;
  draft.language = lang;
  lastHeroActionsHtml = '';
  lastWinArtHtml = '';
  lastPlayersHtml = '';
  lastChatHtml = '';
  lastLanHtml = '';
  lastCacheHtml = '';
  applyStaticI18n();
  if (formReady) renderSettingsForm();
  renderMain();
  if (currentTab === 'logs') renderLogs();
  if (currentTab === 'bench') {
    renderBenchmarkTab();
    if (activeTraceMatchId) {
      $('bench-trace-model').options[0].textContent = T().benchTraceAllModels;
      await reloadActiveTrace();
    }
  }
  try {
    const j = await post('/api/settings', { language: lang });
    if (j && j.msg) toast(j.msg, j.ok === false ? 'err' : 'ok');
    if (j && j.settings && S) S.settings = j.settings;
  } catch (e) {
    toast(T().toastReqErr + e.message, 'err');
  }
}

function onDraftLangChange(lang) {
  if (!I18N[lang]) return;
  draft.language = lang;
  uiLang = lang;
  lastHeroActionsHtml = '';
  lastPlayersHtml = '';
  lastChatHtml = '';
  lastLanHtml = '';
  lastCacheHtml = '';
  formDirty = true;
  applyStaticI18n();
  renderSettingsForm();
  renderMain();
}

function setTableView(mode) {
  tableViewMode = mode === 'list' ? 'list' : 'cards';
  try { localStorage.setItem('mafiaPanelTableView', tableViewMode); } catch (_) {}
  $('btn-view-cards').classList.toggle('active', tableViewMode === 'cards');
  $('btn-view-list').classList.toggle('active', tableViewMode === 'list');
  const box = $('players-list');
  box.className = tableViewMode === 'cards' ? 'table-arena' : 'plist';
  lastPlayersHtml = '';
  renderMain();
}

function setTab(t) {
  currentTab = t;
  document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === t));
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + t));
  if (t === 'logs') renderLogs();
  if (t === 'bench') loadBenchmark();
}

function poolToCounts(str) {
  const c = {};
  for (const part of String(str || '').split(',')) {
    const id = Number(part.trim());
    if (ROLE_BY_ID[id]) c[id] = (c[id] || 0) + 1;
  }
  return c;
}
function countsToPool(counts) {
  const arr = [];
  for (const r of ROLES) {
    const n = Number(counts[r.id] || 0);
    for (let i = 0; i < n; i++) arr.push(r.id);
  }
  return arr.join(',');
}

function initAppRoleSelect() {
  const sel = $('f-approle');
  if (!sel) return;
  const cur = String(draft.appRole || 0);
  sel.innerHTML = '<option value="0">' + esc(T().optRandomRole) + '</option>' +
    ROLES.map(r => '<option value="' + r.id + '">' + r.icon + ' ' + esc(roleLabel(r.id)) + '</option>').join('');
  sel.value = cur;
}

function initBulkModelSelect() {
  const sel = $('f-bulk-model');
  if (!sel) return;
  const prev = sel.value || MODEL_CATALOG[0].id;
  sel.innerHTML = MODEL_CATALOG.map(m => {
    const prov = m.provider === 'deepseek' ? 'DeepSeek API' : 'OpenRouter';
    return '<option value="' + esc(m.id) + '">' + esc(m.name) + ' · ' + prov + '</option>';
  }).join('');
  sel.value = MODEL_BY_ID[prev] ? prev : MODEL_CATALOG[0].id;
}

function updateAppRolePreview() {
  const preview = $('approle-preview');
  if (!preview) return;
  const r = ROLE_BY_ID[Number(draft.appRole || 0)];
  preview.textContent = r ? r.icon : CARD_BACK;
  preview.title = r ? roleLabel(r.id) : T().optRandomRole;
}

function hydrateDraftFromSettings(st) {
  draft.maxPlayers = Number(st.maxPlayers || 10);
  draft.realPlayers = st.realPlayers;
  draft.counts = poolToCounts(st.rolePool);
  draft.appRole = Number(st.appRole || 0);
  draft.safeApp = Boolean(st.safeApp);
  draft.speechGapMs = Number(st.speechGapMs || 3000);
  draft.balaganMs = Number(st.balaganMs || 30000);
  draft.mafiaDiscussMs = Number(st.mafiaDiscussMs || 25000);
  draft.language = I18N[st.language] ? st.language : 'en';
  draft.promptCache = st.promptCache !== false;
  draft.showNightActions = Boolean(st.showNightActions);
  draft.manualBotStart = st.manualBotStart !== false;
  draft.botModels = Array.isArray(st.botModels) && st.botModels.length
    ? Array.from({ length: 20 }, (_, i) => st.botModels[i] || DEFAULT_BOT_MODELS[i])
    : DEFAULT_BOT_MODELS.slice();
  if (uiLang !== draft.language) {
    uiLang = draft.language;
    applyStaticI18n();
  }
  formReady = true;
  formDirty = false;
  renderSettingsForm();
}

function markDirty() {
  draft.appRole = Number($('f-approle').value || 0);
  draft.safeApp = $('f-safeapp').checked;
  draft.speechGapMs = Number($('f-speechgap').value || 3000);
  draft.balaganMs = Number($('f-balagan').value || 30000);
  draft.mafiaDiscussMs = Number($('f-mafiadiscuss').value || 25000);
  draft.promptCache = $('f-promptcache').checked;
  draft.showNightActions = $('f-shownight').checked;
  draft.manualBotStart = $('f-manualstart').checked;
  updateAppRolePreview();
  formDirty = true;
  renderDirtyState();
}

function renderDirtyState() {
  const t = T();
  $('dirty-dot').classList.toggle('show', formDirty);
  $('dirty-text').innerHTML = formDirty
    ? '<b style="color:#f6dc8d">' + esc(t.dirtyUnsaved) + '</b>'
    : esc(S?.pendingConfig ? t.dirtyPending : t.dirtySaved);
}

function setMax(v) {
  const n = Math.max(10, Math.min(20, Math.floor(Number(v) || 10)));
  const prev = draft.maxPlayers;
  draft.maxPlayers = n;
  const diff = n - prev;
  if (diff !== 0) {
    const curMirn = Number(draft.counts[2] || 0);
    draft.counts[2] = Math.max(0, curMirn + diff);
  }
  formDirty = true;
  renderSettingsForm();
}
function changeMax(d) { setMax(draft.maxPlayers + d); }
function setRealPlayers(value) {
  draft.realPlayers = Math.max(0, Math.min(draft.maxPlayers, Math.floor(Number(value) || 0)));
  formDirty = true;
  renderSettingsForm();
}

function toggleRole(id) {
  const r = ROLE_BY_ID[id];
  if (!r || r.multi) return;
  draft.counts[id] = draft.counts[id] ? 0 : 1;
  formDirty = true;
  renderSettingsForm();
}
function changeRoleCount(id, delta, ev) {
  if (ev) ev.stopPropagation();
  const maxFor = id === 1 ? 6 : 16;
  draft.counts[id] = Math.max(0, Math.min(maxFor, Number(draft.counts[id] || 0) + delta));
  formDirty = true;
  renderSettingsForm();
}
function autoFillMirn() {
  let other = 0;
  for (const r of ROLES) if (r.id !== 2) other += Number(draft.counts[r.id] || 0);
  draft.counts[2] = Math.max(0, draft.maxPlayers - other);
  formDirty = true;
  renderSettingsForm();
}
function matchMaxToRoles() {
  let total = 0;
  for (const r of ROLES) total += Number(draft.counts[r.id] || 0);
  draft.maxPlayers = Math.max(10, Math.min(20, total));
  formDirty = true;
  renderSettingsForm();
}
function applyPreset(key) {
  const p = PRESETS[key];
  if (!p) return;
  draft.maxPlayers = p.maxPlayers;
  draft.realPlayers = p.realPlayers ?? draft.realPlayers;
  draft.counts = { ...p.counts };
  formDirty = true;
  renderSettingsForm();
  toast(T().toastPreset, 'ok');
}

function onBotModelChange(slotIdx, val) {
  if (val === '__custom__') {
    const cur = draft.botModels[slotIdx] || '';
    const entered = prompt(T().customModelPrompt, cur.includes('/') ? cur : 'openai/gpt-6.2-sol');
    if (entered && entered.trim()) {
      draft.botModels[slotIdx] = entered.trim();
      formDirty = true;
    }
    renderBotModelsGrid();
    renderDirtyState();
    return;
  }
  draft.botModels[slotIdx] = val;
  formDirty = true;
  renderBotModelsGrid();
  renderDirtyState();
}

function resetArena10Models() {
  draft.botModels = DEFAULT_BOT_MODELS.slice();
  formDirty = true;
  renderBotModelsGrid();
  renderDirtyState();
  toast(T().toastArenaReset, 'ok');
}

function applyBulkModel() {
  const val = $('f-bulk-model').value;
  if (!val) return;
  for (let i = 0; i < 20; i++) draft.botModels[i] = val;
  formDirty = true;
  renderBotModelsGrid();
  renderDirtyState();
  toast(T().toastBulkApplied, 'ok');
}

function renderBotModelsGrid() {
  const grid = $('bot-models-grid');
  if (!grid) return;
  const bCnt = Math.max(0, draft.maxPlayers - draft.realPlayers);
  if (bCnt === 0) {
    grid.innerHTML = '<div style="grid-column:1/-1;color:var(--muted);font-size:13px;padding:10px 4px">' + esc(T().botModelsNone) + '</div>';
    return;
  }
  const cards = [];
  for (let i = 0; i < bCnt; i++) {
    const botName = BOT_NAMES[i] || ('Bot' + (i + 1));
    const curId = draft.botModels[i] || DEFAULT_BOT_MODELS[i];
    const meta = modelMeta(curId);
    const isDs = meta.provider === 'deepseek';
    const isCustom = !MODEL_BY_ID[curId];
    const opts = MODEL_CATALOG.map(m => {
      const price = m.inPerM != null ? (' ($' + m.inPerM + '/$' + m.outPerM + ')') : '';
      const sel = m.id === curId ? ' selected' : '';
      return '<option value="' + esc(m.id) + '"' + sel + '>' + esc(m.name + price) + '</option>';
    });
    if (isCustom) {
      opts.push('<option value="' + esc(curId) + '" selected>★ ' + esc(curId) + '</option>');
    }
    opts.push('<option value="__custom__">' + esc(T().customModelOpt) + '</option>');
    const priceTxt = meta.inPerM != null ? ('$' + meta.inPerM + ' / $' + meta.outPerM + ' ' + T().perMillion) : meta.id;
    cards.push(
      '<div class="bm-card' + (isDs ? ' ds' : '') + '">' +
        '<div class="bm-card-top">' +
          '<span class="bm-bot"><span class="bm-num">#' + (i + 1) + '</span>' + esc(botName) + '</span>' +
          '<span class="bm-prov' + (isDs ? ' ds' : '') + '">' + (isDs ? 'DeepSeek API' : 'OpenRouter') + '</span>' +
        '</div>' +
        '<select aria-label="' + esc(T().benchColModel) + ' · ' + esc(botName) + '" onchange="onBotModelChange(' + i + ', this.value)">' + opts.join('') + '</select>' +
        '<div class="bm-meta"><span>' + esc(meta.vendor) + '</span><span>' + esc(priceTxt) + '</span></div>' +
      '</div>'
    );
  }
  grid.innerHTML = cards.join('');
}

function renderSettingsForm() {
  const t = T();
  $('f-max-range').value = draft.maxPlayers;
  $('f-max-val').textContent = draft.maxPlayers;
  draft.realPlayers = Math.min(draft.realPlayers, draft.maxPlayers);
  $('f-real-range').max = draft.maxPlayers;
  $('f-real-range').value = draft.realPlayers;
  $('f-real-val').textContent = draft.realPlayers;
  const bCnt = draft.maxPlayers - draft.realPlayers;
  $('f-bots-label').textContent = draft.realPlayers === 0 ? t.botsLabelZero(bCnt) : t.botsLabelMix(bCnt);
  $('f-approle').disabled = draft.realPlayers === 0;
  $('f-safeapp').disabled = draft.realPlayers === 0 || bCnt === 0;

  $('f-approle').value = String(draft.appRole || 0);
  updateAppRolePreview();
  $('f-safeapp').checked = draft.safeApp;
  $('f-speechgap').value = String(draft.speechGapMs);
  $('f-balagan').value = String(draft.balaganMs);
  $('f-mafiadiscuss').value = String(draft.mafiaDiscussMs);
  $('f-lang').value = draft.language;
  $('f-promptcache').checked = draft.promptCache;
  $('f-shownight').checked = draft.showNightActions;
  $('f-manualstart').checked = draft.manualBotStart;

  let total = 0, maf = 0, town = 0, neu = 0;
  for (const r of ROLES) {
    const n = Number(draft.counts[r.id] || 0);
    total += n;
    if (r.fac === 'maf') maf += n;
    else if (r.fac === 'town') town += n;
    else neu += n;
  }

  const renderGroup = (fac, elId) => {
    $(elId).innerHTML = ROLES.filter(r => r.fac === fac).map(r => {
      const cnt = Number(draft.counts[r.id] || 0);
      const onCls = cnt > 0 ? (' on-' + fac) : '';
      const rName = roleLabel(r.id);
      const rDesc = roleDesc(r.id);
      const art = '<span class="rchip-art" aria-hidden="true">' + r.icon + '</span>';
      if (r.multi) {
        return '<div class="rchip' + onCls + '">' +
          art +
          '<div class="rchip-info"><div class="rchip-name">' + esc(rName) + '</div><div class="rchip-desc">' + esc(rDesc) + '</div></div>' +
          '<div class="rcnt"><button onclick="changeRoleCount(' + r.id + ',-1,event)">−</button><span>' + cnt + '</span><button onclick="changeRoleCount(' + r.id + ',1,event)">+</button></div>' +
        '</div>';
      }
      return '<div class="rchip' + onCls + '" onclick="toggleRole(' + r.id + ')">' +
        art +
        '<div class="rchip-info"><div class="rchip-name">' + esc(rName) + '</div><div class="rchip-desc">' + esc(rDesc) + '</div></div>' +
        '<div class="rtoggle">' + (cnt ? '✓' : '') + '</div>' +
      '</div>';
    }).join('');
  };
  renderGroup('maf', 'roles-maf');
  renderGroup('town', 'roles-town');
  renderGroup('neu', 'roles-neu');

  const bar = $('balance-bar');
  const mismatch = total !== draft.maxPlayers;
  const badRatio = maf === 0 || (neu === 0 && maf >= town);
  bar.className = 'balance ' + ((mismatch || badRatio) ? 'bad' : 'ok');

  let warn = '';
  if (mismatch) warn = '<span style="color:#fca5a5">' + esc(t.balErrMismatch(total, draft.maxPlayers)) + '</span>';
  else if (maf === 0) warn = '<span style="color:#fca5a5">' + esc(t.balErrNoMaf) + '</span>';
  else if (neu === 0 && maf >= town) warn = '<span style="color:#fca5a5">' + esc(t.balErrRatio) + '</span>';
  else warn = '<span style="color:#86efac">' + esc(t.balOk) + '</span>';

  $('bal-stats').innerHTML =
    '<span>' + esc(t.balTotal) + ': <b>' + total + ' / ' + draft.maxPlayers + '</b></span>' +
    '<span style="color:#fca5a5">' + esc(t.balMafia) + ': ' + maf + '</span>' +
    '<span style="color:#86efac">' + esc(t.balTown) + ': ' + town + '</span>' +
    '<span style="color:#e9d5ff">' + esc(t.balManiac) + ': ' + neu + '</span>' + warn;

  const denom = Math.max(1, total);
  $('bm-maf').style.width = ((maf / denom) * 100).toFixed(1) + '%';
  $('bm-town').style.width = ((town / denom) * 100).toFixed(1) + '%';
  $('bm-neu').style.width = ((neu / denom) * 100).toFixed(1) + '%';

  const fixes = [];
  if (mismatch && total - Number(draft.counts[2] || 0) <= draft.maxPlayers) {
    fixes.push('<button class="btn btn-sm btn-green" onclick="autoFillMirn()">' + esc(t.btnAutoFillMirn) + '</button>');
  }
  if (mismatch && total >= 10 && total <= 20) {
    fixes.push('<button class="btn btn-sm btn-gold" onclick="matchMaxToRoles()">' + esc(t.btnMatchMax(total)) + '</button>');
  }
  $('bal-fix').innerHTML = fixes.join('');

  renderBotModelsGrid();
  renderDirtyState();
}

function updatePhaseTheme() {
  let theme = 'offline';
  if (S && S.serverUp) {
    if (S.phase === 'over') theme = 'over';
    else if (S.phase === 'night' || S.phase === 'night_start_pending') theme = 'night';
    else if (S.phase && !['lobby', 'ready', 'starting'].includes(S.phase)) theme = 'day';
    else theme = 'lobby';
  }
  if (document.body.dataset.phase !== theme) document.body.dataset.phase = theme;
}

function renderCacheBar() {
  const box = $('cache-bar');
  if (!box || !S) return;
  const t = T();
  const u = S.llmUsage || { calls: 0, promptTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, completionTokens: 0, estCostUsd: 0 };
  const hitPct = u.promptTokens > 0 ? Math.round((u.cachedTokens / u.promptTokens) * 100) : 0;
  const cost = Number(u.estCostUsd || 0).toFixed(4);
  if (!S.hasOpenRouterKey && !S.hasDeepSeekKey) {
    const local = '<span class="cb-badge ok">' + esc(t.offlineBots) + '</span><span>' + esc(t.offlineHint) + '</span>';
    if (lastCacheHtml !== local) box.innerHTML = lastCacheHtml = local;
    return;
  }
  const orBadge = '<span class="cb-badge ' + (S.hasOpenRouterKey ? 'ok' : 'off') + '">OpenRouter ' + (S.hasOpenRouterKey ? '✓' : '✗') + '</span>';
  const dsBadge = '<span class="cb-badge ' + (S.hasDeepSeekKey ? 'ok' : 'off') + '">DeepSeek API ' + (S.hasDeepSeekKey ? '✓' : '✗') + '</span>';
  const cacheOn = S.promptCache !== false;
  const cacheBadge = '<span class="cb-badge ' + (cacheOn ? 'ok' : 'warn') + '">⚡ ' + esc(t.cacheBarCache) + ': ' + esc(cacheOn ? t.cacheOn : t.cacheOff) + '</span>';
  const html =
    '<span class="cb-item">' + orBadge + '</span>' +
    '<span class="cb-item">' + dsBadge + '</span>' +
    '<span class="cb-item">' + cacheBadge + '</span>' +
    '<span class="cb-sep">│</span>' +
    '<span class="cb-item">' + esc(t.cacheCalls) + ': <b>' + (u.calls || 0) + '</b></span>' +
    '<span class="cb-item">' + esc(t.cacheSaved) + ': <b>' + (u.cachedTokens || 0).toLocaleString() + ' tok (' + hitPct + '%)</b></span>' +
    '<span class="cb-item">' + esc(t.cacheCost) + ': <b>$' + cost + '</b></span>';
  if (html !== lastCacheHtml) {
    lastCacheHtml = html;
    box.innerHTML = html;
  }
}

function botLabel(player) {
  const model = player.model ? modelMeta(player.model) : modelForBotLogin(player.login, S.settings?.botModels);
  const isDeepSeek = (player.provider || model.provider) === 'deepseek';
  if (!(isDeepSeek ? S.hasDeepSeekKey : S.hasOpenRouterKey)) {
    return { text: T().localModel, title: T().offlineHint, theme: '' };
  }
  return { text: player.modelName || model.shortName || model.name, title: model.id, theme: isDeepSeek ? ' ds' : '' };
}

function renderMain() {
  if (!S) return;
  const t = T();
  updatePhaseTheme();
  renderCacheBar();
  const inRoom = S.players || 0;
  const max = S.max || S.settings.maxPlayers || 10;
  const list = S.list || [];
  const targetHumans = S.realPlayers;
  const humansIn = S.humans;
  const botsIn = S.bots;
  const targetBots = max - targetHumans;
  const missingHumans = Math.max(0, targetHumans - humansIn);
  const missingBots = Math.max(0, targetBots - botsIn);
  const isStaging = S.phase === 'staging';
  const inGame = S.phase && !['lobby','ready','staging','starting','over'].includes(S.phase);

  // Header pills
  const ps = $('p-srv');
  ps.className = 'pill ' + (S.serverUp ? 'ok' : 'err');
  ps.innerHTML = '<span class="dot"></span> ' + esc(S.serverUp ? t.srvPillOn(S.gamePort) : t.srvPillOff(S.gamePort));

  const pb = $('p-bots');
  pb.className = 'pill ' + (botsIn > 0 || S.botsRunning ? 'info' : '');
  pb.innerHTML = '<span class="dot"></span> ' + esc(t.botsPill) + ' ' + botsIn + ' / ' + targetBots;

  const pa = $('p-humans');
  pa.className = 'pill ' + (missingHumans ? 'warn' : 'ok');
  pa.innerHTML = '<span class="dot"></span> ' + esc(targetHumans ? (t.humansPill + ' ' + humansIn + ' / ' + targetHumans) : t.botsOnlyPill);
  $('p-viewers').textContent = t.viewersPill + ' ' + S.viewers;

  if (S.lanIps && S.lanIps.length) {
    $('p-lan').style.display = '';
    $('p-lan').textContent = '🌐 ' + S.lanIps[0] + ':' + S.gamePort;
  }

  // Stepper
  const s1 = $('st-1'), s2 = $('st-2'), s3 = $('st-3'), s4 = $('st-4');
  [s1,s2,s3,s4].forEach(el => el.className = 'step');
  $('st-1-s').textContent = S.serverUp ? t.srvOn(S.gamePort) : t.srvOff;
  $('st-2-s').textContent = inRoom + ' / ' + max;
  const readyCnt = list.filter(p => p.ready).length;
  $('st-3-s').textContent = S.phase === 'ready' ? (readyCnt + ' / ' + max + ' ' + t.stReadyOf) : (isStaging || inGame || S.phase === 'over' ? t.stReadyDone : t.stWaiting);
  $('st-4-s').textContent = inGame ? (t.dayWord + ' ' + S.day + ' · ' + phaseLabel(S.phase)) : (isStaging ? phaseLabel('staging') : (S.phase === 'over' ? t.stFinished : t.stNotStarted));

  if (!S.serverUp) {
    s1.classList.add('now');
  } else if (S.phase === 'lobby') {
    s1.classList.add('done'); s2.classList.add('now');
  } else if (S.phase === 'ready' || S.phase === 'starting' || isStaging) {
    s1.classList.add('done'); s2.classList.add('done'); s3.classList.add('now');
  } else {
    s1.classList.add('done'); s2.classList.add('done'); s3.classList.add('done'); s4.classList.add(S.phase === 'over' ? 'done' : 'now');
  }

  let title = '', sub = '', tip = '', actions = [], winArtHtml = '';
  if (!S.serverUp) {
    title = t.heroOfflineTitle;
    sub = t.heroOfflineSub(max, targetHumans, targetBots);
    tip = targetHumans ? t.heroJoinTip : (t.heroBotsOnlyTip + t.heroWatchTip);
    actions = [
      '<button class="btn btn-lg btn-green" ' + (busy?'disabled':'') + ' onclick="runCmd(\\'/api/start\\')">' + esc(t.heroStart) + '</button>',
    ];
    if (targetBots) {
      actions.push('<button class="btn btn-sm btn-gold" ' + (busy?'disabled':'') + ' onclick="runCmd(\\'/api/all\\')">' + esc(targetHumans === 0 ? t.heroSeatBots : t.heroStartBots) + '</button>');
    }
  } else if (S.phase === 'over') {
    const winLabel = S.winner === 'mafia' ? t.heroOverWinMaf : S.winner === 'maniac' ? t.heroOverWinMan : t.heroOverWinTown;
    winArtHtml = S.winner === 'mafia' ? '♠ 🎩 ♠' : S.winner === 'maniac' ? '♣ 🔪 ♣' : '♦ ⭐ ♦';
    title = t.heroOverTitle(winLabel);
    sub = t.heroOverSub(S.day || 1);
    tip = t.heroOverTip;
    actions = [
      '<button class="btn btn-lg btn-gold" ' + (busy?'disabled':'') + ' onclick="runCmd(\\'/api/newgame\\')">' + esc(t.heroNewGame) + '</button>',
    ];
  } else if (isStaging) {
    title = t.heroStagingTitle(S.viewers || 0);
    sub = t.heroStagingSub;
    tip = t.heroStagingTip;
    actions = [
      '<button class="btn btn-lg btn-green" ' + (busy?'disabled':'') + ' onclick="runCmd(\\'/api/startmatch\\')">' + esc(t.heroStartMatch) + '</button>',
      '<button class="btn btn-sm btn-amber" ' + (busy?'disabled':'') + ' onclick="runCmd(\\'/api/newgame\\')">' + esc(t.btnNewGame) + '</button>',
    ];
  } else if (inGame) {
    const aliveCnt = list.filter(p => p.alive).length;
    const sp = (S.speakingIdx >= 0 && list[S.speakingIdx]) ? t.heroSpeaking(S.speakingIdx + 1, list[S.speakingIdx].login) : '';
    title = (S.phase === 'night' ? ('🌙 ' + t.nightWord + ' ') : ('☀️ ' + t.dayWord + ' ')) + S.day + ' — ' + phaseLabel(S.phase);
    sub = t.heroInGameSub(aliveCnt, inRoom, sp);
    tip = t.heroWatchTip;
    actions = [
      '<button class="btn btn-lg btn-amber" ' + (busy?'disabled':'') + ' onclick="confirmNewGame()">' + esc(t.heroAbortNew) + '</button>',
    ];
  } else if (S.phase === 'ready' || S.phase === 'starting') {
    title = t.heroReadyTitle(readyCnt, max);
    sub = targetHumans ? t.heroReadySubHumans : t.heroReadySubBots;
    tip = t.heroReadyTip;
  } else {
    title = t.heroLobbyTitle(inRoom, max);
    sub = missingHumans ? t.heroLobbySubMiss(missingHumans) : t.heroLobbySubFullH;
    if (targetHumans === 0) sub = t.heroLobbySubBotsOnly;
    tip = targetHumans ? t.heroJoinTip : t.heroWatchTip;
    if (missingBots > 0) {
      if (S.settings.autoBots && targetHumans && !S.autoBotsPaused) {
        sub += humansIn ? t.heroLobbyAutoOn : t.heroLobbyAutoWait;
      }
      if (targetHumans === 0 && S.settings.manualBotStart !== false) {
        actions.push('<button class="btn btn-lg btn-gold" ' + (busy?'disabled':'') + ' onclick="runCmd(\\'/api/bots\\')">' + esc(t.heroSeatBots) + '</button>');
        actions.push('<button class="btn btn-sm btn-green" ' + (busy?'disabled':'') + ' onclick="runCmd(\\'/api/startmatch\\')">' + esc(t.heroStartMatchNow) + '</button>');
      } else {
        actions.push('<button class="btn btn-lg btn-green" ' + (busy?'disabled':'') + ' onclick="runCmd(\\'/api/bots\\')">' + esc(t.heroCallBots) + ' (+' + missingBots + ')</button>');
      }
    }
  }
  if (S.pendingConfig) {
    tip += '<br>' + esc(S.language !== S.settings.language
      ? t.gameLangNext
      : t.heroPending(S.settings.realPlayers, S.settings.botCount));
  }

  $('hero-title').textContent = title;
  $('hero-sub').textContent = sub;
  $('hero-tip').innerHTML = tip;

  const actionsHtml = actions.join('');
  if (actionsHtml !== lastHeroActionsHtml) {
    lastHeroActionsHtml = actionsHtml;
    $('hero-actions').innerHTML = actionsHtml;
  }
  const winBox = $('hero-win-art');
  if (winArtHtml !== lastWinArtHtml) {
    lastWinArtHtml = winArtHtml;
    winBox.innerHTML = winArtHtml;
    winBox.classList.toggle('show', Boolean(winArtHtml));
  }

  // Toolbar buttons states
  $('tb-start').disabled = busy || S.serverUp;
  $('tb-stop').disabled = busy || !S.serverUp;
  $('tb-bots').disabled = busy || !S.serverUp || S.phase !== 'lobby' || missingBots === 0;
  $('tb-kick').disabled = busy || !S.serverUp || !['lobby','ready','staging'].includes(S.phase) || (botsIn === 0 && !S.botsRunning);
  $('tb-new').disabled = busy;
  $('tb-autobots').checked = Boolean(S.settings.autoBots);
  $('tb-autobots').disabled = busy || !targetHumans || !targetBots;

  // Players table (spoiler-safe!)
  const revealAll = S.phase === 'over' || (showRoles ?? (targetHumans === 0));
  $('btn-spoilers').disabled = S.phase === 'over';
  $('btn-spoilers').textContent = revealAll ? t.rolesVisible : t.rolesHidden;
  $('tbl-count').textContent = '(' + inRoom + ' / ' + max + ')';
  $('btn-view-cards').classList.toggle('active', tableViewMode === 'cards');
  $('btn-view-list').classList.toggle('active', tableViewMode === 'list');

  const shSet = new Set(S.shuriken || []);
  const kpSet = new Set(S.kommunistParty || []);
  const playersBox = $('players-list');
  playersBox.className = tableViewMode === 'cards' ? 'table-arena' : 'plist';

  let playersHtml = '';
  if (tableViewMode === 'cards') {
    const cards = list.map((p, idx) => {
      const human = p.isBot === false;
      const isSpeaking = S.speakingIdx === idx;
      const isDead = inGame || S.phase === 'over' ? !p.alive : false;
      const canSeeRole = revealAll || isDead || (human && targetHumans === 1);
      const roleObj = p.roleId ? ROLE_BY_ID[p.roleId] : null;
      const rName = p.roleId ? roleLabel(p.roleId) : (p.role || '');
      const faceUp = Boolean(p.role && canSeeRole && roleObj);
      const roleIcon = faceUp ? roleObj.icon : CARD_BACK;
      const cls = 'mcard' + (human ? ' me' : '') + (isDead ? ' dead' : '') + (isSpeaking ? ' speaking' : '');
      const kindHtml = human
        ? ('<span class="mcard-kind human">' + esc(p.primary ? t.tagHumanFirst : t.tagHuman) + '</span>')
        : ('<span class="mcard-kind">' + esc(t.tagBot) + '</span>');

      let overlays = '';
      if (S.vorRob && S.vorRob === p.login && !isDead) {
        overlays += '<span class="sp-silence mcard-silence" title="' + esc(t.tagGag) + '"></span>';
      }
      if (shSet.has(p.login) && !isDead) {
        overlays += '<span class="sp-shuriken mcard-shuriken" title="' + esc(t.tagShuriken) + '"></span>';
      }
      if (isDead) {
        overlays += '<span class="sp-skull mcard-skull" title="' + esc(t.tagDead) + '"></span>';
      }
      if (p.connected === false) {
        overlays += '<div class="mcard-ribbon offline">' + esc(t.tagOffline) + '</div>';
      } else if (isSpeaking) {
        overlays += '<div class="mcard-ribbon speak">' + esc(t.tagSpeaking) + '</div>';
      } else if ((S.phase === 'lobby' || S.phase === 'ready') && p.ready) {
        overlays += '<div class="mcard-ribbon ready">' + esc(t.tagReady) + '</div>';
      } else if (p.role && !canSeeRole) {
        overlays += '<div class="mcard-ribbon hidden">' + esc(t.tagHidden) + '</div>';
      }

      const fx = [];
      if (p.role && canSeeRole) {
        const rCls = MAFIA_IDS.has(p.roleId) ? 'tag-maf' : (p.roleId === 5 ? 'tag-neu' : 'tag-town');
        fx.push('<span class="tag ' + rCls + '">' + esc(rName) + '</span>');
      }
      if (S.vorRob && S.vorRob === p.login && !isDead) fx.push('<span class="tag tag-fx">' + esc(t.tagGag) + '</span>');
      if (S.lawyerAlibi && S.lawyerAlibi === p.login && !isDead) fx.push('<span class="tag tag-ready">' + esc(t.tagAlibi) + '</span>');
      if (shSet.has(p.login) && !isDead) fx.push('<span class="tag tag-maf">' + esc(t.tagShuriken) + '</span>');
      if (kpSet.has(p.login) && !isDead) fx.push('<span class="tag tag-town">' + esc(t.tagParty) + '</span>');
      if (!fx.length) {
        if (S.phase === 'lobby' || S.phase === 'ready') {
          fx.push(p.ready ? ('<span class="tag tag-ready">' + esc(t.tagReady) + '</span>') : ('<span class="tag tag-hid">' + esc(t.tagWaiting) + '</span>'));
        } else {
          fx.push(isDead ? ('<span class="tag tag-maf">' + esc(t.tagDead) + '</span>') : ('<span class="tag tag-town">' + esc(t.tagAlive) + '</span>'));
        }
      }

      let modelRow = '';
      if (!human) {
        const model = botLabel(p);
        modelRow = '<div class="mcard-model' + model.theme + '" title="' + esc(model.title) + '">' + esc(model.text) + '</div>';
      }

      return '<div class="' + cls + '">' +
        '<div class="mcard-art">' +
          '<span class="mcard-icon ' + (faceUp ? roleObj.fac : '') + '" aria-hidden="true">' + roleIcon + '</span>' +
          '<span class="mcard-seat">#' + p.n + '</span>' +
          kindHtml +
          overlays +
        '</div>' +
        '<div class="mcard-foot">' +
          '<div class="mcard-name" title="' + esc(p.login) + '">' + esc(p.login) + '</div>' +
          modelRow +
          '<div class="mcard-fx">' + fx.join('') + '</div>' +
        '</div>' +
      '</div>';
    });

    if (!inGame && S.phase !== 'over') {
      const ghostCount = Math.max(0, max - list.length);
      for (let i = 0; i < ghostCount; i++) {
        const seatNum = list.length + i + 1;
        cards.push(
          '<div class="mcard ghost">' +
            '<div class="mcard-art">' +
              '<span class="mcard-icon" aria-hidden="true">' + CARD_BACK + '</span>' +
              '<span class="mcard-seat">#' + seatNum + '</span>' +
            '</div>' +
            '<div class="mcard-foot">' +
              '<div class="mcard-name" style="color:var(--muted)">' + esc(t.seatFree) + '</div>' +
              '<div class="mcard-fx"><span class="tag tag-hid">' + esc(S.serverUp ? t.seatWaiting : t.seatTableReady) + '</span></div>' +
            '</div>' +
          '</div>'
        );
      }
    }
    playersHtml = cards.join('');
  } else {
    if (!list.length) {
      playersHtml = '<div style="color:var(--muted);padding:24px;text-align:center">' + esc(t.listEmpty) + '</div>';
    } else {
      playersHtml = list.map((p, idx) => {
        const human = p.isBot === false;
        const isSpeaking = S.speakingIdx === idx;
        const isDead = inGame || S.phase === 'over' ? !p.alive : false;
        const cls = 'prow' + (human ? ' me' : '') + (isDead ? ' dead' : '') + (isSpeaking ? ' speaking' : '');
        const canSeeRole = revealAll || isDead || (human && targetHumans === 1);
        const roleObj = p.roleId ? ROLE_BY_ID[p.roleId] : null;
        const rName = p.roleId ? roleLabel(p.roleId) : (p.role || '');
        const thumbIcon = (p.role && canSeeRole && roleObj) ? roleObj.icon : CARD_BACK;
        const kind = human
          ? ('<span class="tag tag-me">' + esc(p.primary ? t.tagHumanFirst : t.tagHuman) + '</span>')
          : ('<span class="tag tag-hid">' + esc(t.tagBot) + '</span>');
        let modelTag = '';
        if (!human) {
          const model = botLabel(p);
          modelTag = '<span class="tag tag-model' + model.theme + '" title="' + esc(model.title) + '">' + esc(model.text) + '</span>';
        }
        let roleBadge = '';
        if (p.role) {
          if (canSeeRole) {
            const rCls = MAFIA_IDS.has(p.roleId) ? 'tag-maf' : (p.roleId === 5 ? 'tag-neu' : 'tag-town');
            roleBadge = '<span class="tag ' + rCls + '">' + esc(rName) + '</span>';
          } else {
            roleBadge = '<span class="tag tag-hid">' + esc(t.tagHidden) + '</span>';
          }
        }
        const fx = [];
        if (p.connected === false) fx.push('<span class="tag tag-maf">' + esc(t.tagOffline) + '</span>');
        if (isSpeaking) fx.push('<span class="tag tag-fx">' + esc(t.tagSpeaking) + '</span>');
        if (S.vorRob && S.vorRob === p.login && !isDead) fx.push('<span class="tag tag-fx">' + esc(t.tagGag) + '</span>');
        if (S.lawyerAlibi && S.lawyerAlibi === p.login && !isDead) fx.push('<span class="tag tag-ready">' + esc(t.tagAlibi) + '</span>');
        if (shSet.has(p.login) && !isDead) fx.push('<span class="tag tag-maf">' + esc(t.tagShuriken) + '</span>');
        if (kpSet.has(p.login) && !isDead) fx.push('<span class="tag tag-town">' + esc(t.tagParty) + '</span>');
        if (S.phase === 'lobby' || S.phase === 'ready') {
          if (p.ready) fx.push('<span class="tag tag-ready">' + esc(t.tagReady) + '</span>');
        } else {
          fx.push(isDead ? '<span style="color:#f87171;font-weight:700">†</span>' : ('<span style="color:#4ade80;font-size:12px">' + esc(t.tagAlive) + '</span>'));
        }
        return '<div class="' + cls + '">' +
          '<div class="p-left"><span class="p-thumb" aria-hidden="true">' + thumbIcon + '</span><span class="seat">#' + p.n + '</span><span class="pname">' + esc(p.login) + '</span>' + kind + modelTag + roleBadge + '</div>' +
          '<div style="display:flex;gap:5px;align-items:center;flex-wrap:wrap">' + fx.join('') + '</div>' +
        '</div>';
      }).join('');
    }
  }

  if (playersHtml !== lastPlayersHtml) {
    lastPlayersHtml = playersHtml;
    playersBox.innerHTML = playersHtml;
  }

  // Live Chat feed (flicker-free, with optional interleaved Night Actions)
  $('phase-mini').textContent = S.phase ? phaseLabel(S.phase) : t.srvOff;
  const showNight = Boolean(S.settings?.showNightActions);
  if ($('tb-shownight')) $('tb-shownight').checked = showNight;
  const pubItems = (S.recentChat || []).map((m, idx) => ({ ...m, isNight: false, _ord: idx }));
  const nightItems = showNight ? (S.nightEvents || []).map((e, idx) => ({ ...e, isNight: true, _ord: idx })) : [];
  const feed = showNight
    ? pubItems.concat(nightItems).sort((a, b) =>
        (Number(a.day || 0) - Number(b.day || 0)) ||
        ((a.isNight ? 1 : 0) - (b.isNight ? 1 : 0)) ||
        ((a.ts || 0) - (b.ts || 0)) ||
        ((a.seq || a._ord || 0) - (b.seq || b._ord || 0))
      )
    : pubItems;
  const cbox = $('chat-feed');
  let chatHtml = '';
  if (!feed.length) {
    chatHtml = '<div class="cempty">' + esc(t.chronicleEmpty) + '</div>';
  } else {
    const { dayPrefix, nightPrefix } = t;
    chatHtml = feed.map(m => {
      if (m.isNight) {
        const fmtMap = t.nightActFmt || I18N.en.nightActFmt;
        const tgtStr = m.targetIdx >= 0 ? ('#' + (m.targetIdx + 1) + ' ' + m.target) : '';
        const kLabel = m.kind === 'mafia_chat' ? t.kindMafiaChat
          : m.kind === 'night_vote' ? t.kindNightVote
          : m.kind === 'night_res' ? t.kindNightRes : t.kindNightAct;
        let bodyTxt = '';
        if (m.action === 'mafia_chat') {
          bodyTxt = String(m.extra?.text || '');
        } else if (fmtMap[m.action]) {
          bodyTxt = fmtMap[m.action](tgtStr, m.extra || {}, roleLabel);
        } else {
          bodyTxt = m.action + (tgtStr ? (' → ' + tgtStr) : '');
        }
        if (m.kind === 'night_res' && m.actorIdx < 0) {
          return '<div class="cmsg night-res">' +
            '<div class="cmeta"><b>🌙 ' + esc(t.nightWord) + ' ' + m.day + '</b> · <span>' + esc(kLabel) + '</span></div>' +
            '<div>' + esc(bodyTxt) + '</div>' +
          '</div>';
        }
        const nCls = m.kind === 'mafia_chat' ? 'mafia-chat' : (m.kind === 'night_vote' ? 'night-vote' : 'night-act');
        const actorRoleObj = m.actorRole ? ROLE_BY_ID[m.actorRole] : null;
        const actorIcon = actorRoleObj ? actorRoleObj.icon : CARD_BACK;
        const rPillCls = MAFIA_IDS.has(m.actorRole) ? ' maf' : (m.actorRole === 5 ? ' neu' : '');
        const rPill = m.actorRole ? (' <span class="cmsg-role-pill' + rPillCls + '">' + esc(roleLabel(m.actorRole)) + '</span>') : '';
        const who = m.actorIdx >= 0 ? ('<b>#' + (m.actorIdx + 1) + ' ' + esc(m.actor) + '</b>' + rPill) : ('<b>🌙 ' + esc(t.tableSpeaker) + '</b>');
        return '<div class="cmsg ' + nCls + '">' +
          '<span class="cmsg-ava" aria-hidden="true">' + actorIcon + '</span>' +
          '<div class="cmsg-body">' +
            '<div class="cmeta">' + who + ' · <span>🌙 ' + nightPrefix + m.day + ' · ' + esc(kLabel) + '</span></div>' +
            '<div>' + esc(bodyTxt) + '</div>' +
          '</div>' +
        '</div>';
      }
      const kCls = m.kind === 'note' ? 'note' : (m.kind === 'balagan' ? 'balagan' : (m.kind === 'lastword' ? 'lastword' : ''));
      const kLabel = m.kind === 'balagan' ? t.kindBalagan : m.kind === 'lastword' ? t.kindLastWord : m.kind === 'note' ? t.kindNote : t.kindSpeech;
      const who = m.speakerIdx >= 0 ? ('<b>#' + (m.speakerIdx + 1) + ' ' + esc(m.speaker) + '</b>') : ('<b>' + esc(t.tableSpeaker) + '</b>');
      if (m.kind === 'note') {
        return '<div class="cmsg note">' +
          '<div class="cmeta">' + who + ' · <span>' + dayPrefix + m.day + ' · ' + esc(kLabel) + '</span></div>' +
          '<div>' + esc(m.text) + '</div>' +
        '</div>';
      }
      const spPl = (m.speakerIdx >= 0 && list[m.speakerIdx]) ? list[m.speakerIdx] : null;
      const spDead = spPl && (inGame || S.phase === 'over') ? !spPl.alive : false;
      const spHuman = spPl && spPl.isBot === false;
      const spCanSee = spPl && (revealAll || spDead || (spHuman && targetHumans === 1));
      const speakerIcon = (spCanSee && spPl.roleId && ROLE_BY_ID[spPl.roleId]) ? ROLE_BY_ID[spPl.roleId].icon : CARD_BACK;
      return '<div class="cmsg ' + kCls + '">' +
        '<span class="cmsg-ava" aria-hidden="true">' + speakerIcon + '</span>' +
        '<div class="cmsg-body">' +
          '<div class="cmeta">' + who + ' · <span>' + dayPrefix + m.day + ' · ' + esc(kLabel) + '</span></div>' +
          '<div>' + esc(m.text) + '</div>' +
        '</div>' +
      '</div>';
    }).join('');
  }
  if (chatHtml !== lastChatHtml) {
    const nearBottom = cbox.scrollHeight - cbox.scrollTop - cbox.clientHeight < 60;
    lastChatHtml = chatHtml;
    cbox.innerHTML = chatHtml;
    if (nearBottom) cbox.scrollTop = cbox.scrollHeight;
  }

  // LAN Box (flicker-free)
  const ips = S.lanIps || [];
  const copyBtn = ips.length ? ('<button class="btn btn-sm btn-gold" onclick="copyLanIp()">' + esc(t.btnCopyIp) + '</button>') : '';
  const lanHtml =
    '<div class="lan-grid">' +
      '<div class="lan-plaque">' + esc(t.lanIpLbl) + ' <b>' + (ips.length ? esc(ips.join(', ')) : esc(t.lanNotFound)) + '</b></div>' +
      '<div class="lan-plaque">' + esc(t.lanGamePort) + ' <b>' + S.gamePort + '</b></div>' +
      '<div class="lan-plaque">' + esc(t.lanPanelPort) + ' <b>127.0.0.1:' + S.panelPort + '</b></div>' +
      copyBtn +
    '</div>';
  if (lanHtml !== lastLanHtml) {
    lastLanHtml = lanHtml;
    $('lan-box').innerHTML = lanHtml;
  }
}

function setLogSrc(src) {
  logSrc = src;
  ['game','server','bots'].forEach(k => {
    $('ls-' + k).className = 'btn btn-sm' + (k === src ? ' btn-gold' : '');
  });
  renderLogs();
}

function renderLogs() {
  if (!S) return;
  const srcMap = { game: S.log || [], server: S.serverOut || [], bots: S.botsOut || [] };
  const q = ($('log-filter').value || '').trim().toLowerCase();
  let lines = srcMap[logSrc] || [];
  if (q) lines = lines.filter(l => l.toLowerCase().includes(q));
  const pre = $('log-pre');
  const atBot = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 60;
  pre.textContent = lines.length ? lines.join('\\n') : T().logsEmpty;
  if (atBot) pre.scrollTop = pre.scrollHeight;
}

function copyLogs() {
  navigator.clipboard.writeText($('log-pre').textContent || '').then(() => toast(T().toastLogsCopied)).catch(() => toast(T().toastCopyErr, 'err'));
}

function toggleSpoilers() {
  showRoles = !(showRoles ?? (S?.realPlayers === 0));
  lastPlayersHtml = '';
  lastChatHtml = '';
  renderMain();
}

async function post(u, body) {
  const r = await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
  return await r.json();
}

async function refresh() {
  try {
    const lim = $('log-limit') ? Number($('log-limit').value || 150) : 150;
    const previousHumanSeats = S?.realPlayers;
    S = await (await fetch('/api/status?log=' + lim)).json();
    if (S.realPlayers !== previousHumanSeats) showRoles = null;
    if (!formReady && S.settings) hydrateDraftFromSettings(S.settings);
    renderDirtyState();
    renderMain();
    if (currentTab === 'logs') renderLogs();
  } catch (_) {}
}

async function runCmd(url, body) {
  if (busy) return;
  busy = true; renderMain();
  try {
    const j = await post(url, body);
    if (j && j.msg) toast(j.msg, j.ok === false ? 'err' : 'ok');
  } catch (e) {
    toast(T().toastReqErr + e.message, 'err');
  }
  busy = false;
  await refresh();
}

function confirmNewGame() {
  const inGame = S && S.phase && !['lobby','ready','staging','starting','over'].includes(S.phase);
  if (inGame && !confirm(T().confirmAbort(S.day))) return;
  runCmd('/api/newgame');
}

async function toggleAutoBots(val) {
  try {
    const j = await post('/api/settings', { autoBots: val });
    toast(j.ok ? (val ? T().toastAutoBotsOn : T().toastAutoBotsOff) : j.msg, j.ok ? 'ok' : 'err');
    if (j && j.settings && !formDirty) hydrateDraftFromSettings(j.settings);
  } catch (e) { toast(e.message, 'err'); }
  refresh();
}

async function toggleNightActions(val) {
  const on = Boolean(val);
  draft.showNightActions = on;
  if ($('f-shownight')) $('f-shownight').checked = on;
  if (S && S.settings) S.settings.showNightActions = on;
  lastChatHtml = '';
  renderMain();
  try {
    const j = await post('/api/settings', { showNightActions: on });
    toast(on ? T().toastShowNightOn : T().toastShowNightOff, j.ok === false ? 'err' : 'ok');
    if (j && j.settings && !formDirty) hydrateDraftFromSettings(j.settings);
  } catch (e) { toast(e.message, 'err'); }
  refresh();
}

async function saveSettings(repopulateBots) {
  const t = T();
  let total = 0, maf = 0, town = 0, neu = 0;
  for (const r of ROLES) {
    const n = Number(draft.counts[r.id] || 0);
    total += n;
    if (r.fac === 'maf') maf += n; else if (r.fac === 'town') town += n; else neu += n;
  }
  if (total !== draft.maxPlayers) {
    toast(t.toastMismatch(total, draft.maxPlayers), 'err');
    return;
  }
  if (maf === 0 || (neu === 0 && maf >= town)) {
    toast(t.toastBadBalance, 'err');
    return;
  }
  const payload = {
    maxPlayers: draft.maxPlayers,
    realPlayers: draft.realPlayers,
    rolePool: countsToPool(draft.counts),
    appRole: draft.appRole,
    safeApp: draft.safeApp,
    speechGapMs: draft.speechGapMs,
    balaganMs: draft.balaganMs,
    mafiaDiscussMs: draft.mafiaDiscussMs,
    language: draft.language,
    promptCache: draft.promptCache,
    showNightActions: draft.showNightActions,
    manualBotStart: draft.manualBotStart,
    botModels: draft.botModels.slice(0, 20),
    repopulateBots: Boolean(repopulateBots),
  };
  try {
    const j = await post('/api/settings', payload);
    if (j && j.settings) hydrateDraftFromSettings(j.settings);
    toast(j.msg || t.toastSaved, j.ok === false ? 'err' : 'ok');
  } catch (e) {
    toast(t.toastReqErr + e.message, 'err');
  }
  refresh();
}

async function pingDeepSeek() {
  const btn = $('btn-ping-ds');
  btn.disabled = true; btn.textContent = T().btnTesting;
  try {
    const j = await post('/api/deepseek/test', { model: 'deepseek:deepseek-flash' });
    toast(j.msg, j.ok ? 'ok' : 'err');
  } catch (e) {
    toast(T().toastReqErr + e.message, 'err');
  }
  btn.disabled = false; btn.textContent = T().btnTestDeepSeek;
}

async function pingOpenRouter() {
  const btn = $('btn-ping-or');
  btn.disabled = true; btn.textContent = T().btnTesting;
  try {
    const firstOr = (draft.botModels || []).find(m => !String(m).startsWith('deepseek:')) || 'openai/gpt-6.2-sol';
    const j = await post('/api/openrouter/test', { model: firstOr });
    toast(j.msg, j.ok ? 'ok' : 'err');
  } catch (e) {
    toast(T().toastReqErr + e.message, 'err');
  }
  btn.disabled = false; btn.textContent = T().btnTestOpenRouter;
}

async function loadBenchmark() {
  try {
    const cert = $('bench-only-cert') && $('bench-only-cert').checked ? '1' : '0';
    $('btn-bench-csv').href = '/api/benchmark/leaderboard?format=csv&certified=' + cert;
    const [runsRes, leadRes] = await Promise.all([
      fetch('/api/benchmark/runs').then(r => r.json()),
      fetch('/api/benchmark/leaderboard?certified=' + cert).then(r => r.json()),
    ]);
    benchData.requirements = runsRes.requirements || [];
    benchData.runs = runsRes.runs || [];
    benchData.leaderboard = leadRes || { matchesCounted: 0, certifiedMatches: 0, models: [] };
    renderBenchmarkTab();
  } catch (_) {}
}

function renderBenchmarkTab() {
  const t = T();
  const sCfg = S?.settings || draft;
  const liveInt = S?.benchmark?.integrity || {
    pureAiArena: Number(sCfg.realPlayers || 0) === 0,
    noSafeAppBias: !sCfg.safeApp,
    noForcedRoles: Number(sCfg.appRole || 0) === 0,
    traceComplete: true,
    noPromptLeakDetected: true,
    exactManifest: true,
  };
  const reqBox = $('bench-reqs');
  if (reqBox) {
    reqBox.innerHTML = (benchData.requirements || []).map(r => {
      const ok = liveInt[r.key] !== false;
      const title = uiLang === 'kk' ? r.titleKk : (uiLang === 'ru' ? r.titleRu : r.titleEn);
      const desc = uiLang === 'kk' ? r.descKk : (uiLang === 'ru' ? r.descRu : r.descEn);
      return '<div class="breq ' + (ok ? 'pass' : 'warn') + '">' +
        '<div class="breq-top"><span>' + esc(title) + '</span><span class="cb-badge ' + (ok ? 'ok' : 'warn') + '">' + esc(ok ? t.benchStatusPass : t.benchStatusWarn) + '</span></div>' +
        '<div class="breq-desc">' + esc(desc) + '</div>' +
      '</div>';
    }).join('');
  }

  const lb = benchData.leaderboard || { matchesCounted: 0, certifiedMatches: 0, models: [] };
  if ($('bench-lead-meta')) $('bench-lead-meta').textContent = t.benchLeadMeta(lb.matchesCounted || 0, lb.certifiedMatches || 0);
  const lbBox = $('bench-lead-box');
  if (lbBox) {
    if (!lb.models || !lb.models.length) {
      lbBox.innerHTML = '<div style="padding:20px;text-align:center;color:var(--muted)">' + esc(t.benchNoRuns) + '</div>';
    } else {
      lbBox.innerHTML = '<table class="btable"><thead><tr>' +
        '<th>' + esc(t.benchColModel) + '</th>' +
        '<th class="num">' + esc(t.benchColGames) + '</th>' +
        '<th class="num">' + esc(t.benchColWin) + '</th>' +
        '<th class="num">' + esc(t.benchColTown) + '</th>' +
        '<th class="num">' + esc(t.benchColMaf) + '</th>' +
        '<th class="num">' + esc(t.benchColManiac) + '</th>' +
        '<th class="num">' + esc(t.benchColSurv) + '</th>' +
        '<th class="num">' + esc(t.benchColCalls) + '</th>' +
        '<th class="num">' + esc(t.benchColFb) + '</th>' +
        '<th class="num">' + esc(t.benchColErr) + '</th>' +
        '<th class="num">' + esc(t.benchColLat) + '</th>' +
        '<th class="num">' + esc(t.benchColCache) + '</th>' +
        '<th class="num">' + esc(t.benchColCost) + '</th>' +
      '</tr></thead><tbody>' +
      lb.models.map(m => {
        const isDs = m.provider === 'deepseek';
        const townCell = m.townGames > 0 ? (m.townWinRate + '%') : '—';
        const mafCell = m.mafiaGames > 0 ? (m.mafiaWinRate + '%') : '—';
        const manCell = m.neutralGames > 0 ? (m.neutralWinRate + '%') : '—';
        return '<tr>' +
          '<td><b>' + esc(m.modelName) + '</b> <span class="bm-prov' + (isDs ? ' ds' : '') + '">' + (isDs ? 'DS' : 'OR') + '</span></td>' +
          '<td class="num">' + m.seatGames + '</td>' +
          '<td class="num" style="color:var(--gold-bright);font-weight:800">' + m.winRate + '%</td>' +
          '<td class="num" title="' + (m.townWins ?? 0) + '/' + (m.townGames || 0) + '">' + townCell + '</td>' +
          '<td class="num" title="' + (m.mafiaWins ?? 0) + '/' + (m.mafiaGames || 0) + '">' + mafCell + '</td>' +
          '<td class="num" style="color:' + (m.neutralGames > 0 ? '#d8b4fe' : 'var(--muted)') + '" title="' + (m.neutralWins ?? 0) + '/' + (m.neutralGames || 0) + '">' + manCell + '</td>' +
          '<td class="num">' + m.survivalRate + '%</td>' +
          '<td class="num">' + m.calls + '</td>' +
          '<td class="num" style="color:' + (m.fallbackRate > 10 ? '#fca5a5' : '#86efac') + '">' + m.fallbackRate + '%</td>' +
          '<td class="num">' + m.errorRate + '%</td>' +
          '<td class="num">' + m.avgLatencyMs + ' / ' + m.p95LatencyMs + ' ' + esc(t.traceMs) + '</td>' +
          '<td class="num">' + m.cacheHitRate + '%</td>' +
          '<td class="num">$' + Number(m.totalCostUsd || 0).toFixed(4) + '</td>' +
        '</tr>';
      }).join('') +
      '</tbody></table>';
    }
  }

  const runsBox = $('bench-runs-list');
  if (runsBox) {
    if (!benchData.runs.length) {
      runsBox.innerHTML = '<div style="padding:16px;text-align:center;color:var(--muted)">' + esc(t.benchNoRuns) + '</div>';
    } else {
      runsBox.innerHTML = benchData.runs.map(r => {
        const dt = r.startedAt ? r.startedAt.replace('T', ' ').slice(0, 19) : '';
        const winBadge = r.winner === 'mafia'
          ? esc(t.heroOverWinMaf)
          : r.winner === 'maniac'
            ? esc(t.heroOverWinMan)
            : (r.winner === 'mirn' || r.winner === 'town')
              ? esc(t.heroOverWinTown)
              : '⏳ ' + esc(r.status);
        const tot = r.totals || {};
        return '<div class="run-row">' +
          '<div class="run-meta">' +
            '<span class="bgrade ' + esc(r.grade) + '">' + esc(r.grade) + '</span>' +
            '<code>' + esc(r.matchId) + '</code>' +
            '<span>' + esc(dt) + '</span>' +
            '<span><b>' + winBadge + '</b> · ' + esc(t.dayWord) + ' ' + (r.daysPlayed || 0) + ' · ' + esc(t.tracePlayers) + ' ' + (r.maxPlayers || 0) + ' (' + esc(t.humansPill) + ' ' + (r.realPlayers || 0) + ')</span>' +
            (r.traceCount ? '<span>' + esc(t.benchColCalls) + ' ' + (r.traceCount || 0) + ' · ' + esc(t.traceFallback) + ' ' + (tot.fallbackRate || 0) + '% · ' + esc(t.traceCache) + ' ' + (tot.cacheHitRate || 0) + '% · $' + Number(tot.estCostUsd || 0).toFixed(4) + '</span>' : '') +
          '</div>' +
          '<div style="display:flex;gap:6px;flex-wrap:wrap">' +
            (r.traceCount ? '<button class="btn btn-sm btn-gold" onclick="inspectBenchTrace(\\'' + esc(r.matchId) + '\\')">' + esc(t.benchInspect) + '</button>' : '') +
            '<a class="btn btn-sm" href="/api/benchmark/run/' + encodeURIComponent(r.matchId) + '?download=1" style="text-decoration:none">' + esc(t.benchDlReport) + '</a>' +
            (r.traceCount ? '<a class="btn btn-sm" href="/api/benchmark/run/' + encodeURIComponent(r.matchId) + '/trace?download=1" style="text-decoration:none">' + esc(t.benchDlTrace) + '</a>' : '') +
          '</div>' +
        '</div>';
      }).join('');
    }
  }
}

async function inspectBenchTrace(matchId) {
  activeTraceMatchId = matchId;
  $('bench-trace-panel').classList.add('open');
  try {
    activeTraceReport = await fetch('/api/benchmark/run/' + encodeURIComponent(matchId)).then(r => r.json());
    const sel = $('bench-trace-model');
    const seen = new Set();
    const opts = ['<option value="">' + esc(T().benchTraceAllModels) + '</option>'];
    for (const s of (activeTraceReport?.seats || [])) {
      if (s.modelId && !seen.has(s.modelId)) {
        seen.add(s.modelId);
        opts.push('<option value="' + esc(s.modelId) + '">' + esc(s.modelName || s.modelId) + '</option>');
      }
    }
    sel.innerHTML = opts.join('');
    await reloadActiveTrace();
    $('bench-trace-panel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (e) {
    toast(T().toastReqErr + e.message, 'err');
  }
}

async function reloadActiveTrace() {
  if (!activeTraceMatchId) return;
  const t = T();
  const model = $('bench-trace-model').value || '';
  const errOnly = $('bench-trace-err').checked ? '1' : '0';
  const url = '/api/benchmark/run/' + encodeURIComponent(activeTraceMatchId) + '/trace?limit=150&model=' + encodeURIComponent(model) + '&errors=' + errOnly;
  const data = await fetch(url).then(r => r.json());
  $('bench-trace-title').textContent = t.benchTraceTitle(activeTraceMatchId, data.total || 0);
  const prompts = activeTraceReport?.promptsByHash || {};
  const box = $('bench-trace-list');
  if (!data.entries || !data.entries.length) {
    box.innerHTML = '<div style="padding:14px;color:var(--muted);text-align:center">' + esc(t.benchTraceEmpty) + '</div>';
    return;
  }
  box.innerHTML = data.entries.map(e => {
    const u = e.usage || {};
    const sysTxt = prompts[e.systemPromptHash] || esc(t.traceSystem) + ' [' + (e.systemPromptHash || '—') + ']';
    const rName = e.roleId ? roleLabel(e.roleId) : '';
    return '<div class="trace-item' + (e.ok ? '' : ' err') + '">' +
      '<div class="trace-top">' +
        '<div><b>#' + e.seq + '</b> · <span class="tag tag-model' + (e.provider === 'deepseek' ? ' ds' : '') + '">' + esc(e.modelName || e.modelId) + '</span> · <b>#' + (e.seatIdx + 1) + ' ' + esc(e.login) + '</b> (' + esc(rName) + ') · <span>' + esc(phaseLabel(e.phase)) + ' · ' + esc(t.dayPrefix) + (e.day || 0) + '</span></div>' +
        '<div class="trace-kv">' + (e.latencyMs || 0) + ' ' + esc(t.traceMs) + ' · ' + esc(t.traceIn) + ' ' + (u.promptTokens || 0) + ' (' + esc(t.traceCache) + ' ' + (u.cachedTokens || 0) + ') · ' + esc(t.traceOut) + ' ' + (u.completionTokens || 0) + (u.reasoningTokens ? (' [' + esc(t.traceReasoning) + ' ' + u.reasoningTokens + ']') : '') + ' · $' + Number(u.estCostUsd || 0).toFixed(5) + '</div>' +
      '</div>' +
      (e.parsedThought ? ('<div class="trace-thought"><b>' + esc(t.benchTraceThought) + ':</b> ' + esc(e.parsedThought) + '</div>') : '') +
      (e.error ? ('<div style="color:#fca5a5;font-weight:700;margin:4px 0">' + esc(t.traceErr) + ' · ' + esc(e.error) + '</div>') : '') +
      '<div class="trace-raw">' + esc(e.rawResponse || '') + '</div>' +
      '<details class="prompt-box"><summary>' + esc(t.benchTracePrompts) + '</summary>' +
        '<pre>=== ' + esc(t.traceSystem) + ' [' + esc(e.systemPromptHash) + '] ===\\n' + esc(sysTxt) + '\\n\\n=== ' + esc(t.traceStable) + ' ===\\n' + esc(e.stableBoardPrompt || '') + '\\n\\n=== ' + esc(t.traceDynamic) + ' ===\\n' + esc(e.dynamicUserPrompt || '') + '</pre>' +
      '</details>' +
    '</div>';
  }).join('');
}

function closeTraceInspector() {
  activeTraceMatchId = '';
  $('bench-trace-panel').classList.remove('open');
}

applyStaticI18n();
refresh();
setInterval(refresh, 2000);
</script>
</body>
</html>`;

const panel = http.createServer((req, res) => {
  // Only accept requests from the local dashboard or local command-line tools.
  const allowedHosts = ['127.0.0.1:' + PANEL_PORT, 'localhost:' + PANEL_PORT];
  if (!allowedHosts.includes(req.headers.host) ||
      (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host)) {
    json(res, 403, { ok: false, msg: 'Local access only.' });
    return;
  }
  const u = new URL(req.url, 'http://127.0.0.1');
  const url = u.pathname;

  if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(HTML);
    return;
  }

  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch (_) {}

    if (url === '/api/status' && req.method === 'GET') {
      const st = await probeStatus();
      const logLimit = Math.max(10, Math.min(400, Number(u.searchParams.get('log') || 150)));
      json(res, 200, {
        serverUp: !!st,
        managed: !!serverProc,
        botsRunning: !!botsProc,
        autoBotsPaused,
        realPlayers: st?.realPlayers ?? settings.realPlayers,
        bots: st?.bots ?? 0,
        humans: st?.humans ?? 0,
        viewers: st?.viewers ?? 0,
        pendingConfig: hasPendingSettings(st),
        players: st ? st.players : 0,
        max: st ? st.max : settings.maxPlayers,
        phase: st ? st.phase : null,
        day: st ? st.day : null,
        winner: st ? st.winner : null,
        speakingIdx: st && typeof st.speakingIdx === 'number' ? st.speakingIdx : -1,
        vorRob: st ? (st.vorRob || '') : '',
        lawyerAlibi: st ? (st.lawyerAlibi || '') : '',
        shuriken: st ? (st.shuriken || []) : [],
        kommunistParty: st ? (st.kommunistParty || []) : [],
        recentChat: st ? (st.recentChat || []) : [],
        nightEvents: st ? (st.nightEvents || []) : [],
        list: st ? (st.list || []) : [],
        language: st?.language || settings.language,
        promptCache: typeof st?.promptCache === 'boolean' ? st.promptCache : settings.promptCache,
        manualBotStart: typeof st?.manualBotStart === 'boolean' ? st.manualBotStart : settings.manualBotStart,
        benchmark: st?.benchmark || null,
        llmUsage: st?.llmUsage || null,
        hasOpenRouterKey: providerAvailable('openrouter'),
        hasDeepSeekKey: providerAvailable('deepseek'),
        settings,
        lanIps: getGameAddresses(),
        gamePort: BOT_PORT,
        panelPort: PANEL_PORT,
        log: tailLog(logLimit),
        serverOut: recent.server.slice(-logLimit),
        botsOut: recent.bots.slice(-logLimit),
      });
      return;
    }

    if (req.method === 'GET' && url === '/api/benchmark/runs') {
      json(res, 200, {
        ok: true,
        specVersion: Benchmark.BENCHMARK_SPEC_VERSION,
        requirements: Benchmark.BENCHMARK_REQUIREMENTS,
        runs: Benchmark.listRuns(Number(u.searchParams.get('limit') || 60)),
      });
      return;
    }
    if (req.method === 'GET' && url === '/api/benchmark/leaderboard') {
      const certifiedOnly = u.searchParams.get('certified') === '1';
      const board = Benchmark.computeLeaderboard({ certifiedOnly });
      if (u.searchParams.get('format') === 'csv') {
        const csv = Benchmark.leaderboardToCsv(board);
        res.writeHead(200, {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': 'attachment; filename="mafia-benchmark-leaderboard.csv"',
          'cache-control': 'no-store',
        });
        res.end(csv);
        return;
      }
      json(res, 200, { ok: true, ...board });
      return;
    }
    if (req.method === 'GET' && url.startsWith('/api/benchmark/run/')) {
      const rest = url.slice('/api/benchmark/run/'.length).split('/').filter(Boolean);
      const runId = Benchmark.safeMatchId(rest[0]);
      if (!runId) { json(res, 400, { ok: false, msg: 'invalid matchId' }); return; }
      if (rest[1] === 'trace') {
        if (u.searchParams.get('download') === '1') {
          const tp = Benchmark.getRunTracePath(runId);
          if (!tp) { json(res, 404, { ok: false, msg: 'trace not found' }); return; }
          res.writeHead(200, {
            'content-type': 'application/x-ndjson; charset=utf-8',
            'content-disposition': 'attachment; filename="' + runId + '-llm_trace.jsonl"',
            'cache-control': 'no-store',
          });
          fs.createReadStream(tp).pipe(res);
          return;
        }
        const trace = Benchmark.getRunTrace(runId, {
          limit: Number(u.searchParams.get('limit') || 150),
          offset: Number(u.searchParams.get('offset') || 0),
          modelId: u.searchParams.get('model') || '',
          seat: u.searchParams.has('seat') && u.searchParams.get('seat') !== '' ? Number(u.searchParams.get('seat')) : -1,
          onlyErrors: u.searchParams.get('errors') === '1',
        });
        if (!trace) { json(res, 404, { ok: false, msg: 'trace not found' }); return; }
        json(res, 200, { ok: true, matchId: runId, ...trace });
        return;
      }
      const rep = Benchmark.getRunReport(runId);
      if (!rep) { json(res, 404, { ok: false, msg: 'report not found' }); return; }
      if (u.searchParams.get('download') === '1') {
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': 'attachment; filename="' + runId + '-match_report.json"',
          'cache-control': 'no-store',
        });
        res.end(JSON.stringify(rep, null, 2) + '\n');
        return;
      }
      json(res, 200, rep);
      return;
    }

    const commands = {
      '/api/start': () => startAll(),
      '/api/all': () => startAll(true),
      '/api/startmatch': () => startMatch(),
      '/api/newgame': () => newGame(Boolean(body.summonBots)),
      '/api/stopall': stopServer,
      '/api/stop': stopServer,
      '/api/restart': () => newGame(),
      '/api/bots': async () => (await probeStatus()) ? spawnBots(Number(body.count)) : startAll(true),
      '/api/bots/stop': stopBots,
      '/api/settings': () => changeSettings(body),
    };
    if (req.method === 'POST' && commands[url]) {
      try {
        json(res, 200, await runInOrder(commands[url]));
      } catch (e) {
        json(res, 500, { ok: false, msg: pm().cmdErr(e.message) });
      }
      return;
    }
    if (url === '/api/deepseek/test' && req.method === 'POST') {
      try {
        const r = await testProvider('deepseek', body.model || 'deepseek:deepseek-flash');
        json(res, 200, { ok: true, msg: pm().apiOk('DeepSeek API', r.model, r.ms, r.reply) });
      } catch (e) {
        json(res, 200, { ok: false, msg: pm().apiErr('DeepSeek API', e.message) });
      }
      return;
    }
    if (url === '/api/openrouter/test' && req.method === 'POST') {
      try {
        const r = await testProvider('openrouter', body.model || 'openai/gpt-6.2-sol');
        json(res, 200, { ok: true, msg: pm().apiOk('OpenRouter', r.model, r.ms, r.reply) });
      } catch (e) {
        json(res, 200, { ok: false, msg: pm().apiErr('OpenRouter', e.message) });
      }
      return;
    }
    if (url === '/api/panel/shutdown' && req.method === 'POST') {
      json(res, 200, { ok: true, msg: pm().panelStopping });
      closePanel();
      return;
    }

    json(res, 404, { ok: false, msg: 'not found' });
  });
});

let closing = false;
function closePanel() {
  if (closing) return;
  closing = true;
  clearInterval(autoFillTimer);
  panel.close();
  runInOrder(stopServer).finally(() => process.exit(0));
}

process.once('SIGTERM', closePanel);
process.once('SIGINT', closePanel);
process.on('exit', () => {
  killProc(botsProc);
  killProc(serverProc);
});

panel.on('error', (err) => {
  console.error(err.code === 'EADDRINUSE' ? 'Panel port ' + PANEL_PORT + ' is already in use.' : err);
  process.exit(1);
});

panel.listen(PANEL_PORT, '127.0.0.1', () => {
  console.log('Mafia Server panel at http://127.0.0.1:' + PANEL_PORT);
});
