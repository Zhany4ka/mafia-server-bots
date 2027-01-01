'use strict';
// Run one Socket.IO connection per bot.
const { io } = require('socket.io-client');
const { encodePayload, decodePayload } = require('./codec');
const { BOT_NAMES, normalizeBotModels, getModelForBot, normalizeLang } = require('./tools/models');
const { messagesFor } = require('./tools/server-i18n');
const AI = require('./ai');

const { FB, getRoleName, getPaintName } = AI;

const N = Number(process.env.BOT_COUNT || (Number(process.env.MAX_PLAYERS || 10) - Number(process.env.REAL_PLAYERS || 0)));
if (!Number.isInteger(N) || N < 1 || N > BOT_NAMES.length) throw new Error('BOT_COUNT must be between 1 and 20');
const URL = process.env.BOT_URL || 'http://127.0.0.1:' + (process.env.BOT_PORT || 3000);
const NAMES = BOT_NAMES.slice(0, N);
let gameLang = normalizeLang(process.env.GAME_LANG || 'en');
let botModels = normalizeBotModels(process.env.BOT_MODELS);
const botModelSpec = (ctx) => getModelForBot(ctx.login, botModels, ctx.index >= 0 ? ctx.index : 0);

const ts = () => new Date().toISOString().slice(11, 19);
const log = (...a) => console.log(ts(), ...a);
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

const aliveAll = (ctx) => ctx.state.NamePlayers.map((_, i) => i).filter((i) => ctx.aliveArr[i]);
const aliveOthers = (ctx) => ctx.state.NamePlayers.map((_, i) => i).filter((i) => i !== ctx.index && ctx.aliveArr[i]);

// Expose teammates only for seats that belong to the Mafia.
function buildLegalVisibleRoles(myRole, allRolePlayers) {
  if (!FB.has(myRole) || !Array.isArray(allRolePlayers)) return null;
  return allRolePlayers.map((r) => (FB.has(r) ? r : 0));
}

function initBotMatchState(ctx, p) {
  if (p && p.gameLang) gameLang = normalizeLang(p.gameLang);
  if (p && p.botModels) botModels = normalizeBotModels(p.botModels);
  if (p && p.promptCache !== undefined) process.env.PROMPT_CACHE = p.promptCache ? '1' : '0';
  ctx.state = p;
  ctx.index = p.NamePlayers.indexOf(ctx.login);
  ctx.role = p.RolePlayers[ctx.index];
  ctx.aliveArr = p.AlivePlayers.slice();
  ctx.alive = Boolean(ctx.aliveArr[ctx.index]);
  ctx.day = Number(p.numberDay || 1) || 1;
  ctx.fbVisibleRoles = buildLegalVisibleRoles(ctx.role, p.RolePlayers);
  AI.initTableMemory(ctx.table, {
    names: p.NamePlayers,
    alive: p.AlivePlayers,
    settingActiveRoles: p.settingActiveRoles || [],
    numberMafia: p.numberMafia || 2,
    day: ctx.day,
  });
  ctx.mem = AI.createBotMemory();
}

let finished = 0;
let disconnected = 0;
const bots = [];

const emitToServer = (ev, payload) => {
  const active = bots.find((b) => b.socket && b.socket.connected);
  if (active) {
    try { active.socket.emit(ev, encodePayload(payload)); } catch (_) {}
  }
};

if (typeof AI.setOnUsageCallback === 'function') {
  AI.setOnUsageCallback((delta) => emitToServer('BotLlmUsage', delta));
}
if (typeof AI.setOnTraceCallback === 'function') {
  AI.setOnTraceCallback((trace) => emitToServer('BotLlmTrace', trace));
}
if (typeof AI.setOnDecisionCallback === 'function') {
  AI.setOnDecisionCallback((audit) => emitToServer('BotDecisionAudit', audit));
}

for (let i = 0; i < N; i++) {
  const login = NAMES[i];
  const socket = io(URL, { path: '/new', reconnection: false });
  const ctx = {
    login,
    socket,
    index: -1,
    role: 0,
    alive: true,
    state: null,
    aliveArr: [],
    fbVisibleRoles: null,
    lastCheckedTarget: -1,
    day: 1,
    table: AI.createTableMemory(),
    mem: AI.createBotMemory(),
  };
  bots.push(ctx);

  socket.on('connect', () => {
    socket.emit('Login', encodePayload({ login, i: 'bot' }));
  });
  socket.on('connect_error', (e) => { log(login, 'Connection failed:', e.message); process.exitCode = 1; });
  socket.on('disconnect', () => {
    disconnected++;
    if (disconnected >= N) setTimeout(() => process.exit(process.exitCode || 0), 150);
  });
  socket.onAny((ev, ...rawArgs) => {
    let p = rawArgs[0];
    if (p && typeof p === 'object') {
      try { p = decodePayload(p); } catch (_) {}
    }
    try {
      handle(ctx, ev, p, rawArgs);
    } catch (e) {
      log(login, 'ERR', ev, e.stack || String(e));
    }
  });
}

function rememberIntel(ctx, line) {
  const tag = messagesFor(gameLang).nightTag(ctx.day);
  ctx.mem.mafiaChatHistory.push(tag + ' ' + line);
  if (ctx.mem.mafiaChatHistory.length > 10) ctx.mem.mafiaChatHistory.shift();
}

function handle(ctx, ev, p, rawArgs) {
  switch (ev) {
    case 'ResultLogin':
      if (p?.[0]?.login) ctx.login = p[0].login;
      ctx.socket.emit('JoinServer', encodePayload({ room: 'botroom', name: ctx.login }));
      break;

    case 'JoinServerERR':
      log(ctx.login, 'No bot seat available. Check the room and bot counts.');
      process.exitCode = 1;
      ctx.socket.disconnect();
      break;

    case 'ClassicRoomStart': {
      initBotMatchState(ctx, p);
      const persona = AI.getPersona(ctx.login, ctx.index, ctx.table, 'en');
      const spec = botModelSpec(ctx);
      log(`${ctx.login} [#${ctx.index + 1}] ROLE: ${getRoleName(ctx.role)} (${persona.name}) [${spec.name} / ${spec.provider}] | players: ${p.NamePlayers.join(', ')}`);
      break;
    }

    case 'FullRoom': {
      if (!p?.NamePlayers?.includes(ctx.login)) break;
      // A lobby departure can trigger another seat shuffle.
      if (p.RolePlayers?.[p.NamePlayers.indexOf(ctx.login)]) initBotMatchState(ctx, p);
      setTimeout(() => ctx.socket.emit('ReadyToStart', encodePayload({ id: 'botroom', name: ctx.login })), 400 + Math.random() * 400);
      break;
    }

    case 'NewMessage': {
      if (p && ctx.state) {
        const ni = ctx.state.NamePlayers.indexOf(p.PlayerName);
        const speakerIdx = ni >= 0 ? ni : (Number(p.author) > 0 ? Number(p.author) - 1 : -1);
        AI.recordSpeech(ctx.table, { day: ctx.day, speakerIdx, text: p.message || '', kind: 'speech' });
      }
      break;
    }

    case 'NewMessageBalagan': {
      if (p && p.message && ctx.state) {
        const ni = ctx.state.NamePlayers.indexOf(p.PlayerName);
        const speakerIdx = ni >= 0 ? ni : (Number(p.author) > 0 ? Number(p.author) - 1 : -1);
        AI.recordSpeech(ctx.table, { day: ctx.day, speakerIdx, text: p.message, kind: 'balagan' });
      }
      break;
    }

    case 'LastSpeech': {
      if (p && p.text && ctx.state) {
        const ni = ctx.state.NamePlayers.indexOf(p.author);
        AI.recordSpeech(ctx.table, { day: ctx.day, speakerIdx: ni, text: p.text, kind: 'lastword' });
      }
      break;
    }

    case 'RoomNote': {
      if (!p?.text) break;
      const { kind, text, targetIdx, infected } = p;
      // Decisions depend on the event type, independent of the display language.
      if (kind === 'vampireBite') {
        if (FB.has(ctx.role)) {
          if (!ctx.mem.vampBites.some(b => b.day === ctx.day && b.targetIdx === targetIdx)) {
            ctx.mem.vampBites.push({ day: ctx.day, targetIdx, infected });
          }
          ctx.mem.mafiaChatTonight.push(text);
          if (!infected) rememberIntel(ctx, text);
        }
      } else if (kind === 'twoFaceAwoke') {
        if (FB.has(ctx.role) && ctx.fbVisibleRoles && targetIdx >= 0 && targetIdx < ctx.fbVisibleRoles.length) {
          ctx.fbVisibleRoles[targetIdx] = 9;
        }
      } else if (kind === 'pathfinder') {
        if (ctx.role === 16) ctx.mem.pathfinderLogs.push(p.entry);
      } else if (kind === 'thiefBlocked') {
        if (FB.has(ctx.role)) {
          ctx.mem.thiefBlockedMafiaTonight = true;
          ctx.mem.mafiaChatTonight.push(text);
        }
      } else {
        AI.parseRoomNote(ctx.table, p);
      }
      break;
    }

    case 'paintPlayer': {
      if (p && typeof p.toPlayer === 'number') {
        AI.recordPaint(ctx.table, Number(p.fromPlayerIndex), Number(p.toPlayer), Number(p.paint));
      }
      break;
    }

    case 'Golos': {
      if (p && ctx.state) {
        const vIdx = ctx.state.NamePlayers.indexOf(p.nick);
        const tIdx = ctx.state.NamePlayers.indexOf(p.PlayerName);
        if (vIdx >= 0 && tIdx >= 0) AI.recordLiveVote(ctx.table, vIdx, tIdx);
      }
      break;
    }

    case 'VoteCartResult': {
      if (Array.isArray(rawArgs) && ctx.state && Number(rawArgs[0]) === 3) {
        const law = rawArgs[4] ? ctx.state.NamePlayers.indexOf(String(rawArgs[4])) : -1;
        const put = rawArgs[5] ? ctx.state.NamePlayers.indexOf(String(rawArgs[5])) : -1;
        if (law >= 0) ctx.table.lawyerAlibiIdx = law;
        if (put >= 0) ctx.table.putanaAlibiIdx = put;
      }
      break;
    }

    case 'YourTurn': {
      if (!ctx.aliveArr[ctx.index]) break;
      (async () => {
        const { message, paintTarget, paintColor } = await AI.decideDaySpeechAndPaint({
          seatIdx: ctx.index,
          login: ctx.login,
          role: ctx.role,
          table: ctx.table,
          mem: ctx.mem,
          allRoles: ctx.fbVisibleRoles,
          model: botModelSpec(ctx).id,
          lang: gameLang,
        });
        if (!ctx.aliveArr[ctx.index]) return;
        ctx.socket.emit('SendMessage', encodePayload({
          t: false,
          author: String(ctx.index + 1),
          PlayerName: ctx.login,
          Bot: true,
          colorNick: '[#ffff80]',
          message,
          room: 'botroom',
        }));
        if (paintTarget >= 0 && paintTarget !== ctx.index && paintColor > 0) {
          setTimeout(() => {
            if (!ctx.aliveArr[ctx.index] || !ctx.aliveArr[paintTarget]) return;
            AI.recordPaint(ctx.table, ctx.index, paintTarget, paintColor);
            ctx.socket.emit('paintPlayer', encodePayload({
              room: 'botroom',
              fromPlayerIndex: ctx.index,
              fromPlayerName: ctx.login,
              toPlayer: paintTarget,
              paint: paintColor,
            }));
            log(ctx.login, 'paint ->', `#${paintTarget + 1} (${ctx.state.NamePlayers[paintTarget]})`, '=', getPaintName(paintColor));
          }, 900 + Math.random() * 1100);
        }
      })();
      break;
    }

    case 'VoteResult': {
      const elim = Array.isArray(p.eliminated) ? p.eliminated : (p.eliminated >= 0 ? [p.eliminated] : []);
      const d = (p && p.day) || ctx.day;
      if (elim.length) {
        for (const e of elim) {
          ctx.aliveArr[e] = false;
          AI.recordDeath(ctx.table, {
            idx: e,
            day: d,
            cause: 'vote',
            role: elim.length === 1 ? Number(p.role || 0) : 0,
          });
        }
        log(`[VOTE] Eliminated: ${elim.map((e) => `#${e + 1} ${ctx.state.NamePlayers[e]}`).join(', ')} (${p.role ? getRoleName(p.role) : '?'})`);
      } else {
        log('[VOTE] No elimination');
      }
      AI.finalizeVoteRound(ctx.table, { day: d, eliminated: elim });
      break;
    }

    case 'NightStart': {
      ctx.day = (p && p.day) ? Number(p.day) : ctx.day;
      ctx.table.day = ctx.day;
      ctx.mem.mafiaChatTonight = [];
      ctx.mem.mafiaVotesTonight = new Map();
      ctx.mem.thiefBlockedMafiaTonight = false;
      ctx.mem.tonightAlibiIdx = -1;
      ctx.mem.teamAlibiIdx = -1;
      ctx.table.vorRobIdx = -1;
      ctx.table.lawyerAlibiIdx = -1;
      ctx.table.putanaAlibiIdx = -1;
      ctx.table.unstoppableLastNight = false;

      if (!ctx.aliveArr[ctx.index]) break;
      const others = aliveOthers(ctx);
      if (!others.length) break;

      const nm = (i) => ctx.state.NamePlayers[i];
      const act = (etap, t) => ctx.socket.emit('NightAct', encodePayload({ room: 'botroom', PlayerName: nm(t), Etap: etap }));
      const protectedSeats = ctx.state.protectedSeats || [];

      (async () => {
        await sleepMs(350 + Math.random() * 750);
        if (!ctx.aliveArr[ctx.index]) return;
        try {
          if (ctx.role === 1) {
            return;
          }

          // Doctors, Lawyers and bandaged Maniacs may target themselves.
          const canTargetSelf = ctx.role === 3 || ctx.role === 13 || (ctx.role === 5 && (!ctx.state || ctx.state.maniacWithBandage !== false));
          const baseCandidates = canTargetSelf ? aliveAll(ctx) : aliveOthers(ctx);
          if (!baseCandidates.length) return;

          if ([3, 4, 5, 6, 7, 9, 10, 11, 12, 13, 14, 15].includes(ctx.role)) {
            const decision = await AI.decideNightAction({
              seatIdx: ctx.index,
              login: ctx.login,
              role: ctx.role,
              candidates: baseCandidates,
              table: ctx.table,
              mem: ctx.mem,
              allRoles: ctx.fbVisibleRoles,
              protectedSeats,
              model: botModelSpec(ctx).id,
              lang: gameLang,
            });
            if (!ctx.aliveArr[ctx.index]) return;
            const t = decision.targetIdx;

            if (ctx.role === 6) {
              ctx.lastCheckedTarget = t;
              act(14, t);
            } else if (ctx.role === 3) {
              ctx.mem.lastTargetIdx = t;
              ctx.mem.visits.push({ day: ctx.day, targetIdx: t });
              act(16, t);
            } else if (ctx.role === 4) {
              ctx.lastCheckedTarget = t;
              act(12, t);
            } else if (ctx.role === 5) {
              ctx.mem.visits.push({ day: ctx.day, targetIdx: t });
              act(10, t);
            } else if (ctx.role === 7) {
              ctx.mem.lastTargetIdx = t;
              ctx.mem.visits.push({ day: ctx.day, targetIdx: t });
              act(18, t);
            } else if (ctx.role === 9) {
              ctx.lastCheckedTarget = t;
              if (ctx.mem.twofaceStage === 2) ctx.mem.visits.push({ day: ctx.day, targetIdx: t });
              act(91, t);
            } else if (ctx.role === 10) {
              ctx.mem.lastTargetIdx = t;
              ctx.mem.visits.push({ day: ctx.day, targetIdx: t });
              ctx.table.vorRobIdx = t;
              ctx.table.vorRobByNight.set(ctx.day, t);
              act(61, t);
            } else if (ctx.role === 11) {
              ctx.mem.lastTargetIdx = t;
              ctx.lastCheckedTarget = t;
              act(92, t);
            } else if (ctx.role === 12) {
              ctx.mem.visits.push({ day: ctx.day, targetIdx: t });
              ctx.table.shurikenIdxs.add(t);
              act(95, t);
            } else if (ctx.role === 13) {
              ctx.mem.lastTargetIdx = t;
              ctx.mem.tonightAlibiIdx = t;
              ctx.mem.visits.push({ day: ctx.day, targetIdx: t });
              act(96, t);
            } else if (ctx.role === 14) {
              ctx.mem.visits.push({ day: ctx.day, targetIdx: t });
              ctx.mem.kommunistRecruits.add(t);
              act(97, t);
            } else if (ctx.role === 15) {
              const g = decision.dataFromRole || 2;
              ctx.mem.lastHunterTarget = t;
              ctx.mem.lastHunterRole = g;
              ctx.socket.emit('NightAct', encodePayload({ room: 'botroom', PlayerName: nm(t), Etap: 98, dataFromRole: g }));
            }
          }
        } catch (e) {
          log(ctx.login, 'night LLM error', e.message);
        }
      })();
      break;
    }

    // Record only effects visible to this seat.
    case 'NightAct': {
      if (!p || !ctx.state || !p.PlayerName) break;
      const tIdx = ctx.state.NamePlayers.indexOf(String(p.PlayerName));
      if (tIdx < 0) break;
      const et = Number(p.Etap);
      if (et === 61) {
        // The Thief publicly marks a target.
        ctx.table.vorRobIdx = tIdx;
        ctx.table.vorRobByNight.set(ctx.day, tIdx);
      } else if (et === 97) {
        // Only the recruit learns of the invitation.
        if (tIdx === ctx.index) ctx.mem.inKommunistParty = true;
      } else if (et === 95) {
        // Night markers are only delivered to players allowed to see them.
        ctx.table.shurikenIdxs.add(tIdx);
      }
      break;
    }

    case 'KillNowUnstopable': {
      ctx.table.unstoppableLastNight = true;
      ctx.table.hunterFoundCount = (ctx.table.hunterFoundCount || 0) + 1;
      break;
    }

    case 'MafiaVoteOpen': {
      if (!ctx.aliveArr[ctx.index] || !FB.has(ctx.role)) break;
      (async () => {
        // Stagger the votes so teammates can see earlier choices.
        await sleepMs(700 + (ctx.index % 5) * 450 + Math.random() * 550);
        if (!ctx.aliveArr[ctx.index]) return;
        const protectedSeats = ctx.state.protectedSeats || [];
        const t = await AI.decideMafiaVote({
          seatIdx: ctx.index,
          login: ctx.login,
          role: ctx.role,
          candidates: aliveOthers(ctx),
          table: ctx.table,
          mem: ctx.mem,
          allRoles: ctx.fbVisibleRoles,
          protectedSeats,
          model: botModelSpec(ctx).id,
          lang: gameLang,
        });
        if (!ctx.aliveArr[ctx.index]) return;
        ctx.mem.mafiaVotesTonight.set(ctx.index, t);
        ctx.socket.emit('VoteMafia', encodePayload({ room: 'botroom', PlayerName: ctx.state.NamePlayers[t], Etap: 8 }));
      })();
      break;
    }

    case 'VoteMafia': {
      if (FB.has(ctx.role) && p && ctx.state && p.nick && p.PlayerName) {
        const vIdx = ctx.state.NamePlayers.indexOf(String(p.nick));
        const tIdx = ctx.state.NamePlayers.indexOf(String(p.PlayerName));
        if (vIdx >= 0 && tIdx >= 0) ctx.mem.mafiaVotesTonight.set(vIdx, tIdx);
      }
      break;
    }

    // Keep Mafia chat out of the public transcript.
    case 'NewMessageMafii': {
      if (FB.has(ctx.role) && p && p.message && ctx.state) {
        const ni = ctx.state.NamePlayers.indexOf(p.PlayerName);
        const tag = ni >= 0 ? `#${ni + 1}` : String(p.PlayerName || '?');
        const line = `${tag}: ${p.message}`;
        ctx.mem.mafiaChatTonight.push(line);
        if (ctx.mem.mafiaChatTonight.length > 25) ctx.mem.mafiaChatTonight.shift();
        const speakerRole = (ni >= 0 && Array.isArray(ctx.fbVisibleRoles)) ? ctx.fbVisibleRoles[ni] : 0;
        AI.parseMafiaChatIntel(ctx.mem, speakerRole, p.message, ctx.state.NamePlayers.length);
        rememberIntel(ctx, line);
      }
      break;
    }

    // Check results arrive as parallel lists of names, results and role icons.
    case 'NightActResult': {
      if (!ctx.state) break;
      const namesArr = (Array.isArray(rawArgs && rawArgs[0]) && typeof rawArgs[0][0] === 'string')
        ? rawArgs[0]
        : (Array.isArray(p && p[0]) ? p[0] : (Array.isArray(p) && typeof p[0] === 'string' ? p : []));
      const intsArr = Array.isArray(rawArgs && rawArgs[1])
        ? rawArgs[1]
        : (Array.isArray(p && p[1]) ? p[1] : []);

      const tIdx = namesArr.length ? ctx.state.NamePlayers.indexOf(namesArr[0]) : ctx.lastCheckedTarget;
      const val = intsArr.length ? Number(intsArr[0]) : 0;
      log(`[NightActResult ${ctx.login}] target=#${tIdx + 1} (${namesArr[0] || '?'}) val=${val}`);
      if (tIdx < 0) break;

      if (ctx.role === 4) {
        const isMafia = val === 1;
        ctx.mem.sheriffChecks.push({ day: ctx.day, targetIdx: tIdx, isMafia });
        if (isMafia) ctx.mem.knownMafia.add(tIdx);
        else ctx.mem.knownClear.add(tIdx);
        log(`[SHERIFF ${ctx.login}] check #${tIdx + 1} (${ctx.state.NamePlayers[tIdx]}) -> ${isMafia ? 'Mafia' : 'Town'}`);
      } else if (ctx.role === 6) {
        const label = val > 0 ? getRoleName(val) : 'inactive';
        ctx.mem.donChecks.push({ day: ctx.day, targetIdx: tIdx, role: val });
        ctx.mem.mafiaChatHistory.push(messagesFor(gameLang).donResult(ctx.day, tIdx + 1, val));
        log(`[DON ${ctx.login}] check #${tIdx + 1} (${ctx.state.NamePlayers[tIdx]}) -> ${label}`);
      } else if (ctx.role === 9) {
        if (ctx.mem.twofaceStage === 2) break;
        const isMafia = val === 1 || val === 9;
        ctx.mem.twofaceChecks.push({ day: ctx.day, targetIdx: tIdx, isMafia });
        if (isMafia) {
          ctx.mem.twofaceStage = 2;
          ctx.mem.knownMafia.add(tIdx);
          if (Array.isArray(ctx.state.RolePlayers)) {
            ctx.fbVisibleRoles = ctx.state.RolePlayers.map((r) => (FB.has(r) || r === 9 ? r : 0));
            for (let i = 0; i < ctx.fbVisibleRoles.length; i++) {
              if (FB.has(ctx.fbVisibleRoles[i])) ctx.mem.knownMafia.add(i);
            }
          }
          log(`[TWO-FACE ${ctx.login}] found Mafia #${tIdx + 1}. Can kill next night.`);
        } else {
          ctx.mem.knownClear.add(tIdx);
        }
      } else if (ctx.role === 11) {
        const infected = val === 2;
        if (!ctx.mem.vampBites.some((b) => b.day === ctx.day && b.targetIdx === tIdx)) {
          ctx.mem.vampBites.push({ day: ctx.day, targetIdx: tIdx, infected });
        }
      } else if (ctx.role === 15) {
        const hit = val > 0 && val !== 2;
        const gRole = ctx.mem.lastHunterRole || 0;
        if (gRole > 0) {
          ctx.mem.hunterGuesses.push({ day: ctx.day, targetIdx: tIdx, role: gRole, hit });
          if (hit) {
            ctx.mem.hunterFoundTargets.add(tIdx);
            ctx.mem.hunterFoundRoles.add(gRole);
          }
        }
      }
      break;
    }

    case 'NightResult': {
      const d = (p && p.day) || ctx.day;
      const deaths = (p && Array.isArray(p.deaths)) ? p.deaths : [];
      for (const idx of deaths) {
        ctx.aliveArr[idx] = false;
        AI.recordDeath(ctx.table, { idx, day: d, cause: 'night', role: 0 });
      }
      ctx.table.nightDeathsByDay.set(d, deaths.slice());
      log('[NIGHT] Deaths:', deaths.map((i) => `#${i + 1} ${ctx.state.NamePlayers[i]}`).join(', ') || 'none');
      ctx.day = d + 1;
      AI.startNewDayTable(ctx.table, ctx.day);
      break;
    }

    case 'PlayerLeaveKommunistParty': {
      if (ctx.state && rawArgs && rawArgs[0]) {
        const leftIdx = ctx.state.NamePlayers.indexOf(String(rawArgs[0]));
        if (ctx.role === 14 && leftIdx >= 0) ctx.mem.kommunistRecruits.delete(leftIdx);
        if (leftIdx === ctx.index) ctx.mem.inKommunistParty = false;
      }
      break;
    }

    case 'EndGame':
      log('=== ENDGAME === winner:', p.winner, '|', (p.players || []).map((x) => `${x.login}:${getRoleName(x.role)}${x.alive ? '' : '†'}`).join(', '));
      finished++;
      if (finished === N) setTimeout(() => process.exit(0), 1000);
      break;

    default:
      break;
  }
}

setTimeout(() => { log('timeout'); process.exit(1); }, Number(process.env.BOT_TIMEOUT || 10800000)).unref();
