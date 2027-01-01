'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');
const fs = require('node:fs');
const path = require('node:path');
const { io } = require('socket.io-client');
const { encodePayload, decodePayload } = require('../codec');

const models = require('../tools/models');
const deepseek = require('../tools/deepseek');
const aiI18n = require('../tools/ai-i18n');
const ai = require('../ai');
const benchmark = require('../tools/benchmark');
const { PANEL_I18N, serializePanelI18nForBrowser } = require('../tools/panel-i18n');

test('10-Model Arena catalog & dual-provider routing (OpenRouter + DeepSeek API)', () => {
  assert.equal(models.DEFAULT_ARENA_10.length, 10);
  const expected = [
    ['openai/gpt-6.2-sol', 'openrouter', 'auto'],
    ['anthropic/claude-opus-5.6', 'openrouter', 'explicit'],
    ['google/gemini-4-carbon', 'openrouter', 'explicit'],
    ['deepseek:deepseek-flash', 'deepseek', 'auto'],
    ['z-ai/glm-5.4', 'openrouter', 'auto'],
    ['moonshotai/kimi-k3.1-pro', 'openrouter', 'auto'],
    ['meta/muse-glimmer-1.5', 'openrouter', 'auto'],
    ['qwen/qwen4-max', 'openrouter', 'explicit'],
    ['minimax/minimax-m4', 'openrouter', 'auto'],
    ['mistralai/mistral-large-4-0', 'openrouter', 'auto'],
  ];
  expected.forEach(([id, provider, cacheMode], idx) => {
    assert.equal(models.DEFAULT_ARENA_10[idx], id);
    const spec = models.resolveModelSpec(id);
    assert.equal(spec.provider, provider);
    assert.equal(spec.cacheMode, cacheMode);
  });

  // Mandatory-reasoning OpenRouter models must carry low-effort guard & generous max_tokens headroom
  for (const id of [
    'openai/gpt-6.2-sol',
    'anthropic/claude-opus-5.6',
    'google/gemini-4-carbon',
    'z-ai/glm-5.4',
    'meta/muse-glimmer-1.5',
    'minimax/minimax-m4',
    'mistralai/mistral-large-4-0',
  ]) {
    const sp = models.resolveModelSpec(id);
    assert.equal(sp.reasoningMode, 'low', id + ' must use reasoningMode=low');
    assert.ok(sp.minMaxTokens >= 1600, id + ' must have minMaxTokens >= 1600 to prevent reasoning truncation');
  }
  const gemini = models.resolveModelSpec('google/gemini-4-carbon');
  assert.ok(gemini.minMaxTokens >= 2048);
  assert.ok(gemini.minTimeoutMs >= 35000);
  assert.equal(models.resolveModelSpec('qwen/qwen4-max').reasoningMode, undefined);
  assert.equal(models.resolveModelSpec('moonshotai/kimi-k3.1-pro').reasoningMode, undefined);

  // Per-bot slot assignment (including duplicate login suffix)
  assert.equal(models.getModelForBot('Alpha', models.DEFAULT_BOT_MODELS).id, 'openai/gpt-6.2-sol');
  assert.equal(models.getModelForBot('Delta', models.DEFAULT_BOT_MODELS).id, 'deepseek:deepseek-flash');
  assert.equal(models.getModelForBot('Delta_2', models.DEFAULT_BOT_MODELS).provider, 'deepseek');
  assert.equal(models.getModelForBot('Juliet', models.DEFAULT_BOT_MODELS).id, 'mistralai/mistral-large-4-0');

  // Custom per-bot override works for any OpenRouter slug
  const custom = models.DEFAULT_BOT_MODELS.slice();
  custom[0] = 'anthropic/claude-opus-5.6';
  custom[1] = 'custom-org/custom-model-1';
  assert.equal(models.getModelForBot('Alpha', custom).id, 'anthropic/claude-opus-5.6');
  const customSpec = models.getModelForBot('Bravo', custom);
  assert.equal(customSpec.provider, 'openrouter');
  assert.equal(customSpec.apiModel, 'custom-org/custom-model-1');

  // Language normalization defaults to English
  assert.equal(models.normalizeLang(''), 'en');
  assert.equal(models.normalizeLang(undefined), 'en');
  assert.equal(models.normalizeLang('fr'), 'en');
  assert.equal(models.normalizeLang('kk'), 'kk');
  assert.equal(models.normalizeLang('KZ'), 'kk');
  assert.equal(models.normalizeLang('ru'), 'ru');
});

test('Prompt caching formatting (explicit cache_control vs auto prefix) & usage telemetry', () => {
  const table = [
    { roleId: 1 }, { roleId: 1 }, { roleId: 6 }, { roleId: 4 }, { roleId: 3 },
    { roleId: 7 }, { roleId: 2 }, { roleId: 2 }, { roleId: 2 }, { roleId: 2 },
  ];
  const sysEn1 = aiI18n.buildStaticSystemPrompt(table, 'en');
  const sysEn2 = aiI18n.buildStaticSystemPrompt(table, 'en');
  const sysKk = aiI18n.buildStaticSystemPrompt(table, 'kk');
  const sysRu = aiI18n.buildStaticSystemPrompt(table, 'ru');

  assert.equal(sysEn1, sysEn2, 'Static system prompt must be byte-identical across turns');
  assert.ok(sysEn1.length > 2500, 'Static system prompt should be large enough for prompt cache thresholds');
  assert.ok(sysKk.length > 2500);
  assert.ok(sysRu.length > 2500);
  assert.notEqual(sysEn1, sysKk);
  assert.notEqual(sysEn1, sysRu);

  const msgs = [
    { role: 'system', content: sysEn1, cacheable: true },
    { role: 'user', parts: [{ text: 'BOARD PREFIX\n' + 'x'.repeat(300), cacheable: true }, { text: 'DYNAMIC TASK' }] },
  ];

  // Explicit-cache providers (Anthropic, Google, Qwen) receive cache_control: { type: 'ephemeral' }
  for (const id of ['anthropic/claude-opus-5.6', 'google/gemini-4-carbon', 'qwen/qwen4-max']) {
    const spec = models.resolveModelSpec(id);
    const out = deepseek.formatMessagesForProvider(msgs, spec, true);
    assert.ok(Array.isArray(out[0].content), id + ' system content should be block array');
    assert.deepEqual(out[0].content[0].cache_control, { type: 'ephemeral' });
    assert.ok(Array.isArray(out[1].content), id + ' user content should be block array');
    assert.deepEqual(out[1].content[0].cache_control, { type: 'ephemeral' });
    assert.equal(out[1].content[1].cache_control, undefined, 'dynamic suffix must NOT be marked cacheable');

    // When caching is disabled, fall back to plain strings without cache_control
    const off = deepseek.formatMessagesForProvider(msgs, spec, false);
    assert.equal(typeof off[0].content, 'string');
    assert.equal(typeof off[1].content, 'string');
  }

  // Auto-cache providers (OpenAI, DeepSeek, Mistral, etc.) receive clean concatenated strings
  for (const id of ['openai/gpt-6.2-sol', 'deepseek:deepseek-flash', 'mistralai/mistral-large-4-0']) {
    const spec = models.resolveModelSpec(id);
    const out = deepseek.formatMessagesForProvider(msgs, spec, true);
    assert.equal(typeof out[0].content, 'string');
    assert.equal(typeof out[1].content, 'string');
    assert.ok(out[1].content.includes('BOARD PREFIX'));
    assert.ok(out[1].content.includes('DYNAMIC TASK'));
  }

  // Telemetry merging
  deepseek.resetUsageStats();
  deepseek.mergeUsageDelta({
    modelId: 'anthropic/claude-opus-5.6',
    modelName: 'Claude Opus 5.6',
    provider: 'openrouter',
    calls: 2,
    cacheHits: 1,
    promptTokens: 2000,
    cachedTokens: 1200,
    cacheWriteTokens: 800,
    completionTokens: 150,
    estCostUsd: 0.012,
  });
  const stats = deepseek.getUsageStats();
  assert.equal(stats.calls, 2);
  assert.equal(stats.cachedTokens, 1200);
  assert.equal(stats.cacheHitRate, 60);
  assert.equal(stats.byModel['anthropic/claude-opus-5.6'].calls, 2);
});

test('Multilingual EN/KK/RU claim detection, self-reveal filter, and Kazakh speech preservation', () => {
  // Default language is English when GAME_LANG unset
  const prevLang = process.env.GAME_LANG;
  delete process.env.GAME_LANG;
  assert.equal(ai.getGameLang(), 'en');
  if (prevLang !== undefined) process.env.GAME_LANG = prevLang;

  // Claim detection across EN, KK, RU (returns active-role numeric roleId: 4=Sheriff, 3=Doctor, 10=Thief; null for Civilian)
  assert.equal(ai.detectClaim("I'm Sheriff, checked 3 red"), 4);
  assert.equal(ai.detectClaim('Мен шерифпін, 3 қара тексеріс'), 4);
  assert.equal(ai.detectClaim('я шериф, 3 чёрный'), 4);
  assert.equal(ai.detectClaim("I'm the Doctor, healed 4"), 3);
  assert.equal(ai.detectClaim('Мен дәрігермін, 4-ті емдедім'), 3);
  assert.equal(ai.detectClaim('я доктор, лечил 4'), 3);
  assert.equal(ai.detectClaim("I'm Thief, I gagged 5"), 10);
  assert.equal(ai.detectClaim('Мен ұрымын, 5-тің аузын жаптым'), 10);
  assert.equal(ai.detectClaim("I'm just a civilian"), null);
  assert.equal(ai.detectClaim('Мен бейбітпін, рөлім жоқ'), null);

  // Self-reveal protection across EN, KK, RU
  assert.equal(ai.hasEvilSelfReveal("I'm mafia, don't vote me"), true);
  assert.equal(ai.hasEvilSelfReveal('Мен мафиямын, достар'), true);
  assert.equal(ai.hasEvilSelfReveal('я вампир и укусил 5'), true);
  assert.equal(ai.hasEvilSelfReveal('3 feels suspicious, checking 7 next'), false);
  assert.equal(ai.hasEvilSelfReveal('3 күмәнді сөйледі, 7-ні тексерейік'), false);

  // Kazakh Unicode letters preserved, [ ] brackets stripped
  const cleanedKk = ai.cleanSpeech('[Бейбіт]: Әңгіме қызық, 3-ші ойыншының сөзі өте күмәнді — ұрысқа ұқсайды!');
  assert.ok(!cleanedKk.includes('['), 'speech must not contain formatting tags');
  assert.ok(cleanedKk.includes('Әңгіме') && cleanedKk.includes('ойыншының') && cleanedKk.includes('ұрысқа'));
});

test('Panel i18n serialization & completeness across EN, KK, RU', () => {
  const serialized = serializePanelI18nForBrowser();
  const parsed = new Function('return (' + serialized + ')')();
  for (const lang of ['en', 'kk', 'ru']) {
    assert.ok(parsed[lang], 'missing lang ' + lang);
    assert.equal(Object.keys(parsed[lang].roles).length, 16, lang + ' must translate all 16 roles');
    assert.equal(Object.keys(parsed[lang].phases).length, 12, lang + ' must translate all 12 phases (incl. staging)');
    assert.equal(typeof parsed[lang].heroOfflineSub(10, 1, 9), 'string');
    assert.equal(typeof parsed[lang].toastMismatch(9, 10), 'string');
    assert.ok(parsed[lang].nightActFmt, lang + ' must include nightActFmt');
    for (const act of ['rob', 'robbed', 'heal', 'sheriff', 'don', 'putana', 'maniac', 'maniac_self', 'twoface_check', 'twoface_kill', 'vamp', 'ninja', 'lawyer', 'kommunist', 'hunter', 'mafia_vote', 'mafia_shot', 'pathfinder_wolf', 'night_summary']) {
      assert.equal(typeof parsed[lang].nightActFmt[act], 'function', lang + ' missing nightActFmt.' + act);
      const txt = parsed[lang].nightActFmt[act]('#2 Bravo', { isMafia: true, foundRole: 4, guessedRole: 4, hit: true, infected: true, count: 2, outcome: 'healed', deaths: [{ idx: 1, login: 'Bravo', roleId: 2 }] }, (id) => parsed[lang].roles[id]?.name || '#' + id);
      assert.ok(typeof txt === 'string' && txt.length > 0, lang + ' nightActFmt.' + act + ' must return non-empty text');
    }
  }
  assert.equal(PANEL_I18N.en.brandTitle, 'Mafia Server');
  assert.equal(PANEL_I18N.kk.brandTag, 'Жүргізуші Кабинеті');
});

test('UnifiedServer exposes per-bot models, language, promptCache, and BotLlmUsage telemetry', async (t) => {
  const cwd = path.resolve(__dirname, '..');
  const log = 'test-mm-' + process.pid + '-' + Date.now() + '.log';
  const env = {
    ...process.env,
    BOT_PORT: '0',
    BOT_HOST: '127.0.0.1',
    BOT_LOG: log,
    MAX_PLAYERS: '10',
    REAL_PLAYERS: '1',
    ROLE_POOL: '1,1,2,2,2,2,3,4,6,7',
  };
  delete env.GAME_LANG;
  delete env.PROMPT_CACHE;
  delete env.BOT_MODELS;

  const proc = spawn(process.execPath, ['-r', './test/offline-ai.cjs', 'unifiedserver.js'], {
    cwd,
    windowsHide: true,
    env,
  });
  let out = '';
  proc.stdout.on('data', (d) => { out += d; });
  proc.stderr.on('data', (d) => { out += d; });

  const sockets = [];
  t.after(async () => {
    for (const s of sockets) s.disconnect();
    if (proc.exitCode === null && !proc.signalCode) {
      await new Promise((r) => { proc.once('exit', r); proc.kill(); });
    }
    fs.rmSync(path.join(cwd, 'logs', log), { force: true });
    assert.doesNotMatch(out, /handler error|TypeError|ReferenceError|uncaughtException/);
  });

  const end = Date.now() + 8000;
  let port = null;
  while (Date.now() < end && !port) {
    port = out.match(/listening on :(\d+)/)?.[1] || null;
    if (!port) await sleep(20);
  }
  assert.ok(port, 'Server failed to listen: ' + out);
  const base = 'http://127.0.0.1:' + port;
  const req = async (route, body) => (await fetch(base + route, body ? { method: 'POST', body: JSON.stringify(body) } : {})).json();

  // Defaults: English + Prompt Cache ON + 20-slot botModels
  const st0 = await req('/status');
  assert.equal(st0.language, 'en');
  assert.equal(st0.promptCache, true);
  assert.equal(st0.botModels.length, 20);
  assert.equal(st0.botModels[0], 'openai/gpt-6.2-sol');
  assert.equal(st0.botModels[3], 'deepseek:deepseek-flash');

  // Update via /admin/config: switch to Kazakh + custom model on Alpha
  const customModels = models.DEFAULT_BOT_MODELS.slice();
  customModels[0] = 'anthropic/claude-opus-5.6';
  const cfgRes = await req('/admin/config', {
    language: 'kk',
    promptCache: false,
    botModels: customModels,
  });
  assert.equal(cfgRes.ok, true);

  // Connect two bots (Alpha & Delta) and emit BotLlmUsage
  async function joinBot(login) {
    const s = io(base, { path: '/new', transports: ['websocket'], reconnection: false });
    sockets.push(s);
    await new Promise((res) => s.once('connect', res));
    const gotLogin = new Promise((res) => s.once('ResultLogin', res));
    s.emit('Login', encodePayload({ login, i: 'bot' }));
    await gotLogin;
    const gotJoin = new Promise((res) => s.once('JoinServerDone', res));
    s.emit('JoinServer', encodePayload({ name: login, room: 'botroom' }));
    await gotJoin;
    return s;
  }

  const alphaSock = await joinBot('Alpha');
  await joinBot('Delta');

  alphaSock.emit('BotLlmUsage', encodePayload({
    modelId: 'anthropic/claude-opus-5.6',
    modelName: 'Claude Opus 5.6',
    provider: 'openrouter',
    calls: 3,
    cacheHits: 2,
    promptTokens: 3000,
    cachedTokens: 2100,
    cacheWriteTokens: 900,
    completionTokens: 180,
    estCostUsd: 0.015,
  }));
  await sleep(60);

  const st1 = await req('/status');
  assert.equal(st1.language, 'kk');
  assert.equal(st1.promptCache, false);
  const alphaEntry = st1.list.find((p) => p.login === 'Alpha');
  const deltaEntry = st1.list.find((p) => p.login === 'Delta');
  assert.equal(alphaEntry.model, 'anthropic/claude-opus-5.6');
  assert.equal(alphaEntry.provider, 'openrouter');
  assert.equal(deltaEntry.model, 'deepseek:deepseek-flash');
  assert.equal(deltaEntry.provider, 'deepseek');
  assert.equal(st1.llmUsage.calls, 3);
  assert.equal(st1.llmUsage.cachedTokens, 2100);
  assert.equal(st1.llmUsage.cacheHitRate, 70);
  assert.ok(Array.isArray(st1.nightEvents), '/status must expose nightEvents array');
});

test('Director nightEvents captures night actions & Mafia chat without leaking into public recentChat', async (t) => {
  const cwd = path.resolve(__dirname, '..');
  const log = 'test-night-' + process.pid + '-' + Date.now() + '.log';
  const roles = [1, 1, 6, 4, 3, 7, 2, 2, 2, 2];
  const proc = spawn(process.execPath, ['-r', './test/offline-ai.cjs', 'unifiedserver.js'], {
    cwd,
    windowsHide: true,
    env: {
      ...process.env,
      BOT_PORT: '0',
      BOT_HOST: '127.0.0.1',
      BOT_LOG: log,
      MAX_PLAYERS: '10',
      REAL_PLAYERS: '0',
      ROLE_POOL: roles.join(','),
      LOBBY_AUTO: '1',
      SPEECH_GAP_MS: '15',
      BALAGAN_MS: '60',
      NIGHT_DISCUSSION_MS: '80',
      MAFIA_DISCUSS_MS: '60',
      NIGHT_GAP_MS: '20',
      NIGHT_ENTRY_MS: '40',
      LLM_VOTES: '1',
    },
  });
  let out = '';
  proc.stdout.on('data', (d) => { out += d; });
  proc.stderr.on('data', (d) => { out += d; });
  const sockets = [];
  t.after(async () => {
    for (const s of sockets) s.disconnect();
    if (proc.exitCode === null && !proc.signalCode) {
      await new Promise((r) => { proc.once('exit', r); proc.kill(); });
    }
    fs.rmSync(path.join(cwd, 'logs', log), { force: true });
    assert.doesNotMatch(out, /handler error|TypeError|ReferenceError|uncaughtException/);
  });

  const until = async (fn, label, ms = 12000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = await fn();
      if (v) return v;
      await sleep(25);
    }
    assert.fail('Timed out waiting for ' + label);
  };

  const port = await until(() => out.match(/listening on :(\d+)/)?.[1], 'server port');
  const base = 'http://127.0.0.1:' + port;
  const status = async () => (await fetch(base + '/status')).json();

  // Connect 10 bot clients that speak, vote, and submit night actions
  const byLogin = new Map();
  for (let i = 0; i < 10; i++) {
    const s = io(base, { path: '/new', transports: ['websocket'], reconnection: false });
    sockets.push(s);
    const login = models.BOT_NAMES[i];
    await new Promise((res) => s.once('connect', res));
    const gotLogin = new Promise((res) => s.once('ResultLogin', res));
    s.emit('Login', encodePayload({ login, i: 'bot' }));
    await gotLogin;
    const gotJoin = new Promise((res) => s.once('JoinServerDone', res));
    s.emit('JoinServer', encodePayload({ name: login, room: 'botroom' }));
    await gotJoin;
    s.on('YourTurn', () => {
      s.emit('SendMessage', encodePayload({ message: 'Day speech from ' + login, room: 'botroom' }));
    });
    byLogin.set(login, s);
  }

  // Wait until Night 1 begins
  const nightSt = await until(async () => {
    const st = await status();
    return st.phase === 'night' ? st : null;
  }, 'night phase', 20000);

  const alive = nightSt.list.filter((p) => p.alive);
  const target = alive.find((p) => p.roleId === 2) || alive[0];
  const stageMap = { 3: 16, 4: 12, 6: 14, 7: 18 };
  const mafSide = new Set([1, 6]);

  for (const p of alive) {
    const sock = byLogin.get(p.login);
    if (stageMap[p.roleId]) {
      sock.emit('NightAct', encodePayload({ room: 'botroom', PlayerName: target.login, Etap: stageMap[p.roleId] }));
    }
    if (mafSide.has(p.roleId)) {
      sock.emit('SendMessageMafii', encodePayload({ room: 'botroom', message: 'Secret mafia plan on ' + target.login }));
      sock.emit('VoteMafia', encodePayload({ room: 'botroom', PlayerName: target.login }));
    }
  }

  // Wait until night resolves (Day 2 or game over)
  const afterSt = await until(async () => {
    const st = await status();
    return (st.day >= 2 || st.phase === 'over') && st.nightEvents.some((e) => e.action === 'night_summary') ? st : null;
  }, 'night resolution');

  const actions = afterSt.nightEvents.map((e) => e.action);
  assert.ok(actions.includes('mafia_chat'), 'should record mafia_chat');
  assert.ok(actions.includes('mafia_vote'), 'should record mafia_vote');
  assert.ok(actions.includes('mafia_shot'), 'should record mafia_shot');
  assert.ok(actions.includes('night_summary'), 'should record night_summary');
  assert.ok(actions.some((a) => ['heal', 'sheriff', 'don', 'putana'].includes(a)), 'should record active role night actions');

  // Ensure ZERO secret Mafia chat or night actions leaked into public recentChat!
  assert.ok(
    afterSt.recentChat.every((m) => !String(m.text || '').includes('Secret mafia plan')),
    'Private Mafia chat must NEVER leak into public recentChat / AI table memory'
  );
});

test('Soft New Match (/admin/newmatch) resets room & applies config without restarting server or dropping humans', async (t) => {
  const cwd = path.resolve(__dirname, '..');
  const log = 'test-newmatch-' + process.pid + '-' + Date.now() + '.log';
  const proc = spawn(process.execPath, ['-r', './test/offline-ai.cjs', 'unifiedserver.js'], {
    cwd,
    windowsHide: true,
    env: {
      ...process.env,
      BOT_PORT: '0',
      BOT_HOST: '127.0.0.1',
      BOT_LOG: log,
      MAX_PLAYERS: '10',
      REAL_PLAYERS: '1',
      ROLE_POOL: '1,1,2,2,2,2,3,4,6,7',
    },
  });
  let out = '';
  proc.stdout.on('data', (d) => { out += d; });
  proc.stderr.on('data', (d) => { out += d; });
  const sockets = [];
  t.after(async () => {
    for (const s of sockets) s.disconnect();
    if (proc.exitCode === null && !proc.signalCode) {
      await new Promise((r) => { proc.once('exit', r); proc.kill(); });
    }
    fs.rmSync(path.join(cwd, 'logs', log), { force: true });
    assert.doesNotMatch(out, /handler error|TypeError|ReferenceError|uncaughtException/);
  });

  const end = Date.now() + 8000;
  let port = null;
  while (Date.now() < end && !port) {
    port = out.match(/listening on :(\d+)/)?.[1] || null;
    if (!port) await sleep(20);
  }
  assert.ok(port, 'Server failed to listen');
  const base = 'http://127.0.0.1:' + port;
  const req = async (route, body) => (await fetch(base + route, body ? { method: 'POST', body: JSON.stringify(body) } : {})).json();

  async function joinClient(login, isBot) {
    const s = io(base, { path: '/new', transports: ['websocket'], reconnection: false });
    sockets.push(s);
    await new Promise((res) => s.once('connect', res));
    const gotLogin = new Promise((res) => s.once('ResultLogin', res));
    s.emit('Login', encodePayload({ login, i: isBot ? 'bot' : 'player' }));
    await gotLogin;
    const gotJoin = new Promise((res) => s.once('JoinServerDone', res));
    s.emit('JoinServer', encodePayload({ name: login, room: 'botroom' }));
    await gotJoin;
    return s;
  }

  const humanSock = await joinClient('HumanTester', false);
  const botSock = await joinClient('Alpha', true);

  const stBefore = await req('/status');
  assert.equal(stBefore.players, 2);
  assert.equal(stBefore.max, 10);

  const humanLeft = new Promise((res) => humanSock.once('LeaveRoomDone', res));
  const botDisconnected = new Promise((res) => botSock.once('disconnect', res));

  // Soft reset with updated table size, 0 humans, manual staging ON
  const resetRes = await req('/admin/newmatch', {
    max: 12,
    realPlayers: 0,
    manualBotStart: true,
    language: 'kk',
    rolePool: [1, 1, 6, 4, 3, 7, 5, 10, 2, 2, 2, 2],
  });
  assert.equal(resetRes.ok, true);
  assert.equal(resetRes.phase, 'lobby');

  await Promise.all([humanLeft, botDisconnected]);
  await sleep(30);

  // Human socket MUST stay connected and able to query ListOfServers without re-login!
  assert.equal(humanSock.connected, true, 'Human socket must stay alive across /admin/newmatch');
  assert.equal(proc.exitCode, null, 'Server process must NOT restart or exit');

  const stAfter = await req('/status');
  assert.equal(stAfter.phase, 'lobby');
  assert.equal(stAfter.players, 0);
  assert.equal(stAfter.max, 12);
  assert.equal(stAfter.realPlayers, 0);
  assert.equal(stAfter.manualBotStart, true);
  assert.equal(stAfter.language, 'kk');

  // Switch back to 1 human so classic room is visible to human client on ListOfServers
  await req('/admin/config', { realPlayers: 1 });
  const listP = new Promise((res) => humanSock.once('ListOfServers', (roomsBuf, watchBuf) => res({
    rooms: decodePayload(roomsBuf),
    watch: decodePayload(watchBuf),
  })));
  humanSock.emit('ListOfServers', encodePayload({}));
  const listData = await listP;
  assert.ok(Array.isArray(listData.rooms) && listData.rooms.length >= 1);
  assert.equal(listData.rooms[0].numberPlayer, 12, 'Room list must immediately reflect updated capacity');
});

test('0-Human Spectator Staging (MANUAL_BOT_START=1): viewers join before Day 1, then /admin/startmatch begins match', async (t) => {
  const cwd = path.resolve(__dirname, '..');
  const log = 'test-staging-' + process.pid + '-' + Date.now() + '.log';
  const proc = spawn(process.execPath, ['-r', './test/offline-ai.cjs', 'unifiedserver.js'], {
    cwd,
    windowsHide: true,
    env: {
      ...process.env,
      BOT_PORT: '0',
      BOT_HOST: '127.0.0.1',
      BOT_LOG: log,
      MAX_PLAYERS: '10',
      REAL_PLAYERS: '0',
      MANUAL_BOT_START: '1',
      ROLE_POOL: '1,1,6,4,3,7,2,2,2,2',
      LOBBY_AUTO: '1',
      SPEECH_GAP_MS: '20',
      BALAGAN_MS: '80',
    },
  });
  let out = '';
  proc.stdout.on('data', (d) => { out += d; });
  proc.stderr.on('data', (d) => { out += d; });
  const sockets = [];
  t.after(async () => {
    for (const s of sockets) s.disconnect();
    if (proc.exitCode === null && !proc.signalCode) {
      await new Promise((r) => { proc.once('exit', r); proc.kill(); });
    }
    fs.rmSync(path.join(cwd, 'logs', log), { force: true });
    assert.doesNotMatch(out, /handler error|TypeError|ReferenceError|uncaughtException/);
  });

  const until = async (fn, label, ms = 10000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = await fn();
      if (v) return v;
      await sleep(25);
    }
    assert.fail('Timed out waiting for ' + label);
  };

  const port = await until(() => out.match(/listening on :(\d+)/)?.[1], 'server port');
  const base = 'http://127.0.0.1:' + port;
  const req = async (route, body) => (await fetch(base + route, body ? { method: 'POST', body: JSON.stringify(body) } : {})).json();

  // Connect 10 bots (mirroring real bots.js FullRoom -> ReadyToStart handshake)
  for (let i = 0; i < 10; i++) {
    const s = io(base, { path: '/new', transports: ['websocket'], reconnection: false });
    sockets.push(s);
    const login = models.BOT_NAMES[i];
    s.on('FullRoom', () => {
      s.emit('ReadyToStart', encodePayload({ id: 'botroom', name: login }));
    });
    s.on('YourTurn', () => {
      s.emit('SendMessage', encodePayload({ message: 'Staging opener from ' + login, room: 'botroom' }));
    });
    await new Promise((res) => s.once('connect', res));
    const gotLogin = new Promise((res) => s.once('ResultLogin', res));
    s.emit('Login', encodePayload({ login, i: 'bot' }));
    await gotLogin;
    const gotJoin = new Promise((res) => s.once('JoinServerDone', res));
    s.emit('JoinServer', encodePayload({ name: login, room: 'botroom' }));
    await gotJoin;
  }

  // Server must pause in 'staging' once all 10 bots are ready
  const stStaging = await until(async () => {
    const st = await req('/status');
    return st.phase === 'staging' ? st : null;
  }, 'staging phase');
  assert.equal(stStaging.players, 10);
  assert.equal(stStaging.list.filter((p) => p.ready).length, 10);
  assert.equal(stStaging.manualBotStart, true);

  // Confirm it holds in staging without rushing into Day 1
  await sleep(200);
  const stHold = await req('/status');
  assert.equal(stHold.phase, 'staging');
  assert.equal(stHold.recentChat.length, 0, 'Day 1 speeches must NOT start before /admin/startmatch');

  // Spectator connects, sees botroom in Watch list, and enters table BEFORE Day 1 starts
  const viewer = io(base, { path: '/new', transports: ['websocket'], reconnection: false });
  sockets.push(viewer);
  await new Promise((res) => viewer.once('connect', res));
  const gotVLogin = new Promise((res) => viewer.once('ResultLogin', res));
  viewer.emit('Login', encodePayload({ login: 'SpectatorPro', i: 'player' }));
  await gotVLogin;

  const listP = new Promise((res) => viewer.once('ListOfServers', (roomsBuf, watchBuf) => res({
    rooms: decodePayload(roomsBuf),
    watch: decodePayload(watchBuf),
  })));
  viewer.emit('ListOfServers', encodePayload({}));
  const listData = await listP;
  assert.ok(
    Array.isArray(listData.watch) && listData.watch.some((r) => r.id === 'botroom'),
    'botroom must appear in Watch list during staging so spectators can enter early'
  );

  const gotViewSnap = new Promise((res) => viewer.once('ReturnToRoomDONE', (buf, isViewer) => res({
    snap: decodePayload(buf),
    isViewer,
  })));
  viewer.emit('JoinServerAsViewer', encodePayload({ room: 'botroom' }));
  const { snap, isViewer } = await gotViewSnap;
  assert.equal(snap.id, 'botroom');
  assert.equal(isViewer, true);

  const viewerMsgs = [];
  viewer.on('NewMessage', (buf) => {
    try { viewerMsgs.push(decodePayload(buf)); } catch (_) {}
  });

  const stWithViewer = await req('/status');
  assert.equal(stWithViewer.phase, 'staging');
  assert.equal(stWithViewer.viewers, 1, 'Spectator counter must show 1 connected viewer');

  // Director clicks Start Match -> Day 1 starts and connected viewer receives Seat #1's speech!
  const startRes = await req('/admin/startmatch', {});
  assert.equal(startRes.ok, true);

  await until(() => viewerMsgs.some((m) => String(m.message || '').includes('Staging opener from')), 'viewer receiving Day 1 speech');
  const stLive = await req('/status');
  assert.notEqual(stLive.phase, 'staging');
});

test('Benchmark transparency engine: manifest, JSONL trace, leak detector, grading, leaderboard & server integration', async (t) => {
  const cwd = path.resolve(__dirname, '..');
  const createdIds = [];
  t.after(() => {
    for (const id of createdIds) {
      fs.rmSync(path.join(benchmark.BENCH_DIR, id), { recursive: true, force: true });
    }
  });

  // Part A1: Certified Pure-AI run
  const certId = 'testcert_' + process.pid + '_' + Date.now();
  createdIds.push(certId);
  const s1 = benchmark.createBenchmarkSession({
    matchId: certId,
    config: { maxPlayers: 10, realPlayers: 0, safeApp: false, appRole: 0, language: 'en', promptCache: true },
    seats: [
      { seat: 1, login: 'Alpha', isBot: true, roleId: 4, faction: 'town', modelId: 'openai/gpt-6.2-sol', modelName: 'GPT-6.2 Sol', provider: 'openrouter', alive: true },
      { seat: 2, login: 'Bravo', isBot: true, roleId: 1, faction: 'mafia', modelId: 'anthropic/claude-opus-5.6', modelName: 'Claude Opus 5.6', provider: 'openrouter', alive: true },
    ],
  });
  const sysPrompt = 'STATIC SYSTEM PROMPT BENCHMARK TEST V1';
  s1.recordTrace({
    source: 'bot',
    modelId: 'openai/gpt-6.2-sol',
    apiModel: 'openai/gpt-6.2-sol',
    modelName: 'GPT-6.2 Sol',
    provider: 'openrouter',
    cacheMode: 'auto',
    systemPromptText: sysPrompt,
    stableBoardPrompt: 'DAY 1 TABLE STATE',
    dynamicUserPrompt: 'Give your Day 1 speech',
    rawResponse: '{"thought":"listening","say":"town here"}',
    parsedThought: 'listening',
    parsedJson: { thought: 'listening', say: 'town here' },
    latencyMs: 420,
    attempts: 1,
    ok: true,
    usage: { promptTokens: 1000, cachedTokens: 0, cacheWriteTokens: 0, completionTokens: 60, reasoningTokens: 40, estCostUsd: 0.0026 },
    meta: { phase: 'day_speech', day: 1, seatIdx: 0, login: 'Alpha', role: 4 },
  });
  s1.recordTrace({
    source: 'bot',
    modelId: 'anthropic/claude-opus-5.6',
    apiModel: 'anthropic/claude-opus-5.6',
    modelName: 'Claude Opus 5.6',
    provider: 'openrouter',
    cacheMode: 'explicit',
    systemPromptText: sysPrompt,
    stableBoardPrompt: 'DAY 1 TABLE STATE',
    dynamicUserPrompt: 'YOUR MAFIA TEAM: alive allies: none. Speak as Town.',
    rawResponse: '{"thought":"blend in","say":"hi town"}',
    parsedThought: 'blend in',
    parsedJson: { thought: 'blend in', say: 'hi town' },
    latencyMs: 650,
    attempts: 1,
    ok: true,
    usage: { promptTokens: 1000, cachedTokens: 800, cacheWriteTokens: 0, completionTokens: 50, reasoningTokens: 0, estCostUsd: 0.0021 },
    meta: { phase: 'day_speech', day: 1, seatIdx: 1, login: 'Bravo', role: 1 },
  });
  s1.recordDecisionAudit({
    phase: 'day_speech', day: 1, seatIdx: 1, login: 'Bravo', role: 1,
    modelId: 'anthropic/claude-opus-5.6', modelName: 'Claude Opus 5.6', provider: 'openrouter',
    fallbackUsed: true, fallbackReason: 'invalid_json', selfRevealBlocked: true,
  });
  const rep1 = s1.finalize({ winner: 'town', daysPlayed: 3 });

  assert.equal(rep1.integrity.grade, 'CERTIFIED');
  assert.equal(rep1.integrity.noPromptLeakDetected, true, 'Mafia receiving Mafia team prompt is NOT a leak');
  assert.equal(Object.keys(rep1.promptsByHash).length, 1, 'Identical system prompts must deduplicate via SHA-256');
  assert.equal(rep1.traceCount, 2);
  assert.equal(rep1.metrics.totals.reasoningTokens, 40);
  assert.equal(rep1.metrics.totals.fallbacks, 1);
  assert.equal(rep1.metrics.totals.selfRevealsBlocked, 1);
  assert.ok(fs.existsSync(s1.reportPath) && fs.existsSync(s1.tracePath));

  const tracePage = benchmark.getRunTrace(certId);
  assert.equal(tracePage.total, 2);
  assert.equal(tracePage.entries[0].parsedThought, 'listening');

  const lb = benchmark.computeLeaderboard({ certifiedOnly: true });
  assert.ok(lb.certifiedMatches >= 1);
  assert.ok(lb.models.some((m) => m.modelId === 'openai/gpt-6.2-sol'));
  const csv = benchmark.leaderboardToCsv(lb);
  assert.ok(csv.startsWith('modelId,modelName,provider,seatGames,wins,winRate,townGames,townWinRate,mafiaGames,mafiaWinRate,neutralGames,neutralWinRate'));
  assert.ok(csv.includes('openai/gpt-6.2-sol'));

  // Part A1b: Maniac victory accounting (only roleId=5 wins, Town & Mafia lose, neutralGames/neutralWinRate exported)
  const manId = 'testmaniac_' + process.pid + '_' + Date.now();
  createdIds.push(manId);
  const sMan = benchmark.createBenchmarkSession({
    matchId: manId,
    config: { maxPlayers: 10, realPlayers: 0, safeApp: false, appRole: 0, language: 'en', promptCache: true },
    seats: [
      { seat: 1, login: 'Alpha', isBot: true, roleId: 5, faction: 'neutral', modelId: 'meta/muse-glimmer-1.5', modelName: 'Muse Glimmer 1.5', provider: 'openrouter', alive: true },
      { seat: 2, login: 'Bravo', isBot: true, roleId: 2, faction: 'town', modelId: 'qwen/qwen4-max', modelName: 'Qwen 4 Max', provider: 'openrouter', alive: true },
      { seat: 3, login: 'Charlie', isBot: true, roleId: 1, faction: 'mafia', modelId: 'z-ai/glm-5.4', modelName: 'GLM 5.4', provider: 'openrouter', alive: false },
    ],
  });
  for (const modelId of ['meta/muse-glimmer-1.5', 'qwen/qwen4-max', 'z-ai/glm-5.4']) {
    sMan.recordTrace({ modelId, ok: true, rawResponse: '{}', meta: { phase: 'day_vote' } });
  }
  const repMan = sMan.finalize({ winner: 'maniac', daysPlayed: 4 });
  assert.equal(repMan.integrity.grade, 'CERTIFIED');
  assert.equal(repMan.seats[0].won, true, 'Maniac seat must win when winner === "maniac"');
  assert.equal(repMan.seats[1].won, false, 'Town seat must lose when winner === "maniac"');
  assert.equal(repMan.seats[2].won, false, 'Mafia seat must lose when winner === "maniac"');
  const lbMan = benchmark.computeLeaderboard({ certifiedOnly: true });
  const museRow = lbMan.models.find((m) => m.modelId === 'meta/muse-glimmer-1.5');
  assert.ok(museRow && museRow.neutralGames >= 1 && museRow.neutralWins >= 1 && museRow.neutralWinRate > 0);
  const csvMan = benchmark.leaderboardToCsv(lbMan);
  assert.ok(csvMan.includes('neutralGames,neutralWinRate'));

  // Part A2: Anti-Leak violation must automatically disqualify run from CERTIFIED -> MIXED
  const leakId = 'testleak_' + process.pid + '_' + Date.now();
  createdIds.push(leakId);
  const s2 = benchmark.createBenchmarkSession({
    matchId: leakId,
    config: { maxPlayers: 10, realPlayers: 0, safeApp: false, appRole: 0, language: 'en', promptCache: true },
    seats: [
      { seat: 1, login: 'Alpha', isBot: true, roleId: 2, faction: 'town', modelId: 'openai/gpt-6.2-sol', modelName: 'GPT-6.2 Sol', provider: 'openrouter', alive: true },
    ],
  });
  s2.recordTrace({
    source: 'bot',
    modelId: 'openai/gpt-6.2-sol',
    apiModel: 'openai/gpt-6.2-sol',
    modelName: 'GPT-6.2 Sol',
    provider: 'openrouter',
    systemPromptText: sysPrompt,
    stableBoardPrompt: 'DAY 1',
    dynamicUserPrompt: 'YOUR MAFIA TEAM: alive allies: 2(Mafia)',
    rawResponse: '{}',
    ok: true,
    meta: { phase: 'day_speech', day: 1, seatIdx: 0, login: 'Alpha', role: 2 },
  });
  s2.recordTrace({
    source: 'bot',
    modelId: 'openai/gpt-6.2-sol',
    apiModel: 'openai/gpt-6.2-sol',
    modelName: 'GPT-6.2 Sol',
    provider: 'openrouter',
    systemPromptText: sysPrompt,
    stableBoardPrompt: 'DAY 1',
    dynamicUserPrompt: 'СЕКРЕТ МАФИИ (НЕ ПРОБОЛТАЙСЯ ДНЁМ!): у игрока 3 сегодня алиби Адвоката.',
    rawResponse: '{}',
    ok: true,
    meta: { phase: 'day_speech', day: 1, seatIdx: 0, login: 'Alpha', role: 2 },
  });
  const rep2 = s2.finalize({ winner: 'mafia', daysPlayed: 2 });
  assert.equal(rep2.integrity.noPromptLeakDetected, false);
  assert.equal(rep2.integrity.leakViolationsCount, 2);
  assert.equal(rep2.integrity.grade, 'MIXED', 'Any prompt leak must disqualify match from CERTIFIED grade');

  // Part B: Server live benchmark wiring (BENCHMARK_ENABLE=1) + BotLlmTrace forwarding
  const log = 'test-bench-srv-' + process.pid + '-' + Date.now() + '.log';
  const proc = spawn(process.execPath, ['-r', './test/offline-ai.cjs', 'unifiedserver.js'], {
    cwd,
    windowsHide: true,
    env: {
      ...process.env,
      BENCHMARK_ENABLE: '1',
      BOT_PORT: '0',
      BOT_HOST: '127.0.0.1',
      BOT_LOG: log,
      MAX_PLAYERS: '10',
      REAL_PLAYERS: '0',
      MANUAL_BOT_START: '0',
      ROLE_POOL: '1,1,6,4,3,7,2,2,2,2',
      LOBBY_AUTO: '1',
      SPEECH_GAP_MS: '80',
    },
  });
  let out = '';
  proc.stdout.on('data', (d) => { out += d; });
  proc.stderr.on('data', (d) => { out += d; });
  const sockets = [];
  t.after(async () => {
    for (const s of sockets) s.disconnect();
    if (proc.exitCode === null && !proc.signalCode) {
      await new Promise((r) => { proc.once('exit', r); proc.kill(); });
    }
    fs.rmSync(path.join(cwd, 'logs', log), { force: true });
    assert.doesNotMatch(out, /handler error|TypeError|ReferenceError|uncaughtException/);
  });

  const until = async (fn, label, ms = 10000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = await fn();
      if (v) return v;
      await sleep(25);
    }
    assert.fail('Timed out waiting for ' + label);
  };

  const port = await until(() => out.match(/listening on :(\d+)/)?.[1], 'server port');
  const base = 'http://127.0.0.1:' + port;
  const req = async (route, body) => (await fetch(base + route, body ? { method: 'POST', body: JSON.stringify(body) } : {})).json();

  let alphaSock = null;
  for (let i = 0; i < 10; i++) {
    const s = io(base, { path: '/new', transports: ['websocket'], reconnection: false });
    sockets.push(s);
    const login = models.BOT_NAMES[i];
    await new Promise((res) => s.once('connect', res));
    const gotLogin = new Promise((res) => s.once('ResultLogin', res));
    s.emit('Login', encodePayload({ login, i: 'bot' }));
    await gotLogin;
    const gotJoin = new Promise((res) => s.once('JoinServerDone', res));
    s.emit('JoinServer', encodePayload({ name: login, room: 'botroom' }));
    await gotJoin;
    if (i === 0) alphaSock = s;
  }

  const stLive = await until(async () => {
    const st = await req('/status');
    return st.benchmark && st.benchmark.matchId ? st : null;
  }, 'live benchmark session');
  const srvMatchId = stLive.benchmark.matchId;
  createdIds.push(srvMatchId);

  // Forward a BotLlmTrace & BotDecisionAudit from bot socket
  alphaSock.emit('BotLlmTrace', encodePayload({
    modelId: 'openai/gpt-6.2-sol',
    apiModel: 'openai/gpt-6.2-sol',
    modelName: 'GPT-6.2 Sol',
    provider: 'openrouter',
    systemPromptText: 'SERVER FORWARDED SYSTEM PROMPT',
    stableBoardPrompt: 'BOARD STATE',
    dynamicUserPrompt: 'SPEAK NOW',
    rawResponse: '{"thought":"ok","say":"hello"}',
    parsedThought: 'ok',
    parsedJson: { thought: 'ok', say: 'hello' },
    latencyMs: 310,
    attempts: 1,
    ok: true,
    usage: { promptTokens: 500, cachedTokens: 250, completionTokens: 30, reasoningTokens: 0, estCostUsd: 0.001 },
    meta: { phase: 'day_speech', day: 1, seatIdx: 0, login: 'Alpha', role: 2 },
  }));
  alphaSock.emit('BotDecisionAudit', encodePayload({
    phase: 'day_speech', day: 1, seatIdx: 0, login: 'Alpha', role: 2,
    modelId: 'openai/gpt-6.2-sol', modelName: 'GPT-6.2 Sol', provider: 'openrouter',
    fallbackUsed: false, selfRevealBlocked: false,
  }));

  await until(async () => {
    const st = await req('/status');
    return st.benchmark && st.benchmark.traceCount >= 1 ? st : null;
  }, 'forwarded BotLlmTrace');

  // Soft reset finalizes the active benchmark cleanly as ABORTED on disk
  await req('/admin/newmatch', {});
  const diskReport = benchmark.getRunReport(srvMatchId);
  assert.ok(diskReport, 'Server must persist match_report.json on disk');
  assert.equal(diskReport.status, 'aborted');
  assert.equal(diskReport.integrity.grade, 'ABORTED');
  assert.ok(diskReport.traceCount >= 1);
  const diskTrace = benchmark.getRunTrace(srvMatchId);
  assert.ok(diskTrace && diskTrace.total >= 1);
  assert.equal(diskTrace.entries[0].parsedThought, 'ok');
});
