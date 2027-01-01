'use strict';
// Local match reports, model usage, decision audits and leaderboards.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const BENCH_DIR = path.join(ROOT, 'benchmarks');
const BENCHMARK_SPEC_VERSION = '1.0.0';

const MAFIA_WIN = new Set([1, 6, 9, 11, 12, 13, 15]);
const FB = new Set([1, 6, 11, 12, 13, 15]);

const { BENCHMARK_REQUIREMENTS, privateMarkers } = require('./benchmark-i18n');

function safeMatchId(raw) {
  const s = String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '');
  return s.length >= 4 && s.length <= 80 ? s : null;
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex').slice(0, 16);
}

function factionOf(roleId) {
  if (MAFIA_WIN.has(roleId)) return 'mafia';
  if (roleId === 5) return 'neutral';
  return 'town';
}

function percentile(arr, p) {
  if (!arr.length) return 0;
  const sorted = arr.slice().sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

function ensureBenchDir(matchId) {
  const dir = path.join(BENCH_DIR, matchId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function createBenchmarkSession({ matchId, config, seats }) {
  const id = safeMatchId(matchId) || ('bench-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '-' + crypto.randomBytes(2).toString('hex'));
  const dir = ensureBenchDir(id);
  const tracePath = path.join(dir, 'llm_trace.jsonl');
  const reportPath = path.join(dir, 'match_report.json');

  const session = {
    specVersion: BENCHMARK_SPEC_VERSION,
    matchId: id,
    status: 'running',
    startedAt: new Date().toISOString(),
    endedAt: null,
    durationSec: 0,
    winner: null,
    daysPlayed: 1,
    config: { ...config },
    seats: (seats || []).map((s) => ({ ...s })),
    promptsByHash: {},
    traceCount: 0,
    traceWriteFailed: false,
    usedLocalBot: false,
    decisionAudits: [],
    leakViolations: [],
    latenciesAll: [],
    byModel: {},
    totals: {
      calls: 0,
      errors: 0,
      fallbacks: 0,
      selfRevealsBlocked: 0,
      cacheHits: 0,
      promptTokens: 0,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      completionTokens: 0,
      reasoningTokens: 0,
      estCostUsd: 0,
    },
    _dir: dir,
    _tracePath: tracePath,
    _reportPath: reportPath,
    _startedMs: Date.now(),
    _finalized: false,
  };

  const ensureModelBucket = (modelId, modelName, provider) => {
    const key = modelId || 'unknown';
    if (!session.byModel[key]) {
      session.byModel[key] = {
        modelId: key,
        modelName: modelName || key,
        provider: provider || 'openrouter',
        calls: 0,
        errors: 0,
        fallbacks: 0,
        selfRevealsBlocked: 0,
        cacheHits: 0,
        promptTokens: 0,
        cachedTokens: 0,
        cacheWriteTokens: 0,
        completionTokens: 0,
        reasoningTokens: 0,
        estCostUsd: 0,
        _latencies: [],
      };
    }
    return session.byModel[key];
  };

  function checkPromptLeak(ev) {
    const roleId = Number(ev.meta?.role || 0);
    if (!roleId || FB.has(roleId) || roleId === 9) return;
    const combined = String(ev.stableBoardPrompt || '') + '\n' + String(ev.dynamicUserPrompt || '');
    if (privateMarkers.test(combined)) {
      session.leakViolations.push({
        seq: session.traceCount,
        seatIdx: ev.meta?.seatIdx,
        roleId,
        phase: ev.meta?.phase,
        reason: 'Private Mafia context detected in non-Mafia prompt',
      });
    }
  }

  function recordTrace(ev) {
    if (!ev || session._finalized) return;
    session.traceCount++;
    let sysHash = ev.systemPromptHash || '';
    if (ev.systemPromptText) {
      if (!sysHash) sysHash = sha256(ev.systemPromptText);
      if (!session.promptsByHash[sysHash]) {
        session.promptsByHash[sysHash] = ev.systemPromptText;
      }
    }
    checkPromptLeak(ev);

    const b = ensureModelBucket(ev.modelId, ev.modelName, ev.provider);
    b.calls++;
    session.totals.calls++;
    if (!ev.ok) {
      b.errors++;
      session.totals.errors++;
    }
    const lat = Number(ev.latencyMs || 0);
    if (lat > 0) {
      b._latencies.push(lat);
      session.latenciesAll.push(lat);
    }
    const u = ev.usage || {};
    const pTok = Number(u.promptTokens || 0);
    const cTok = Number(u.cachedTokens || 0);
    const wTok = Number(u.cacheWriteTokens || 0);
    const outTok = Number(u.completionTokens || 0);
    const rTok = Number(u.reasoningTokens || 0);
    const cost = Number(u.estCostUsd || 0);
    if (cTok > 0) {
      b.cacheHits++;
      session.totals.cacheHits++;
    }
    b.promptTokens += pTok;
    b.cachedTokens += cTok;
    b.cacheWriteTokens += wTok;
    b.completionTokens += outTok;
    b.reasoningTokens += rTok;
    b.estCostUsd += cost;

    session.totals.promptTokens += pTok;
    session.totals.cachedTokens += cTok;
    session.totals.cacheWriteTokens += wTok;
    session.totals.completionTokens += outTok;
    session.totals.reasoningTokens += rTok;
    session.totals.estCostUsd += cost;

    const line = {
      seq: session.traceCount,
      ts: ev.ts || new Date().toISOString(),
      source: ev.source || 'server',
      phase: ev.meta?.phase || 'unknown',
      day: Number(ev.meta?.day || 0),
      seatIdx: ev.meta?.seatIdx ?? -1,
      login: ev.meta?.login || '',
      roleId: Number(ev.meta?.role || 0),
      modelId: ev.modelId,
      apiModel: ev.apiModel,
      modelName: ev.modelName,
      provider: ev.provider,
      cacheMode: ev.cacheMode,
      requestParams: ev.requestParams || null,
      systemPromptHash: sysHash,
      stableBoardPrompt: ev.stableBoardPrompt || '',
      dynamicUserPrompt: ev.dynamicUserPrompt || '',
      rawResponse: ev.rawResponse || '',
      reasoningText: ev.reasoningText || '',
      parsedThought: ev.parsedThought || '',
      parsedJson: ev.parsedJson || null,
      latencyMs: lat,
      attempts: Number(ev.attempts || 1),
      ok: Boolean(ev.ok),
      error: ev.error || null,
      usage: {
        promptTokens: pTok,
        cachedTokens: cTok,
        cacheWriteTokens: wTok,
        completionTokens: outTok,
        reasoningTokens: rTok,
        estCostUsd: Number(cost.toFixed(6)),
      },
    };
    try {
      fs.appendFileSync(tracePath, JSON.stringify(line) + '\n', 'utf8');
    } catch (_) {
      session.traceWriteFailed = true;
    }
  }

  function recordDecisionAudit(ev) {
    if (!ev || session._finalized) return;
    const b = ensureModelBucket(ev.modelId, ev.modelName, ev.provider);
    if (ev.fallbackReason === 'model_unavailable') session.usedLocalBot = true;
    if (ev.fallbackUsed) {
      b.fallbacks++;
      session.totals.fallbacks++;
    }
    if (ev.selfRevealBlocked) {
      b.selfRevealsBlocked++;
      session.totals.selfRevealsBlocked++;
    }
    session.decisionAudits.push({
      ts: ev.ts || new Date().toISOString(),
      phase: ev.phase || 'unknown',
      day: Number(ev.day || 0),
      seatIdx: ev.seatIdx ?? -1,
      login: ev.login || '',
      roleId: Number(ev.role || 0),
      modelId: ev.modelId || '',
      fallbackUsed: Boolean(ev.fallbackUsed),
      fallbackReason: ev.fallbackReason || '',
      selfRevealBlocked: Boolean(ev.selfRevealBlocked),
      finalOutput: ev.finalOutput !== undefined ? ev.finalOutput : null,
    });
    if (session.decisionAudits.length > 500) session.decisionAudits.shift();
  }

  function buildIntegrity(status) {
    const pureAiArena = Number(session.config.realPlayers || 0) === 0;
    const noSafeAppBias = !session.config.safeApp;
    const noForcedRoles = Number(session.config.appRole || 0) === 0;
    const noPromptLeakDetected = session.leakViolations.length === 0;
    const exactManifest = session.seats.length > 0 && session.seats.every((s) => !s.isBot || Boolean(s.modelId));
    const traceComplete = session.traceCount > 0 && !session.traceWriteFailed && !session.usedLocalBot;
    let grade = 'LIVE';
    if (status === 'aborted') grade = 'ABORTED';
    else if (status === 'completed' && pureAiArena && session.traceCount === 0) grade = 'LOCAL';
    else if (status === 'completed') {
      grade = (pureAiArena && noSafeAppBias && noForcedRoles && noPromptLeakDetected && exactManifest && traceComplete && !session.totals.errors)
        ? 'CERTIFIED'
        : 'MIXED';
    }
    return {
      pureAiArena,
      noSafeAppBias,
      noForcedRoles,
      traceComplete,
      noPromptLeakDetected,
      exactManifest,
      leakViolationsCount: session.leakViolations.length,
      grade,
    };
  }

  function buildMetrics() {
    const tot = session.totals;
    const byModelOut = {};
    for (const [k, m] of Object.entries(session.byModel)) {
      const avgLat = m._latencies.length
        ? Math.round(m._latencies.reduce((a, b) => a + b, 0) / m._latencies.length)
        : 0;
      byModelOut[k] = {
        modelId: m.modelId,
        modelName: m.modelName,
        provider: m.provider,
        calls: m.calls,
        errors: m.errors,
        errorRate: m.calls > 0 ? Number(((m.errors / m.calls) * 100).toFixed(1)) : 0,
        fallbacks: m.fallbacks,
        fallbackRate: m.calls > 0 ? Number(((m.fallbacks / m.calls) * 100).toFixed(1)) : 0,
        selfRevealsBlocked: m.selfRevealsBlocked,
        cacheHits: m.cacheHits,
        promptTokens: m.promptTokens,
        cachedTokens: m.cachedTokens,
        cacheWriteTokens: m.cacheWriteTokens,
        cacheHitRate: m.promptTokens > 0 ? Number(((m.cachedTokens / m.promptTokens) * 100).toFixed(1)) : 0,
        completionTokens: m.completionTokens,
        reasoningTokens: m.reasoningTokens,
        estCostUsd: Number(m.estCostUsd.toFixed(6)),
        avgLatencyMs: avgLat,
        p95LatencyMs: percentile(m._latencies, 95),
      };
    }
    const avgAll = session.latenciesAll.length
      ? Math.round(session.latenciesAll.reduce((a, b) => a + b, 0) / session.latenciesAll.length)
      : 0;
    return {
      totals: {
        ...tot,
        errorRate: tot.calls > 0 ? Number(((tot.errors / tot.calls) * 100).toFixed(1)) : 0,
        fallbackRate: tot.calls > 0 ? Number(((tot.fallbacks / tot.calls) * 100).toFixed(1)) : 0,
        cacheHitRate: tot.promptTokens > 0 ? Number(((tot.cachedTokens / tot.promptTokens) * 100).toFixed(1)) : 0,
        estCostUsd: Number(tot.estCostUsd.toFixed(6)),
        avgLatencyMs: avgAll,
        p95LatencyMs: percentile(session.latenciesAll, 95),
      },
      byModel: byModelOut,
    };
  }

  function snapshotReport({ status, winner, daysPlayed, players, aiTable, nightEvents } = {}) {
    const st = status || session.status;
    const endedAt = st === 'running' ? null : (session.endedAt || new Date().toISOString());
    const durationSec = Number(((Date.now() - session._startedMs) / 1000).toFixed(1));
    const deathsList = (aiTable && Array.isArray(aiTable.deaths)) ? aiTable.deaths : [];
    const deathByIdx = new Map(deathsList.map((d) => [d.idx, d]));
    const isWinSeat = (roleId) => {
      if (!winner) return null;
      if (winner === 'mafia') return MAFIA_WIN.has(roleId);
      if (winner === 'maniac') return roleId === 5;
      return !MAFIA_WIN.has(roleId) && roleId !== 5;
    };
    const updatedSeats = session.seats.map((s) => {
      const livePl = Array.isArray(players) ? players[s.seat - 1] : null;
      const d = deathByIdx.get(s.seat - 1);
      return {
        ...s,
        alive: livePl ? Boolean(livePl.alive) : s.alive,
        diedDay: d ? d.day : null,
        diedCause: d ? d.cause : null,
        won: isWinSeat(s.roleId),
      };
    });

    return {
      specVersion: session.specVersion,
      matchId: session.matchId,
      status: st,
      startedAt: session.startedAt,
      endedAt,
      durationSec,
      winner: winner || session.winner || null,
      daysPlayed: Number(daysPlayed || session.daysPlayed || 1),
      config: session.config,
      integrity: buildIntegrity(st),
      metrics: buildMetrics(),
      seats: updatedSeats,
      promptsByHash: session.promptsByHash,
      traceCount: session.traceCount,
      decisionAudits: session.decisionAudits,
      leakViolations: session.leakViolations,
      timeline: {
        speeches: (aiTable && Array.isArray(aiTable.speeches)) ? aiTable.speeches.slice() : [],
        votesByDay: (aiTable && Array.isArray(aiTable.votesByDay)) ? aiTable.votesByDay.slice() : [],
        deaths: deathsList.slice(),
        nightEvents: Array.isArray(nightEvents) ? nightEvents.slice() : [],
      },
    };
  }

  function persist(opts = {}) {
    try {
      const report = snapshotReport(opts);
      fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
      return report;
    } catch (_) {
      return null;
    }
  }

  function finalize(opts = {}) {
    if (session._finalized) return null;
    session._finalized = true;
    session.status = opts.status || (opts.winner ? 'completed' : 'aborted');
    session.winner = opts.winner || null;
    session.daysPlayed = Number(opts.daysPlayed || session.daysPlayed || 1);
    session.endedAt = new Date().toISOString();
    return persist({ ...opts, status: session.status });
  }

  function liveSummary() {
    const m = buildMetrics();
    return {
      matchId: session.matchId,
      status: session.status,
      startedAt: session.startedAt,
      traceCount: session.traceCount,
      integrity: buildIntegrity(session.status),
      totals: m.totals,
    };
  }

  // Write the initial manifest so in-progress games can also be inspected.
  persist({ status: 'running' });

  return {
    matchId: id,
    tracePath,
    reportPath,
    recordTrace,
    recordDecisionAudit,
    persist,
    finalize,
    liveSummary,
    snapshotReport,
  };
}

function listRuns(limit = 50) {
  try {
    if (!fs.existsSync(BENCH_DIR)) return [];
    const entries = fs.readdirSync(BENCH_DIR, { withFileTypes: true }).filter((d) => d.isDirectory());
    const runs = [];
    for (const d of entries) {
      const rp = path.join(BENCH_DIR, d.name, 'match_report.json');
      if (!fs.existsSync(rp)) continue;
      try {
        const rep = JSON.parse(fs.readFileSync(rp, 'utf8'));
        runs.push({
          matchId: rep.matchId || d.name,
          status: rep.status || 'unknown',
          startedAt: rep.startedAt || null,
          endedAt: rep.endedAt || null,
          durationSec: rep.durationSec || 0,
          winner: rep.winner || null,
          daysPlayed: rep.daysPlayed || 0,
          maxPlayers: rep.config?.maxPlayers || (rep.seats ? rep.seats.length : 0),
          realPlayers: rep.config?.realPlayers ?? 0,
          language: rep.config?.language || 'en',
          promptCache: rep.config?.promptCache !== false,
          grade: rep.integrity?.grade || 'UNKNOWN',
          integrity: rep.integrity || {},
          traceCount: rep.traceCount || 0,
          totals: rep.metrics?.totals || {},
        });
      } catch (_) {}
    }
    runs.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
    return runs.slice(0, Math.max(1, Math.min(200, Number(limit) || 50)));
  } catch (_) {
    return [];
  }
}

function getRunReport(matchId) {
  const id = safeMatchId(matchId);
  if (!id) return null;
  const rp = path.join(BENCH_DIR, id, 'match_report.json');
  try {
    if (!fs.existsSync(rp)) return null;
    return JSON.parse(fs.readFileSync(rp, 'utf8'));
  } catch (_) {
    return null;
  }
}

function getRunTracePath(matchId) {
  const id = safeMatchId(matchId);
  if (!id) return null;
  const tp = path.join(BENCH_DIR, id, 'llm_trace.jsonl');
  return fs.existsSync(tp) ? tp : null;
}

function getRunTrace(matchId, { limit = 120, offset = 0, modelId = '', seat = -1, onlyErrors = false } = {}) {
  const tp = getRunTracePath(matchId);
  if (!tp) return null;
  try {
    const raw = fs.readFileSync(tp, 'utf8').split(/\r?\n/).filter(Boolean);
    let rows = [];
    for (const line of raw) {
      try { rows.push(JSON.parse(line)); } catch (_) {}
    }
    if (modelId) rows = rows.filter((r) => r.modelId === modelId);
    if (seat >= 0) rows = rows.filter((r) => r.seatIdx === seat);
    if (onlyErrors) rows = rows.filter((r) => !r.ok || Boolean(r.error));
    const total = rows.length;
    const off = Math.max(0, Number(offset) || 0);
    const lim = Math.max(1, Math.min(500, Number(limit) || 120));
    return { total, offset: off, limit: lim, entries: rows.slice(off, off + lim) };
  } catch (_) {
    return null;
  }
}

function computeLeaderboard({ certifiedOnly = false } = {}) {
  const agg = {};
  let matchesCounted = 0;
  let certifiedMatches = 0;
  try {
    if (!fs.existsSync(BENCH_DIR)) {
      return { matchesCounted: 0, certifiedMatches: 0, certifiedOnly, models: [] };
    }
    const entries = fs.readdirSync(BENCH_DIR, { withFileTypes: true }).filter((d) => d.isDirectory());
    for (const d of entries) {
      const rp = path.join(BENCH_DIR, d.name, 'match_report.json');
      if (!fs.existsSync(rp)) continue;
      let rep;
      try { rep = JSON.parse(fs.readFileSync(rp, 'utf8')); } catch (_) { continue; }
      if (rep.status !== 'completed' || !rep.winner || !rep.traceCount) continue;
      const isCert = rep.integrity?.grade === 'CERTIFIED';
      if (isCert) certifiedMatches++;
      if (certifiedOnly && !isCert) continue;
      matchesCounted++;

      const botSeats = (rep.seats || []).filter((s) => s.isBot && s.modelId);
      const seatsPerModel = new Map();
      for (const s of botSeats) {
        if (!seatsPerModel.has(s.modelId)) seatsPerModel.set(s.modelId, []);
        seatsPerModel.get(s.modelId).push(s);
        const m = agg[s.modelId] || (agg[s.modelId] = {
          modelId: s.modelId,
          modelName: s.modelName || s.modelId,
          provider: s.provider || 'openrouter',
          seatGames: 0,
          wins: 0,
          townGames: 0,
          townWins: 0,
          mafiaGames: 0,
          mafiaWins: 0,
          neutralGames: 0,
          neutralWins: 0,
          survived: 0,
          daysSurvivedSum: 0,
          calls: 0,
          errors: 0,
          fallbacks: 0,
          selfRevealsBlocked: 0,
          promptTokens: 0,
          cachedTokens: 0,
          completionTokens: 0,
          reasoningTokens: 0,
          totalCostUsd: 0,
          _latSum: 0,
          _latWeight: 0,
          _p95Max: 0,
        });
        m.seatGames++;
        if (s.won) m.wins++;
        if (s.alive) m.survived++;
        m.daysSurvivedSum += s.alive ? Number(rep.daysPlayed || 1) : Number(s.diedDay || 1);
        const fac = s.faction || factionOf(s.roleId);
        if (fac === 'mafia') { m.mafiaGames++; if (s.won) m.mafiaWins++; }
        else if (fac === 'neutral') { m.neutralGames++; if (s.won) m.neutralWins++; }
        else { m.townGames++; if (s.won) m.townWins++; }
      }

      const byM = rep.metrics?.byModel || {};
      for (const [mId, stats] of Object.entries(byM)) {
        const m = agg[mId] || (agg[mId] = {
          modelId: mId,
          modelName: stats.modelName || mId,
          provider: stats.provider || 'openrouter',
          seatGames: 0, wins: 0, townGames: 0, townWins: 0, mafiaGames: 0, mafiaWins: 0, neutralGames: 0, neutralWins: 0,
          survived: 0, daysSurvivedSum: 0, calls: 0, errors: 0, fallbacks: 0, selfRevealsBlocked: 0,
          promptTokens: 0, cachedTokens: 0, completionTokens: 0, reasoningTokens: 0, totalCostUsd: 0,
          _latSum: 0, _latWeight: 0, _p95Max: 0,
        });
        const c = Number(stats.calls || 0);
        m.calls += c;
        m.errors += Number(stats.errors || 0);
        m.fallbacks += Number(stats.fallbacks || 0);
        m.selfRevealsBlocked += Number(stats.selfRevealsBlocked || 0);
        m.promptTokens += Number(stats.promptTokens || 0);
        m.cachedTokens += Number(stats.cachedTokens || 0);
        m.completionTokens += Number(stats.completionTokens || 0);
        m.reasoningTokens += Number(stats.reasoningTokens || 0);
        m.totalCostUsd += Number(stats.estCostUsd || 0);
        if (c > 0 && Number(stats.avgLatencyMs || 0) > 0) {
          m._latSum += Number(stats.avgLatencyMs) * c;
          m._latWeight += c;
        }
        if (Number(stats.p95LatencyMs || 0) > m._p95Max) m._p95Max = Number(stats.p95LatencyMs);
      }
    }
  } catch (_) {}

  const pct = (a, b) => (b > 0 ? Number(((a / b) * 100).toFixed(1)) : 0);
  const models = Object.values(agg).map((m) => ({
    modelId: m.modelId,
    modelName: m.modelName,
    provider: m.provider,
    seatGames: m.seatGames,
    wins: m.wins,
    winRate: pct(m.wins, m.seatGames),
    townGames: m.townGames,
    townWins: m.townWins,
    townWinRate: pct(m.townWins, m.townGames),
    mafiaGames: m.mafiaGames,
    mafiaWins: m.mafiaWins,
    mafiaWinRate: pct(m.mafiaWins, m.mafiaGames),
    neutralGames: m.neutralGames,
    neutralWins: m.neutralWins,
    neutralWinRate: pct(m.neutralWins, m.neutralGames),
    survivalRate: pct(m.survived, m.seatGames),
    avgDaysSurvived: m.seatGames > 0 ? Number((m.daysSurvivedSum / m.seatGames).toFixed(2)) : 0,
    calls: m.calls,
    errors: m.errors,
    errorRate: pct(m.errors, m.calls),
    fallbacks: m.fallbacks,
    fallbackRate: pct(m.fallbacks, m.calls),
    selfRevealsBlocked: m.selfRevealsBlocked,
    promptTokens: m.promptTokens,
    cachedTokens: m.cachedTokens,
    cacheHitRate: pct(m.cachedTokens, m.promptTokens),
    completionTokens: m.completionTokens,
    reasoningTokens: m.reasoningTokens,
    avgLatencyMs: m._latWeight > 0 ? Math.round(m._latSum / m._latWeight) : 0,
    p95LatencyMs: Math.round(m._p95Max),
    totalCostUsd: Number(m.totalCostUsd.toFixed(5)),
    avgCostPerSeatUsd: m.seatGames > 0 ? Number((m.totalCostUsd / m.seatGames).toFixed(5)) : 0,
  })).sort((a, b) => (b.winRate - a.winRate) || (b.seatGames - a.seatGames) || (a.fallbackRate - b.fallbackRate));

  return { matchesCounted, certifiedMatches, certifiedOnly, specVersion: BENCHMARK_SPEC_VERSION, models };
}

function leaderboardToCsv(board) {
  const cols = [
    'modelId', 'modelName', 'provider', 'seatGames', 'wins', 'winRate',
    'townGames', 'townWinRate', 'mafiaGames', 'mafiaWinRate', 'neutralGames', 'neutralWinRate', 'survivalRate', 'avgDaysSurvived',
    'calls', 'fallbackRate', 'errorRate', 'selfRevealsBlocked',
    'avgLatencyMs', 'p95LatencyMs', 'promptTokens', 'cachedTokens', 'cacheHitRate',
    'completionTokens', 'reasoningTokens', 'totalCostUsd', 'avgCostPerSeatUsd',
  ];
  const escCsv = (v) => {
    const s = String(v ?? '');
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const lines = [cols.join(',')];
  for (const row of (board.models || [])) {
    lines.push(cols.map((c) => escCsv(row[c])).join(','));
  }
  return lines.join('\n') + '\n';
}

module.exports = {
  BENCH_DIR,
  BENCHMARK_SPEC_VERSION,
  BENCHMARK_REQUIREMENTS,
  safeMatchId,
  sha256,
  factionOf,
  createBenchmarkSession,
  listRuns,
  getRunReport,
  getRunTracePath,
  getRunTrace,
  computeLeaderboard,
  leaderboardToCsv,
};
