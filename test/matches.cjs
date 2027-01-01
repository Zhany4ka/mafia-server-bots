'use strict';
// Exercise the actual server and socket bots without contacting model providers.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { FALLBACK_D1, getRoleName } = require('../tools/ai-i18n');

const root = path.resolve(__dirname, '..');
const deck = [1, 1, 2, 2, 2, 2, 3, 4, 6, 7];
const languages = ['en', 'kk', 'ru'];

async function play(lang) {
  const id = ['smoke', lang, process.pid, Date.now()].join('-');
  const env = {
    ...process.env, GAME_LANG: lang, AI_OFFLINE: '1',
    OPENROUTER_API_KEY: '', DEEPSEEK_API_KEY: '',
    BOT_HOST: '127.0.0.1', BOT_PORT: '0', BOT_LOG: id + '.log',
    MAX_PLAYERS: String(deck.length), REAL_PLAYERS: '0', BOT_COUNT: String(deck.length),
    ROLE_POOL: deck.join(','), SAFE_APP: '', APP_ROLE: '',
    BENCHMARK_DISABLE: '0', BENCHMARK_MATCH_ID: id, LOBBY_AUTO: '', MANUAL_BOT_START: '0',
    SPEECH_GAP_MS: '60', BALAGAN_MS: '3000', NIGHT_ENTRY_MS: '300',
    MAFIA_DISCUSS_MS: '3200', NIGHT_DISCUSSION_MS: '1500', LLM_VOTES: '1',
    BOT_TIMEOUT: '300000',
  };
  const children = [];
  let tail = '';
  let results = 0;
  let serverPort;
  const launch = (script, extra) => {
    const child = spawn(process.execPath, [script], {
      cwd: root, windowsHide: true, env: { ...env, ...extra },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    const lines = require('node:readline').createInterface({ input: child.stdout });
    lines.on('line', line => {
      tail = (tail + line + '\n').slice(-6000);
      if (script === 'unifiedserver.js') {
        const match = line.match(/listening on :(\d+)/);
        if (match) serverPort = match[1];
      } else if (line.includes('=== ENDGAME ===')) results++;
    });
    child.stderr.setEncoding('utf8').on('data', s => { tail = (tail + s).slice(-6000); });
    return child;
  };
  const until = async (predicate, timeout, description) => {
    const end = Date.now() + timeout;
    do {
      if (await predicate()) return;
      if (children.some(c => c.exitCode !== null || c.signalCode)) break;
      await sleep(150);
    } while (Date.now() < end);
    throw new Error('Did not reach ' + description);
  };

  try {
    launch('unifiedserver.js');
    await until(() => serverPort, 10000, 'server startup');
    const base = 'http://127.0.0.1:' + serverPort;
    launch('bots.js', { BOT_URL: base });
    let state;
    let phase;
    await until(async () => {
      const response = await fetch(base + '/status', { signal: AbortSignal.timeout(3000) });
      state = await response.json();
      if (phase !== state.phase) {
        phase = state.phase;
        if (phase === 'speech') console.log(lang, 'day', state.day, 'alive', state.list.filter(p => p.alive).length);
      }
      return phase === 'over' && results === deck.length;
    }, 300000, 'a final result for every bot');

    const report = JSON.parse(await readFile(path.join(root, 'benchmarks', id, 'match_report.json'), 'utf8'));
    assert.equal(report.status, 'completed');
    assert.equal(report.winner, state.winner);
    assert.ok(['mafia', 'mirn'].includes(state.winner));
    assert.equal(state.bots, deck.length);
    assert.equal(state.humans, 0);
    assert.equal(state.language, lang);
    assert.equal(state.llmUsage.calls, 0);
    assert.equal(report.traceCount, 0);
    assert.equal(report.integrity.grade, 'LOCAL');
    assert.deepEqual(state.list.map(p => p.roleId).sort(), deck.slice().sort());
    for (const p of state.list) assert.equal(p.role, getRoleName(p.roleId, lang));
    const { speeches, votesByDay, nightEvents } = report.timeline;
    const first = speeches.filter(s => s.kind === 'speech' && s.day === 1);
    assert.equal(new Set(first.map(s => s.speakerIdx)).size, deck.length);
    for (const s of first) assert.ok(FALLBACK_D1[lang].includes(s.text), 'Unexpected opening speech ' + s.text);
    assert.ok(votesByDay.length && votesByDay[0].votes.length === deck.length);
    if (state.day > 1) assert.ok(nightEvents.some(n => n.action === 'night_summary'));
    const log = await readFile(path.join(root, 'logs', id + '.log'), 'utf8');
    assert.doesNotMatch(log + tail, /handler error|TypeError|ReferenceError|uncaughtException|night timeout|night LLM error| ERR /);
    console.log(lang, 'passed:', state.winner === 'mirn' ? 'Town' : 'Mafia', 'won, days:', state.day,
      'ballots:', votesByDay.length, 'results:', results, 'report:', id);
  } catch (err) {
    console.error(lang, id, tail);
    throw err;
  } finally {
    await Promise.all(children.map(async child => {
      if (child.exitCode === null && !child.signalCode) {
        const done = once(child, 'exit');
        child.kill();
        await done;
      }
    }));
  }
}

const requested = process.argv.slice(2);
for (const lang of requested) assert.ok(languages.includes(lang), 'Choose en, kk or ru');
Promise.allSettled((requested.length ? requested : languages).map(play)).then(runs => {
  for (const run of runs) if (run.status === 'rejected') {
    console.error(run.reason);
    process.exitCode = 1;
  }
});
