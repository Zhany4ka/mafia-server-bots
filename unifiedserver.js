'use strict';
// Authoritative Socket.IO server for one room with players, bots, and spectators.

const http = require('http');
const fs = require('fs');
const path = require('path');
const { Server } = require('socket.io');
const { encodePayload, decodePayload } = require('./codec');
const { makeInitialProfile } = require('./profile');
const { normalizeBotModels, getModelForBot, normalizeLang } = require('./tools/models');
const Benchmark = require('./tools/benchmark');
const { messagesFor } = require('./tools/server-i18n');
const AI = require('./ai');

const PORT = Number(process.env.BOT_PORT || 3000);
let MAX = Math.min(20, Math.max(5, Math.floor(Number(process.env.MAX_PLAYERS) || 10)));
let REAL = Math.min(MAX, Math.max(0, Math.floor(Number(process.env.REAL_PLAYERS ?? 0) || 0)));
let GAME_LANG = normalizeLang(process.env.GAME_LANG || 'en');
let BOT_MODELS = normalizeBotModels(process.env.BOT_MODELS);
let PROMPT_CACHE = process.env.PROMPT_CACHE !== '0';
let MANUAL_BOT_START = process.env.MANUAL_BOT_START === '1';
const modelSpecFor = (pl) => getModelForBot(pl && pl.login, BOT_MODELS, (pl && pl.index) || 0);
let messages = messagesFor(GAME_LANG);
const ROLE_NAME = messagesFor('en').roles;
const NIGHT_STAGE = { 3: 16, 4: 12, 5: 10, 6: 14, 7: 18, 9: 91, 10: 61, 11: 92, 12: 95, 13: 96, 14: 97, 15: 98 };
const MAFIA_SIDE = new Set([1, 6]);
const FB = new Set([1, 6, 11, 12, 13, 15]);   // Roles with access to Mafia chat and team information.
const MAFIA_WIN = new Set([1, 6, 9, 11, 12, 13, 15]); // Two-Face also shares a Mafia victory.
const ACTIVE_GOOD = new Set([3, 4, 7, 8, 10, 14, 16]); // Active town roles the Hunter can identify.
const NO_REPEAT = new Set([3, 7, 10, 11, 13]); // These roles must change targets each night.
let SPEECH_GAP = Number(process.env.SPEECH_GAP_MS || 3000);
// Card identifiers carried in game messages.
const ROLE_SKIN = { 1: 'mafia.jpg', 2: 'mirn.jpg', 3: 'med.jpg', 4: 'sherif.jpg', 5: 'maniak.jpg', 6: 'don.jpg', 7: 'putana.jpg', 8: 'bessmert.jpg', 9: 'twoface.jpg', 10: 'VorI.png', 11: 'VampI.jpg', 12: 'NingaI.jpg', 13: 'LawyerI.jpg', 14: 'KommunistI.jpg', 15: 'HunterI.jpg', 16: 'Pathfinder1.jpg' };
const skinOf = (p) => ROLE_SKIN[p.role] || 'mirn.jpg';
const ROLE_POOL = [1, 1, 2, 2, 2, 2, 3, 4, 6, 7];

const LOG_DIR = path.join(__dirname, 'logs');
fs.mkdirSync(LOG_DIR, { recursive: true });
const LOG = path.join(LOG_DIR, process.env.BOT_LOG || 'botgame.log');
function log(...a) { const s = a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '); const l = new Date().toISOString() + ' ' + s; console.log(l); fs.appendFileSync(LOG, l + '\n'); }

const G = {
  phase: 'lobby', // lobby | speech | vote | night | over
  players: [],    // {login, socket, role, alive, index}
  day: 0,
  votes: new Map(), // voter index -> target index
  night: {},
  turnPos: 0,
  turnList: [],
  speechTimer: null,
  phaseTimer: null,
  transcript: [],
  nightEvents: [],
  nightSeq: 0,
  bench: null,
  aiTable: AI.createTableMemory(),
  viewers: new Set(),
  joinOrder: 0,
};

if (typeof AI.setOnTraceCallback === 'function') {
  AI.setOnTraceCallback((ev) => {
    if (G.bench) G.bench.recordTrace({ ...ev, source: 'server' });
  });
}
if (typeof AI.setOnDecisionCallback === 'function') {
  AI.setOnDecisionCallback((ev) => {
    if (G.bench) G.bench.recordDecisionAudit(ev);
  });
}

function buildBenchConfig() {
  return {
    maxPlayers: MAX,
    realPlayers: REAL,
    rolePool: process.env.ROLE_POOL || ROLE_POOL.join(','),
    language: GAME_LANG,
    promptCache: PROMPT_CACHE,
    appRole: Number(process.env.APP_ROLE || 0),
    safeApp: Boolean(process.env.SAFE_APP),
    manualBotStart: MANUAL_BOT_START,
    speechGapMs: SPEECH_GAP,
    balaganMs: Number(process.env.BALAGAN_MS || 30000),
    mafiaDiscussMs: Number(process.env.MAFIA_DISCUSS_MS || 35000),
  };
}

function buildBenchSeats() {
  return G.players.map((p) => {
    const ms = p.isBot ? modelSpecFor(p) : null;
    return {
      seat: (p.index || 0) + 1,
      login: p.login,
      isBot: Boolean(p.isBot),
      roleId: p.role || 0,
      roleName: ROLE_NAME[p.role] || '',
      faction: Benchmark.factionOf(p.role || 0),
      modelId: ms ? ms.id : null,
      apiModel: ms ? ms.apiModel : null,
      modelName: ms ? ms.name : null,
      provider: ms ? ms.provider : null,
      cacheMode: ms ? ms.cacheMode : null,
      reasoningMode: ms ? (ms.reasoningMode || 'disabled') : null,
      pricing: ms ? { inPerM: ms.inPerM, outPerM: ms.outPerM, cacheReadPerM: ms.cacheReadPerM } : null,
      alive: Boolean(p.alive),
    };
  });
}

function startBenchmarkSession() {
  if (process.env.BENCHMARK_DISABLE === '1') { G.bench = null; return; }
  G.bench = Benchmark.createBenchmarkSession({
    matchId: process.env.BENCHMARK_MATCH_ID || undefined,
    config: buildBenchConfig(),
    seats: buildBenchSeats(),
  });
  if (G.aiTable) G.aiTable.matchId = G.bench.matchId;
  log('=== BENCHMARK session started:', G.bench.matchId);
}

function applyAdminConfigFields(cfg, u) {
  const rp = cfg.rolePool !== undefined ? String(cfg.rolePool) : (u ? u.searchParams.get('rolePool') : null);
  if (typeof rp === 'string' && rp.trim()) process.env.ROLE_POOL = rp.replace(/\s+/g, '');
  const ar = cfg.appRole !== undefined ? Number(cfg.appRole) : (u && u.searchParams.has('appRole') ? Number(u.searchParams.get('appRole')) : NaN);
  if (Number.isFinite(ar) && ar >= 0 && ar <= 16) {
    if (ar === 0) delete process.env.APP_ROLE; else process.env.APP_ROLE = String(Math.floor(ar));
  }
  if (cfg.safeApp !== undefined) {
    if (cfg.safeApp) process.env.SAFE_APP = '1'; else delete process.env.SAFE_APP;
  }
  const sg = cfg.speechGapMs !== undefined ? Number(cfg.speechGapMs) : NaN;
  if (Number.isFinite(sg) && sg >= 400 && sg <= 15000) { SPEECH_GAP = Math.floor(sg); process.env.SPEECH_GAP_MS = String(SPEECH_GAP); }
  const bm = cfg.balaganMs !== undefined ? Number(cfg.balaganMs) : NaN;
  if (Number.isFinite(bm) && bm >= 5000 && bm <= 120000) process.env.BALAGAN_MS = String(Math.floor(bm));
  const md = cfg.mafiaDiscussMs !== undefined ? Number(cfg.mafiaDiscussMs) : NaN;
  if (Number.isFinite(md) && md >= 5000 && md <= 90000) process.env.MAFIA_DISCUSS_MS = String(Math.floor(md));
  if (cfg.language !== undefined || cfg.lang !== undefined) {
    GAME_LANG = normalizeLang(cfg.language ?? cfg.lang);
    messages = messagesFor(GAME_LANG);
    process.env.GAME_LANG = GAME_LANG;
  }
  if (cfg.botModels !== undefined) {
    BOT_MODELS = normalizeBotModels(cfg.botModels);
    process.env.BOT_MODELS = JSON.stringify(BOT_MODELS);
  }
  if (cfg.promptCache !== undefined) {
    PROMPT_CACHE = Boolean(cfg.promptCache);
    process.env.PROMPT_CACHE = PROMPT_CACHE ? '1' : '0';
  }
  if (cfg.manualBotStart !== undefined) {
    MANUAL_BOT_START = Boolean(cfg.manualBotStart);
    process.env.MANUAL_BOT_START = MANUAL_BOT_START ? '1' : '0';
  }
}

function softResetMatch(cfg = {}) {
  // Finalize any running match report.
  if (G.bench) {
    G.bench.finalize({
      status: G.phase === 'over' ? 'completed' : 'aborted',
      winner: G.lastWinner || null,
      daysPlayed: G.day || 0,
      players: G.players,
      aiTable: G.aiTable,
      nightEvents: G.nightEvents,
    });
    G.bench = null;
  }
  // Cancel pending game timers.
  clearTimeout(G.phaseTimer);
  clearTimeout(G.speechTimer);
  if (G.night) {
    clearTimeout(G.night.thiefTimer);
    clearTimeout(G.night.voteOpenTimer);
    clearTimeout(G.night.pumpTimer);
  }
  if (G.cart) clearTimeout(G.cart.deadline);

  // Keep human sessions open and disconnect bots.
  const prevPlayers = G.players.slice();
  const prevViewers = [...G.viewers];
  G.players = [];
  G.viewers.clear();
  for (const pl of prevPlayers) {
    if (!pl.socket) continue;
    if (pl.isBot) {
      try { pl.socket.disconnect(true); } catch (_) {}
    } else {
      try { pl.socket.emit('LeaveRoomDone'); } catch (_) {}
    }
  }
  for (const s of prevViewers) {
    try { s.emit('LeaveRoomDone'); } catch (_) {}
  }

  // Clear the room while the server stays online.
  G.phase = 'lobby';
  G.day = 0;
  G.lastWinner = null;
  G.votes = new Map();
  G.night = {};
  G.turnPos = 0;
  G.turnList = [];
  G.transcript = [];
  G.mafiaChatLog = [];
  G.verdict = null;
  G.cart = null;
  G.voteCandidates = null;
  G.voteCandidate = -1;
  G.nightDead = [];
  G.leader = '';
  G.enteringDay = false;
  G.firstSpeech = null;
  G.aiTable = AI.createTableMemory();
  resetGameState();
  if (typeof AI.resetUsageStats === 'function') AI.resetUsageStats();

  // Apply new settings before accepting players.
  if (cfg && typeof cfg === 'object') {
    const nMax = cfg.max !== undefined ? Number(cfg.max) : NaN;
    if (Number.isInteger(nMax) && nMax >= 5 && nMax <= 20) MAX = nMax;
    const nReal = cfg.realPlayers !== undefined ? Number(cfg.realPlayers) : Math.min(REAL, MAX);
    if (Number.isInteger(nReal) && nReal >= 0 && nReal <= MAX) REAL = nReal;
    applyAdminConfigFields(cfg, null);
  }
  log('=== ADMIN newmatch (soft reset in-place):', JSON.stringify({ MAX, REAL, language: GAME_LANG, promptCache: PROMPT_CACHE, manualBotStart: MANUAL_BOT_START }));
}

// Keep private night activity in the local administrative view.
function recordNightEvent({ kind = 'night_act', action, actorIdx = -1, targetIdx = -1, extra = null }) {
  const actorPl = actorIdx >= 0 ? G.players[actorIdx] : null;
  const targetPl = targetIdx >= 0 ? G.players[targetIdx] : null;
  if (!Array.isArray(G.nightEvents)) G.nightEvents = [];
  G.nightSeq = (G.nightSeq || 0) + 1;
  G.nightEvents.push({
    seq: G.nightSeq,
    ts: Date.now(),
    day: G.day,
    kind,
    action,
    actorIdx,
    actor: actorPl ? actorPl.login : '',
    actorRole: actorPl ? (actorPl.role || 0) : 0,
    targetIdx,
    target: targetPl ? targetPl.login : '',
    targetRole: targetPl ? (targetPl.role || 0) : 0,
    extra: extra || undefined,
  });
  if (G.nightEvents.length > 200) G.nightEvents.shift();
}

function botMem(idx) {
  const pl = G.players[idx];
  if (!pl) return AI.createBotMemory();
  if (!pl.aiMem) pl.aiMem = AI.createBotMemory();
  return pl.aiMem;
}
function legalRolesFor(pl) {
  if (!pl) return null;
  if (FB.has(pl.role)) {
    return G.players.map((x) => (FB.has(x.role) || (x.role === 9 && G.twoface === 2) ? x.role : 0));
  }
  if (pl.role === 9 && G.twoface === 2) {
    return G.players.map((x) => (FB.has(x.role) || x.role === 9 ? x.role : 0));
  }
  return null;
}

function restoreDeadTwofaceVisibility() {
  if (G.phase === 'over' || G.twoface !== 2) return;
  const tfPl = G.players.find((x) => x.role === 9);
  if (tfPl && !tfPl.alive && !tfPl.isBot && tfPl.socket) {
    try {
      tfPl.socket.emit('NightActResult', [tfPl.login], [9], ['twoface.jpg']);
      log('→ RESTORE dead Twoface visibility for', tfPl.login);
    } catch (_) {}
  }
}

function vampOutForTarget(tgt, infected) {
  const r = tgt.role;
  const teamVis = FB.has(r) || (r === 9 && G.twoface === 2);
  return { outRole: infected ? 2 : (teamVis ? r : 0), outSkin: teamVis ? skinOf(tgt) : 'mirn.jpg' };
}

function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
const aliveIdx = () => G.players.filter((p) => p.alive).map((p) => p.index);

function reply(socket, ev, payload, ...extra) {
  socket.emit(ev, encodePayload(payload), ...extra);
}
// Buffer live events while a returning player or spectator receives the snapshot.
function restoreScreen(socket, player) {
  const snapshot = returnSnapshot(player);
  if (player) reply(socket, 'ReturnToRoomDONE', snapshot);
  else reply(socket, 'ReturnToRoomDONE', snapshot, true);
  const pending = [];
  socket.data.restoring = pending;
  setTimeout(() => {
    if (socket.data.restoring !== pending) return;
    delete socket.data.restoring;
    if (!socket.connected || (!G.viewers.has(socket) && !socketPlayer(socket))) return;
    for (const args of pending) socket.emit(...args);
  }, 300);
}
function emitGame(socket, ...args) {
  if (!socket) return;
  if (socket.data.restoring) socket.data.restoring.push(args);
  else socket.emit(...args);
}
function emitRoom(ev, ...args) {
  for (const pl of G.players) emitGame(pl.socket, ev, ...args);
  for (const s of G.viewers) emitGame(s, ev, ...args);
}
function broadcast(ev, payload, ...extra) {
  emitRoom(ev, encodePayload(payload), ...extra);
}
function emitClients(ev, ...args) {
  for (const pl of G.players) if (!pl.isBot) emitGame(pl.socket, ev, ...args);
  for (const s of G.viewers) emitGame(s, ev, ...args);
}
function relay(socket, ev, payload) {
  const enc = encodePayload(payload);
  for (const pl of G.players) if (pl.socket !== socket) emitGame(pl.socket, ev, enc);
  for (const s of G.viewers) emitGame(s, ev, enc);
}
const inLobby = () => G.phase === 'lobby' || G.phase === 'ready';
const inGame = () => !inLobby() && G.phase !== 'over';
const hasClients = () => G.viewers.size > 0 || G.players.some((p) => !p.isBot && p.socket);
const countHumans = () => G.players.filter((p) => !p.isBot).length;
const localAddress = (ip) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip);

function roomRoles() {
  const roles = process.env.ROLE_POOL
    ? process.env.ROLE_POOL.split(',').map(Number).filter((r) => Number.isInteger(r) && ROLE_NAME[r])
    : ROLE_POOL.slice();
  while (roles.length < MAX) roles.push(2);
  roles.length = MAX;
  // Advertise the full set of active roles when players join.
  const forced = REAL && Number(process.env.APP_ROLE);
  if (Number.isInteger(forced) && ROLE_NAME[forced] && !roles.includes(forced)) {
    const civilian = roles.lastIndexOf(2);
    roles[civilian >= 0 ? civilian : MAX - 1] = forced;
  }
  return roles;
}

function rosterState() {
  const names = G.players.map((p) => p.login);
  const planned = roomRoles();
  return { id: 'botroom', name: G.roomName || 'BotRoom1', Mod: 1, numberPlayersInRoom: G.players.length, numberPlayer: MAX,
    numberMafia: planned.filter((r) => r === 1).length,
    KoefMMR: 1, settingActiveRoles: [...new Set(planned.filter((r) => r >= 3))].sort((a, b) => a - b),
    game_style: 0, isFast: false, isOnlineTalk: 0, Inc: true, pathfinderLevel: planned.includes(16) ? (Number(process.env.PATHFINDER_LEVEL) || 1) : 0, mmr: 150,
    NamePlayers: names, leader: G.leader || names[0] || '', numberReady: G.players.filter((p) => p.ready).length };
}

// Reconstruct the current phase and the messages from this day.
function returnSnapshot(forPlayer) {
  const base = fullState();
  const day = G.day;
  const list = (G.aiTable && G.aiTable.speeches) || [];
  const today = list.filter((s) => s.day === day);
  const mk = (s) => ({
    author: String(s.speakerIdx + 1), PlayerName: (G.players[s.speakerIdx] || {}).login || '',
    colorNick: '[#ffff80]', message: s.text, room: 'botroom', t: false, Bot: false,
  });
  const monolog = today.filter((s) => s.kind === 'speech').map(mk);
  const balagan = today.filter((s) => s.kind === 'balagan').map(mk);
  let etap = 3;
  if (G.phase === 'night' || G.phase === 'night_start_pending') etap = 6;
  else if (G.phase === 'vote' || G.phase === 'cart' || G.phase === 'verdict') etap = 4;
  const who = (G.phase === 'speech' && G.turnList && G.turnPos < G.turnList.length)
    ? ((G.players[G.turnList[G.turnPos]] || {}).login || '')
    : (G.phase === 'staging' ? ((G.players[0] || {}).login || '') : '');
  const golosVotes = (etap === 4 && G.votes.size)
    ? [...G.votes.entries()]
      .filter(([v, t]) => G.players[v] && G.players[t])
      .map(([v, t]) => ({ nick: G.players[v].login, PlayerName: G.players[t].login }))
    : [];
  const onTrial = G.phase === 'cart' || G.phase === 'verdict';
  const trial = onTrial ? (G.voteCandidate >= 0 ? [G.voteCandidate] : G.voteCandidates || []) : [];
  const trialNames = trial.map(i => G.players[i].login);
  const voteVotes = onTrial && G.cart ? [...G.cart.votes].map(([name, choice]) => ({
    KazPomilRevote: choice, room: 'botroom', name,
  })) : [];
  const isMafia = forPlayer && FB.has(forPlayer.role);
  const mafiaVotes = G.phase === 'night' && isMafia ? [...G.night.mafiaVotes].map(([v, t]) => ({
    nick: G.players[v].login, PlayerName: G.players[t].login,
  })) : [];
  const medHeal = (forPlayer && forPlayer.role === 3) ? (G.medHeal || '') : '';
  const putanaHeal = ((forPlayer && forPlayer.role === 7) || trialNames.includes(G.putanaHeal)) ? (G.putanaHeal || '') : '';
  const lawyerAlibi = ((forPlayer && forPlayer.role === 13) || trialNames.includes(G.lawyerAlibi)) ? (G.lawyerAlibi || '') : '';
  const vampInfected = (forPlayer && (FB.has(forPlayer.role) || forPlayer.login === G.vampInfected)) ? (G.vampInfected || '') : '';
  const pathfinderInfo = (forPlayer && forPlayer.role === 16) ? (G.pathfinderInfo || []) : [];
  return Object.assign(base, {
    medHeal, putanaHeal, lawyerAlibi, vampInfected, pathfinderInfo,
    etap, MonologMessages: monolog, BalaganMessages: balagan, WhoMonolog: who,
    GolosVotes: golosVotes, VoteVotes: voteVotes, MafiaVotes: mafiaVotes,
    NightActions: G.phase === 'night' && Number.isInteger(G.night.rob)
      ? [{ room: 'botroom', Etap: 61, PlayerName: G.players[G.night.rob].login }] : [],
    arDieGolos: trialNames, arDieRole: trial.map(i => G.players[i].role),
    arDieSkin: trial.map(i => skinOf(G.players[i])), resultVoteCart: onTrial ? G.cartResult : 0,
    arKommunistParty: forPlayer?.role === 14 ? base.arKommunistParty : base.arKommunistParty.filter(name => name === forPlayer?.login),
    arHunterGuessRoles: forPlayer?.role === 15 ? base.arHunterGuessRoles : [],
    KommunistThatCantLeave: forPlayer?.login === G.kommunistCantLeave || forPlayer?.role === 14 ? base.KommunistThatCantLeave : '',
    ningaShurikenNight: isMafia ? base.ningaShurikenNight : '',
  });
}

function fullState() {
  const n = G.players.length;
  const arr = (v) => Array.from({ length: n }, () => v);
  const names = G.players.map((p) => p.login);
  const roles = G.players.map((p) => p.role || 0);
  return {
    id: 'botroom', Mod: 1, numberPlayer: n, numberPlayersInRoom: n, numberReady: n, numberMafia: roles.filter((r) => r === 1).length,
    spectatorsCount: G.viewers.size,
    mmr: 150, KoefMMR: 1, game_style: 0, isFast: false, isOnlineTalk: 0, Inc: true, maniacWithBandage: true, twoface: G.twoface || 1,
    endGame: G.phase === 'over', reGolos: false, LowRate: false, isStartOnWar: false, isUnstoppableKill: false,
    numberDay: G.day, timerEmulate: 0, mafiaKill: 0, healNight: [], targetNight: [], NightActions: [],
    VoteVotes: [], MafiaVotes: [], GolosVotes: [],
    VotesOfPlayers: (Array.isArray(G.votesOfPlayers) && G.votesOfPlayers.length === n) ? G.votesOfPlayers : Array.from({ length: n }, () => []),
    arKommunistParty: (G.kommunistParty || []).slice(), arHunterGuessRoles: (G.hunterFound || []).slice(),
    arHaveChameleon: arr(false),
    ningaShuriken: G.players.filter((p) => p.alive && G.shuriken && G.shuriken[p.login] === 1).map((p) => p.login),
    ningaShurikenNight: G.shurikenNight || '', KommunistThatCantLeave: G.kommunistCantLeave || '', putanaHeal: G.putanaHeal || '', vorRob: G.vorRob || '',
    medHeal: G.medHeal || '', lawyerAlibi: G.lawyerAlibi || '', vampInfected: G.vampInfected || '', FirstMonologOfThisRoom: '', FirstMonolog: arr(''), RoleNeed: [5, 10, 6, 16, 13, 8],
    settingActiveRoles: (() => { const a = [...new Set(G.players.map((p) => p.role).filter((r) => r >= 3))].sort((x, y) => x - y); return a.length ? a : [3, 7]; })(),
    pathfinderLevel: G.players.some((p) => p.role === 16) ? (G.pathfinderLevel || 1) : 0, pathfinderInfo: G.pathfinderInfo || [],
    NamePlayers: names, RolePlayers: roles, idPlayers: G.players.map(p => p.socket ? 'online' : ''), AlivePlayers: G.players.map((p) => p.alive),
    ShowRolePlayers: G.players.map((p) => !p.alive), MoneyPlayers: arr(100), VipPlayers: arr(1), PaintPlayers: Array.from({ length: n }, (_, f) => Array.from({ length: n }, (__, t) => (G.paints && G.paints[f] && G.paints[f][t]) || 0)), LikePlayers: arr(0),
    DisLikePlayers: arr(0), HatPlayers: arr(0), MedalPlayers: arr(0), MMRPlayers: arr(150), PercentWin: arr(0),
    SkinShirt: arr('Cart.jpg'), SkinRole: G.players.map(skinOf), HatSharpenedPlayers: arr(''), VisionOfPaint: arr(true),
    FlagokNames: arr('FlagokNumber'), PotionPlayers: arr(false),
  };
}

const httpServer = http.createServer((req, res) => {
  // Only loopback connections may access private state and controls.
  if (/^\/(admin\/|status(?:\?|$))/.test(req.url) && !localAddress(req.socket.remoteAddress)) {
    res.writeHead(403); res.end('forbidden'); return;
  }
  if (req.url.startsWith('/admin/')) {
    if (req.method !== 'POST' || (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host)) {
      res.writeHead(403); res.end('forbidden'); return;
    }
    const u = new URL(req.url, 'http://127.0.0.1');
    const refuse = (msg) => {
      res.writeHead(409, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, msg }));
    };
    if (u.pathname === '/admin/kickbots') {
      if (!inLobby() && G.phase !== 'staging') return refuse(messages.matchStarted);
      const bots = G.players.filter(p => p.isBot);
      for (const p of bots) p.socket?.disconnect(true);
      if (G.phase === 'staging') G.phase = 'lobby';
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, kicked: bots.length, left: G.players.length, max: MAX }));
      return;
    }
    if (u.pathname === '/admin/setmax') {
      const n = Number(u.searchParams.get('n'));
      if (!Number.isInteger(n) || n < 5 || n > 20 || n < REAL) return refuse(messages.invalidSize);
      if (n !== MAX && G.players.length) return refuse(messages.changeSizeBeforeJoin);
      MAX = n;
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, max: MAX }));
      return;
    }
    if (u.pathname === '/admin/config') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let cfg = {};
        if (body.trim()) { try { cfg = JSON.parse(body); } catch (_) {} }
        if (!cfg || typeof cfg !== 'object') return refuse(messages.invalidConfig);
        const nMax = cfg.max !== undefined ? Number(cfg.max) : (u.searchParams.has('max') ? Number(u.searchParams.get('max')) : NaN);
        const max = Number.isInteger(nMax) && nMax >= 5 && nMax <= 20 ? nMax : MAX;
        const real = Number(cfg.realPlayers ?? Math.min(REAL, max));
        if (!Number.isInteger(real) || real < 0 || real > max) return refuse(messages.invalidHumans);
        if (G.phase !== 'lobby') return refuse(messages.rosterLocked);
        if (countHumans() > real) return refuse(messages.humansAlreadySeated);
        // Human players receive the seat count when they join.
        if (max !== MAX && countHumans()) return refuse(messages.changeSizeNextMatch);
        MAX = max;
        REAL = real;
        for (const pl of G.players.filter(p => p.isBot).slice(MAX - REAL)) pl.socket?.disconnect(true);
        applyAdminConfigFields(cfg, u);
        if (G.players.length === MAX) onLobbyFull();
        log('=== ADMIN config:', JSON.stringify({ MAX, REAL, language: GAME_LANG, promptCache: PROMPT_CACHE, manualBotStart: MANUAL_BOT_START, rolePool: process.env.ROLE_POOL || '', appRole: Number(process.env.APP_ROLE || 0), safeApp: Boolean(process.env.SAFE_APP), speechGapMs: SPEECH_GAP, balaganMs: Number(process.env.BALAGAN_MS || 30000), mafiaDiscussMs: Number(process.env.MAFIA_DISCUSS_MS || 35000) }));
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ok: true, max: MAX, realPlayers: REAL, rolePool: process.env.ROLE_POOL || '',
          appRole: Number(process.env.APP_ROLE || 0), safeApp: Boolean(process.env.SAFE_APP),
          speechGapMs: SPEECH_GAP, balaganMs: Number(process.env.BALAGAN_MS || 30000),
          mafiaDiscussMs: Number(process.env.MAFIA_DISCUSS_MS || 35000),
          language: GAME_LANG, promptCache: PROMPT_CACHE, manualBotStart: MANUAL_BOT_START, botModels: BOT_MODELS,
        }));
      });
      return;
    }
    if (u.pathname === '/admin/newmatch') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let cfg = {};
        if (body.trim()) { try { cfg = JSON.parse(body); } catch (_) {} }
        softResetMatch(cfg);
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ok: true, phase: G.phase, max: MAX, realPlayers: REAL,
          rolePool: process.env.ROLE_POOL || '',
          language: GAME_LANG, promptCache: PROMPT_CACHE, manualBotStart: MANUAL_BOT_START, botModels: BOT_MODELS,
        }));
      });
      return;
    }
    if (u.pathname === '/admin/startmatch') {
      if (G.phase !== 'staging' && G.phase !== 'ready') {
        return refuse(messages.cannotStart(G.phase));
      }
      if (G.players.length < MAX) {
        return refuse(messages.seatsOpen(G.players.length, MAX));
      }
      startGame();
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, phase: G.phase, matchId: G.bench ? G.bench.matchId : null }));
      return;
    }
    if (u.pathname === '/admin/shutdown') {
      log('=== ADMIN shutdown requested');
      if (G.bench) {
        G.bench.finalize({
          status: G.phase === 'over' ? 'completed' : 'aborted',
          winner: G.lastWinner || null,
          daysPlayed: G.day || 0,
          players: G.players,
          aiTable: G.aiTable,
          nightEvents: G.nightEvents,
        });
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, msg: messages.shuttingDown }));
      setTimeout(() => { try { io.close(); } catch (_) {} try { httpServer.close(); } catch (_) {} process.exit(0); }, 120);
      return;
    }
    res.writeHead(404); res.end('no such admin'); return;
  }
  if (req.url === '/status' || req.url.startsWith('/status?')) {
    const speakingIdx = (G.phase === 'speech' && G.turnList && G.turnPos < G.turnList.length) ? G.turnList[G.turnPos] : -1;
    const recentChat = (G.aiTable && Array.isArray(G.aiTable.speeches) ? G.aiTable.speeches.slice(-120) : []).map((s) => ({
      day: s.day,
      ts: s.ts || 0,
      speakerIdx: s.speakerIdx,
      speaker: s.speakerIdx >= 0 && G.players[s.speakerIdx] ? G.players[s.speakerIdx].login : '',
      kind: s.kind,
      text: s.text,
    }));
    const nightEvents = Array.isArray(G.nightEvents) ? G.nightEvents.slice(-120) : [];
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      ok: true, pid: process.pid, players: G.players.length, max: MAX, phase: G.phase, day: G.day,
      realPlayers: REAL, humans: countHumans(), bots: G.players.length - countHumans(), viewers: G.viewers.size,
      winner: G.lastWinner || null,
      speakingIdx,
      vorRob: G.vorRob || '',
      lawyerAlibi: G.lawyerAlibi || '',
      shuriken: Object.keys(G.shuriken || {}).filter((k) => G.shuriken[k] === 1),
      kommunistParty: (G.kommunistParty || []).slice(),
      rolePool: process.env.ROLE_POOL || '',
      language: GAME_LANG,
      promptCache: PROMPT_CACHE,
      manualBotStart: MANUAL_BOT_START,
      botModels: BOT_MODELS,
      benchmark: G.bench ? G.bench.liveSummary() : null,
      config: {
        appRole: Number(process.env.APP_ROLE || 0),
        safeApp: Boolean(process.env.SAFE_APP),
        speechGapMs: SPEECH_GAP,
        balaganMs: Number(process.env.BALAGAN_MS || 30000),
        mafiaDiscussMs: Number(process.env.MAFIA_DISCUSS_MS || 35000),
        language: GAME_LANG,
        promptCache: PROMPT_CACHE,
        manualBotStart: MANUAL_BOT_START,
        botModels: BOT_MODELS,
      },
      llmUsage: typeof AI.getUsageStats === 'function' ? AI.getUsageStats() : null,
      recentChat,
      nightEvents,
      list: G.players.map((p) => {
        const ms = p.isBot ? modelSpecFor(p) : null;
        return {
          n: (p.index || 0) + 1,
          login: p.login,
          role: messages.roles[p.role] || '',
          roleId: p.role || 0,
          alive: !!p.alive,
          ready: !!p.ready, isBot: p.isBot, primary: p.primary, connected: !!p.socket,
          model: ms ? ms.id : null,
          modelName: ms ? ms.shortName : null,
          provider: ms ? ms.provider : null,
        };
      }),
    }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/plain' }); res.end('mafia bot server');
});
const io = new Server(httpServer, { path: '/new', pingInterval: 25000, pingTimeout: 60000 });

io.on('connection', (socket) => {
  log('=== CONNECT', socket.id, (socket.handshake && socket.handshake.address) || '');
  socket.on('disconnect', () => { log('=== DISCONNECT', socket.id); leaveRoom(socket); });
  socket.onAny((event, ...args) => {
    let p = args[0];
    try { p = decodePayload(p); } catch (e) { /* keep */ }
    try { handle(socket, event, p); } catch (e) { log('!!! handler error', event, e.stack || String(e)); }
  });
});

// A socket owns a single seat. Ignore claims of identity in subsequent messages.
function loginClient(socket, data) {
  if (!socket.data.login) {
    const isBot = data.i === 'bot' && localAddress(socket.handshake.address);
    let base = String(data.login || 'player').trim().replace(/[\x00-\x1f\[\]]/g, '').slice(0, 30);
    if (base.length < 2) base = (base || 'player') + '1';
    const used = new Set([...io.sockets.sockets.values()].map(s => s.data.login));
    for (const p of G.players) if (p.isBot || isBot || p.socket) used.add(p.login);
    let login = base;
    for (let k = 2; used.has(login); k++) login = base + '_' + k;
    Object.assign(socket.data, { login, isBot, roleSound: data.roleSoundV1 === true });
  }
  const { login, isBot } = socket.data;
  log('LOGIN', login, isBot ? 'bot' : 'human', socket.data.roleSound ? 'roleSoundV1' : '');
  reply(socket, 'ResultLogin', [makeInitialProfile(login)], null, 358, 0, 0);
  const pl = G.players.find(x => x.login === login && !x.socket && !x.isBot);
  if (pl && inGame()) reply(socket, 'OfferToReturn', returnSnapshot(pl), 'botroom');
}

function leaveRoom(socket) {
  delete socket.data.restoring;
  G.viewers.delete(socket);
  const pl = socketPlayer(socket);
  if (!pl) return;
  pl.socket = null;
  if (inLobby() || G.phase === 'staging') {
    clearTimeout(G.phaseTimer);
    G.phase = 'lobby';
    G.players.splice(pl.index, 1);
    G.players.forEach((q, i) => {
      Object.assign(q, { index: i, ready: false, role: 0, alive: false });
    });
    if (pl.primary) {
      const next = G.players.filter(p => !p.isBot).sort((a, b) => a.order - b.order)[0];
      if (next) next.primary = true;
    }
    if (G.leader === pl.login) G.leader = G.players[0]?.login;
    G.day = 0;
  }
  if (G.phase !== 'over') emitRoom('PlayerDisconnect', pl.login);
  if (G.phase === 'night' && !G.night.gate) checkNightComplete();
}

function watchGame(socket) {
  if (socketPlayer(socket) || G.viewers.has(socket)) return;
  if (!inGame() || socket.data.isBot || G.players.some(p => p.login === socket.data.login)) {
    socket.emit('ReturnToRoomERR');
    return;
  }
  G.viewers.add(socket);
  // Restore the current phase instead of starting an initial speech.
  restoreScreen(socket, null);
  log('VIEWER', socket.data.login, 'phase=' + G.phase, 'count=' + G.viewers.size);
}

function returnToSeat(socket) {
  const pl = G.players.find(p => p.login === socket.data.login && !p.isBot && !p.socket);
  if (!pl || !inGame() || socket.data.isBot || G.viewers.has(socket)) {
    socket.emit('ReturnToRoomERR');
    return;
  }
  pl.socket = socket;
  restoreScreen(socket, pl);
  if (pl.role === 9 && !pl.alive && G.twoface === 2) setTimeout(restoreDeadTwofaceVisibility, 350);
  for (const q of G.players) if (q !== pl) emitGame(q.socket, 'PlayerReturn', pl.login);
  for (const s of G.viewers) emitGame(s, 'PlayerReturn', pl.login);
}

function joinRoom(socket, event, data) {
  const { login, isBot } = socket.data;
  if (socketPlayer(socket) || G.viewers.has(socket)) return;
  const create = event === 'CreateServer';
  const search = event === 'AddSearcher';
  if (inGame() && !isBot && !create) {
    if (search) socket.emit('RemoveSearcherDone');
    if (G.players.some(p => p.login === login)) returnToSeat(socket);
    else watchGame(socket);
    return;
  }
  const humans = countHumans();
  const full = isBot ? G.players.length - humans >= MAX - REAL : humans >= REAL;
  if (G.phase !== 'lobby' || full || (create && humans > 0)) {
    if (create) socket.emit('ServerNOTCreated', [], 1);
    else if (search) socket.emit('RemoveSearcherDone');
    else socket.emit('JoinServerERR', [], 0);
    return;
  }
  const pl = {
    login, isBot, socket, role: 0, alive: false, index: G.players.length, ready: false,
    search, wantRole: Number(data.role), primary: !isBot && !humans, order: ++G.joinOrder,
  };
  G.players.push(pl);
  if (!G.leader || create) G.leader = login;
  if (create) {
    G.roomName = String(data.room || messages.room).slice(0, 24);
    socket.emit('ServerCreated', encodePayload({ id: 'botroom' }), { ...rosterState(), game_style: 3 });
  }
  const state = rosterState();
  if (search || create) state.game_style = 3;
  reply(socket, 'JoinServerDone', state);
  for (const q of G.players) if (q !== pl) q.socket?.emit('JoinRoom', 'botroom', login, G.leader);
  log('JOIN', login, G.players.length + '/' + MAX);
  if (G.players.length === MAX) onLobbyFull();
}

const publicEvents = new Set([
  'NumberOnline', 'NumberSearchersOfRole', 'ListOfServers', 'EnterRegionChat', 'ExitRegionChat',
  'SendMessageToRegionChat', 'JoinServerAsViewer', 'LeaveServerAsViewer', 'SendMessageViewer',
  'JoinServer', 'AddSearcher', 'CreateServer', 'RemoveSearcher', 'ReturnToRoom', 'LeaveServer',
]);

function handle(socket, event, p) {
  if (event === 'Login') return loginClient(socket, p || {});
  if (!socket.data.login || (!publicEvents.has(event) && !socketPlayer(socket))) return;
  switch (event) {
    case 'NumberOnline': reply(socket, 'NumberOnline', G.players.length); break;
    case 'NumberSearchersOfRole': reply(socket, 'ResultNumberSearchersOfRole', { numberRole: Number(p) || 0, minNumber: MAX, maxNumber: MAX }); break;
    case 'ListOfServers': {
      const watch = inGame() ? [{ id: 'botroom', numberPlayersInRoom: aliveIdx().length, numberPlayer: MAX, name: G.roomName || 'BotRoom1' }] : [];
      const canPlay = G.phase === 'lobby' && (socket.data.isBot || countHumans() < REAL);
      reply(socket, 'ListOfServers', canPlay ? [rosterState()] : [], watch);
      break;
    }
    case 'JoinServerAsViewer': return watchGame(socket);
    case 'LeaveServerAsViewer':
      if (G.viewers.has(socket)) {
        leaveRoom(socket);
        socket.emit('LeaveRoomDone');
      }
      break;
    case 'RemoveSearcher': {
      socket.emit('RemoveSearcherDone');
      break;
    }
    case 'EndGame': break;
    case 'ReturnToRoom': return returnToSeat(socket);
    case 'SendMessageViewer': {
      if (!G.viewers.has(socket)) break;
      const m = {
        PlayerName: socket.data.login, author: socket.data.login,
        colorNick: (p && p.colorNick) || '[#aaaaff]',
        message: String((p && p.message) || ''),
        spectatorsCount: G.viewers ? G.viewers.size : 0,
      };
      log('<< SendMessageViewer', JSON.stringify(m).slice(0, 160));
      for (const s of (G.viewers || [])) if (s !== socket) { try { s.emit('NewMessageViewer', encodePayload(m)); } catch (e) {} }
      break;
    }
    case 'JoinServer':
    case 'AddSearcher':
    case 'CreateServer': return joinRoom(socket, event, p || {});
    case 'LeaveServer':
      leaveRoom(socket);
      socket.emit('LeaveRoomDone');
      break;
    case 'SendMessage': {
      if (!p || G.phase !== 'speech') break;
      const pl = G.players[G.turnList[G.turnPos]];
      if (!pl || pl.login === G.vorRob || speechController(pl)?.socket !== socket) break;
      // Do not echo a speech to its author or advance the turn twice.
      const text = String(p.message || '...').slice(0, 500);
      if (G.enteringDay) {
        // Queue the first speech until the day begins for everyone.
        G.firstSpeech ??= { pl, text, socket };
      } else finishSpeech(pl, text, socket);
      break;
    }
    case 'EmulateTimer': {
      if (G.phase === 'speech' && G.turnPos >= G.turnList.length) startBalagan();
      break;
    }
    case 'SendMessageMafii': {
      const pl = socketPlayer(socket);
      if (!pl) break;
      const text = String((p && p.message) || '').trim().slice(0, 255);
      log('<< MAFIA MESSAGE', pl.login, ':', text.slice(0, 120));
      if (!text || G.phase !== 'night' || !pl.alive || !FB.has(pl.role)) break;
      const m = { author: String(pl.index + 1), room: 'botroom', colorNick: (p && p.colorNick) || '[#ffff80]', message: text, PlayerName: pl.login };
      for (const q of G.players) if (q.socket && FB.has(q.role)) emitGame(q.socket, 'NewMessageMafii', encodePayload(m));
      (G.mafiaChatLog = G.mafiaChatLog || []).push(`#${pl.index + 1}: ${text}`);
      if (G.mafiaChatLog.length > 30) G.mafiaChatLog.shift();
      recordNightEvent({ kind: 'mafia_chat', action: 'mafia_chat', actorIdx: pl.index, extra: { text } });
      for (const q of G.players) {
        if (FB.has(q.role)) {
          const qm = botMem(q.index);
          qm.mafiaChatTonight.push(`#${pl.index + 1}: ${text}`);
          AI.parseMafiaChatIntel(qm, pl.role, text, G.players.length);
        }
      }
      // Pause automatic chat for a human speaker. Give allies with fresh information priority.
      if (!pl.isBot && G.phase === 'night' && G.night) {
        const nightRef = G.night;
        nightRef.mafiaHumanSpoke = true;
        const seq = (nightRef.mafiaReplySeq = (nightRef.mafiaReplySeq || 0) + 1);
        const allBots = G.players.filter((q) => FB.has(q.role) && q.alive && q.isBot);
        const intelReply = allBots.filter((q) => (q.role === 13 || q.role === 6 || q.role === 11) && nightRef.rob !== q.index);
        const otherReply = shuffle(allBots.filter((q) => !intelReply.includes(q)));
        const bots = [...intelReply, ...otherReply].slice(0, Math.max(2, intelReply.length));
        (async () => {
          for (let i = 0; i < bots.length; i++) {
            const b = bots[i];
            const delay = i === 0 ? (750 + Math.floor(Math.random() * 450)) : (1500 + Math.floor(Math.random() * 700));
            await new Promise((r) => setTimeout(r, delay));
            if (G.phase !== 'night' || G.night !== nightRef || nightRef.mafiaReplySeq !== seq || !b.alive) return;
            if ((b.role === 6 || b.role === 11 || b.role === 13) && nightRef.rob !== b.index) {
              const waitEnd = Date.now() + 3500;
              while (G.phase === 'night' && G.night === nightRef && !nightRef.acted.has(b.index) && Date.now() < waitEnd) {
                await new Promise((r) => setTimeout(r, 300));
                if (nightRef.mafiaReplySeq !== seq) return;
              }
            }
            if (G.phase !== 'night' || G.night !== nightRef || nightRef.mafiaReplySeq !== seq || !b.alive) return;
            if (i === 0) await botMafiaReply(b, text);
            else await botMafiaChatLine(b);
          }
        })();
      }
      break;
    }
    case 'SendMessageAfterEnd': {
      log('<< SendMessageAfterEnd', JSON.stringify(p).slice(0, 200));
      const pl = socketPlayer(socket);
      if (!pl || G.phase !== 'over') break;
      const text = String((p && p.message) || '');
      const m = { author: String(pl.index + 1), room: 'botroom', Bot: false, colorNick: (p && p.colorNick) || '[#ffff80]', PlayerName: pl.login, message: text };
      for (const q of G.players) if (q.socket) q.socket.emit('NewMessageAfterEnd', encodePayload(m));
      if (!pl.isBot && text.trim() && G.phase === 'over') {
        const bots = shuffle(G.players.filter((q) => q.isBot)).slice(0, 2);
        bots.forEach((b, k) => {
          setTimeout(async () => {
            if (G.phase !== 'over') return;
            const replyText = await AI.decideAfterEndLine({
              seatIdx: b.index,
              login: b.login,
              role: b.role,
              winner: G.lastWinner || 'mirn',
              allPlayers: G.players,
              userText: text,
              model: modelSpecFor(b).id,
              lang: GAME_LANG,
            });
            if (!replyText || G.phase !== 'over') return;
            const rm = { author: String(b.index + 1), room: 'botroom', Bot: false, colorNick: '[#ffff80]', PlayerName: b.login, message: replyText };
            for (const q of G.players) if (q.socket) q.socket.emit('NewMessageAfterEnd', encodePayload(rm));
            log('AFTEREND-BOT', b.login, ':', replyText);
          }, 900 + k * 1400 + Math.random() * 600);
        });
      }
      break;
    }
    case 'LastSpeech': {
      // Accept final words from an eliminated player during the match.
      const pl = socketPlayer(socket);
      if (!pl) break;
      if (!inGame() || pl.alive || pl.lastSpeech) break;
      const text = String((p && p.text) || '').trim().slice(0, 255);
      log('<< LastSpeech', pl.login, ':', text.slice(0, 120));
      if (!text) break;
      pl.lastSpeech = true;
      const ls = { text, author: pl.login, authorInc: (p && p.authorInc) || messages.seat(pl.index + 1), room: 'botroom' };
      broadcast('LastSpeech', ls);
      (G.transcript = G.transcript || []).push(`${pl.index + 1} (${messages.lastWord}): ${text}`);
      if (G.aiTable) AI.recordSpeech(G.aiTable, { day: G.day, speakerIdx: pl.index, text, kind: 'lastword' });
      break;
    }
    case 'SendMessageBalagan': {
      log('<< DISCUSSION MESSAGE', JSON.stringify(p).slice(0, 160));
      const pl = socketPlayer(socket);
      if (!pl?.alive || !['speech', 'balagan'].includes(G.phase) || pl.login === G.vorRob || pl.login === G.vampInfected) break;
      if (G.phase === 'speech' && G.turnPos < G.turnList.length) break;
      G.lastAppBalaganAt = Date.now();
      {
        const text = String((p && p.message) || '');
        // The Vampire may speak on behalf of the infected player.
        const requested = G.players.find(x => x.login === p?.PlayerName) || G.players[Number(p?.author) - 1];
        const aPl = pl.role === 11 && requested?.login === G.vampInfected ? requested : pl;
        const bgMsg = { t: false, author: String(aPl.index + 1), room: 'botroom', Bot: false, colorNick: (p && p.colorNick) || '[#ffff80]', PlayerName: aPl.login, message: text };
        relay(socket, 'NewMessageBalagan', bgMsg);
        (G.transcript = G.transcript || []).push(`${aPl.index + 1}: ${text}`);
        if (G.transcript.length > 60) G.transcript.shift();
        if (G.aiTable) AI.recordSpeech(G.aiTable, { day: G.day, speakerIdx: aPl.index, text, kind: 'balagan' });
        // Prefer direct replies to mentions and questions.
        if (G.phase === 'balagan' && text) {
          const mentioned = [...new Set((text.match(/\d{1,2}/g) || []).map((x) => Number(x) - 1))]
            .filter((i) => i >= 0 && i < G.players.length && i !== aPl.index && G.players[i].alive && G.players[i].isBot && G.players[i].login !== G.vampInfected)
            .slice(0, 2);
          if (mentioned.length) {
            for (let k = 0; k < mentioned.length; k++) setTimeout(() => botBalaganReply(mentioned[k], text, aPl.index), 700 + k * 800 + Math.random() * 700);
          } else if (messages.responseCue.test(text)) {
            const cand = aliveIdx().filter((i) => i !== aPl.index && G.players[i].isBot && G.players[i].login !== G.vampInfected);
            if (cand.length) setTimeout(() => botBalaganReply(cand[Math.floor(Math.random() * cand.length)], text, aPl.index), 800 + Math.random() * 800);
          }
        }
      }
      break;
    }
    case 'ReadyToStart': {
      if (G.phase !== 'ready') break;
      const pl = socketPlayer(socket);
      if (pl.ready) break;
      pl.ready = true;
      emitRoom('PlayerReady', pl.login);
      if (G.players.length === MAX && G.players.every(x => x.ready)) {
        if (REAL === 0 && MANUAL_BOT_START) {
          clearTimeout(G.phaseTimer);
          G.phase = 'staging';
          log('=== STAGING (bot room open to spectators, waiting for /admin/startmatch)');
          notifySpectatorRoom();
        } else {
          startGame();
        }
      }
      break;
    }
    case 'SendMessageWait': {
      const pl = socketPlayer(socket);
      if (!pl) break;
      if (!inLobby()) break;
      const m = { author: pl.login, message: String((p && p.message) || ''), colorNick: (p && p.colorNick) || '[#ffff80]', room: 'botroom' };
      for (const q of G.players) if (q.socket) q.socket.emit('NewMessageWait', encodePayload(m));
      break;
    }
    case 'playerTypedText': {
      // Relay typing status.
      const pl = socketPlayer(socket);
      if (!pl) break;
      const m = { author: String(pl.index + 1), PlayerName: pl.login, colorNick: '[#ffff80]', textTyped: String((p && p.textTyped) || '').slice(0, 200) };
      relay(socket, 'NewMessageTyped', m);
      break;
    }
    case 'VampBot': {
      // Let a living Vampire switch control of the infected seat.
      const pl = socketPlayer(socket);
      if (!pl || pl.role !== 11 || !pl.alive) break;
      const target = String((p && p.name) || '');
      if (!G.players.some(q => q.login === target && q.alive)) break;
      const ret = Number((p && p.returnOrBot) || 0) === 1 ? 1 : 0;
      log('<< VampBot', target, 'returnOrBot=' + ret);
      emitRoom('VampBot', target, ret);
      break;
    }
    case 'LeaveKommunistParty': {
      const pl = socketPlayer(socket);
      if (!pl || !Array.isArray(G.kommunistParty) || !G.kommunistParty.includes(pl.login) || G.kommunistCantLeave === pl.login) {
        socket.emit('LeaveKommunistPartyResult', false);
        break;
      }
      G.kommunistParty = G.kommunistParty.filter((x) => x !== pl.login);
      const kom = G.players.find((x) => x.role === 14);
      if (kom) botMem(kom.index).kommunistRecruits.delete(pl.index);
      botMem(pl.index).inKommunistParty = false;
      socket.emit('LeaveKommunistPartyResult', true);
      emitRoom('PlayerLeaveKommunistParty', pl.login);
      log('COMMUNIST LEAVE:', pl.login);
      break;
    }
    case 'getChameleonInfo': {
      // List living players and their appearance settings.
      const arr = G.players.filter((x) => x.alive).map((x) => ({ nick: x.login, hat: 0, shirt: 'Cart.jpg', medal: 0 }));
      log('<< getChameleonInfo →', arr.length);
      socket.emit('getChameleonInfoResult', encodePayload(arr));
      break;
    }
    case 'EnterRegionChat': {
      log('<< EnterRegionChat');
      socket.data.regionChat = true;
      const inGame = G.phase && !['lobby', 'ready', 'starting', 'over'].includes(G.phase);
      const openRoom = inGame ? {
        room: 'botroom', numberPlayers: G.players.length, aliveCount: G.players.filter((p) => p.alive).length,
        isShow: false, messageText: '', roles: [...new Set(G.players.map((x) => x.role).filter((r) => r >= 3))].sort((a, b) => a - b),
      } : null;
      socket.emit('chatInfo', encodePayload({
        messages: (G.regionChat || []).slice(-30),
        playersInChat: G.players.filter((p) => p.socket).map((p) => ({ nick: p.login, colorNick: '[#ffffff]' })),
        openRoom,
      }));
      break;
    }
    case 'SendMessageToRegionChat': {
      const pl = socketPlayer(socket);
      const msg = {
        author: pl ? pl.login : String((p && p.author) || ''),
        colorNick: (p && p.colorNick) || '[#ffff80]',
        message: String((p && p.message) || '').slice(0, 300),
      };
      log('<< SendMessageToRegionChat', msg.author + ':', msg.message.slice(0, 80));
      if (!msg.message) break;
      (G.regionChat = G.regionChat || []).push(msg);
      if (G.regionChat.length > 60) G.regionChat.shift();
      for (const q of G.players) if (q.socket) q.socket.emit('NewMessageRegionChat', encodePayload(msg));
      for (const s of (G.viewers || [])) { try { s.emit('NewMessageRegionChat', encodePayload(msg)); } catch (e) {} }
      // Include the author even after leaving a seat.
      try { socket.emit('NewMessageRegionChat', encodePayload(msg)); } catch (e) {}
      break;
    }
    case 'ExitRegionChat': {
      socket.data.regionChat = false;
      log('<< ExitRegionChat');
      break;
    }
    case 'VoteCart': {
      // Tie ballot options are 1 for execution, 2 for acquittal, 3 for another vote.
      const pl = socketPlayer(socket);
      const choice = Number(p && p.KazPomilRevote);
      log('<< VoteCart', pl && pl.login, 'choice=' + choice, 'phase=' + G.phase);
      if (!pl?.alive || G.phase !== 'cart' || !G.cart) break;
      if (![1, 2, 3].includes(choice)) break;
      if (G.cart.votes.has(pl.index)) break;
      G.cart.votes.set(pl.index, choice);
      log('VOTECART', pl.login, choice, '(app)');
      relay(socket, 'VoteCartGolos', { KazPomilRevote: choice, room: 'botroom', name: pl.index });
      if (aliveIdx().every((i) => G.cart.votes.has(i))) finishCart();
      break;
    }
    case 'paintPlayer': {
      // Opinion markers are independent of votes.
      const pl = socketPlayer(socket);
      if (!pl?.alive || !inGame()) break;
      let frm = pl.index;
      if (pl && pl.role === 11 && pl.alive && p && p.fromPlayerIndex !== undefined) {
        const reqIdx = Number(p.fromPlayerIndex);
        if (Number.isInteger(reqIdx) && reqIdx >= 0 && reqIdx < G.players.length && G.players[reqIdx].alive && G.players[reqIdx].login === G.vampInfected) {
          frm = reqIdx;
        }
      }
      const to = Number(p && p.toPlayer);
      const paint = Number(p && p.paint);
      if (!Number.isInteger(to) || !Number.isInteger(paint) || !(frm >= 0 && frm < G.players.length) || !(to >= 0 && to < G.players.length)) break;
      log('<< paintPlayer', G.players[frm].login, '→', G.players[to].login, '=', paint);
      if (!G.paints) G.paints = {};
      if (!G.paints[frm]) G.paints[frm] = {};
      G.paints[frm][to] = paint;
      if (G.aiTable) AI.recordPaint(G.aiTable, frm, to, paint);
      const out = { room: 'botroom', fromPlayerIndex: frm, fromPlayerName: G.players[frm].login, toPlayer: to, paint };
      relay(socket, 'paintPlayer', out);
      break;
    }
    case 'Golosovanie': {
      log('<< CAST VOTE', JSON.stringify(p));
      if (G.phase !== 'vote') break;
      const voterIdx = G.voteOrder[G.voteStep];
      const voter = G.players[voterIdx];
      if (!voter?.alive || G.votes.has(voterIdx) || whoControlsVote(voterIdx)?.socket !== socket) break;
      const target = G.players.find(x => x.login === p?.PlayerName && x.alive);
      if (target) recordVote(voterIdx, target.index);
      break;
    }
    case 'DiePlayer': {
      log('<< DiePlayer', JSON.stringify(p));
      if (p && Number(p.etap) === 20) {
        restoreDeadTwofaceVisibility();
        break;
      }
      if (G.phase !== 'verdict') break;
      // Only accept an acknowledgement matching the authoritative verdict.
      if (socketPlayer(socket).isBot || !G.verdict) break;
      const reported = ['Die1', 'Die2', 'Die3'].map(k => p?.[k])
        .filter(v => v !== undefined && v !== null && v !== '').map(Number);
      if (reported.length === G.verdict.length && G.verdict.every(i => reported.includes(i))) {
        applyVerdict();
      }
      break;
    }
    case 'NightAct': {
      if (G.phase !== 'night' || !p || typeof p !== 'object') break;
      const pl = socketPlayer(socket);
      if (!pl || !pl.alive) break;
      const et = Number(p && p.Etap);
      const tName = String((p && p.PlayerName) || '');
      const t = G.players.findIndex((x) => x.login === tName);
      log('NIGHT ACTION', pl.login, ROLE_NAME[pl.role], 'stage', et, '->', tName, '(' + t + ')', p && p.dataFromRole !== undefined ? ('dataFromRole=' + p.dataFromRole) : '');
      if (et !== NIGHT_STAGE[pl.role] || !G.players[t]?.alive) break;
      if (G.night.acted.has(pl.index)) break;
      // The Hunter must submit a role guess along with the target.
      if (pl.role === 15 && (p.dataFromRole === undefined || p.dataFromRole === null)) break;
      // Resolve the Thief first, queuing other actions until then.
      if (G.night.queue.some(item => item.socket === socket && item.ev === event)) break;
      if (G.night.gate) {
        if (pl.role !== 10) { G.night.queue.push({ ev: 'NightAct', socket, p }); log('DEFER (waiting for Thief):', pl.login, ROLE_NAME[pl.role]); break; }
        const wait = pl.isBot ? Math.max(0, Number(process.env.THIEF_DELAY_MS || 10500) - (Date.now() - (G.night.startedAt || Date.now()))) : 0;
        if (wait > 0) {
          log('Thief bot acts in', wait, 'ms. Other actions are queued.');
          setTimeout(() => {
            if (G.phase === 'night' && G.night && G.night.gate) { G.night.gate = false; G.night.gateOpenedAt = Date.now(); p.__pumped = true; handle(socket, 'NightAct', p); nightPump(); }
          }, wait);
          break;
        }
        G.night.gate = false;
        G.night.gateOpenedAt = Date.now();
        p.__pumped = true;   // The Thief always acts ahead of the queue.
        setTimeout(nightPump, 200);
      } else if (!p.__pumped) {
        if (!pl.isBot) { p.__pumped = true; }   // Human actions take effect immediately.
        else { G.night.queue.push({ ev: 'NightAct', socket, p }); nightPump(); break; }
      }
      // The Ninja bypasses theft. Acknowledge other blocked checks with an empty result.
      if (G.night.rob !== null && G.night.rob !== undefined && G.night.rob === pl.index && pl.role !== 12) {
        log('ROBBED → action ignored:', pl.login);
        recordNightEvent({ kind: 'night_act', action: 'robbed', actorIdx: pl.index, targetIdx: t });
        if ([4, 6, 9, 11, 15].includes(pl.role) && pl.socket) {
          pl.socket.emit('NightActResult', [], [], []);
        }
        G.night.acted.add(pl.index); checkNightComplete(); break;
      }
      // Disallow consecutive visits to the same target for restricted roles.
      if (NO_REPEAT.has(pl.role) && G.prevTargets && G.prevTargets[pl.role] === tName) {
        log('REJECT', pl.login, ROLE_NAME[pl.role], '— repeated target:', tName);
        if (pl.role === 10) {
          // Release the queue even if the Thief skips this turn.
          relay(socket, 'NightAct', { room: 'botroom', PlayerName: '', Etap: 61 });
          openMafiaChat();
        }
        if (pl.role === 11 && pl.socket) {
          const { outRole, outSkin } = vampOutForTarget(G.players[t], false);
          pl.socket.emit('NightActResult', [G.players[t].login], [outRole], [outSkin]);
        }
        G.night.acted.add(pl.index); checkNightComplete(); break;
      }
      if (pl.role === 3) {
        G.night.heal = t; botMem(pl.index).lastTargetIdx = t; botMem(pl.index).visits.push({ day: G.day, targetIdx: t });
        recordNightEvent({ kind: 'night_act', action: 'heal', actorIdx: pl.index, targetIdx: t });
      }
      else if (pl.role === 4) {
        G.night.check = { from: pl.index, target: t }; sendSheriffResult(pl, t);
        const isM = FB.has(G.players[t].role) || (G.players[t].role === 9 && G.twoface === 2);
        recordNightEvent({ kind: 'night_act', action: 'sheriff', actorIdx: pl.index, targetIdx: t, extra: { isMafia: isM } });
      }
      else if (pl.role === 6) {
        G.night.donSearch = t; sendDonResult(pl, t);
        const isAct = ACTIVE_GOOD.has(G.players[t].role);
        recordNightEvent({ kind: 'night_act', action: 'don', actorIdx: pl.index, targetIdx: t, extra: { foundRole: isAct ? G.players[t].role : 0 } });
      }
      else if (pl.role === 7) {
        G.night.putana = t; G.night.putanaBy = pl.index; botMem(pl.index).lastTargetIdx = t; botMem(pl.index).visits.push({ day: G.day, targetIdx: t });
        recordNightEvent({ kind: 'night_act', action: 'putana', actorIdx: pl.index, targetIdx: t });
      }
      else if (pl.role === 5) {
        G.night.maniac = t; botMem(pl.index).visits.push({ day: G.day, targetIdx: t });
        recordNightEvent({ kind: 'night_act', action: t === pl.index ? 'maniac_self' : 'maniac', actorIdx: pl.index, targetIdx: t });
      }
      else if (pl.role === 9) {
        const m = botMem(pl.index);
        if ((G.twoface || 1) === 2) {
          if (t !== pl.index) {
            G.night.twofaceKill = t;
            m.visits.push({ day: G.day, targetIdx: t });
            recordNightEvent({ kind: 'night_act', action: 'twoface_kill', actorIdx: pl.index, targetIdx: t });
          }
          // An empty result completes the action without disclosing any role.
          if (pl.socket) pl.socket.emit('NightActResult', [], [], []);
          log('TWOFACE KILL →', t === pl.index ? '(self ignored)' : tName);
        } else {
          G.night.twofaceCheck = t;
          const isM = FB.has(G.players[t].role);
          m.twofaceChecks.push({ day: G.day, targetIdx: t, isMafia: isM });
          recordNightEvent({ kind: 'night_act', action: 'twoface_check', actorIdx: pl.index, targetIdx: t, extra: { isMafia: isM } });
          if (isM) {
            m.twofaceStage = 2;
            for (const q of G.players) if (FB.has(q.role)) m.knownMafia.add(q.index);
            if (pl.socket) pl.socket.emit('NightActResult', [G.players[t].login], [1], [skinOf(G.players[t])]);
            G.twoface = 2;
            G.night.twofaceAwokeIdx = pl.index;
            for (const q of G.players) {
              if (FB.has(q.role) && q.socket && q.isBot) {
                q.socket.emit('RoomNote', encodePayload({
                  kind: 'twoFaceAwoke', day: G.day, targetIdx: pl.index, text: messages.twoFace(pl.index + 1),
                }));
              }
            }
            log('TWOFACE CHECK', tName, 'Mafia');
            log('TWOFACE found the Mafia and may attack starting next night');
          } else {
            m.knownClear.add(t);
            if (pl.socket) pl.socket.emit('NightActResult', [], [], []);
            log('TWOFACE CHECK', tName, 'not Mafia');
          }
        }
      }
      else if (pl.role === 10) {
        G.night.rob = t;
        botMem(pl.index).lastTargetIdx = t;
        botMem(pl.index).visits.push({ day: G.day, targetIdx: t });
        if (G.aiTable) { G.aiTable.vorRobIdx = t; G.aiTable.vorRobByNight.set(G.day, t); }
        recordNightEvent({ kind: 'night_act', action: 'rob', actorIdx: pl.index, targetIdx: t, extra: { blockedMafia: FB.has(G.players[t].role) } });
        log('THIEF rob →', tName);
      }
      else if (pl.role === 11) {
        G.night.vamp = t;
        const r = G.players[t].role;
        const infected = r === 2;
        const { outRole, outSkin } = vampOutForTarget(G.players[t], infected);
        botMem(pl.index).lastTargetIdx = t;
        recordNightEvent({ kind: 'night_act', action: 'vamp', actorIdx: pl.index, targetIdx: t, extra: { infected } });
        // Notify the Vampire without revealing any hidden active role.
        if (pl.socket) pl.socket.emit('NightActResult', [G.players[t].login], [outRole], [outSkin]);
        // Share the outcome only with Mafia allies.
        const biteNote = messages.bite(t + 1, infected);
        for (const q of G.players) {
          if (FB.has(q.role)) {
            const qm = botMem(q.index);
            if (!qm.vampBites.some((b) => b.day === G.day && b.targetIdx === t)) {
              qm.vampBites.push({ day: G.day, targetIdx: t, infected });
            }
            qm.mafiaChatTonight.push(biteNote);
            if (!infected) qm.mafiaChatHistory.push(`${messages.nightTag(G.day)} ${biteNote}`);
            if (q.socket && q.isBot) q.socket.emit('RoomNote', encodePayload({
              kind: 'vampireBite', day: G.day, targetIdx: t, infected, text: biteNote,
            }));
          }
        }
        scheduleVampClientSync(pl, t, infected, outRole, outSkin);
        log('VAMP chosen', tName, infected ? '(infected Civilian)' : `(unaffected, role ${ROLE_NAME[r]})`);
      }
      else if (pl.role === 12) {
        G.night.ninja = t; botMem(pl.index).visits.push({ day: G.day, targetIdx: t });
        const nextCount = ((G.shuriken && G.shuriken[tName]) || 0) + 1;
        recordNightEvent({ kind: 'night_act', action: 'ninja', actorIdx: pl.index, targetIdx: t, extra: { count: nextCount } });
      }
      else if (pl.role === 13) {
        G.night.lawyer = t;
        const m = botMem(pl.index);
        m.lastTargetIdx = t;
        m.tonightAlibiIdx = t;
        m.visits.push({ day: G.day, targetIdx: t });
        recordNightEvent({ kind: 'night_act', action: 'lawyer', actorIdx: pl.index, targetIdx: t });
      }
      else if (pl.role === 14) {
        if (t === pl.index || G.players[t].role === 14 || (G.kommunistParty && G.kommunistParty.includes(tName))) {
          log('REJECT', pl.login, 'Communist — invalid recruitment target:', tName);
          G.night.acted.add(pl.index); checkNightComplete(); break;
        }
        G.night.kommunist = t;
        const m = botMem(pl.index);
        m.kommunistRecruits.add(t);
        m.visits.push({ day: G.day, targetIdx: t });
        recordNightEvent({ kind: 'night_act', action: 'kommunist', actorIdx: pl.index, targetIdx: t });
      }
      else if (pl.role === 15) {
        const d = Number(p.dataFromRole) || 0;
        G.night.hunter = t;
        const hit = Boolean(ACTIVE_GOOD.has(d) && d === G.players[t].role);
        recordNightEvent({ kind: 'night_act', action: 'hunter', actorIdx: pl.index, targetIdx: t, extra: { guessedRole: d, hit } });
        if (d) {
          const m = botMem(pl.index);
          m.hunterGuesses.push({ day: G.day, targetIdx: t, role: d, hit });
          if (hit) { m.hunterFoundTargets.add(t); m.hunterFoundRoles.add(d); }
        }
        // Return a correct guess as the role ID. A miss preserves existing team visibility.
        if (pl.socket) {
          const tgt = G.players[t];
          const isTeamVisible = FB.has(tgt.role) || (tgt.role === 9 && G.twoface === 2);
          const outRole = hit ? d : (isTeamVisible ? tgt.role : 0);
          const outSkin = hit ? (ROLE_SKIN[d] || skinOf(tgt)) : (isTeamVisible ? skinOf(tgt) : 'mirn.jpg');
          pl.socket.emit('NightActResult', [tgt.login], [outRole], [outSkin]);
        }
        if (hit && !G.night.unstoppable) {
          G.night.unstoppable = true;
          if (!G.hunterFound) G.hunterFound = [];
          if (!G.hunterFound.includes(G.players[t].login)) G.hunterFound.push(G.players[t].login);
          if (G.aiTable) { G.aiTable.unstoppableLastNight = true; G.aiTable.hunterFoundCount++; }
          emitRoom('KillNowUnstopable');
          log('HUNTER guessed', tName, ROLE_NAME[d], '→ KillNowUnstopable');
        }
      }
      if (NO_REPEAT.has(pl.role)) G.nightTargets[pl.role] = tName;
      if (pl.role === 10) {
        setTimeout(openMafiaChat, 500);
        if (FB.has(G.players[t].role)) addMafiaNote(messages.thiefBlocked(t + 1, tName), t);
      }
      sendNightMove(pl, et, G.players[t]);
      G.night.acted.add(pl.index);
      if (G.night.actedAt) G.night.actedAt.set(pl.index, Date.now());
      checkNightComplete();
      break;
    }
    case 'VoteMafia': {
      if (G.phase !== 'night') break;
      const pl = socketPlayer(socket);
      if (!pl || !pl.alive || !FB.has(pl.role)) break;
      const tName = String((p && p.PlayerName) || '');
      const t = G.players.findIndex((x) => x.login === tName);
      if (!G.players[t]?.alive || G.night.mafiaVotes.has(pl.index)) break;
      if (G.night.queue.some(item => item.socket === socket && item.ev === event)) break;
      if (G.night.gate) { G.night.queue.push({ ev: 'VoteMafia', socket, p }); log('DEFER vote (waiting for Thief):', pl.login); break; }
      G.night.mafiaVotes.set(pl.index, t);
      for (const q of G.players) if (FB.has(q.role)) botMem(q.index).mafiaVotesTonight.set(pl.index, t);
      recordNightEvent({ kind: 'night_vote', action: 'mafia_vote', actorIdx: pl.index, targetIdx: t });
      log('VOTEMAFIA', pl.login, '->', tName);
      const vote = encodePayload({ nick: pl.login, PlayerName: tName });
      for (const member of G.players) if (FB.has(member.role)) emitGame(member.socket, 'VoteMafia', vote);
      checkNightComplete();
      break;
    }
    case 'BotLlmUsage': {
      if (socket.data.isBot && p && typeof AI.mergeUsageDelta === 'function') {
        AI.mergeUsageDelta(p);
      }
      break;
    }
    case 'BotLlmTrace': {
      if (socket.data.isBot && p && G.bench) {
        G.bench.recordTrace({ ...p, source: 'bot' });
      }
      break;
    }
    case 'BotDecisionAudit': {
      if (socket.data.isBot && p && G.bench) {
        G.bench.recordDecisionAudit(p);
      }
      break;
    }
    default:
      log('Unknown event', event);
      break;
  }
}

// For other seats, announce a night action without revealing its target.
function sendNightMove(actor, stage, target) {
  const move = encodePayload({ room: 'botroom', PlayerName: target.login, Etap: stage });
  const sound = encodePayload({ room: 'botroom', PlayerName: '', Etap: stage, soundOnly: true });
  function deliver(socket, recipient) {
    if (!socket || (actor && actor === recipient)) return;
    const mafia = recipient && FB.has(recipient.role);
    const ally = mafia || (recipient?.role === 9 && G.twoface === 2);
    // Vampire bites are delivered separately with their result.
    if (stage === 92 && (mafia || (recipient === target && target.role === 2))) return;
    if (stage === 61 || (stage === 95 && ally) || (stage === 97 && target === recipient) || (stage === 8 && mafia)) {
      emitGame(socket, 'NightAct', move);
    } else if (!recipient?.isBot && (socket.data.roleSound || ![8, 92].includes(stage))) {
      // Some actions require explicit support for sound-only notifications.
      emitGame(socket, 'NightAct', sound);
    }
  }
  for (const p of G.players) deliver(p.socket, p);
  for (const s of G.viewers) deliver(s, null);
}

function resetGameState() {
  clearTimeout(G.phaseTimer);
  G.twoface = 1;
  G.shuriken = {};
  G.shurikenNight = '';
  G.vampInfected = '';
  G.lawyerAlibi = '';
  G.alibiPutana = '';
  G.kommunistParty = [];
  G.hunterFound = [];
  G.kommunistCantLeave = '';
  G.pathfinderInfo = [];
  G.pathfinderLevel = 0;
  G.votesOfPlayers = [];
  G.votesByPlayerDay = new Map();
  G.cartResult = 0;
  G.vorRob = ''; G.medHeal = ''; G.putanaHeal = '';
  G.paints = {};
  G.prevTargets = {};
  G.nightEvents = [];
  G.nightSeq = 0;
}

// Shuffle first so the array index remains the seat index for the whole game.
function shuffleSeats() {
  for (let i = G.players.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [G.players[i], G.players[j]] = [G.players[j], G.players[i]];
  }
  G.players.forEach((p, i) => { p.index = i; });
  log('=== SEATS:', G.players.map((p, i) => `${i + 1}.${p.login}`).join(', '));
}

function assignRoles() {
  const roles = roomRoles();
  const humans = G.players.filter(p => !p.isBot).sort((a, b) => a.order - b.order);
  for (const pl of humans) {
    const forced = pl.primary && Number(process.env.APP_ROLE);
    const want = forced || pl.wantRole;
    if (!Number.isInteger(want) || !ROLE_NAME[want]) continue;
    const pos = roles.indexOf(want);
    if (pos < 0) continue;
    roles.splice(pos, 1);
    pl.role = want;
  }
  shuffle(roles);
  for (const pl of G.players) {
    if (!pl.role) pl.role = roles.pop();
    pl.alive = true;
    pl.aiMem = AI.createBotMemory();
  }
  G.day = 1;
  G.votesOfPlayers = Array.from({ length: G.players.length }, () => []);
  G.votesByPlayerDay = new Map();
  G.pathfinderLevel = G.players.some((p) => p.role === 16) ? (Number(process.env.PATHFINDER_LEVEL) || 1) : 0;
  G.cartResult = 0;
  const activeRoles = [...new Set(G.players.map((p) => p.role).filter((r) => r >= 3))].sort((x, y) => x - y);
  G.aiTable = AI.initTableMemory(AI.createTableMemory(), {
    names: G.players.map((p) => p.login),
    alive: G.players.map((p) => p.alive),
    settingActiveRoles: activeRoles,
    numberMafia: G.players.filter((p) => p.role === 1).length,
    day: G.day,
  });
  log('=== GAME START', G.players.map((p) => `${p.login}:${ROLE_NAME[p.role]}`).join(', '));
}

function startGame() {
  if (G.phase !== 'ready' && G.phase !== 'staging') return;
  clearTimeout(G.phaseTimer);
  G.phase = 'speech';
  startBenchmarkSession();
  // Players matched via search already started on the last ready event.
  const state = fullState();
  for (const pl of G.players) {
    if (pl.search) continue;
    reply(pl.socket, 'ClassicRoomStart', pl.isBot ? {
      ...state,
      protectedSeats: process.env.SAFE_APP ? G.players.filter(q => !q.isBot).map(q => q.index) : [],
      gameLang: GAME_LANG,
      botModels: BOT_MODELS,
      promptCache: PROMPT_CACHE,
    } : state);
  }
  notifySpectatorRoom();
  prepareSpeeches(2000);
}

// Announce the new table to potential spectators.
function notifySpectatorRoom() {
  const msg = {
    room: 'botroom', numberPlayers: G.players.length, aliveCount: G.players.filter((p) => p.alive).length,
    isShow: false, messageText: '', roles: [...new Set(G.players.map((x) => x.role).filter((r) => r >= 3))].sort((a, b) => a - b),
  };
  for (const s of io.sockets.sockets.values()) {
    if (s.data && s.data.regionChat) { try { s.emit('NewRoomForSpectator', encodePayload(msg)); } catch (e) {} }
  }
}

function onLobbyFull() {
  if (G.phase !== 'lobby' || G.players.length !== MAX || countHumans() !== REAL) return;
  resetGameState();
  shuffleSeats();
  assignRoles();
  G.phase = 'ready';
  if (process.env.LOBBY_AUTO && REAL === 0 && !MANUAL_BOT_START) return startGame();
  broadcast('FullRoom', fullState(), false);
  // Release unconfirmed seats after a minute.
  G.phaseTimer = setTimeout(() => {
    if (G.phase !== 'ready') return;
    for (const pl of G.players.filter(p => !p.ready)) {
      pl.socket?.emit('LeaveRoomDone');
      if (pl.socket) leaveRoom(pl.socket);
    }
  }, 60000);
}

function prepareSpeeches(delay) {
  G.turnList = aliveIdx();
  G.turnPos = 0;
  G.enteringDay = true;
  G.firstSpeech = null;
  G.speechTimer = setTimeout(beginSpeech, delay);
}

function beginSpeech() {
  // The Thief silences a player. The Vampire speaks for an infected seat.
  if (G.vorRob || G.vampInfected) log('=== SPEECH: silenced or infected:', [G.vorRob, G.vampInfected].filter(Boolean).join(', '));
  // Send the night victims' final words after daybreak.
  if (G.nightDead && G.nightDead.length) {
    for (const i of G.nightDead) setTimeout(() => botLastWord(i, 'night'), 1200 + Math.random() * 800);
    G.nightDead = [];
  }
  G.enteringDay = false;
  if (G.firstSpeech) {
    const { pl, text, socket } = G.firstSpeech;
    G.firstSpeech = null;
    finishSpeech(pl, text, socket);
  } else nextSpeech();
}
function speechController(pl) {
  if (pl.login === G.vampInfected) return G.players.find(x => x.role === 11 && x.alive) || pl;
  return pl;
}

function finishSpeech(pl, text, sender = null) {
  if (G.phase !== 'speech' || G.turnList[G.turnPos] !== pl.index) return;
  clearTimeout(G.speechTimer);
  const idx = pl.index;
  const msg = { t: false, author: String(idx + 1), room: 'botroom', Bot: !sender || sender.data.isBot,
    colorNick: '[#ffff80]', PlayerName: pl.login, message: text };
  log('SPEECH', pl.login, ':', text);
  G.transcript.push(`${idx + 1}: ${text}`);
  if (G.transcript.length > 60) G.transcript.shift();
  AI.recordSpeech(G.aiTable, { day: G.day, speakerIdx: idx, text, kind: 'speech' });
  if (msg.Bot) broadcast('NewMessage', msg);
  else relay(sender, 'NewMessage', msg);
  G.turnPos++;
  G.speechTimer = setTimeout(nextSpeech, SPEECH_GAP);
}

function nextSpeech() {
  if (G.phase !== 'speech') return;
  if (G.turnPos >= G.turnList.length) return startBalagan();
  const idx = G.turnList[G.turnPos];
  const pl = G.players[idx];
  const ctrl = speechController(pl);
  clearTimeout(G.speechTimer);
  if (pl.login === G.vorRob) {
    G.speechTimer = setTimeout(() => finishSpeech(pl, messages.muted), 1200);
    return;
  }
  // Even a disconnected seat must consume exactly one turn.
  const timeout = !ctrl.socket ? 1500 : ctrl.isBot ? 20000 : 45000;
  G.speechTimer = setTimeout(() => finishSpeech(pl, '...'), timeout);
  if (!ctrl.isBot || !ctrl.socket) return;
  if (ctrl === pl) {
    reply(pl.socket, 'YourTurn', { kind: 'speech', day: G.day });
    return;
  }
  const day = G.day;
  AI.decideDaySpeechAndPaint({
    seatIdx: idx, login: pl.login, role: ctrl.role, table: G.aiTable,
    mem: botMem(ctrl.index), allRoles: legalRolesFor(ctrl),
    model: modelSpecFor(ctrl).id, lang: GAME_LANG,
  }).then(r => {
    if (day === G.day) finishSpeech(pl, r?.message || '...');
  }).catch(() => { if (day === G.day) finishSpeech(pl, '...'); });
}

function startBalagan() {
  if (G.phase === 'balagan') return;
  if (G.phase !== 'speech') return;
  G.phase = 'balagan';
  G.lastAppBalaganAt = 0;
  const ms = Number(process.env.BALAGAN_MS || 30000);
  log('=== DISCUSSION start day', G.day, ms + 'ms');
  clearTimeout(G.speechTimer);
  clearTimeout(G.phaseTimer);
  G.phaseTimer = setTimeout(endBalagan, ms);
  const bots = aliveIdx().filter((i) => G.players[i].isBot && G.players[i].login !== G.vampInfected && G.players[i].login !== G.vorRob);
  const n = Math.min(bots.length, G.players.length > 12 ? 4 : 3);
  shuffle(bots).slice(0, n).forEach((idx, k) => {
    setTimeout(() => botBalaganLine(idx), 1500 + k * Math.floor(ms / (n + 1)) + Math.random() * 800);
  });
}

function endBalagan() {
  if (G.phase !== 'balagan') return;
  clearTimeout(G.phaseTimer);
  log('=== DISCUSSION ended. Opening vote.');
  beginVote();
}

async function botBalaganLine(idx) {
  if (G.phase !== 'balagan') return;
  const me = G.players[idx];
  if (!me || !me.isBot || !me.alive || me.login === G.vampInfected || me.login === G.vorRob) return;
  if (Date.now() - (G.lastAppBalaganAt || 0) < 4000) return; // Give human players time to finish speaking.
  try {
    const text = await AI.decideBalaganLine({
      seatIdx: idx,
      login: me.login,
      role: me.role,
      table: G.aiTable,
      mem: botMem(idx),
      allRoles: legalRolesFor(me),
      model: modelSpecFor(me).id,
      lang: GAME_LANG,
    });
    if (G.phase !== 'balagan' || !text) return;
    log('DISCUSSION', me.login, ':', text);
    (G.transcript = G.transcript || []).push(`${idx + 1}: ${text}`);
    if (G.transcript.length > 60) G.transcript.shift();
    if (G.aiTable) AI.recordSpeech(G.aiTable, { day: G.day, speakerIdx: idx, text, kind: 'balagan' });
    broadcast('NewMessageBalagan', { t: false, author: String(idx + 1), room: 'botroom', Bot: true, colorNick: '[#ffff80]', PlayerName: me.login, message: text });
  } catch (e) { log('Discussion message failed:', e.message); }
}

async function botBalaganReply(idx, question, fromIdx) {
  if (G.phase !== 'balagan') return;
  const me = G.players[idx];
  if (!me || !me.alive || !me.isBot || me.login === G.vampInfected || me.login === G.vorRob) return;
  try {
    const qFrom = (typeof fromIdx === 'number' && fromIdx >= 0) ? fromIdx : G.players.findIndex((x) => !x.isBot);
    const text = await AI.decideBalaganLine({
      seatIdx: idx,
      login: me.login,
      role: me.role,
      table: G.aiTable,
      mem: botMem(idx),
      allRoles: legalRolesFor(me),
      questionFromIdx: qFrom,
      questionText: question,
      model: modelSpecFor(me).id,
      lang: GAME_LANG,
    });
    if (G.phase !== 'balagan' || !text) return;
    log('DISCUSSION-REPLY', me.login, ':', text);
    (G.transcript = G.transcript || []).push(`${idx + 1}: ${text}`);
    if (G.transcript.length > 60) G.transcript.shift();
    if (G.aiTable) AI.recordSpeech(G.aiTable, { day: G.day, speakerIdx: idx, text, kind: 'balagan' });
    broadcast('NewMessageBalagan', { t: false, author: String(idx + 1), room: 'botroom', Bot: true, colorNick: '[#ffff80]', PlayerName: me.login, message: text });
  } catch (e) { log('Discussion reply failed:', e.message); }
}

function whoControlsVote(voterIdx) {
  const voter = G.players[voterIdx];
  if (!voter) return null;
  if (Array.isArray(G.kommunistParty) && G.kommunistParty.includes(voter.login)) {
    const kom = G.players.find((x) => x.role === 14);
    // The Communist controls party votes even after elimination.
    if (kom) return kom;
  }
  return voter;
}

function beginVote() {
  G.phase = 'vote';
  G.votes = new Map();           // voter idx -> target idx
  if (G.aiTable) G.aiTable.liveVotes = new Map();
  G.voteCandidates = null;       // Only a tie-breaker limits the list of eligible candidates.
  G.cart = null;
  G.cartResult = 0;
  G.voteRound = 1;
  G.voteOrder = aliveIdx().sort((a, b) => a - b);
  G.voteStep = 0;
  G.voteCandidate = -1;
  log('=== VOTE DAY', G.day, 'order', G.voteOrder.map((i) => G.players[i].login).join(','));
  clearTimeout(G.phaseTimer);
  emitClients('FinishBalagan');
  emitClients('BalaganTimerFinish');
  G.phaseTimer = setTimeout(botVoteStep, hasClients() ? 600 : 100);
}

// Emit a vote for every turn, including timeouts.
function recordVote(idx, target) {
  if (G.phase !== 'vote' || G.voteOrder[G.voteStep] !== idx || G.votes.has(idx)) return;
  clearTimeout(G.phaseTimer);
  const voter = G.players[idx];
  const choice = G.players[target]?.alive ? target : idx;
  G.votes.set(idx, choice);
  AI.recordLiveVote(G.aiTable, idx, choice);
  if (G.kommunistCantLeave === voter.login) G.kommunistCantLeave = '';
  broadcast('Golos', { nick: voter.login, PlayerName: G.players[choice].login });
  log('VOTE', voter.login, '->', G.players[choice].login);
  G.voteStep++;
  G.phaseTimer = setTimeout(botVoteStep, 800);
}

async function botVoteStep() {
  if (G.phase !== 'vote') return;
  const idx = G.voteOrder[G.voteStep];
  if (idx === undefined) {
    G.phaseTimer = setTimeout(sendGolosVotesResult, 1200);
    return;
  }
  const ctrl = whoControlsVote(idx);
  if (!ctrl.isBot || !ctrl.socket) {
    G.phaseTimer = setTimeout(() => recordVote(idx, idx), ctrl.socket ? 25000 : 1500);
    return;
  }
  const choice = await llmBotVote(idx);
  recordVote(idx, choice);
}

async function llmBotVote(idx) {
  const me = G.players[idx];
  let others = aliveIdx().filter((i) => i !== idx);
  if (process.env.SAFE_APP) others = others.filter((i) => G.players[i].isBot);
  if (G.voteCandidates) others = others.filter((i) => G.voteCandidates.includes(i));
  if (!others.length) return idx;
  if (process.env.LLM_VOTES === '0') return botVoteTarget(idx);

  // Recruited bots follow the Communist's target.
  if (Array.isArray(G.kommunistParty) && G.kommunistParty.includes(me.login)) {
    const kom = G.players.find((x) => x.role === 14 && x.isBot);
    if (kom) {
      if (G.votes.has(kom.index) && others.includes(G.votes.get(kom.index))) {
        return G.votes.get(kom.index);
      }
      try {
        return await AI.decideDayVote({
          seatIdx: kom.index,
          login: kom.login,
          role: kom.role,
          candidates: others,
          table: G.aiTable,
          mem: botMem(kom.index),
          allRoles: legalRolesFor(kom),
          isRevote: Boolean(G.voteCandidates),
          model: modelSpecFor(kom).id,
          lang: GAME_LANG,
        });
      } catch (_) {}
    }
  }

  try {
    return await AI.decideDayVote({
      seatIdx: idx,
      login: me.login,
      role: me.role,
      candidates: others,
      table: G.aiTable,
      mem: botMem(idx),
      allRoles: legalRolesFor(me),
      isRevote: Boolean(G.voteCandidates),
      model: modelSpecFor(me).id,
      lang: GAME_LANG,
    });
  } catch (e) { log('LLM vote failed:', e.message); }
  return botVoteTarget(idx);
}

function botVoteTarget(idx) {
  let others = aliveIdx().filter((i) => i !== idx);
  if (process.env.SAFE_APP) others = others.filter((i) => G.players[i].isBot);
  if (G.voteCandidates) others = others.filter((i) => G.voteCandidates.includes(i));
  if (!others.length) return idx;
  return others[Math.floor(Math.random() * others.length)];
}

// Keep the public transcript readable and send structured facts to bots.
function addRoomNote(text, details) {
  (G.transcript = G.transcript || []).push(text);
  if (G.transcript.length > 60) G.transcript.shift();
  const enc = encodePayload({ text, day: G.day, ...details });
  for (const p of G.players) if (p.socket && p.isBot) p.socket.emit('RoomNote', enc);
  log('NOTE:', text);
}

function announceDeaths(kind, indices) {
  const roles = indices.map(i => G.players[i].role);
  const names = indices.map((idx, i) => `#${idx + 1} (${messages.roles[roles[i]]})`).join(', ');
  const format = kind === 'vote' ? messages.voteDeaths : messages.nightDeaths;
  addRoomNote(format(G.day, names), { kind, indices, roles });
}

// The Thief's effect on the Mafia is private to that team.
function addMafiaNote(text, targetIdx) {
  (G.mafiaChatLog = G.mafiaChatLog || []).push(text);
  const enc = encodePayload({ text, kind: 'thiefBlocked', day: G.day, targetIdx });
  for (const p of G.players) {
    if (FB.has(p.role)) {
      botMem(p.index).thiefBlockedMafiaTonight = true;
      botMem(p.index).mafiaChatTonight.push(text);
      if (p.socket && p.isBot) p.socket.emit('RoomNote', enc);
    }
  }
  log('NOTE (mafia):', text);
}

function sendGolosVotesResult() {
  if (G.phase !== 'vote') return;
  const allowed = G.voteCandidates || null;
  const tally = new Map();
  for (const [, t] of G.votes) {
    if (!G.players[t] || !G.players[t].alive) continue;
    if (allowed && !allowed.includes(t)) continue;
    tally.set(t, (tally.get(t) || 0) + 1);
  }
  let bestC = -1;
  for (const [, c] of tally) if (c > bestC) bestC = c;
  let tops = [...tally].filter(([, c]) => c === bestC).map(([t]) => t);
  if (!tops.length) tops = allowed ? allowed.slice() : aliveIdx();
  if (tops.length > 3) tops = shuffle(tops.slice()).slice(0, 3);
  const alibi = G.alibiPutana || '';
  const alibiPublic = G.lawyerAlibi || '';
  if (G.votes && G.votes.size) {
    if (!Array.isArray(G.votesOfPlayers) || G.votesOfPlayers.length !== G.players.length) {
      G.votesOfPlayers = Array.from({ length: G.players.length }, () => []);
    }
    if (!G.votesByPlayerDay) G.votesByPlayerDay = new Map();
    for (const [v, t] of G.votes.entries()) {
      if (G.votesOfPlayers[v]) G.votesOfPlayers[v].push(t);
      G.votesByPlayerDay.set(`${v}:${G.day}`, t);
    }
    if (G.aiTable) AI.finalizeVoteRound(G.aiTable, { day: G.day, round: G.voteRound || 1, votesPairs: [...G.votes.entries()], eliminated: [] });
    const votes = [...G.votes];
    const totals = [...tally].sort((a, b) => b[1] - a[1]).map(([k, v]) => `#${k + 1}: ${v}`).join(', ');
    const pairs = votes.map(([v, t]) => `${v + 1}→${t + 1}`).join(', ');
    addRoomNote(messages.voteSummary(G.day, totals, pairs), { kind: 'votes', round: G.voteRound || 1, votes });
  }
  // Reveal alibis only for the players on trial.
  const alibiPutShown = (alibi && tops.some((i) => G.players[i].login === alibi)) ? alibi : '';
  const alibiLawShown = (alibiPublic && tops.some((i) => G.players[i].login === alibiPublic)) ? alibiPublic : '';
  log('=== VOTE TALLY', [...tally].map(([k, v]) => G.players[k].login + ':' + v).join(', '), '=> tops', tops.map((i) => G.players[i].login).join(', '));
  clearTimeout(G.phaseTimer);
  if (tops.length === 1) {
    const best = tops[0];
    const hasAlibi = Boolean(alibiPutShown || alibiLawShown);
    const revRoles = [hasAlibi ? 0 : G.players[best].role];
    const revSkins = [hasAlibi ? '' : skinOf(G.players[best])];
    G.voteCandidate = best;
    G.cartResult = 0;
    // Send the verdict as positional arguments with plain arrays.
    emitClients('GolosVotesResult', [G.players[best].login], alibiPutShown, alibiLawShown, revRoles, revSkins, G.day);
    if (alibiPutShown) G.aiTable.putanaAlibiIdx = best;
    if (alibiLawShown) G.aiTable.lawyerAlibiIdx = best;
    beginVerdict(hasAlibi ? [] : [best], hasClients() ? 12000 : 300);
    return;
  }
  // A tie between two or three players opens a separate ballot.
  G.phase = 'cart';
  G.cartResult = 0;
  G.voteCandidates = tops.slice();
  G.cart = { votes: new Map(), deadline: null };
  log('=== BALANCE → cart', tops.map((i) => G.players[i].login).join(', '));
  emitClients('GolosVotesResult', tops.map(i => G.players[i].login), alibiPutShown, alibiLawShown, [], [], G.day);
  const watching = hasClients();
  const cart = G.cart;
  aliveIdx().filter(i => G.players[i].isBot).forEach((idx, k) => {
    setTimeout(() => { if (G.cart === cart) botCartVote(idx); }, watching ? 2400 + k * 250 : 200 + k * 150);
  });
  cart.deadline = setTimeout(finishCart, watching ? 22000 : 6000);
}

async function botCartVote(idx) {
  if (G.phase !== 'cart' || !G.cart || G.cart.votes.has(idx)) return;
  const cart = G.cart;
  let choice = 2;
  try {
    const me = G.players[idx];
    choice = await AI.decideCartVote({
      seatIdx: idx,
      login: me.login,
      role: me.role,
      cartCandidates: G.voteCandidates || [],
      voteRound: G.voteRound || 1,
      table: G.aiTable,
      mem: botMem(idx),
      allRoles: legalRolesFor(me),
      model: modelSpecFor(me).id,
      lang: GAME_LANG,
    });
  } catch (e) { log('botCartVote LLM failed:', e.message); }
  if (G.phase !== 'cart' || !G.cart || G.cart.votes.has(idx)) return;
  if (G.cart !== cart) return;
  G.cart.votes.set(idx, choice);
  log('VOTECART', G.players[idx].login, choice);
  const vcEnc = encodePayload({ KazPomilRevote: choice, room: 'botroom', name: idx });
  emitClients('VoteCartGolos', vcEnc);
  if (aliveIdx().every((i) => G.cart.votes.has(i))) finishCart();
}

function finishCart() {
  if (G.phase !== 'cart' || !G.cart) return;
  clearTimeout(G.cart.deadline);
  const tally = new Map();
  for (const [, c] of G.cart.votes) tally.set(c, (tally.get(c) || 0) + 1);
  let max = -1; for (const [, c] of tally) if (c > max) max = c;
  const leaders = [...tally].filter(([, c]) => c === max).map(([t]) => t);
  const type = leaders.length ? (leaders.length === 1 ? leaders[0] : 3) : 2;
  log('=== VOTECART RESULT', JSON.stringify([...tally]), '→ type', type);
  G.cartResult = type;
  const cands = G.voteCandidates || [];
  const alibiLawShown = (G.lawyerAlibi && cands.some((i) => G.players[i].login === G.lawyerAlibi)) ? G.lawyerAlibi : '';
  const alibiPutShown = (G.alibiPutana && cands.some((i) => G.players[i].login === G.alibiPutana)) ? G.alibiPutana : '';
  const cNames = type === 1 ? cands.map((i) => G.players[i].login) : [];
  const cRoles = type === 1 ? cands.map((i) => ((G.players[i].login === alibiLawShown || G.players[i].login === alibiPutShown) ? 0 : G.players[i].role)) : [];
  const cSkins = type === 1 ? cands.map((i) => ((G.players[i].login === alibiLawShown || G.players[i].login === alibiPutShown) ? '' : skinOf(G.players[i]))) : [];
  emitRoom('VoteCartResult', type, cNames, cRoles, cSkins, alibiLawShown, alibiPutShown);
  if (type === 3) {
    // Record only the alibis disclosed at this trial.
    if (G.aiTable) {
      if (alibiLawShown) G.aiTable.lawyerAlibiIdx = G.players.findIndex((p) => p.login === alibiLawShown);
      if (alibiPutShown) G.aiTable.putanaAlibiIdx = G.players.findIndex((p) => p.login === alibiPutShown);
    }
    startRevote();
    return;
  }
  clearTimeout(G.phaseTimer);
  const kills = type === 1 ? cands.filter(i => ![alibiPutShown, alibiLawShown].includes(G.players[i].login)) : [];
  beginVerdict(kills, hasClients() ? 15000 : 800);
}

function beginVerdict(kills, delay) {
  G.phase = 'verdict';
  G.verdict = kills;
  // Apply a decisive verdict before any scheduled night transition.
  if (winnerAmong(G.players.filter(p => p.alive && !kills.includes(p.index)))) {
    applyVerdict();
  } else {
    G.phaseTimer = setTimeout(applyVerdict, delay);
  }
}

function applyVerdict() {
  if (G.phase !== 'verdict' || !G.verdict) return;
  const kills = G.verdict;
  G.verdict = null;
  if (kills.length) afterExecution(kills, 'vote');
  else noExecution(G.cartResult ? 'cart' : G.alibiPutana === G.players[G.voteCandidate]?.login ? 'alibi' : 'alibi-lawyer');
}

function startRevote() {
  G.voteRound = (G.voteRound || 1) + 1;
  G.votes = new Map();
  if (G.aiTable) G.aiTable.liveVotes = new Map();
  G.voteOrder = aliveIdx().sort((a, b) => a - b);
  G.voteStep = 0;
  G.cart = null;
  G.phase = 'vote';
  log('=== REVOTE ROUND', G.voteRound, 'candidates', (G.voteCandidates || []).map((i) => G.players[i].login).join(', '));
  clearTimeout(G.phaseTimer);
  G.phaseTimer = setTimeout(botVoteStep, hasClients() ? 800 : 100);
}

function noExecution(why) {
  if (G.phase === 'over') return;
  clearTimeout(G.phaseTimer);
  G.alibiPutana = ''; G.lawyerAlibi = '';
  log('=== NO EXECUTION', why || '');
  if ((why === 'alibi' || why === 'alibi-lawyer') && typeof G.voteCandidate === 'number' && G.voteCandidate >= 0) {
    addRoomNote(messages.alibi(G.day, G.voteCandidate + 1), { kind: 'noExecution', reason: why });
  } else {
    addRoomNote(messages.noExecution(G.day), { kind: 'noExecution', reason: why });
  }
  G.phase = 'night_start_pending';
  if (checkWin()) return;
  const hasApp = hasClients();
  const nightDelay = process.env.NIGHT_ENTRY_MS !== undefined
    ? Number(process.env.NIGHT_ENTRY_MS)
    : (!hasApp ? 600 : (G.cartResult === 2 ? 1500 : 7500));
  G.phaseTimer = setTimeout(beginNight, nightDelay);
}

function afterExecution(idx, why) {
  if (G.phase === 'over') return;
  clearTimeout(G.phaseTimer);
  G.alibiPutana = ''; G.lawyerAlibi = '';
  const kills = (Array.isArray(idx) ? idx : [idx]).filter((i) => i >= 0 && i < G.players.length);
  const dead = kills.filter((i) => G.players[i].alive);
  log('=== EXECUTION', dead.map((i) => G.players[i].login + '(' + ROLE_NAME[G.players[i].role] + ')').join(', ') || String(idx), why || '');
  for (const i of dead) {
    G.players[i].alive = false;
    if (G.aiTable) AI.recordDeath(G.aiTable, { idx: i, day: G.day, cause: 'vote', role: G.players[i].role });
  }
  restoreDeadTwofaceVisibility();
  if (G.twoface === 2) setTimeout(restoreDeadTwofaceVisibility, 4500);
  if (dead.length && G.aiTable && G.aiTable.votesByDay.length) {
    const lastV = G.aiTable.votesByDay[G.aiTable.votesByDay.length - 1];
    if (lastV.day === G.day) lastV.eliminated = dead.slice();
  }
  if (dead.length) announceDeaths('vote', dead);
  const hasApp = hasClients();
  const nightDelay = process.env.NIGHT_ENTRY_MS !== undefined
    ? Number(process.env.NIGHT_ENTRY_MS)
    : (!hasApp ? 600 : (G.cartResult === 1 ? 13500 : 7500));
  const lwBase = (hasApp && process.env.NIGHT_ENTRY_MS === undefined) ? (nightDelay + 600) : 1000;
  for (const i of dead) setTimeout(() => botLastWord(i, 'vote'), lwBase + Math.random() * 600);
  G.phase = 'night_start_pending';
  broadcast('VoteResult', { day: G.day, eliminated: dead.length === 1 ? dead[0] : dead, role: dead.length === 1 ? G.players[dead[0]].role : 0, tally: {} });
  if (G.bench) G.bench.persist({ status: 'running', daysPlayed: G.day, players: G.players, aiTable: G.aiTable, nightEvents: G.nightEvents });
  // Sending a speech here would advance the first turn of the next day.
  if (checkWin()) return;
  G.phaseTimer = setTimeout(beginNight, nightDelay);
}

function winnerAmong(alive) {
  if (alive.some(p => p.role === 5)) return alive.length <= 2 ? 'maniac' : null;
  const mafia = alive.filter((p) => MAFIA_WIN.has(p.role)).length;
  const civil = alive.length - mafia;
  if (mafia === 0) return 'mirn';
  if (mafia >= civil) return 'mafia';
  return null;
}

function checkWin() {
  const winner = winnerAmong(G.players.filter(p => p.alive));
  if (!winner) return false;
  gameOver(winner);
  return true;
}
function gameOver(winner) {
  G.phase = 'over';
  G.lastWinner = winner;
  if (G.bench) {
    G.bench.finalize({
      status: 'completed',
      winner,
      daysPlayed: G.day || 1,
      players: G.players,
      aiTable: G.aiTable,
      nightEvents: G.nightEvents,
    });
  }
  log('=== GAME OVER winner=', winner, 'players', G.players.map((p) => p.login + ':' + ROLE_NAME[p.role] + (p.alive ? '' : '†')).join(', '));
  clearTimeout(G.phaseTimer); clearTimeout(G.speechTimer);
  const code = winner === 'mafia' ? 31 : winner === 'maniac' ? 33 : 32;
  const isWinner = (p) => (winner === 'mafia' ? MAFIA_WIN.has(p.role) : winner === 'maniac' ? p.role === 5 : (!MAFIA_WIN.has(p.role) && p.role !== 5));
  const winPlayers = G.players.filter(isWinner);
  const winNames = winPlayers.map((p) => p.login);
  const winRoles = winPlayers.map((p) => p.role);
  const winSkins = winPlayers.map(skinOf);
  emitClients('ResultMatch', code, winNames, winRoles, winSkins);
  const result = encodePayload({ winner, players: G.players.map(({ login, role, alive }) => ({ login, role, alive })) });
  for (const p of G.players) {
    if (p.isBot) p.socket?.emit('EndGame', result);
    else emitGame(p.socket, 'EndGame', 0, 0, isWinner(p) ? 'Win' : 'Lose', false);
  }
}

function beginNight() {
  G.phase = 'night';
  G.cartResult = 0;
  G.night = { heal: null, check: null, donSearch: null, putana: null, putanaBy: null, maniac: null, acted: new Set(), actedAt: new Map(), mafiaVotes: new Map(), resolving: false,
    rob: null, twofaceCheck: null, twofaceKill: null, twofaceAwokeIdx: undefined, vamp: null, ninja: null, lawyer: null, kommunist: null, hunter: null, unstoppable: false,
    vampSyncPending: 0 };
  G.shurikenNight = '';
  G.vampInfected = '';
  G.lawyerAlibi = '';
  G.nightTargets = {};
  if (G.aiTable) {
    G.aiTable.day = G.day;
    G.aiTable.vorRobIdx = -1;
    G.aiTable.lawyerAlibiIdx = -1;
    G.aiTable.putanaAlibiIdx = -1;
    G.aiTable.unstoppableLastNight = false;
  }
  for (const p of G.players) {
    const m = botMem(p.index);
    m.mafiaChatTonight = [];
    m.mafiaVotesTonight = new Map();
    m.thiefBlockedMafiaTonight = false;
    m.tonightAlibiIdx = -1;
    m.teamAlibiIdx = -1;
  }
  G.night.startedAt = Date.now();
  G.night.queue = [];
  G.night.gate = aliveIdx().some((i) => G.players[i].role === 10);
  G.night.hadGate = G.night.gate;
  G.night.gateOpenedAt = G.night.gate ? 0 : G.night.startedAt;
  G.night.deadThief = !G.night.gate && G.players.some((p) => p.role === 10);
  G.night.earliestResolve = G.night.startedAt + Number(process.env.NIGHT_DISCUSSION_MS || 12000);
  log('=== NIGHT', G.day, 'active:', aliveIdx().filter((i) => NIGHT_STAGE[G.players[i].role] !== undefined || FB.has(G.players[i].role)).map((i) => G.players[i].login + ':' + ROLE_NAME[G.players[i].role]).join(', '));
  broadcast('NightStart', { day: G.day, alive: aliveIdx() });
  // Wait for a living Thief before opening Mafia chat.
  if (!G.night.gate) setTimeout(openMafiaChat, 1200);
  clearTimeout(G.phaseTimer);
  // Give connected players time to enter the night phase and act.
  G.phaseTimer = setTimeout(() => { log('night timeout — resolve with what we have'); resolveNight(); }, 120000);
  // Release the queue if the Thief disconnects or times out.
  const night = G.night;
  if (night.gate) night.thiefTimer = setTimeout(() => {
    if (G.phase !== 'night' || G.night !== night || !night.gate) return;
    night.gate = false;
    night.gateOpenedAt = Date.now();
    const thief = G.players.find(p => p.role === 10 && p.alive);
    if (thief) night.acted.add(thief.index);
    broadcast('NightAct', { room: 'botroom', PlayerName: '', Etap: 61 });
    nightPump();
    openMafiaChat();
    checkNightComplete();
  }, 40000);
  if (!night.gate) checkNightComplete();
}

// Notify the infected player immediately and allies after their pending checks.
function scheduleVampClientSync(vampPl, tIdx, infected, outRole, outSkin) {
  const nightRef = G.night;
  const tgtPl = G.players[tIdx];
  if (!nightRef || !tgtPl) return;
  const tName = tgtPl.login;

  const sendPair = (sock, rVal, sVal, label) => {
    if (!sock || G.phase !== 'night' || G.night !== nightRef) return;
    nightRef.vampSyncPending = (nightRef.vampSyncPending || 0) + 1;
    emitGame(sock, 'NightAct', encodePayload({ room: 'botroom', PlayerName: tName, Etap: 92 }));
    setTimeout(() => {
      nightRef.vampSyncPending = Math.max(0, (nightRef.vampSyncPending || 1) - 1);
      if (G.phase !== 'night' || G.night !== nightRef) return;
      emitGame(sock, 'NightActResult', [tName], [rVal], [sVal]);
      log('→ VAMP SYNC', label, '→', tName, 'infected=' + infected);
    }, 150);
  };

  // A human Civilian needs the result before their next turn.
  if (infected && !tgtPl.isBot && tIdx !== vampPl.index && tgtPl.socket) {
    sendPair(tgtPl.socket, 2, 'mirn.jpg', 'victim');
  }

  for (const ally of G.players) {
    if (ally.isBot || !ally.socket || ally === vampPl || !FB.has(ally.role)) continue;
    scheduleAllySync(ally);
  }

  async function scheduleAllySync(ally) {
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const current = () => G.phase === 'night' && G.night === nightRef && ally.socket;
    nightRef.vampSyncPending++;
    try {
      let readyAt;
      if (!ally.alive || ally.role === 1) {
        const delay = process.env.FAST_VAMP_SYNC === '1' ? 150 : (nightRef.hadGate ? 4500 : 6500);
        readyAt = nightRef.gateOpenedAt + delay;
      } else {
        // Let the Don or Hunter finish receiving the previous result.
        const deadline = nightRef.startedAt + 90000;
        while (current() && !nightRef.acted.has(ally.index) && Date.now() < deadline) await sleep(250);
        if (!current() || !nightRef.acted.has(ally.index)) return;
        const doneAt = nightRef.actedAt.get(ally.index) || Date.now();
        readyAt = doneAt + ([6, 15].includes(ally.role) ? 3400 : 600);
      }
      if (readyAt > Date.now()) await sleep(readyAt - Date.now());
      if (current()) sendPair(ally.socket, outRole, outSkin, `ally(${ROLE_NAME[ally.role]})`);
    } finally {
      nightRef.vampSyncPending--;
    }
  }
}

// Drain pending night actions one at a time with a short pause.
function nightPump() {
  if (G.phase !== 'night' || !G.night || G.night.gate) return;
  if (G.night.pumpTimer) return;
  if (!G.night.queue || !G.night.queue.length) return;
  G.night.pumpTimer = setTimeout(() => {
    G.night.pumpTimer = null;
    if (G.phase !== 'night' || !G.night || G.night.gate) return;
    const it = G.night.queue.shift();
    if (it) { it.p.__pumped = true; handle(it.socket, it.ev, it.p); }
    nightPump();
  }, Number(process.env.NIGHT_GAP_MS || 1200) + Math.floor(Math.random() * 1200));
}

function socketPlayer(socket) { return G.players.find((x) => x.socket === socket); }

function sendSheriffResult(pl, t) {
  const tgt = G.players[t];
  const isM = FB.has(tgt.role) || (tgt.role === 9 && G.twoface === 2);
  const m = botMem(pl.index);
  m.sheriffChecks.push({ day: G.day, targetIdx: t, isMafia: isM });
  if (isM) m.knownMafia.add(t); else m.knownClear.add(t);
  if (pl.socket) {
    if (isM) pl.socket.emit('NightActResult', [tgt.login], [1], [skinOf(tgt)]);
    else pl.socket.emit('NightActResult', [], [], []);
  }
  log('SHERIFF RESULT', tgt.login, isM ? 'Mafia' : 'not Mafia');
}
function sendDonResult(pl, t) {
  const tgt = G.players[t];
  const isAct = ACTIVE_GOOD.has(tgt.role);
  const isTeamVisible = FB.has(tgt.role) || (tgt.role === 9 && G.twoface === 2);
  const memRole = isAct ? tgt.role : 0;
  const outRole = isAct ? tgt.role : (isTeamVisible ? tgt.role : 0);
  const outSkin = (isAct || isTeamVisible) ? skinOf(tgt) : 'mirn.jpg';
  const m = botMem(pl.index);
  m.donChecks.push({ day: G.day, targetIdx: t, role: memRole });
  m.mafiaChatHistory.push(messages.donResult(G.day, t + 1, memRole));
  if (pl.socket) pl.socket.emit('NightActResult', [tgt.login], [outRole], [outSkin]);
  log('DON RESULT', tgt.login, isAct ? ROLE_NAME[tgt.role] : 'no active role');
}

function checkNightComplete() {
  if (G.phase !== 'night' || !G.night || G.night.gate || G.night.resolving) return;
  const alive = aliveIdx();
  const needAct = alive.filter((i) => G.players[i].socket && NIGHT_STAGE[G.players[i].role] !== undefined && !G.night.acted.has(i));
  const needVote = alive.filter((i) => G.players[i].socket && FB.has(G.players[i].role) && !G.night.mafiaVotes.has(i));
  if (needAct.length === 0 && needVote.length === 0) {
    G.night.resolving = true;
    const minResolveAt = G.night.earliestResolve;
    const wait = Math.max(1500, minResolveAt - Date.now());
    log('all night actions received → resolve in', wait, 'ms');
    clearTimeout(G.phaseTimer);
    G.phaseTimer = setTimeout(resolveNight, wait);
  }
}

function openMafiaChat() {
  if (G.phase !== 'night' || !G.night || G.night.mafiaChatOpened || G.night.gate) return;
  G.night.mafiaChatOpened = true;
  G.mafiaChatLog = [];
  log('=== MAFIA CHAT open');
  scheduleMafiaChat();
  clearTimeout(G.night.voteOpenTimer);
  G.night.voteOpenTimer = setTimeout(() => {
    if (G.phase !== 'night') return;
    G.night.mafiaVoteOpen = true;
    for (const p of G.players) if (p.socket && FB.has(p.role) && p.alive && p.isBot) p.socket.emit('MafiaVoteOpen', encodePayload({}));
    log('=== MAFIA VOTE open');
  }, Number(process.env.MAFIA_DISCUSS_MS || 35000));
}

function scheduleMafiaChat() {
  const nightRef = G.night;
  const bots = G.players.filter((p) => FB.has(p.role) && p.alive && p.isBot);
  if (!bots.length || !nightRef) return;
  const discussMs = Number(process.env.MAFIA_DISCUSS_MS || 35000);
  const chatDeadline = Date.now() + Math.max(4000, discussMs - 2000);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // Each bot hears the previous message before choosing its own reply.
  (async () => {
    const blocked = bots.some((b) => botMem(b.index).thiefBlockedMafiaTonight);
    await sleep(1100 + Math.floor(Math.random() * 600));
    if (G.phase !== 'night' || G.night !== nightRef || nightRef.mafiaHumanSpoke) return;

    const intelBots = bots.filter((p) => (p.role === 13 || p.role === 6 || p.role === 11) && nightRef.rob !== p.index);
    const others = shuffle(bots.filter((p) => !intelBots.includes(p)));

    let order;
    if (blocked) {
      // Unblocked informants still share their findings after a failed attack.
      const extra = others.slice(0, intelBots.length ? 1 : Math.min(2, others.length));
      order = [...intelBots, ...extra];
    } else if (others.length && intelBots.length) {
      // An ordinary Mafia member opens the discussion before the reports.
      order = [others[0], ...intelBots, ...others.slice(1)];
    } else if (intelBots.length) {
      order = intelBots.slice();
    } else {
      order = others.slice(0, Math.min(3, others.length));
    }
    const maxLines = Math.max(3, intelBots.length + 1);
    if (order.length > maxLines) order = order.slice(0, maxLines);

    for (let i = 0; i < order.length; i++) {
      const m = order[i];
      if (G.phase !== 'night' || G.night !== nightRef || nightRef.mafiaHumanSpoke || !m.alive) return;
      if (Date.now() > chatDeadline) return;

      // Wait briefly for queued checks before asking for a report.
      if ((m.role === 6 || m.role === 11 || m.role === 13) && nightRef.rob !== m.index) {
        const waitEnd = Math.min(chatDeadline - 1200, Date.now() + 4500);
        while (G.phase === 'night' && G.night === nightRef && !nightRef.acted.has(m.index) && Date.now() < waitEnd) {
          await sleep(350);
          if (nightRef.mafiaHumanSpoke) return;
        }
      }
      if (G.phase !== 'night' || G.night !== nightRef || nightRef.mafiaHumanSpoke || !m.alive) return;
      if (Date.now() > chatDeadline) return;

      await botMafiaChatLine(m);
      if (i + 1 < order.length) {
        await sleep(1600 + Math.floor(Math.random() * 900));
      }
    }
  })();
}

async function botMafiaChatLine(m) {
  if (G.phase !== 'night' || !m.alive) return;
  try {
    const text = await AI.decideMafiaChatLine({
      seatIdx: m.index,
      login: m.login,
      role: m.role,
      table: G.aiTable,
      mem: botMem(m.index),
      allRoles: legalRolesFor(m),
      mafiaChatLog: G.mafiaChatLog || [],
      model: modelSpecFor(m).id,
      lang: GAME_LANG,
    });
    if (G.phase !== 'night' || !text) return;
    log('MAFIA', m.login, ':', text);
    const msg = { author: String(m.index + 1), PlayerName: m.login, colorNick: '[#ffff80]', message: text, room: 'botroom' };
    for (const q of G.players) {
      if (FB.has(q.role)) {
        const qm = botMem(q.index);
        qm.mafiaChatTonight.push(`#${m.index + 1}: ${text}`);
        AI.parseMafiaChatIntel(qm, m.role, text, G.players.length);
        if (q.socket) emitGame(q.socket, 'NewMessageMafii', encodePayload(msg));
      }
    }
    (G.mafiaChatLog = G.mafiaChatLog || []).push(`#${m.index + 1}: ${text}`);
    recordNightEvent({ kind: 'mafia_chat', action: 'mafia_chat', actorIdx: m.index, extra: { text } });
  } catch (e) { log('botMafiaChatLine LLM failed:', e.message); }
}

async function botMafiaReply(m, userText) {
  if (G.phase !== 'night' || !m.alive) return;
  try {
    const text = await AI.decideMafiaChatLine({
      seatIdx: m.index,
      login: m.login,
      role: m.role,
      table: G.aiTable,
      mem: botMem(m.index),
      allRoles: legalRolesFor(m),
      mafiaChatLog: G.mafiaChatLog || [],
      replyToText: userText,
      model: modelSpecFor(m).id,
      lang: GAME_LANG,
    });
    if (G.phase !== 'night' || !text) return;
    log('MAFIA-REPLY', m.login, ':', text);
    const msg = { author: String(m.index + 1), PlayerName: m.login, colorNick: '[#ffff80]', message: text, room: 'botroom' };
    for (const q of G.players) {
      if (FB.has(q.role)) {
        const qm = botMem(q.index);
        qm.mafiaChatTonight.push(`#${m.index + 1}: ${text}`);
        AI.parseMafiaChatIntel(qm, m.role, text, G.players.length);
        if (q.socket) emitGame(q.socket, 'NewMessageMafii', encodePayload(msg));
      }
    }
    (G.mafiaChatLog = G.mafiaChatLog || []).push(`#${m.index + 1}: ${text}`);
    recordNightEvent({ kind: 'mafia_chat', action: 'mafia_chat', actorIdx: m.index, extra: { text } });
  } catch (e) { log('botMafiaReply LLM failed:', e.message); }
}

async function botLastWord(idx, cause = 'vote') {
  if (G.phase === 'over') return;
  const pl = G.players[idx];
  if (!pl || !pl.isBot) return;
  try {
    const text = await AI.decideLastWord({
      seatIdx: idx,
      login: pl.login,
      role: pl.role,
      table: G.aiTable,
      mem: botMem(idx),
      allRoles: legalRolesFor(pl),
      cause,
      model: modelSpecFor(pl).id,
      lang: GAME_LANG,
    });
    if (!text || G.phase === 'over') return;
    log('LASTWORD', pl.login, ':', text);
    const m = { text, author: pl.login, authorInc: messages.seat(pl.index + 1), room: 'botroom' };
    broadcast('LastSpeech', m);
    (G.transcript = G.transcript || []).push(`${pl.index + 1} (${messages.lastWord}): ${text}`);
    if (G.aiTable) AI.recordSpeech(G.aiTable, { day: G.day, speakerIdx: pl.index, text, kind: 'lastword' });
  } catch (e) { log('botLastWord LLM failed:', e.message); }
}

function resolveNight() {
  if (G.phase !== 'night') return;
  const n = G.night;
  if (n.vampSyncPending > 0 && Date.now() < n.startedAt + 120000) {
    clearTimeout(G.phaseTimer);
    G.phaseTimer = setTimeout(resolveNight, 400);
    return;
  }
  clearTimeout(n.thiefTimer);
  clearTimeout(n.voteOpenTimer);
  clearTimeout(n.pumpTimer);
  G.shuriken = G.shuriken || {};
  // Resolve the Mafia vote by tallying targets.
  let victim = -1;
  if (n.mafiaVotes.size) {
    const tally = new Map();
    for (const [, t] of n.mafiaVotes) tally.set(t, (tally.get(t) || 0) + 1);
    let bc = -1;
    for (const [, c] of tally) if (c > bc) bc = c;
    const tops2 = [...tally].filter(([, c]) => c === bc).map(([t]) => t);
    victim = tops2[Math.floor(Math.random() * tops2.length)];
    log('mafia vote tally', [...tally].map(([k, v]) => G.players[k].login + ':' + v).join(', '), '→ victim', G.players[victim] && G.players[victim].login);
  }
  // Night actions
  const pTarget = (n.putana !== null && n.putana !== undefined) ? n.putana : -1;
  const pBy = (n.putanaBy !== null && n.putanaBy !== undefined) ? n.putanaBy : -1;
  const rob = (n.rob !== null && n.rob !== undefined) ? n.rob : -1;
  const robRole = rob >= 0 ? G.players[rob].role : -1;
  const robBlocks = (role) => robRole === role;
  const mafiaBlocked = rob >= 0 && FB.has(robRole);   // A robbed ally blocks the team attack.
  const deaths = [];
  const kill = (i, why) => { if (i >= 0 && G.players[i].alive && !deaths.includes(i)) { G.players[i].alive = false; deaths.push(i); log('KILLED by ' + why + ':', G.players[i].login, ROLE_NAME[G.players[i].role]); } };
  const healed = new Set();
  if (!robBlocks(3) && n.heal !== null && n.heal !== undefined) healed.add(n.heal);
  if (!robBlocks(7) && pTarget >= 0) healed.add(pTarget);
  if (!robBlocks(5) && n.maniac !== null && n.maniac !== undefined && n.maniac >= 0 && G.players[n.maniac].role === 5) healed.add(n.maniac);
  const immune = (i) => G.players[i].role === 8;
  // A successful Hunter guess makes the Mafia attack unstoppable.
  if (victim >= 0) {
    let outcome = 'killed';
    if (n.unstoppable) { kill(victim, 'mafia-unstoppable'); outcome = 'unstoppable'; }
    else if (mafiaBlocked) { log('Mafia attack blocked by theft from ally', G.players[rob].login); outcome = 'blocked'; }
    else if (immune(victim)) { log('IMMORTAL immune (mafia):', G.players[victim].login); outcome = 'immune'; }
    else if (healed.has(victim)) { log('healed from mafia:', G.players[victim].login); outcome = 'healed'; }
    else { kill(victim, 'mafia'); outcome = 'killed'; }
    recordNightEvent({ kind: 'night_res', action: 'mafia_shot', targetIdx: victim, extra: { outcome } });
  }
  // The Maniac can spend a turn healing instead of attacking.
  if (n.maniac !== null && n.maniac !== undefined && n.maniac >= 0 && !robBlocks(5)) {
    const mk = n.maniac;
    if (G.players[mk].role === 5) log('maniac self-heal (bandage):', G.players[mk].login);
    else if (immune(mk)) log('IMMORTAL immune (maniac):', G.players[mk].login);
    else if (healed.has(mk)) log('healed from maniac:', G.players[mk].login);
    else kill(mk, 'maniac');
  }
  // Two-Face gains a separate attack the night after finding the Mafia.
  if (n.twofaceKill !== null && n.twofaceKill !== undefined && !robBlocks(9)) {
    const tf = n.twofaceKill;
    if (immune(tf)) log('IMMORTAL immune (twoface):', G.players[tf].login);
    else if (healed.has(tf)) log('healed from twoface:', G.players[tf].login);
    else kill(tf, 'twoface');
  }
  // The second shuriken kills. Theft cannot stop the Ninja.
  if (n.ninja !== null && n.ninja !== undefined && n.ninja >= 0) {
    const nl = G.players[n.ninja].login;
    G.shuriken[nl] = (G.shuriken[nl] || 0) + 1;
    G.shurikenNight = nl;
    log('SHURIKEN →', nl, 'count', G.shuriken[nl]);
    if (G.shuriken[nl] >= 2 && !immune(n.ninja)) kill(n.ninja, 'ninja shuriken');
  }
  // Only a surviving Vampire can infect a Civilian.
  const vampAliveAfterNight = G.players.some((p) => p.role === 11 && p.alive && !deaths.includes(p.index));
  if (n.vamp !== null && n.vamp !== undefined && !robBlocks(11)) {
    const vp = G.players[n.vamp];
    if (vp.role === 2 && !deaths.includes(n.vamp) && vampAliveAfterNight) {
      G.vampInfected = vp.login;
      log('VAMP infected', vp.login);
    } else if (vp.role === 2 && !vampAliveAfterNight) {
      log('VAMP died on same night → infection cleared for', vp.login);
      if (!vp.isBot && vp.socket) {
        const sock = vp.socket;
        try { sock.emit('NightAct', encodePayload({ room: 'botroom', PlayerName: vp.login, Etap: 92 })); } catch (_) {}
        setTimeout(() => {
          if (G.phase !== 'over') { try { sock.emit('NightActResult', [vp.login], [0], ['mirn.jpg']); } catch (_) {} }
        }, 120);
        setTimeout(() => {
          if (G.phase !== 'over') { try { sock.emit('NightActResult', [vp.login], [2], ['mirn.jpg']); } catch (_) {} }
        }, 200);
      }
    } else log('VAMP bite no effect (role ' + vp.role + '):', vp.login);
  }
  // Keep the Lawyer's alibi hidden until trial.
  if (n.lawyer !== null && n.lawyer !== undefined && !robBlocks(13)) { G.lawyerAlibi = G.players[n.lawyer].login; log('LAWYER alibi →', G.lawyerAlibi); }
  // Party membership is private. New recruits must stay through one vote.
  if (n.kommunist !== null && n.kommunist !== undefined && !robBlocks(14)) {
    const kl = G.players[n.kommunist].login;
    if (!G.kommunistParty.includes(kl)) G.kommunistParty.push(kl);
    G.kommunistCantLeave = kl;
    botMem(n.kommunist).inKommunistParty = true;
    log('COMMUNIST party +', kl);
  }
  // The Pathfinder receives visit logs and transforms every second night.
  if (G.players.some((p) => p.role === 16)) {
    const lvl = G.pathfinderLevel || 1;
    const traceLines = [];
    const addMove = (actorIdx, targetIdx) => {
      if (actorIdx >= 0 && targetIdx >= 0) traceLines.push(messages.visit(actorIdx + 1, targetIdx + 1));
    };
    const docPl = G.players.find((p) => p.role === 3);
    if (!robBlocks(3) && docPl && n.heal !== null && n.heal !== undefined) addMove(docPl.index, n.heal);
    if (!robBlocks(4) && n.check && n.check.from >= 0 && n.check.target >= 0) addMove(n.check.from, n.check.target);
    if (!robBlocks(7) && pBy >= 0 && pTarget >= 0) addMove(pBy, pTarget);
    const thiefPl = G.players.find((p) => p.role === 10);
    if (thiefPl && rob >= 0) addMove(thiefPl.index, rob);
    const komPl = G.players.find((p) => p.role === 14);
    if (!robBlocks(14) && komPl && n.kommunist !== null && n.kommunist !== undefined) addMove(komPl.index, n.kommunist);
    if (lvl >= 2) {
      const donPl = G.players.find((p) => p.role === 6);
      if (!robBlocks(6) && donPl && n.donSearch !== null && n.donSearch !== undefined) addMove(donPl.index, n.donSearch);
      const vampPl = G.players.find((p) => p.role === 11);
      if (!robBlocks(11) && vampPl && n.vamp !== null && n.vamp !== undefined) addMove(vampPl.index, n.vamp);
      const ninjaPl = G.players.find((p) => p.role === 12);
      if (ninjaPl && n.ninja !== null && n.ninja !== undefined) addMove(ninjaPl.index, n.ninja);
      const lawPl = G.players.find((p) => p.role === 13);
      if (!robBlocks(13) && lawPl && n.lawyer !== null && n.lawyer !== undefined) addMove(lawPl.index, n.lawyer);
      const huntPl = G.players.find((p) => p.role === 15);
      if (!robBlocks(15) && huntPl && n.hunter !== null && n.hunter !== undefined) addMove(huntPl.index, n.hunter);
    }
    if (lvl >= 3) {
      const manPl = G.players.find((p) => p.role === 5);
      if (!robBlocks(5) && manPl && n.maniac !== null && n.maniac !== undefined) addMove(manPl.index, n.maniac);
      const tfPl = G.players.find((p) => p.role === 9);
      if (!robBlocks(9) && tfPl && n.twofaceCheck !== null && n.twofaceCheck !== undefined) addMove(tfPl.index, n.twofaceCheck);
      if (!robBlocks(9) && tfPl && n.twofaceKill !== null && n.twofaceKill !== undefined) addMove(tfPl.index, n.twofaceKill);
      if (victim >= 0 && !mafiaBlocked) traceLines.push(messages.shot(victim + 1));
    }
    const entry = traceLines.length ? traceLines.join('\n') : messages.noMovement;
    (G.pathfinderInfo = G.pathfinderInfo || []).push(entry);
    for (const pf of G.players) {
      if (pf.role === 16) {
        const report = entry.replace(/\n/g, '; ');
        botMem(pf.index).pathfinderLogs.push(report);
        if (pf.socket && pf.isBot) {
          pf.socket.emit('RoomNote', encodePayload({
            kind: 'pathfinder', day: G.day, entry: report, text: `[${messages.roles[16]}]: ${report}`,
          }));
        }
      }
    }
    // Prefer recent vote targets, falling back to town players.
    if (G.day % 2 === 0) {
      for (const pf of G.players) {
        if (pf.role !== 16 || !pf.alive || deaths.includes(pf.index)) continue;
        const recentVoted = [];
        if (G.votesByPlayerDay) {
          for (const d of [G.day, G.day - 1]) {
            const vt = G.votesByPlayerDay.get(`${pf.index}:${d}`);
            if (typeof vt === 'number' && vt >= 0 && vt < G.players.length && vt !== pf.index && G.players[vt].alive && !deaths.includes(vt) && !recentVoted.includes(vt)) {
              recentVoted.push(vt);
            }
          }
        }
        let wolfTarget = -1;
        if (recentVoted.length) {
          wolfTarget = recentVoted[Math.floor(Math.random() * recentVoted.length)];
        } else {
          const fallbackPool = G.players
            .filter((p) => p.index !== pf.index && p.alive && !deaths.includes(p.index) && !MAFIA_WIN.has(p.role) && p.role !== 5 && p.role !== 8);
          const pureMirn = fallbackPool.filter((p) => p.role === 2).map((p) => p.index);
          const fallbackMirn = pureMirn.length ? pureMirn : fallbackPool.map((p) => p.index);
          if (fallbackMirn.length) wolfTarget = fallbackMirn[Math.floor(Math.random() * fallbackMirn.length)];
        }
        if (wolfTarget >= 0) {
          log('PATHFINDER WOLF BITE →', G.players[wolfTarget].login, '(1-based #' + (wolfTarget + 1) + ')');
          emitRoom('PathfinderBite', wolfTarget + 1);
          const wolfImmune = immune(wolfTarget);
          if (wolfImmune) log('IMMORTAL immune (pathfinder-wolf):', G.players[wolfTarget].login);
          else kill(wolfTarget, 'pathfinder-wolf');
          recordNightEvent({ kind: 'night_res', action: 'pathfinder_wolf', actorIdx: pf.index, targetIdx: wolfTarget, extra: { immune: wolfImmune } });
        }
      }
    }
  }
  // The Escort's target dies with the Escort unless immune.
  if (!robBlocks(7) && pBy >= 0 && pTarget >= 0 && deaths.includes(pBy) && !deaths.includes(pTarget)) {
    if (immune(pTarget)) log('IMMORTAL immune (Escort target):', G.players[pTarget].login);
    else kill(pTarget, 'Escort target');
  }
  G.alibiPutana = (pTarget >= 0 && !robBlocks(7)) ? G.players[pTarget].login : '';
  Object.assign(G.prevTargets || (G.prevTargets = {}), G.nightTargets || {});
  G.vorRob = rob >= 0 ? G.players[rob].login : '';
  G.medHeal = (n.heal !== null && n.heal !== undefined) ? G.players[n.heal].login : '';
  G.putanaHeal = (pTarget >= 0 && !robBlocks(7)) ? G.players[pTarget].login : '';
  log('=== NIGHT RESULT day', G.day, 'deaths=', deaths.map((i) => G.players[i].login).join(',') || 'none', 'heal', n.heal, 'check', n.check, 'escort', n.putana, 'alibi for', G.alibiPutana || '—', 'donSearch', n.donSearch, 'maniac', n.maniac, 'rob', G.vorRob || '—', 'vamp', G.vampInfected || '—', 'lawyer', G.lawyerAlibi || '—', 'twoface', G.twoface, 'unstoppable', !!n.unstoppable);
  if (G.aiTable) {
    for (const d of deaths) AI.recordDeath(G.aiTable, { idx: d, day: G.day, cause: 'night', role: G.players[d].role });
    G.aiTable.nightDeathsByDay.set(G.day, deaths.slice());
    G.aiTable.vorRobIdx = (rob >= 0 && G.players[rob].alive) ? rob : -1;
    // Keep alibis and party membership private until the relevant phase.
    G.aiTable.lawyerAlibiIdx = -1;
    G.aiTable.putanaAlibiIdx = -1;
    G.aiTable.shurikenIdxs = new Set(
      Object.keys(G.shuriken || {})
        .filter((k) => G.shuriken[k] === 1)
        .map((nm) => G.players.findIndex((x) => x.login === nm))
        .filter((i) => i >= 0 && G.players[i].alive)
    );
  }
  if (deaths.length) announceDeaths('night', deaths);
  recordNightEvent({
    kind: 'night_res',
    action: 'night_summary',
    extra: {
      deaths: deaths.map((i) => ({ idx: i, login: G.players[i].login, roleId: G.players[i].role })),
    },
  });
  G.nightDead = deaths.filter((i) => G.players[i].isBot);
  broadcast('NightResult', { day: G.day, deaths });
  // Announce the awakened Two-Face to allies and resolve the team attack.
  const tfPl = G.players[n.twofaceAwokeIdx];
  if (tfPl?.alive) {
    for (const pl of G.players) {
      if (!pl.isBot && FB.has(pl.role)) pl.socket?.emit('NightActResult', [tfPl.login], [9], ['twoface.jpg']);
    }
  }
  if (victim >= 0 && !mafiaBlocked) sendNightMove(null, 8, G.players[victim]);
  // The dawn message carries six positional values, including the roles of the dead.
  const deadNames = deaths.map((i) => G.players[i].login);
  const deadRoles = deaths.map((i) => G.players[i].role);
  const deadSkins = deaths.map((i) => skinOf(G.players[i]));
  const shurikenIcons = G.players.filter((p) => p.alive && G.shuriken && G.shuriken[p.login] === 1).map((p) => p.login);
  for (const pl of G.players) {
    if (pl.isBot) continue;
    const pfArg = pl.role === 16 ? (G.pathfinderInfo || []) : null;
    emitGame(pl.socket, 'DiePlayersNight', deadNames, shurikenIcons, G.shurikenNight || '', deadRoles, deadSkins, pfArg);
    if (G.twoface === 2 && pl.role === 9 && !pl.alive) setTimeout(restoreDeadTwofaceVisibility, 13500);
  }
  for (const s of G.viewers) emitGame(s, 'DiePlayersNight', deadNames, shurikenIcons, G.shurikenNight || '', deadRoles, deadSkins, null);
  if (checkWin()) return;
  G.day++;
  if (G.bench) G.bench.persist({ status: 'running', daysPlayed: G.day, players: G.players, aiTable: G.aiTable, nightEvents: G.nightEvents });
  if (G.aiTable) AI.startNewDayTable(G.aiTable, G.day);
  G.phase = 'speech';
  // Allow time to enter the next day when humans are connected.
  prepareSpeeches(hasClients() ? 21000 : 800);
}

httpServer.listen(PORT, process.env.BOT_HOST || '127.0.0.1', () => log(`BOT GAME SERVER listening on :${httpServer.address().port} (path /new), max ${MAX}`));
