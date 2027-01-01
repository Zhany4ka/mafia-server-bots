'use strict';
// Bot decisions combine public table history, private role knowledge and a per-seat model.

const {
  chat,
  chatJson,
  getUsageStats,
  resetUsageStats,
  mergeUsageDelta,
  setOnUsageCallback,
  setOnTraceCallback,
  resolveModelSpec,
} = require('./tools/deepseek');
const { normalizeLang } = require('./tools/models');

let onDecisionCallback = null;
function setOnDecisionCallback(fn) {
  onDecisionCallback = typeof fn === 'function' ? fn : null;
}
function reportDecisionAudit({ phase, table, seatIdx, login, role, model, fallbackUsed = false, fallbackReason = '', selfRevealBlocked = false, finalOutput }) {
  if (!onDecisionCallback) return;
  try {
    const spec = resolveModelSpec(model || process.env.DEFAULT_AI_MODEL || 'deepseek:deepseek-flash');
    onDecisionCallback({
      ts: new Date().toISOString(),
      phase,
      day: (table && table.day) || 0,
      seatIdx,
      login,
      role,
      modelId: spec.id,
      modelName: spec.name,
      provider: spec.provider,
      fallbackUsed,
      fallbackReason,
      selfRevealBlocked,
      finalOutput,
    });
  } catch (_) {}
}
const {
  ROLE_NAMES_I18N, PAINT_NAMES_I18N, PERSONAS_I18N, FALLBACK_D1, CHAT,
  getRoleName, getPaintName, cleanSpeech, isGaggedSpeech, isSystemChatLine,
  detectClaim, hasEvilSelfReveal, parseMafiaChatIntel, mentionsAlibi,
  buildStaticSystemPrompt, buildOverusedClichesBlock,
  formatRoster, buildNightChronicle, buildPublicStatusSummary, buildVoteForensics,
  buildClaimsAndTestaments, buildPaintSummary, buildRecentChat,
  formatPersona, formatTeam, formatSheriffAdvice, formatSheriffChecks,
  formatDaySpeech, formatDiscussion,
} = require('./tools/ai-i18n');

const ROLE_NAME = ROLE_NAMES_I18N.en;
const PAINT_NAME = PAINT_NAMES_I18N.en;

function fallbackReasonFor(error) {
  if (error?.code === 'AI_UNAVAILABLE') return 'model_unavailable';
  return 'llm_error:' + String(error?.message || '').slice(0, 60);
}

const FB = new Set([1, 6, 11, 12, 13, 15]);          // Mafia team: see each other & shared night chat
const MAFIA_WIN = new Set([1, 6, 9, 11, 12, 13, 15]); // Mafia win condition (FB + Two-Face)
const ACTIVE_GOOD = new Set([3, 4, 7, 8, 10, 14, 16]); // Active town roles (Hunter targets)
const NO_REPEAT = new Set([3, 7, 10, 11, 13]);        // Cannot pick same target 2 nights in a row

function getGameLang(explicitLang) {
  if (explicitLang) return normalizeLang(explicitLang);
  return normalizeLang(process.env.GAME_LANG || 'en');
}

function hashStr(s) {
  let h = 2166136261;
  const str = String(s || '');
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function getPersona(login, seatIdx, table, lang) {
  const lg = getGameLang(lang);
  const list = PERSONAS_I18N[lg] || PERSONAS_I18N.en;
  const seed = table && Array.isArray(table.names) ? hashStr(table.names.join('|')) : hashStr(String(login));
  const pos = seatIdx >= 0 ? seatIdx : hashStr(String(login));
  return list[(seed + pos) % list.length];
}

// ==================== TABLE MEMORY (PUBLIC FACTS ONLY) ====================

function createTableMemory() {
  return {
    matchId: 'm' + Date.now().toString(36),
    names: [],
    alive: [],
    settingActiveRoles: [],
    numberMafia: 2,
    day: 1,
    deaths: [],
    votesByDay: [],
    liveVotes: new Map(),
    speeches: [],
    lastWords: [],
    claims: new Map(),
    paints: {},
    vorRobIdx: -1,
    vorRobByNight: new Map(),
    nightDeathsByDay: new Map(),
    lawyerAlibiIdx: -1,
    putanaAlibiIdx: -1,
    kommunistParty: new Set(),
    shurikenIdxs: new Set(),
    shurikenDeadByNight: new Map(),
    unstoppableLastNight: false,
    hunterFoundCount: 0,
    spokenToday: new Set(),
    silentToday: new Set(),
    mentionsToday: new Map(),
  };
}

function initTableMemory(table, { names, alive, settingActiveRoles, numberMafia, day = 1 }) {
  Object.assign(table, createTableMemory());
  table.names = (names || []).slice();
  table.alive = alive ? alive.slice() : table.names.map(() => true);
  table.settingActiveRoles = (settingActiveRoles || []).slice();
  table.numberMafia = Number(numberMafia || 2);
  table.day = day;
  return table;
}

function startNewDayTable(table, newDay) {
  table.day = newDay;
  table.liveVotes = new Map();
  table.spokenToday = new Set();
  table.silentToday = new Set();
  table.mentionsToday = new Map();
  table.putanaAlibiIdx = -1;
  table.lawyerAlibiIdx = -1;
}

function recordDeath(table, { idx, day, cause = 'night', role = 0 }) {
  if (idx < 0 || idx >= table.names.length) return;
  table.alive[idx] = false;
  if (cause === 'night' && table.shurikenIdxs && table.shurikenIdxs.has(idx)) {
    const dKey = day || table.day;
    if (!table.shurikenDeadByNight) table.shurikenDeadByNight = new Map();
    if (!table.shurikenDeadByNight.has(dKey)) table.shurikenDeadByNight.set(dKey, new Set());
    table.shurikenDeadByNight.get(dKey).add(idx);
  }
  table.shurikenIdxs.delete(idx);
  const ex = table.deaths.find((d) => d.idx === idx);
  if (ex) {
    if (role > 0 && !ex.role) ex.role = role;
    if (cause && !ex.cause) ex.cause = cause;
  } else {
    table.deaths.push({ idx, day: day || table.day, cause, role: Number(role || 0) });
  }
}

function recordSpeech(table, { day, speakerIdx, text, kind = 'speech' }) {
  const d = day || table.day;
  const raw = String(text || '').trim();
  if (kind === 'speech' && speakerIdx >= 0) {
    if (!raw) {
      if (speakerIdx !== table.vorRobIdx) table.silentToday.add(speakerIdx);
      return;
    }
    if (isGaggedSpeech(raw)) {
      table.vorRobIdx = speakerIdx;
    } else {
      table.spokenToday.add(speakerIdx);
      table.silentToday.delete(speakerIdx);
    }
  }
  if (!raw) return;
  table.speeches.push({ day: d, speakerIdx, kind, text: raw, ts: Date.now() });
  if (table.speeches.length > 140) table.speeches.shift();

  if (kind === 'lastword' && speakerIdx >= 0) {
    const deadInfo = table.deaths.find((x) => x.idx === speakerIdx);
    table.lastWords.push({ day: d, speakerIdx, role: deadInfo ? deadInfo.role : 0, text: raw });
  }

  if (speakerIdx >= 0 && (kind === 'speech' || kind === 'balagan' || kind === 'lastword')) {
    const claimed = detectClaim(raw);
    if (claimed) {
      table.claims.set(speakerIdx, { role: claimed, day: d, text: raw.slice(0, 120) });
    }
    if (d === table.day && (kind === 'speech' || kind === 'balagan') && !isGaggedSpeech(raw)) {
      const nums = new Set((raw.match(/\d{1,2}/g) || []).map((n) => Number(n) - 1));
      for (const t of nums) {
        if (t >= 0 && t < table.names.length && t !== speakerIdx) {
          table.mentionsToday.set(t, (table.mentionsToday.get(t) || 0) + 1);
        }
      }
    }
  }
}

function recordPaint(table, fromIdx, toIdx, paint) {
  if (fromIdx < 0 || toIdx < 0) return;
  if (!table.paints[fromIdx]) table.paints[fromIdx] = {};
  table.paints[fromIdx][toIdx] = Number(paint);
}

function recordLiveVote(table, voterIdx, targetIdx) {
  if (voterIdx >= 0 && targetIdx >= 0) table.liveVotes.set(voterIdx, targetIdx);
}

function finalizeVoteRound(table, { day, round = 1, votesPairs, eliminated = [] }) {
  const pairs = votesPairs || [...table.liveVotes.entries()];
  if (pairs.length) {
    table.votesByDay.push({
      day: day || table.day,
      round,
      votes: pairs.slice(),
      eliminated: eliminated.slice(),
    });
  }
  table.liveVotes = new Map();
}

// Vote and death records travel alongside translated text. Only structured
// facts update memory, so changing language cannot change a bot's deductions.
function parseRoomNote(table, note) {
  if (!note) return;
  const { text, kind, day = table.day, round, votes, indices, roles = [] } =
    typeof note === 'string' ? { text: note } : note;
  if (text) recordSpeech(table, { day, speakerIdx: -1, kind: 'note', text });

  if (kind === 'votes' && Array.isArray(votes)) {
    finalizeVoteRound(table, { day, round, votesPairs: votes });
  } else if ((kind === 'vote' || kind === 'night') && Array.isArray(indices)) {
    indices.forEach((idx, k) => recordDeath(table, { idx, day, cause: kind, role: roles[k] || 0 }));
    if (kind === 'night') {
      table.nightDeathsByDay.set(day, indices.slice());
    } else {
      const lastRound = [...table.votesByDay].reverse().find((v) => v.day === day);
      if (lastRound) lastRound.eliminated = indices.slice();
    }
  }
}

// ==================== PRIVATE BOT MEMORY (STRICTLY LEGAL ROLE KNOWLEDGE) ====================

function createBotMemory() {
  return {
    sheriffChecks: [],
    donChecks: [],
    twofaceStage: 1,
    twofaceChecks: [],
    knownMafia: new Set(),
    knownClear: new Set(),
    vampBites: [],
    hunterGuesses: [],
    hunterFoundTargets: new Set(),
    hunterFoundRoles: new Set(),
    lastHunterTarget: -1,
    lastHunterRole: 0,
    visits: [],
    lastTargetIdx: undefined,
    tonightAlibiIdx: -1,
    teamAlibiIdx: -1,
    kommunistRecruits: new Set(),
    inKommunistParty: false,
    pathfinderLogs: [],
    mafiaChatTonight: [],
    mafiaChatHistory: [],
    mafiaVotesTonight: new Map(),
    thiefBlockedMafiaTonight: false,
    notes: [],
    hasRevealedRole: false,
    fakeClaimedSheriff: false,
  };
}

function addBotNote(mem, thought) {
  if (!mem || !thought) return;
  const clean = String(thought).replace(/\s+/g, ' ').trim().slice(0, 110);
  if (!clean) return;
  mem.notes.push(clean);
  if (mem.notes.length > 3) mem.notes.shift();
}

// ==================== ANALYTICS & LOCALIZED CONTEXT BUILDERS ====================

function getAliveIndices(table) {
  const out = [];
  for (let i = 0; i < table.names.length; i++) {
    if (table.alive[i]) out.push(i);
  }
  return out;
}

function hasRoleInGame(table, roleId) {
  if (roleId === 1) return (table.numberMafia || 0) > 0;
  if (roleId === 2) return true;
  return Array.isArray(table.settingActiveRoles) && table.settingActiveRoles.includes(roleId);
}

function isMafiaTeamVisibleRole(r) {
  return FB.has(r) || r === 9;
}

function getFbTeammates(role, allRoles) {
  if ((!FB.has(role) && role !== 9) || !Array.isArray(allRoles)) return [];
  const res = [];
  for (let i = 0; i < allRoles.length; i++) {
    if (isMafiaTeamVisibleRole(allRoles[i])) res.push({ idx: i, role: allRoles[i] });
  }
  return res;
}

function getPossibleHunterRoles(table, mem) {
  const activeInGame = (table.settingActiveRoles || []).filter((r) => ACTIVE_GOOD.has(r));
  const deadRoles = new Set(table.deaths.map((d) => d.role).filter((r) => ACTIVE_GOOD.has(r)));
  const foundRoles = mem ? mem.hunterFoundRoles : new Set();
  return activeInGame.filter((r) => !deadRoles.has(r) && !foundRoles.has(r));
}

function getThiefZeroKillSuspects(table) {
  const out = [];
  if (!table || !table.vorRobByNight) return out;
  const maxNight = Math.max(table.day - 1, ...[...table.nightDeathsByDay.keys(), 0]);
  for (let nd = 1; nd <= maxNight; nd++) {
    if (!table.vorRobByNight.has(nd)) continue;
    const robbed = table.vorRobByNight.get(nd);
    if (robbed < 0 || !table.alive[robbed]) continue;
    const deaths = table.nightDeathsByDay.has(nd)
      ? table.nightDeathsByDay.get(nd)
      : table.deaths.filter((d) => d.cause === 'night' && d.day === nd).map((d) => d.idx);
    const shurDead = (table.shurikenDeadByNight && table.shurikenDeadByNight.get(nd)) || new Set();
    const onlyShurikenDeath = deaths && deaths.length === 1 && shurDead.has(deaths[0]) && hasRoleInGame(table, 12);
    if (!deaths || deaths.length === 0) {
      out.push({ idx: robbed, night: nd, reasonKey: 'zero' });
    } else if (onlyShurikenDeath) {
      out.push({ idx: robbed, night: nd, reasonKey: 'shuriken' });
    }
  }
  return out;
}

function getUncontestedActiveClaims(table) {
  const byRole = new Map();
  for (const [idx, cl] of table.claims.entries()) {
    if (![3, 4, 7, 10].includes(cl.role)) continue;
    if (!hasRoleInGame(table, cl.role)) continue;
    if (table.deaths.some((d) => d.role === cl.role)) continue;
    if (!byRole.has(cl.role)) byRole.set(cl.role, []);
    byRole.get(cl.role).push(idx);
  }
  const result = [];
  for (const [rId, idxs] of byRole.entries()) {
    const aliveClaimers = idxs.filter((i) => table.alive[i]);
    if (idxs.length === 1 && aliveClaimers.length === 1) {
      result.push({ idx: aliveClaimers[0], role: rId });
    }
  }
  return result;
}

function buildRoleCompositionSummary(table, lang = 'en') {
  const lg = getGameLang(lang);
  const total = table.names.length || 10;
  const alive = getAliveIndices(table);
  const activeNames = (table.settingActiveRoles || []).map((r) => getRoleName(r, lg));
  const deadBlack = table.deaths.filter((d) => MAFIA_WIN.has(d.role)).length;
  const deadManiac = table.deaths.filter((d) => d.role === 5).length;

  const extraBlackRoles = (table.settingActiveRoles || []).filter((r) => MAFIA_WIN.has(r) && r !== 1).length;
  const initialBlack = (table.numberMafia || 2) + extraBlackRoles;
  const estBlackAlive = Math.max(0, initialBlack - deadBlack);
  const maniacAliveEst = hasRoleInGame(table, 5) && deadManiac === 0;
  const estPeacefulAlive = Math.max(0, alive.length - estBlackAlive - (maniacAliveEst ? 1 : 0));
  const crit = table.day >= 2 && !maniacAliveEst && estBlackAlive > 0 && (estPeacefulAlive - estBlackAlive <= 2);

  return formatRoster(lg, { table, total, alive, activeNames, estBlackAlive, maniacAliveEst, crit });
}

function buildPrivateDossier({ seatIdx, login, role, table, mem, allRoles, lang = 'en' }) {
  const lg = getGameLang(lang);
  const persona = getPersona(login, seatIdx, table, lg);
  const lines = [];
  const isFb = FB.has(role);
  const hasDoc = hasRoleInGame(table, 3);
  const hasPutana = hasRoleInGame(table, 7);
  const protectors = [hasDoc ? getRoleName(3, lg) : '', hasPutana ? getRoleName(7, lg) : ''].filter(Boolean).join('/');

  lines.push(formatPersona(lg, seatIdx, role, persona));

  if (isFb) {
    const team = getFbTeammates(role, allRoles);
    const aliveAllies = team.filter((x) => x.idx !== seatIdx && table.alive[x.idx]).map((x) => `${x.idx + 1}(${getRoleName(x.role, lg)})`);
    const deadAllies = team.filter((x) => x.idx !== seatIdx && !table.alive[x.idx]).map((x) => `${x.idx + 1}(${getRoleName(x.role, lg)}†)`);
    const knownAlibi = role === 13 && mem?.tonightAlibiIdx >= 0 ? mem.tonightAlibiIdx : mem?.teamAlibiIdx;
    lines.push(formatTeam(lg, aliveAllies, deadAllies, knownAlibi >= 0 && table.alive[knownAlibi] ? knownAlibi : -1));
    if (role !== 11 && mem && Array.isArray(mem.vampBites) && mem.vampBites.length) {
      const bStr = mem.vampBites.map((b) => `N${b.day}:${b.targetIdx + 1}=${b.infected ? 'INFECTED(Civilian)' : 'NOT infected(active/immune)'}`).join('; ');
      lines.push('Vampire bites: ' + bStr);
    }
  }

  if (role === 4) {
    const checks = (mem && mem.sheriffChecks) || [];
    const foundMafAlive = checks.filter((c) => c.isMafia && table.alive[c.targetIdx]).map((c) => c.targetIdx + 1);
    const clearAliveIdxs = checks.filter((c) => !c.isMafia && table.alive[c.targetIdx]).map((c) => c.targetIdx);
    const clearAlive = clearAliveIdxs.map((i) => i + 1);
    const chkText = checks.length ? checks.map((c) => `N${c.day}:${c.targetIdx + 1}=${c.isMafia ? 'MAFIA!' : 'town'}`).join('; ') : 'none yet (Day 1)';
    const fakeSheriffs = [...table.claims.entries()].filter(([idx, cl]) => cl.role === 4 && idx !== seatIdx && table.alive[idx]).map(([idx]) => idx + 1);
    const dangerOnMe = (table.mentionsToday.get(seatIdx) || 0) >= 3 || [...table.liveVotes.values()].filter((t) => t === seatIdx).length >= 2;
    const clearUnderAttack = clearAliveIdxs.filter((i) => (table.mentionsToday.get(i) || 0) >= 2 || [...table.liveVotes.values()].filter((t) => t === i).length >= 2).map((i) => i + 1);
    const shouldReveal = foundMafAlive.length || fakeSheriffs.length || (mem && mem.hasRevealedRole) || (dangerOnMe && checks.length) || clearUnderAttack.length || (getAliveIndices(table).length <= 5 && clearAlive.length);
    lines.push(formatSheriffAdvice(lg, {
      chkText, clearAlive, shouldReveal, fakeSheriffs, clearUnderAttack, foundMafAlive, protectors,
    }));
  } else if (role === 6 && mem && mem.donChecks.length) {
    lines.push('DON CHECKS: ' + mem.donChecks.map((c) => `N${c.day}:${c.targetIdx + 1}=${c.role > 0 ? getRoleName(c.role, lg) : 'not-active'}`).join(', '));
  } else if (role === 3 || role === 7) {
    const vis = (mem && mem.visits) || [];
    if (vis.length) lines.push('Past night visits: ' + vis.map((v) => `N${v.day}->${v.targetIdx + 1}`).join(', '));
  } else if (role === 10) {
    const vis = (mem && mem.visits) || [];
    const zeroSus = [];
    if (vis.length) {
      lines.push('Past Thief gags: ' + vis.map((v) => {
        const nd = table.nightDeathsByDay.get(v.day);
        const z = Array.isArray(nd) && nd.length === 0;
        if (z && table.alive[v.targetIdx]) zeroSus.push(v.targetIdx + 1);
        return `N${v.day}->${v.targetIdx + 1}${z ? '(0 kills!)' : ''}`;
      }).join(', '));
    }
    if (zeroSus.length) lines.push(`THIEF CLUE: Your gag on ${zeroSus.join(', ')} caused 0 night deaths — push & vote ${zeroSus.join(', ')}!`);
  } else if (role === 9) {
    const stage = (mem && mem.twofaceStage) || 1;
    const team = stage === 2 && Array.isArray(allRoles) ? getFbTeammates(role, allRoles) : [];
    const allies = team.filter((x) => x.idx !== seatIdx && table.alive[x.idx]).map((x) => `${x.idx + 1}(${getRoleName(x.role, lg)})`);
    lines.push(stage === 2
      ? `TWO-FACE AWAKENED (Mafia side!): allies: ${allies.join(', ') || 'see log'} — protect them and kill Town/Sheriff at night.`
      : 'TWO-FACE (SEARCHING): you win with Mafia; blend in as Town by day and search for Mafia at night.');
  } else if (role === 11 && mem && mem.vampBites.length) {
    lines.push('Vampire bites: ' + mem.vampBites.map((b) => `N${b.day}:${b.targetIdx + 1}=${b.infected ? 'INFECTED(Civilian)' : 'NOT-infected(active)'}`).join('; '));
  } else if (role === 13 && mem && mem.visits.length) {
    lines.push('Past Lawyer alibis: ' + mem.visits.map((v) => `N${v.day}->${v.targetIdx + 1}`).join(', '));
  } else if (role === 14) {
    const recs = mem && mem.kommunistRecruits ? [...mem.kommunistRecruits].filter((i) => table.alive[i]).map((i) => i + 1) : [];
    lines.push(`Communist party (secret!): ${recs.length ? recs.join(', ') : 'none yet'}. Stay hidden as Civilian on Day 1!`);
  } else if (role === 15) {
    const remRoles = getPossibleHunterRoles(table, mem);
    lines.push(`Hunter remaining active targets: ${remRoles.map((r) => `${r}:${getRoleName(r, lg)}`).join(', ') || 'all found'}.`);
  } else if (role === 16 && mem && mem.pathfinderLogs.length) {
    lines.push('Pathfinder trails: ' + mem.pathfinderLogs.slice(-2).join(' | '));
  }

  if (mem && mem.lastTargetIdx !== undefined && NO_REPEAT.has(role)) {
    lines.push(`NO-REPEAT: cannot pick ${mem.lastTargetIdx + 1} two nights in a row.`);
  }
  if (mem && mem.mafiaChatHistory && mem.mafiaChatHistory.length && isFb) {
    lines.push('Private Mafia notes (NEVER mention by day!): ' + mem.mafiaChatHistory.slice(-4).join(' | '));
  }
  if (mem && mem.notes && mem.notes.length) {
    lines.push('Your recent thoughts: ' + mem.notes.slice(-2).join(' -> '));
  }
  return lines.join('\n');
}

// Prompt-cache-optimized message builder:
// - messages[0] (system, cacheable=true): 100% static match-wide rules & playbook (~1,100+ tokens)
// - messages[1] (user, parts):
//     parts[0] (cacheable=true): stable board state (composition + night chronicle + public status + vote history)
//     parts[1] (dynamic): live chat + claims + private dossier + turn-specific task & JSON schema
function buildCachedMessages({ table, seatIdx, login, role, mem, allRoles, lang, extraUserBlock = '', taskBlock = '' }) {
  const lg = getGameLang(lang);
  const sysStatic = buildStaticSystemPrompt(table, lg);

  const stableBoard = [
    '=== TABLE BOARD ===',
    buildRoleCompositionSummary(table, lg),
    buildNightChronicle(table, lg),
    buildPublicStatusSummary(table, lg, getThiefZeroKillSuspects(table)),
    buildVoteForensics(table, lg, MAFIA_WIN),
  ].filter(Boolean).join('\n\n');

  const dynamicPart = [
    buildClaimsAndTestaments(table, lg, getUncontestedActiveClaims(table)),
    buildPaintSummary(table, lg),
    '=== LIVE CHAT ===',
    buildRecentChat(table, 16, lg),
    '=== PRIVATE DOSSIER ===',
    buildPrivateDossier({ seatIdx, login, role, table, mem, allRoles, lang: lg }),
    extraUserBlock,
    taskBlock ? ('=== CURRENT TASK ===\n' + taskBlock) : '',
  ].filter(Boolean).join('\n\n');

  return [
    { role: 'system', content: sysStatic, cacheable: true },
    { role: 'user', parts: [{ text: stableBoard, cacheable: true }, { text: dynamicPart }] },
  ];
}

function sessionKey(table, model) {
  return `mafia-${(table && table.matchId) || 'room'}-${String(model || 'ds').replace(/[^a-z0-9_-]/gi, '').slice(0, 24)}`;
}

function parseSeatFromValue(val, candidates, names) {
  if (typeof val === 'number' && Number.isFinite(val)) {
    const idx = val - 1;
    if (candidates.includes(idx)) return idx;
  }
  if (val !== undefined && val !== null) {
    const s = String(val);
    const m = s.match(/\d{1,2}/);
    if (m) {
      const idx = Number(m[0]) - 1;
      if (candidates.includes(idx)) return idx;
    }
    if (Array.isArray(names)) {
      const low = s.toLowerCase();
      const byName = candidates.find((i) => names[i] && low.includes(names[i].toLowerCase()));
      if (byName !== undefined) return byName;
    }
  }
  return undefined;
}

function heuristicPickTarget({ seatIdx, role, candidates, table, mem, allRoles, mode = 'vote' }) {
  if (!candidates.length) return seatIdx;
  let pool = candidates.slice();
  const isFb = FB.has(role);

  if (mode === 'vote' && pool.length > 1) {
    if (table.lawyerAlibiIdx >= 0) {
      const noAlibi = pool.filter((i) => i !== table.lawyerAlibiIdx);
      if (noAlibi.length) pool = noAlibi;
    }
    if (table.putanaAlibiIdx >= 0 && pool.length > 1) {
      const noPut = pool.filter((i) => i !== table.putanaAlibiIdx);
      if (noPut.length) pool = noPut;
    }
  }
  if (isFb && Array.isArray(allRoles)) {
    if (mode === 'protect') {
      const allies = pool.filter((i) => isMafiaTeamVisibleRole(allRoles[i]));
      if (allies.length) return allies[Math.floor(Math.random() * allies.length)];
    } else {
      const nonAllies = pool.filter((i) => !isMafiaTeamVisibleRole(allRoles[i]));
      if (nonAllies.length) pool = nonAllies;
    }
  }
  if (role === 4 && mem) {
    if (mode === 'vote') {
      const km = pool.filter((i) => mem.knownMafia.has(i));
      if (km.length) return km[0];
      const notClear = pool.filter((i) => !mem.knownClear.has(i));
      if (notClear.length) pool = notClear;
    } else if (mode === 'check') {
      const unchecked = pool.filter((i) => !mem.knownMafia.has(i) && !mem.knownClear.has(i));
      if (unchecked.length) pool = unchecked;
    }
  }
  if (role === 9 && mem) {
    if (Array.isArray(allRoles)) {
      const nonTeam = pool.filter((i) => !isMafiaTeamVisibleRole(allRoles[i]));
      if (nonTeam.length) pool = nonTeam;
    }
    const nonAlly = pool.filter((i) => !mem.knownMafia.has(i));
    if (nonAlly.length) pool = nonAlly;
    if (mode === 'check') {
      const unchecked = pool.filter((i) => !mem.knownClear.has(i));
      if (unchecked.length) pool = unchecked;
    }
  }
  if (role === 6 && mode === 'check' && mem) {
    const checkedSet = new Set((mem.donChecks || []).map((c) => c.targetIdx));
    const unchecked = pool.filter((i) => !checkedSet.has(i));
    if (unchecked.length) pool = unchecked;
  }
  if (role === 3 && mode === 'protect') {
    for (const [idx, cl] of table.claims.entries()) {
      if (cl.role === 4 && pool.includes(idx)) return idx;
    }
    if (pool.includes(seatIdx) && Math.random() < 0.4) return seatIdx;
  }
  if (role === 12 && mode === 'kill' && table.shurikenIdxs) {
    const marked = pool.filter((i) => table.shurikenIdxs.has(i));
    if (marked.length) return marked[0];
  }
  return pool[Math.floor(Math.random() * pool.length)];
}

// ==================== 1. DAY SPEECH + PAINT ====================

async function decideDaySpeechAndPaint({ seatIdx, login, role, table, mem, allRoles, model, lang }) {
  const lg = getGameLang(lang);
  const alive = getAliveIndices(table);
  const others = alive.filter((i) => i !== seatIdx);
  const isMafiaWin = MAFIA_WIN.has(role);
  const isDay1 = table.day <= 1;
  const maniacInGame = hasRoleInGame(table, 5);
  const allowedPaints = maniacInGame ? [0, 1, 2, 3, 5] : [0, 1, 2, 3];

  const myTagRe = new RegExp(`(?:^|\\D)${seatIdx + 1}(?:\\D|$)`);
  const addressedToMe = table.speeches
    .filter((s) => s.day === table.day && s.speakerIdx >= 0 && s.speakerIdx !== seatIdx && myTagRe.test(s.text))
    .slice(-2);

  const silentNums = [...table.silentToday].filter((i) => table.alive[i] && i < seatIdx && i !== table.vorRobIdx && i !== seatIdx).map((i) => i + 1);
  const notYetSpoken = alive.filter((i) => i > seatIdx && i !== table.vorRobIdx).map((i) => i + 1);
  const persona = getPersona(login, seatIdx, table, lg);
  const antiClone = buildOverusedClichesBlock(table, 'speech', lg);
  const maxChars = isDay1 ? 75 : 98;

  const taskLines = formatDaySpeech(lg, {
    table, seatIdx, role, isDay1, persona, addressedToMe,
    notYetSpoken, silentNums, antiClone, others, allowedPaints,
  });

  const messages = buildCachedMessages({
    table, seatIdx, login, role, mem, allRoles, lang: lg,
    taskBlock: taskLines.filter(Boolean).join('\n'),
  });

  let paintTarget = -1;
  let paintColor = 0;
  let message = '';
  let selfRevealBlocked = false;
  let fallbackReason = '';

  try {
    const res = await chatJson(messages, {
      model,
      maxTokens: 150,
      temperature: isDay1 ? 0.94 : 0.88,
      timeout: 15000,
      presencePenalty: 0.65,
      frequencyPenalty: 0.55,
      sessionId: sessionKey(table, model),
      meta: { phase: 'day_speech', day: table.day, seatIdx, login, role, matchId: table.matchId, lang: lg },
    });
    if (res) {
      if (res.thought) addBotNote(mem, res.thought);
      let candidateSay = cleanSpeech(res.say || res.message || '', maxChars);
      if ((isMafiaWin || role === 5) && hasEvilSelfReveal(candidateSay)) {
        selfRevealBlocked = true;
        fallbackReason = 'self_reveal_blocked';
        candidateSay = '';
      }
      if (candidateSay) message = candidateSay;
      else if (!fallbackReason) fallbackReason = 'empty_speech';
      const pt = parseSeatFromValue(res.paintTarget, others, table.names);
      const pc = Number(res.paintColor);
      if (pt !== undefined && allowedPaints.includes(pc)) {
        paintTarget = pt;
        paintColor = pc;
      }
    }
  } catch (e) {
    fallbackReason = fallbackReasonFor(e);
  }

  const usedFallback = !message;
  if (!message) {
    if (role === 4 && mem && mem.sheriffChecks.length) {
      const black = mem.sheriffChecks.find((c) => c.isMafia && table.alive[c.targetIdx]);
      if (black) {
        message = cleanSpeech(formatSheriffChecks(lg, mem.sheriffChecks, black.targetIdx), maxChars);
        paintTarget = black.targetIdx;
        paintColor = 1;
      }
    }
    if (!message) {
      if (isDay1) {
        const d1 = FALLBACK_D1[lg] || FALLBACK_D1.en;
        message = d1[(seatIdx + table.names.length) % d1.length];
        paintColor = 0;
      } else {
        const t = others.length ? heuristicPickTarget({ seatIdx, role, candidates: others, table, mem, allRoles, mode: 'vote' }) : -1;
        message = CHAT[lg].suspect(t + 1);
        paintTarget = t;
        paintColor = t >= 0 ? 1 : 0;
      }
    }
  }

  if (role === 4 && detectClaim(message) === 4 && mem) mem.hasRevealedRole = true;
  if (isMafiaWin && detectClaim(message) === 4 && mem) mem.fakeClaimedSheriff = true;

  if (usedFallback || selfRevealBlocked) {
    reportDecisionAudit({ phase: 'day_speech', table, seatIdx, login, role, model, fallbackUsed: usedFallback, fallbackReason, selfRevealBlocked, finalOutput: message });
  }
  return { message, paintTarget, paintColor };
}

// ==================== 2. BALAGAN (OPEN DISCUSSION) ====================

async function decideBalaganLine({ seatIdx, login, role, table, mem, allRoles, questionFromIdx = -1, questionText = '', model, lang }) {
  const lg = getGameLang(lang);
  const isMafiaWin = MAFIA_WIN.has(role);
  const isDay1 = table.day <= 1;
  const balaganToday = table.speeches.filter((s) => s.day === table.day && s.kind === 'balagan');
  const others = getAliveIndices(table).filter((i) => i !== seatIdx);
  const pairHint = others.length >= 2 ? `${others[0] + 1} & ${others[Math.floor(others.length / 2)] + 1}` : '';
  const persona = getPersona(login, seatIdx, table, lg);
  const antiClone = buildOverusedClichesBlock(table, null, lg);

  const taskLine = formatDiscussion(lg, {
    questionFromIdx, questionText, isDay1, balaganToday, pairHint, persona,
  });

  const messages = buildCachedMessages({
    table, seatIdx, login, role, mem, allRoles, lang: lg,
    extraUserBlock: antiClone,
    taskBlock: taskLine,
  });

  let fallbackReason = 'empty_speech';
  try {
    const res = await chatJson(messages, {
      model,
      maxTokens: 110,
      temperature: 0.9,
      timeout: 12000,
      presencePenalty: 0.55,
      frequencyPenalty: 0.45,
      sessionId: sessionKey(table, model),
      meta: { phase: 'balagan', day: table.day, seatIdx, login, role, matchId: table.matchId, lang: lg },
    });
    if (res) {
      if (res.thought) addBotNote(mem, res.thought);
      const say = cleanSpeech(res.say || res.message || '', 65);
      if (say && (isMafiaWin || role === 5) && hasEvilSelfReveal(say)) {
        fallbackReason = 'self_reveal_blocked';
      } else if (say) {
        if (role === 4 && detectClaim(say) === 4 && mem) mem.hasRevealedRole = true;
        return say;
      }
    }
  } catch (e) {
    fallbackReason = fallbackReasonFor(e);
  }
  const phrases = CHAT[lg];
  let line = phrases.discuss[balaganToday.length % phrases.discuss.length];
  if (isDay1 && !balaganToday.length && pairHint) {
    line = phrases.balance(pairHint);
  } else if (!isDay1 && others.length) {
    const target = heuristicPickTarget({ seatIdx, role, candidates: others, table, mem, allRoles });
    line = phrases.vote(target + 1);
  }
  reportDecisionAudit({
    phase: 'balagan', table, seatIdx, login, role, model, fallbackUsed: true,
    fallbackReason, selfRevealBlocked: fallbackReason === 'self_reveal_blocked', finalOutput: line,
  });
  return line;
}

// ==================== 3. DAY VOTE ====================

async function decideDayVote({ seatIdx, login, role, candidates, table, mem, allRoles, isRevote = false, model, lang }) {
  if (!candidates || !candidates.length) return seatIdx;
  if (candidates.length === 1) return candidates[0];

  const lg = getGameLang(lang);
  let validPool = candidates.slice();
  if (table.lawyerAlibiIdx >= 0 && validPool.length > 1) {
    const f = validPool.filter((i) => i !== table.lawyerAlibiIdx);
    if (f.length) validPool = f;
  }
  if (table.putanaAlibiIdx >= 0 && validPool.length > 1) {
    const f = validPool.filter((i) => i !== table.putanaAlibiIdx);
    if (f.length) validPool = f;
  }
  if (validPool.length === 1) return validPool[0];

  if (role === 4 && mem) {
    const confirmedBlack = validPool.filter((i) => mem.knownMafia.has(i));
    if (confirmedBlack.length === 1) return confirmedBlack[0];
  }

  const isDay1 = table.day <= 1;
  const isMafiaWin = MAFIA_WIN.has(role);

  if (role === 4 && mem && mem.knownClear && mem.knownClear.size && validPool.length > 1) {
    const noClear = validPool.filter((i) => !mem.knownClear.has(i));
    if (noClear.length) validPool = noClear;
  }
  if (!isDay1 && !isMafiaWin && role !== 5 && validPool.length > 1) {
    const protectedActives = new Set(
      getUncontestedActiveClaims(table)
        .filter((uc) => uc.role === 4 || uc.role === 10)
        .map((uc) => uc.idx)
        .filter((idx) => !(role === 4 && mem && mem.knownMafia.has(idx)))
    );
    if (protectedActives.size) {
      const safePool = validPool.filter((i) => !protectedActives.has(i));
      if (safePool.length) validPool = safePool;
    }
  }
  if (validPool.length === 1) return validPool[0];

  const liveEntries = [...table.liveVotes.entries()];
  const tally = new Map();
  for (const [, t] of liveEntries) tally.set(t, (tally.get(t) || 0) + 1);
  const rem = Math.max(1, getAliveIndices(table).length - liveEntries.length);

  let liveVoteSummary = 'You are voting first.';
  if (liveEntries.length) {
    const score = [...tally.entries()].sort((a, b) => b[1] - a[1]).map(([t, c]) => `${t + 1}: ${c}`).join(', ');
    const who = liveEntries.map(([v, t]) => `${v + 1}->${t + 1}`).join(', ');
    liveVoteSummary = `Live votes: ${who} | Score: ${score} (votes left incl. you: ${rem}).`;
  }

  const candNums = validPool.map((i) => i + 1).join(', ');
  let thiefVoteDirective = '';
  if (!isDay1 && !isMafiaWin && role !== 5) {
    const sus = getThiefZeroKillSuspects(table).filter((x) => validPool.includes(x.idx) && !(role === 4 && mem && mem.knownClear.has(x.idx)));
    if (sus.length) {
      thiefVoteDirective = `TOP TOWN PRIORITY: Seat ${sus[0].idx + 1} was gagged by Thief on a 0-Mafia-kill night — vote ${sus[0].idx + 1} unless uncontested Sheriff gave another Mafia check!`;
    }
  }

  let day1BalanceTip = '';
  if (isDay1 && !isRevote && !isMafiaWin && role !== 5 && table.silentToday.size === 0) {
    const sortedAll = [...tally.entries()].sort((a, b) => b[1] - a[1]);
    const sortedValid = sortedAll.filter(([t]) => validPool.includes(t));
    if (sortedAll.length === 1 && sortedValid.length >= 1) {
      day1BalanceTip = `BALANCE TIP: ${sortedAll[0][0] + 1} has 1 vote. Vote a DIFFERENT seat to create a 2-way tie pair!`;
    } else if (sortedAll.length >= 2) {
      const [top1, c1] = sortedAll[0];
      const [top2, c2] = sortedAll[1];
      if (c1 > c2) {
        const eqTarget = validPool.includes(top2) ? top2 : (sortedValid.find(([t]) => t !== top1)?.[0] ?? -1);
        if (eqTarget >= 0) day1BalanceTip = `URGENT BALANCE: ${top1 + 1} leads (${c1} vs ${c2})! TIE THE SCORE by voting ${eqTarget + 1} so Day 1 goes to balance pardon!`;
      } else if (c1 === 1) {
        const pairChoices = sortedValid.slice(0, 2).map(([t]) => t + 1);
        if (pairChoices.length) day1BalanceTip = `BALANCE TIP: Votes are scattered 1-each (dangerous!). Add a 2nd vote onto ${pairChoices[0]} to build a 2-2 tie pair!`;
      } else if (c1 >= 2) {
        if (rem === 1) {
          const safeThird = validPool.find((i) => (tally.get(i) || 0) < c1 - 1);
          if (safeThird !== undefined) day1BalanceTip = `LAST VOTER! ${top1 + 1} and ${top2 + 1} are tied at ${c1}. Preserve the tie by throwing your vote on ${safeThird + 1}!`;
        } else {
          const pChoice = sortedValid.find(([t]) => t === top1 || t === top2);
          if (pChoice) day1BalanceTip = `Pair ${top1 + 1} & ${top2 + 1} tied at ${c1}. Push ${pChoice[0] + 1} so the next Town ties it back up.`;
        }
      }
    }
  }

  const taskBlock = [
    `DAY ${table.day} ${isRevote ? 'REVOTE' : 'VOTE'} — Seat #${seatIdx + 1} (${getRoleName(role, lg)}).`,
    liveVoteSummary,
    day1BalanceTip,
    thiefVoteDirective,
    `ALLOWED CANDIDATES (pick STRICTLY one number from this list): [${candNums}].`,
    'Return STRICT JSON ONLY: {"thought":"short reasoning","target":number_from_list}',
  ].filter(Boolean).join('\n');

  const messages = buildCachedMessages({
    table, seatIdx, login, role, mem, allRoles, lang: lg,
    taskBlock,
  });

  try {
    const res = await chatJson(messages, {
      model,
      maxTokens: 110,
      temperature: 0.6,
      timeout: 12000,
      sessionId: sessionKey(table, model),
      meta: { phase: 'day_vote', day: table.day, seatIdx, login, role, matchId: table.matchId, lang: lg },
    });
    if (res) {
      if (res.thought) addBotNote(mem, res.thought);
      const hit = parseSeatFromValue(res.target ?? res.vote ?? res.player, validPool, table.names);
      if (hit !== undefined) return hit;
    }
  } catch (_) {}

  const fbTarget = heuristicPickTarget({ seatIdx, role, candidates: validPool, table, mem, allRoles, mode: 'vote' });
  reportDecisionAudit({ phase: 'day_vote', table, seatIdx, login, role, model, fallbackUsed: true, fallbackReason: 'invalid_or_error_vote', finalOutput: fbTarget + 1 });
  return fbTarget;
}

// ==================== 4. BALANCE COURT VOTE (CART: 1=EXECUTE, 2=PARDON, 3=REVOTE) ====================

async function decideCartVote({ seatIdx, login, role, cartCandidates, voteRound = 1, table, mem, allRoles, model, lang }) {
  const lg = getGameLang(lang);
  const isFb = FB.has(role);
  const candStr = cartCandidates.map((i) => i + 1).join(', ');
  const iAmOnCart = cartCandidates.includes(seatIdx);
  const isDay1 = table.day <= 1;

  const taskBlock = [
    `BALANCE COURT (Round ${voteRound}) — Seat #${seatIdx + 1} (${getRoleName(role, lg)}).`,
    `Tied candidates on trial: [${candStr}].${iAmOnCart ? ' YOU ARE ON TRIAL!' : ''}`,
    'Choices: 1 = Execute all tied candidates, 2 = Pardon all, 3 = Revote.',
    isDay1 ? 'Day 1 meta: Town almost always picks 2 (Pardon); Mafia picks 1 only if all tied seats are non-Mafia.' : '',
    'Return STRICT JSON ONLY: {"thought":"short reasoning","choice":1_or_2_or_3}',
  ].filter(Boolean).join('\n');

  const messages = buildCachedMessages({
    table, seatIdx, login, role, mem, allRoles, lang: lg,
    taskBlock,
  });

  try {
    const res = await chatJson(messages, {
      model,
      maxTokens: 95,
      temperature: 0.5,
      timeout: 11000,
      sessionId: sessionKey(table, model),
      meta: { phase: 'cart_vote', day: table.day, seatIdx, login, role, matchId: table.matchId, lang: lg },
    });
    if (res) {
      if (res.thought) addBotNote(mem, res.thought);
      const c = Number(res.choice);
      if (c === 1 || c === 2 || c === 3) return c;
    }
  } catch (_) {}

  reportDecisionAudit({ phase: 'cart_vote', table, seatIdx, login, role, model, fallbackUsed: true, fallbackReason: 'invalid_or_error_cart' });

  if (iAmOnCart) return 2;
  if (isFb && Array.isArray(allRoles)) {
    const knownAlibi = (role === 13 && mem && mem.tonightAlibiIdx >= 0)
      ? mem.tonightAlibiIdx
      : (mem && mem.teamAlibiIdx >= 0 ? mem.teamAlibiIdx : table.lawyerAlibiIdx);
    const unprotectedAlly = cartCandidates.some((i) => isMafiaTeamVisibleRole(allRoles[i]) && i !== knownAlibi);
    return unprotectedAlly ? 2 : 1;
  }
  return isDay1 ? 2 : (voteRound >= 2 ? 2 : 3);
}

// ==================== 5. NIGHT MAFIA CHAT ====================

async function decideMafiaChatLine({ seatIdx, login, role, table, mem, allRoles, mafiaChatLog = [], replyToText = '', model, lang }) {
  const lg = getGameLang(lang);
  const aliveNonFb = getAliveIndices(table).filter((i) => i !== seatIdx && !isMafiaTeamVisibleRole(allRoles?.[i]));
  const nonFbStr = aliveNonFb.map((i) => i + 1).join(', ');
  const chatSoFar = mafiaChatLog.slice(-10).join('\n') || '(you are speaking first tonight)';

  const extraIntel = [];
  if (role === 6 && mem && mem.donChecks.length) {
    const tc = mem.donChecks.find((c) => c.day === table.day);
    if (tc) extraIntel.push(`JUST CHECKED (Don): ${tc.targetIdx + 1} = ${tc.role > 0 ? getRoleName(tc.role, lg) : 'not active'} — tell teammates now!`);
  }
  if (role === 11 && mem && mem.vampBites.length) {
    const tb = mem.vampBites.find((b) => b.day === table.day);
    if (tb) extraIntel.push(tb.infected
      ? `JUST BIT (Vampire): ${tb.targetIdx + 1} = INFECTED Civilian (keep alive so you control their speech tomorrow!).`
      : `JUST BIT (Vampire): ${tb.targetIdx + 1} = NOT infected (active role / immortal / maniac)! Tell teammates!`);
  }
  let lawyerAlibiTarget = -1;
  if (role === 13 && mem) {
    const tonightAlibi = (mem.visits || []).find((v) => v.day === table.day);
    lawyerAlibiTarget = tonightAlibi ? tonightAlibi.targetIdx : (mem.tonightAlibiIdx >= 0 ? mem.tonightAlibiIdx : -1);
    if (lawyerAlibiTarget >= 0) {
      extraIntel.push(`IMPORTANT (Lawyer): You gave hidden alibi to seat ${lawyerAlibiTarget + 1} — YOU MUST explicitly mention alibi on ${lawyerAlibiTarget + 1} in this line!`);
    }
  }
  if (mem && mem.thiefBlockedMafiaTonight) {
    extraIntel.push('ALERT: Thief gagged one of our Mafia teammates tonight — regular Mafia night shot is BLOCKED!');
  }

  const hasAlreadySpoken = mafiaChatLog.some((line) => !isSystemChatLine(line));
  const langRule = lg === 'en' ? 'in English' : lg === 'kk' ? 'in Kazakh' : 'in Russian';
  const taskBlock = [
    `NIGHT ${table.day} PRIVATE MAFIA CHAT — Seat #${seatIdx + 1} (${getRoleName(role, lg)}).`,
    `Alive non-Mafia targets: [${nonFbStr}].`,
    'Chat tonight:\n' + chatSoFar,
    extraIntel.join('\n'),
    replyToText
      ? `Teammate wrote: "${String(replyToText).slice(0, 140)}". Reply ultra-briefly (10–55 chars) ${langRule}: agree or propose a better target.`
      : (hasAlreadySpoken
        ? `Teammate already wrote. Reply briefly (10–55 chars) ${langRule} without copying their exact words — confirm target or share your intel/alibi.`
        : `Speak first in Mafia chat (10–55 chars) ${langRule}: propose a kill target or share intel/alibi/Thief block.`),
    `Return STRICT JSON ONLY (${langRule}): {"thought":"short plan","say":"short mafia chat line under 60 chars"}`,
  ].filter(Boolean).join('\n');

  const messages = buildCachedMessages({
    table, seatIdx, login, role, mem, allRoles, lang: lg,
    taskBlock,
  });

  let out = '';
  let fallbackReason = 'empty_speech';
  try {
    const res = await chatJson(messages, {
      model,
      maxTokens: 115,
      temperature: 0.85,
      presencePenalty: 0.5,
      frequencyPenalty: 0.45,
      timeout: 12000,
      sessionId: sessionKey(table, model),
      meta: { phase: 'mafia_chat', day: table.day, seatIdx, login, role, matchId: table.matchId, lang: lg },
    });
    if (res && (res.say || res.message)) {
      if (res.thought) addBotNote(mem, res.thought);
      out = cleanSpeech(res.say || res.message, 70);
    }
  } catch (e) {
    fallbackReason = fallbackReasonFor(e);
    if (process.env.AI_DEBUG && e.code !== 'AI_UNAVAILABLE') console.error('[decideMafiaChatLine]', e.message);
  }
  if (!out) {
    const phrases = CHAT[lg];
    const check = role === 6 && mem?.donChecks.find((c) => c.day === table.day);
    const bite = role === 11 && mem?.vampBites.find((b) => b.day === table.day);
    if (lawyerAlibiTarget >= 0) out = phrases.alibi(lawyerAlibiTarget + 1);
    else if (check) out = phrases.checked(check.targetIdx + 1, check.role > 0 ? getRoleName(check.role, lg) : '');
    else if (bite) out = phrases.bite(bite.targetIdx + 1, bite.infected);
    else if (mem?.thiefBlockedMafiaTonight) out = phrases.blocked;
    else if (aliveNonFb.length) out = phrases.target(aliveNonFb[(table.day - 1) % aliveNonFb.length] + 1);
    reportDecisionAudit({ phase: 'mafia_chat', table, seatIdx, login, role, model, fallbackUsed: true, fallbackReason, finalOutput: out });
    return out;
  }
  if (role === 13 && lawyerAlibiTarget >= 0) {
    const numStr = String(lawyerAlibiTarget + 1);
    const alibiFallback = CHAT[lg].alibi(numStr);
    if (!mentionsAlibi(out) || !new RegExp(`(?:^|\\D)${numStr}(?:\\D|$)`).test(out)) {
      return cleanSpeech(`${alibiFallback}. ${out}`, 75);
    }
  }
  return out;
}

// ==================== 6. NIGHT ACTIONS & MAFIA KILL VOTE ====================

async function decideNightAction({ seatIdx, login, role, candidates, table, mem, allRoles, safeAppIdx = -1, protectedSeats = [safeAppIdx], model, lang }) {
  let pool = (candidates || []).slice();
  if (!pool.length) return { targetIdx: seatIdx, dataFromRole: 2 };

  const lg = getGameLang(lang);
  const isFb = FB.has(role);
  const narrow = (fn) => { const f = pool.filter(fn); if (f.length) pool = f; };

  if (NO_REPEAT.has(role) && mem && mem.lastTargetIdx !== undefined) narrow((i) => i !== mem.lastTargetIdx);
  const isLethal = (role === 5) || (role === 12) || (role === 9 && mem && mem.twofaceStage === 2);
  if (isLethal) narrow((i) => !protectedSeats.includes(i));

  if (role === 4 && mem) {
    narrow((i) => !mem.knownMafia.has(i) && !mem.knownClear.has(i));
  } else if (role === 6) {
    if (Array.isArray(allRoles)) narrow((i) => !isMafiaTeamVisibleRole(allRoles[i]));
    if (mem) { const checked = new Set((mem.donChecks || []).map((c) => c.targetIdx)); narrow((i) => !checked.has(i)); }
  } else if (role === 9 && mem) {
    if (Array.isArray(allRoles)) narrow((i) => !isMafiaTeamVisibleRole(allRoles[i]));
    narrow((i) => !mem.knownMafia.has(i));
    if (mem.twofaceStage !== 2) narrow((i) => !mem.knownClear.has(i));
  } else if (role === 11) {
    if (Array.isArray(allRoles)) narrow((i) => !isMafiaTeamVisibleRole(allRoles[i]));
    if (mem && mem.vampBites.length) {
      const nonMirn = new Set(mem.vampBites.filter((b) => !b.infected).map((b) => b.targetIdx));
      narrow((i) => !nonMirn.has(i));
    }
  } else if (role === 12) {
    if (Array.isArray(allRoles)) narrow((i) => !isMafiaTeamVisibleRole(allRoles[i]));
  } else if (role === 13) {
    if (Array.isArray(allRoles)) narrow((i) => isMafiaTeamVisibleRole(allRoles[i]));
  } else if (role === 14) {
    if (mem && mem.kommunistRecruits && mem.kommunistRecruits.size) narrow((i) => !mem.kommunistRecruits.has(i));
  } else if (role === 15) {
    if (Array.isArray(allRoles)) narrow((i) => !isMafiaTeamVisibleRole(allRoles[i]));
    if (mem && mem.hunterFoundTargets.size) narrow((i) => !mem.hunterFoundTargets.has(i));
  }

  if (role === 15) {
    const possibleRoles = getPossibleHunterRoles(table, mem);
    if (!possibleRoles.length) return { targetIdx: pool[0], dataFromRole: 2 };
    const candNums = pool.map((i) => i + 1).join(', ');
    const roleOpts = possibleRoles.map((r) => `${r}=${getRoleName(r, lg)}`).join(', ');
    const mafChat = (mem && mem.mafiaChatTonight && mem.mafiaChatTonight.length) ? 'Mafia chat:\n' + mem.mafiaChatTonight.slice(-10).join('\n') : '';
    const taskBlock = [
      `NIGHT ${table.day} HUNTER ACTION — Seat #${seatIdx + 1}.`,
      mafChat,
      `Pick a non-Mafia seat from [${candNums}] AND guess their exact active town role from [${roleOpts}].`,
      'Return STRICT JSON ONLY: {"thought":"short reasoning","target":seat_num,"roleId":role_code}',
    ].filter(Boolean).join('\n');

    const messages = buildCachedMessages({ table, seatIdx, login, role, mem, allRoles, lang: lg, taskBlock });
    try {
      const res = await chatJson(messages, { model, maxTokens: 120, temperature: 0.5, timeout: 12000, sessionId: sessionKey(table, model), meta: { phase: 'night_action', day: table.day, seatIdx, login, role, matchId: table.matchId, lang: lg } });
      if (res) {
        if (res.thought) addBotNote(mem, res.thought);
        const t = parseSeatFromValue(res.target, pool, table.names);
        const rId = Number(res.roleId || res.dataFromRole || res.role);
        if (t !== undefined && possibleRoles.includes(rId)) return { targetIdx: t, dataFromRole: rId };
        if (t !== undefined) return { targetIdx: t, dataFromRole: possibleRoles[0] };
      }
    } catch (_) {}
    reportDecisionAudit({ phase: 'night_action', table, seatIdx, login, role, model, fallbackUsed: true, fallbackReason: 'hunter_fallback' });
    for (const [idx, cl] of table.claims.entries()) {
      if (pool.includes(idx) && possibleRoles.includes(cl.role)) return { targetIdx: idx, dataFromRole: cl.role };
    }
    return { targetIdx: pool[Math.floor(Math.random() * pool.length)], dataFromRole: possibleRoles[Math.floor(Math.random() * possibleRoles.length)] };
  }

  if (pool.length === 1) return { targetIdx: pool[0] };

  const roleQuestions = {
    3: `Who should Doctor heal? (You may self-heal ${seatIdx + 1}; save revealed Sheriff, yourself, or clear Town.)`,
    4: 'Who should Sheriff check for Mafia?',
    5: `Who should Maniac kill? (Picking yourself ${seatIdx + 1} = self-bandage, use rarely.)`,
    6: 'Who should Don inspect to find Sheriff / active town roles?',
    7: 'Who should Escort heal & grant alibi to? (Avoid protecting suspected Mafia!)',
    9: (mem && mem.twofaceStage === 2) ? 'You are awakened Two-Face — who should you kill?' : 'Who should Two-Face inspect to find Mafia?',
    10: 'Who should Thief gag & block? (Pick top Mafia suspect; do NOT gag revealed Sheriff!)',
    11: 'Who should Vampire bite? (Target a likely vanilla Civilian.)',
    12: 'Who should Ninja throw a shuriken at? (Priority: finish someone who already has 1 shuriken!)',
    13: 'Which alive Mafia ally (or yourself) should Lawyer give hidden alibi to?',
    14: 'Who should Communist secretly recruit into the party?',
  };

  const candNums = pool.map((i) => i + 1).join(', ');
  const mafChat = (isFb && mem && mem.mafiaChatTonight && mem.mafiaChatTonight.length) ? 'Mafia chat:\n' + mem.mafiaChatTonight.slice(-8).join('\n') : '';
  const taskBlock = [
    `NIGHT ${table.day} ACTION — Seat #${seatIdx + 1} (${getRoleName(role, lg)}).`,
    mafChat,
    roleQuestions[role] || 'Pick your night target.',
    `ALLOWED TARGETS (pick STRICTLY one number from this list): [${candNums}].`,
    'Return STRICT JSON ONLY: {"thought":"short reasoning","target":number_from_list}',
  ].filter(Boolean).join('\n');

  const messages = buildCachedMessages({ table, seatIdx, login, role, mem, allRoles, lang: lg, taskBlock });
  try {
    const res = await chatJson(messages, { model, maxTokens: 105, temperature: 0.6, timeout: 12000, sessionId: sessionKey(table, model), meta: { phase: 'night_action', day: table.day, seatIdx, login, role, matchId: table.matchId, lang: lg } });
    if (res) {
      if (res.thought) addBotNote(mem, res.thought);
      const hit = parseSeatFromValue(res.target ?? res.player, pool, table.names);
      if (hit !== undefined) return { targetIdx: hit };
    }
  } catch (_) {}

  const fallbackMode = (role === 3 || role === 7 || role === 13) ? 'protect' : (role === 4 || role === 6 || (role === 9 && (!mem || mem.twofaceStage !== 2))) ? 'check' : 'kill';
  const fbNight = heuristicPickTarget({ seatIdx, role, candidates: pool, table, mem, allRoles, mode: fallbackMode });
  reportDecisionAudit({ phase: 'night_action', table, seatIdx, login, role, model, fallbackUsed: true, fallbackReason: 'invalid_or_error_night', finalOutput: fbNight + 1 });
  return { targetIdx: fbNight };
}

async function decideMafiaVote({ seatIdx, login, role, candidates, table, mem, allRoles, safeAppIdx = -1, protectedSeats = [safeAppIdx], model, lang }) {
  const lg = getGameLang(lang);
  let pool = (candidates || []).slice();
  if (Array.isArray(allRoles)) {
    const nonFb = pool.filter((i) => !isMafiaTeamVisibleRole(allRoles[i]));
    if (nonFb.length) pool = nonFb;
  }
  if (protectedSeats.length && pool.length > 1) {
    const noApp = pool.filter((i) => !protectedSeats.includes(i));
    if (noApp.length) pool = noApp;
  }
  const infTonight = (mem && Array.isArray(mem.vampBites)) ? mem.vampBites.find((b) => b.day === table.day && b.infected) : null;
  if (infTonight && pool.length > 1) {
    const keepPuppet = pool.filter((i) => i !== infTonight.targetIdx);
    if (keepPuppet.length) pool = keepPuppet;
  }
  if (!pool.length) return seatIdx;
  if (pool.length === 1) return pool[0];

  const candNums = pool.map((i) => i + 1).join(', ');
  const chatLines = (mem && mem.mafiaChatTonight && mem.mafiaChatTonight.length) ? mem.mafiaChatTonight.slice(-12).join('\n') : '(empty)';
  const votesAlready = (mem && mem.mafiaVotesTonight && mem.mafiaVotesTonight.size)
    ? [...mem.mafiaVotesTonight.entries()].map(([v, t]) => `${v + 1}->${t + 1}`).join(', ')
    : 'none yet';

  const taskBlock = [
    `NIGHT ${table.day} MAFIA KILL VOTE (VoteMafia) — Seat #${seatIdx + 1} (${getRoleName(role, lg)}).`,
    'Mafia chat tonight:\n' + chatLines,
    'Existing VoteMafia votes: ' + votesAlready,
    infTonight ? `Keep infected puppet #${infTonight.targetIdx + 1} alive so Vampire controls their speech tomorrow.` : '',
    'COORDINATE ON ONE SINGLE TARGET! Follow the agreed target in Mafia chat or teammate votes.',
    `ALLOWED TARGETS: [${candNums}].`,
    'Return STRICT JSON ONLY: {"thought":"short reasoning","target":number_from_list}',
  ].filter(Boolean).join('\n');

  const messages = buildCachedMessages({ table, seatIdx, login, role, mem, allRoles, lang: lg, taskBlock });
  try {
    const res = await chatJson(messages, { model, maxTokens: 100, temperature: 0.45, timeout: 12000, sessionId: sessionKey(table, model), meta: { phase: 'mafia_vote', day: table.day, seatIdx, login, role, matchId: table.matchId, lang: lg } });
    if (res) {
      if (res.thought) addBotNote(mem, res.thought);
      const hit = parseSeatFromValue(res.target ?? res.vote ?? res.player, pool, table.names);
      if (hit !== undefined) return hit;
    }
  } catch (_) {}

  reportDecisionAudit({ phase: 'mafia_vote', table, seatIdx, login, role, model, fallbackUsed: true, fallbackReason: 'invalid_or_error_mafia_vote' });

  if (mem && mem.mafiaVotesTonight && mem.mafiaVotesTonight.size) {
    const tally = new Map();
    for (const [, t] of mem.mafiaVotesTonight.entries()) {
      if (pool.includes(t)) tally.set(t, (tally.get(t) || 0) + 1);
    }
    if (tally.size) return [...tally.entries()].sort((a, b) => b[1] - a[1])[0][0];
  }
  return heuristicPickTarget({ seatIdx, role, candidates: pool, table, mem, allRoles, mode: 'kill' });
}

// ==================== 7. LAST WORD ====================

async function decideLastWord({ seatIdx, login, role, table, mem, allRoles, cause = 'vote', model, lang }) {
  const lg = getGameLang(lang);
  const isMafiaWin = MAFIA_WIN.has(role);
  const how = cause === 'night' ? 'You were killed at night.' : 'You were lynched in the daytime vote.';
  let roleDirective;
  if (role === 4) {
    const checks = (mem && mem.sheriffChecks) || [];
    const checkStr = checks.length ? checks.map((c) => `${c.targetIdx + 1}=${c.isMafia ? 'MAFIA' : 'town'}`).join(', ') : 'none';
    roleDirective = `You are the real SHERIFF! Leave ALL your real checks (${checkStr}) and who to lynch next. Do NOT ask to be healed — you are already dead.`;
  } else if (ACTIVE_GOOD.has(role)) {
    const vis = (mem && mem.visits) || [];
    roleDirective = `You are Town active (${getRoleName(role, lg)})! Share your visits (${vis.map((v) => `N${v.day}->${v.targetIdx + 1}`).join(', ') || 'none'}) and suspects.`;
  } else if (!isMafiaWin && role !== 5) {
    roleDirective = 'You are Civilian! Briefly name 1–2 seats you suspect as Mafia.';
  } else if (isMafiaWin) {
    roleDirective = 'You are eliminated Mafia (role already revealed!). Do NOT out living allies; say a short farewell or subtle misdirection.';
  } else {
    roleDirective = 'You are eliminated Maniac. Leave a brief farewell.';
  }

  const langRule = lg === 'en' ? 'in English' : lg === 'kk' ? 'in Kazakh' : 'in Russian';
  const taskBlock = [
    `LAST WORD — Seat #${seatIdx + 1} (${getRoleName(role, lg)}). ${how}`,
    roleDirective,
    `Write VERY BRIEFLY (20–80 chars) ${langRule}, seat numbers only, no square brackets [ ].`,
    `Return STRICT JSON ONLY (${langRule}): {"thought":"short","say":"last word under 85 chars"}`,
  ].join('\n');

  const messages = buildCachedMessages({ table, seatIdx, login, role, mem, allRoles, lang: lg, taskBlock });
  try {
    const res = await chatJson(messages, { model, maxTokens: 115, temperature: 0.75, timeout: 12000, sessionId: sessionKey(table, model), meta: { phase: 'last_word', day: table.day, seatIdx, login, role, matchId: table.matchId, lang: lg } });
    const say = cleanSpeech(res?.say || res?.message, 90);
    if (say) return say;
  } catch (_) {}
  reportDecisionAudit({ phase: 'last_word', table, seatIdx, login, role, model, fallbackUsed: true, fallbackReason: 'last_word_fallback' });

  if (role === 4 && mem && mem.sheriffChecks.length) {
    return cleanSpeech(formatSheriffChecks(lg, mem.sheriffChecks), 90);
  }
  return CHAT[lg].farewell[seatIdx % CHAT[lg].farewell.length];
}

// ==================== 8. AFTER-END CHAT ====================

async function decideAfterEndLine({ seatIdx, login, role, winner, allPlayers, userText = '', model, lang }) {
  const lg = getGameLang(lang);
  const roster = (allPlayers || []).map((x, i) => `${i + 1}(${getRoleName(x.role, lg)}${x.alive ? '' : '†'})`).join(', ');
  const langRule = lg === 'en' ? 'in English' : lg === 'kk' ? 'in Kazakh' : 'in Russian';
  const sys = [
    `Mafia match finished! Winner: ${winner === 'mafia' ? 'MAFIA' : winner === 'maniac' ? 'MANIAC' : 'TOWN'}.`,
    `You were Seat #${seatIdx + 1} (${getRoleName(role, lg)}). Table roles: ${roster}.`,
    `Write ONE very short casual post-game line (15–65 chars) ${langRule}, seat numbers only, no brackets [ ].`,
    `Return STRICT JSON ONLY (${langRule}): {"say":"short post-game line"}`,
  ].join('\n');
  const usr = userText ? `Player wrote after game: "${String(userText).slice(0, 140)}". Reply casually!` : 'Comment briefly on the game!';
  try {
    const res = await chatJson([{ role: 'system', content: sys }, { role: 'user', content: usr }], {
      model,
      maxTokens: 85,
      temperature: 0.9,
      timeout: 10000,
      cache: false,
      meta: { phase: 'after_end', day: 0, seatIdx, login, role, lang: lg },
    });
    const say = cleanSpeech(res?.say || res?.message, 75);
    if (say) return say;
  } catch (_) {}
  return CHAT[lg].after[seatIdx % CHAT[lg].after.length];
}

module.exports = {
  ROLE_NAME,
  FB,
  MAFIA_WIN,
  ACTIVE_GOOD,
  NO_REPEAT,
  PAINT_NAME,
  getGameLang,
  getRoleName,
  getPaintName,
  isGaggedSpeech,
  isSystemChatLine,
  getPersona,
  cleanSpeech,
  buildStaticSystemPrompt,
  createTableMemory,
  initTableMemory,
  startNewDayTable,
  recordDeath,
  recordSpeech,
  recordPaint,
  recordLiveVote,
  finalizeVoteRound,
  parseRoomNote,
  parseMafiaChatIntel,
  createBotMemory,
  addBotNote,
  getPossibleHunterRoles,
  decideDaySpeechAndPaint,
  decideBalaganLine,
  decideDayVote,
  decideCartVote,
  decideMafiaChatLine,
  decideNightAction,
  decideMafiaVote,
  decideLastWord,
  decideAfterEndLine,
  chat,
  getUsageStats,
  resetUsageStats,
  mergeUsageDelta,
  setOnUsageCallback,
  setOnTraceCallback,
  setOnDecisionCallback,
  detectClaim,
  hasEvilSelfReveal,
};
