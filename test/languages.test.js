'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const ai = require('../ai');
const provider = require('../tools/deepseek');
const { normalizeLang } = require('../tools/models');
const { messagesFor } = require('../tools/server-i18n');
const { PANEL_I18N, panelMessages } = require('../tools/panel-i18n');
const { CHAT, FALLBACK_D1 } = require('../tools/ai-i18n');

// This test file runs in an isolated Node test worker.
process.env.AI_OFFLINE = '1';
delete process.env.OPENROUTER_API_KEY;
delete process.env.DEEPSEEK_API_KEY;

test('Provider selection reads only the selected environment variable and respects offline mode', async t => {
  const sent = [];
  t.mock.method(https, 'request', (opts, callback) => {
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.write = body => sent.push([opts.hostname, opts.headers.Authorization, JSON.parse(body).model]);
    req.end = () => callback(Readable.from([JSON.stringify({ choices: [{ message: { content: '{}' } }] })]));
    return req;
  });
  t.after(() => {
    process.env.AI_OFFLINE = '1';
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.DEEPSEEK_API_KEY;
  });
  const router = { model: 'vendor/example' };
  const direct = { model: 'deepseek:example' };
  delete process.env.AI_OFFLINE;
  for (const opts of [router, direct]) {
    await assert.rejects(provider.chatJson([], opts), { code: 'AI_UNAVAILABLE' });
  }
  process.env.OPENROUTER_API_KEY = 'router-fixture';
  await assert.rejects(provider.chat([], direct), { code: 'AI_UNAVAILABLE' });
  await provider.chatJson([], router);
  process.env.DEEPSEEK_API_KEY = 'direct-fixture';
  await provider.chatJson([], direct);
  process.env.AI_OFFLINE = '1';
  for (const opts of [router, direct]) {
    await assert.rejects(provider.chatJson([], opts), { code: 'AI_UNAVAILABLE' });
  }
  assert.deepEqual(sent, [
    ['openrouter.ai', 'Bearer router-fixture', 'vendor/example'],
    ['api.deepseek.com', 'Bearer direct-fixture', 'example'],
  ]);
});

test('Language aliases and default', () => {
  assert.deepEqual(['kz', 'kk', 'kazakh', 'RU', 'rus', 'en', 'unknown', ''].map(normalizeLang),
    ['kk', 'kk', 'kk', 'ru', 'ru', 'en', 'en', 'en']);
});

function checkKeys(reference, actual, place) {
  assert.equal(typeof actual, typeof reference, place);
  if (typeof reference === 'string') assert.ok(actual.trim().length > 0, place);
  if (reference && typeof reference === 'object') {
    assert.deepEqual(Object.keys(actual).sort(), Object.keys(reference).sort(), place);
    for (const key of Object.keys(reference)) checkKeys(reference[key], actual[key], place + '.' + key);
  }
}

for (const lang of ['en', 'kk', 'ru']) {
  const msg = messagesFor(lang);
  test(lang + ' has matching server and dashboard labels for all roles and phases', () => {
    const panel = panelMessages(3000);
    checkKeys(PANEL_I18N.en, PANEL_I18N[lang], 'dashboard');
    checkKeys(panel.en, panel[lang], 'commands');
    checkKeys(messagesFor('en'), msg, 'server');
    for (let i = 1; i <= 16; i++) {
      const role = ai.getRoleName(i, lang);
      assert.equal(msg.roles[i], role);
      assert.equal(PANEL_I18N[lang].roles[i].name, role);
    }
    assert.ok(ai.isGaggedSpeech(msg.muted));
    assert.ok(ai.isSystemChatLine(msg.bite(3, true)));
    assert.ok(ai.isSystemChatLine(msg.thiefBlocked(3, 'Charlie')));
  });

  test(lang + ' bots retain votes and deaths independently of message wording', () => {
    const table = ai.initTableMemory(ai.createTableMemory(), { names: ['Alpha', 'Bravo', 'Charlie'] });
    const votes = [[0, 1], [1, 2], [2, 1]];
    ai.parseRoomNote(table, { kind: 'votes', day: 1, round: 2, votes, text: msg.voteSummary(1, '#2', '1→2') });
    ai.parseRoomNote(table, { kind: 'vote', day: 1, indices: [1], roles: [3], text: msg.voteDeaths(1, '#2') });
    ai.parseRoomNote(table, { kind: 'night', day: 1, indices: [2], roles: [4], text: msg.nightDeaths(1, '#3') });
    assert.deepEqual(table.votesByDay, [{ day: 1, round: 2, votes, eliminated: [1] }]);
    assert.deepEqual(table.alive, [true, false, false]);
    assert.deepEqual(table.deaths.map(d => d.role), [3, 4]);
    assert.deepEqual(table.nightDeathsByDay.get(1), [2]);
  });

  test(lang + ' local bots speak, discuss, share an alibi and give last words', async () => {
    const table = ai.initTableMemory(ai.createTableMemory(), {
      names: ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'], settingActiveRoles: [4, 13], numberMafia: 1,
    });
    const turn = { table, lang, seatIdx: 0, login: 'Alpha', role: 2, mem: ai.createBotMemory() };
    const opening = await ai.decideDaySpeechAndPaint(turn);
    assert.ok(FALLBACK_D1[lang].includes(opening.message));
    assert.equal(await ai.decideBalaganLine(turn), CHAT[lang].balance('2 & 4'));
    const lawyer = { ...turn, role: 13, allRoles: [13, 1, 0, 0, 0] };
    lawyer.mem.tonightAlibiIdx = 1;
    const intel = await ai.decideMafiaChatLine(lawyer);
    assert.equal(intel, CHAT[lang].alibi(2));
    const teammate = ai.createBotMemory();
    ai.parseMafiaChatIntel(teammate, 13, intel, table.names.length);
    assert.equal(teammate.teamAlibiIdx, 1);
    assert.ok(CHAT[lang].farewell.includes(await ai.decideLastWord(turn)));
    ai.startNewDayTable(table, 2);
    const dayTwo = await ai.decideDaySpeechAndPaint(turn);
    assert.ok(dayTwo.paintTarget > 0);
    assert.equal(dayTwo.message, CHAT[lang].suspect(dayTwo.paintTarget + 1));
  });
}
