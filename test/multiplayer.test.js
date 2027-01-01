'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');
const fs = require('node:fs');
const path = require('node:path');
const { io } = require('socket.io-client');
const { encodePayload, decodePayload } = require('../codec');

async function until(fn, label, timeout = 8000) {
  const end = Date.now() + timeout;
  do {
    const result = await fn();
    if (result) return result;
    await sleep(15);
  } while (Date.now() < end);
  assert.fail('Timed out waiting for ' + label);
}

async function room(t, real, roles = [1, 1, 2, 2, 2, 2, 3, 4, 6, 7]) {
  const log = 'test-' + process.pid + '-' + Date.now() + '.log';
  const cwd = path.resolve(__dirname, '..');
  const clients = [];
  const proc = spawn(process.execPath, ['-r', './test/offline-ai.cjs', 'unifiedserver.js'], {
    cwd, windowsHide: true, env: {
      ...process.env, BOT_PORT: '0', BOT_HOST: '127.0.0.1', BOT_LOG: log, REAL_PLAYERS: String(real),
      MAX_PLAYERS: String(roles.length), ROLE_POOL: roles.join(','), APP_ROLE: '', SAFE_APP: '',
      LOBBY_AUTO: '', SPEECH_GAP_MS: '40', BALAGAN_MS: '200', NIGHT_DISCUSSION_MS: '100',
      THIEF_DELAY_MS: '0', NIGHT_ENTRY_MS: '80', FAST_VAMP_SYNC: '1', LLM_VOTES: '1',
    },
  });
  let output = '';
  proc.stdout.on('data', d => { output += d; });
  proc.stderr.on('data', d => { output += d; });
  t.after(async () => {
    for (const client of clients) client.socket.disconnect();
    if (proc.exitCode === null && !proc.signalCode) {
      await new Promise(resolve => { proc.once('exit', resolve); proc.kill(); });
    }
    fs.rmSync(path.join(cwd, 'logs', log), { force: true });
    assert.doesNotMatch(output, /handler error|TypeError|ReferenceError|uncaughtException/);
  });
  const port = await until(() => output.match(/listening on :(\d+)/)?.[1], 'server');
  const url = 'http://127.0.0.1:' + port;
  const request = async (route = '/status', body) => (await fetch(url + route,
    body ? { method: 'POST', body: JSON.stringify(body) } : {})).json();
  async function connect(login, bot = false) {
    const socket = io(url, { path: '/new', transports: ['websocket'], reconnection: false });
    const events = [];
    socket.onAny((name, data, ...rest) => events.push({ name, data: decodePayload(data), rest }));
    const all = name => events.filter(e => e.name === name);
    const wait = (name, n = 1, timeout) => until(() => all(name)[n - 1], name + ' for ' + login, timeout);
    const send = (name, data = {}) => socket.emit(name, encodePayload(data));
    const client = { socket, all, wait, send };
    clients.push(client);
    send('Login', { login, i: bot ? 'bot' : 'player', roleSoundV1: true });
    client.name = (await wait('ResultLogin')).data[0].login;
    return client;
  }
  async function join(login, { bot, role, search } = {}) {
    const c = await connect(login, bot);
    c.send(search ? 'AddSearcher' : 'JoinServer', { name: login, room: 'botroom', role });
    await c.wait('JoinServerDone');
    if (search) c.send('RemoveSearcher');
    return c;
  }
  async function watch(name) {
    const c = await connect(name);
    c.send('ListOfServers');
    const list = await c.wait('ListOfServers');
    assert.deepEqual(list.data, []);
    assert.equal(list.rest[0][0].id, 'botroom');
    c.send('JoinServerAsViewer');
    const snapshot = await c.wait('ReturnToRoomDONE');
    assert.deepEqual(snapshot.rest, [true]);
    assert.equal(snapshot.data.NamePlayers.length, roles.length);
    c.snapshot = snapshot.data;
    return c;
  }
  return { connect, join, watch, request };
}

test('Mixed lobby, duplicate logins, readiness reset and rejoin', async t => {
  const { join, connect, request } = await room(t, 2);
  const first = await join('Alpha', { role: 4, search: true });
  const second = await join('Alpha', { role: 3 });
  assert.notEqual(first.name, second.name);
  const extra = await connect('Charlie');
  extra.send('JoinServer', { name: first.name });
  await extra.wait('JoinServerERR');
  assert.equal((await request('/admin/config', { realPlayers: 1 })).ok, false);
  await join('Alpha', { bot: true });
  assert.equal((await request('/admin/kickbots', {})).left, 2);
  const bots = await Promise.all(Array.from({ length: 8 }, (_, i) => join('bot' + i, { bot: true })));
  await first.wait('FullRoom');
  first.send('ReadyToStart');
  await first.wait('PlayerReady');
  second.socket.disconnect();
  await until(async () => (await request()).phase === 'lobby', 'ready reset');
  const other = await join('Replacement', { role: 3 });
  const state = (await first.wait('FullRoom', 2)).data;
  assert.equal(state.RolePlayers[state.NamePlayers.indexOf(first.name)], 4);
  assert.equal(state.RolePlayers[state.NamePlayers.indexOf(other.name)], 3);
  for (const c of [first, other, ...bots]) {
    c.send('ReadyToStart');
    c.send('ReadyToStart');
  }
  await first.wait('PlayerReady', 11);
  await other.wait('ClassicRoomStart');
  assert.equal(first.all('ClassicRoomStart').length, 0);
  assert.equal(other.all('PlayerReady').length, 10);
  assert.equal((await request('/admin/kickbots', {})).ok, false);
  other.socket.disconnect();
  await until(async () => (await request()).list.some(p => !p.connected), 'lost socket');
  const returned = await connect(other.name);
  await returned.wait('OfferToReturn');
  assert.equal((await request()).list.filter(p => p.connected).length, 9);
  returned.send('ReturnToRoom', { name: first.name });
  const restored = await returned.wait('ReturnToRoomDONE');
  assert.equal(restored.rest.length, 0);
  assert.deepEqual(restored.data.NamePlayers, state.NamePlayers);
  assert.equal((await request()).list.filter(p => p.connected).length, 10);
});

test('Zero humans, viewer chat and leaving without taking a seat', async t => {
  const { connect, join, request, watch } = await room(t, 0);
  const guest = await connect('Guest');
  guest.send('JoinServer');
  await guest.wait('JoinServerERR');
  guest.send('JoinServerAsViewer');
  await guest.wait('ReturnToRoomERR');
  const bots = await Promise.all(Array.from({ length: 10 }, (_, i) => join('bot' + i, { bot: true })));
  for (const bot of bots) bot.send('ReadyToStart');
  await bots[0].wait('ClassicRoomStart');
  const a = await watch('Viewer');
  const b = await watch('Viewer');
  assert.equal(b.snapshot.spectatorsCount, 2);
  assert.equal(b.snapshot.WhoMonolog, b.snapshot.NamePlayers[0]);
  a.send('SendMessageViewer', { PlayerName: 'spoof', message: 'hello' });
  assert.equal((await b.wait('NewMessageViewer')).data.author, a.name);
  a.send('LeaveServerAsViewer');
  await a.wait('LeaveRoomDone');
  const s = await request();
  assert.deepEqual([s.humans, s.bots, s.viewers], [0, 10, 1]);
});

for (const tiedVote of [false, true]) {
  const verdict = tiedVote ? 'a tied vote' : 'a vote with one candidate';
  test('A viewer receives the bot match result after ' + verdict, async t => {
    const { join, watch, request } = await room(t, 0, [1, 2, 2, 2, 2, 2, 2, 2, 2, 2]);
    const bots = await Promise.all(Array.from({ length: 10 }, (_, i) => join('bot' + i, { bot: true })));
    for (const bot of bots) bot.send('ReadyToStart');
    const { NamePlayers: names, RolePlayers: roles } = (await bots[0].wait('ClassicRoomStart')).data;
    const seats = names.map(name => bots.find(bot => bot.name === name));
    const mafia = names[roles.indexOf(1)];
    const civilians = names.filter(name => name !== mafia);
    const candidates = tiedVote ? [mafia, civilians[0]] : [mafia];
    const votesForCivilian = tiedVote ? [mafia, ...civilians.slice(-4)] : [mafia];
    const viewer = await watch('Spectator');

    for (const [i, bot] of seats.entries()) {
      bot.send('SendMessage', { message: 'speech ' + i });
      await viewer.wait('NewMessage', i + 1);
    }
    await viewer.wait('FinishBalagan');
    for (const [i, bot] of seats.entries()) {
      bot.send('Golosovanie', { PlayerName: votesForCivilian.includes(bot.name) ? civilians[0] : mafia });
      await viewer.wait('Golos', i + 1);
    }
    assert.deepEqual(new Set((await viewer.wait('GolosVotesResult')).data), new Set(candidates));
    if (tiedVote) {
      for (const bot of bots) bot.send('VoteCart', { KazPomilRevote: 1 });
      const { data: decision, rest: [executed] } = await viewer.wait('VoteCartResult');
      assert.equal(decision, 1);
      assert.deepEqual(new Set(executed), new Set(candidates));
    }

    const result = await viewer.wait('ResultMatch', 1, 2000);
    assert.equal(result.data, 32);
    assert.deepEqual(result.rest, [civilians, civilians.map(() => 2), civilians.map(() => 'mirn.jpg')]);
    for (const bot of bots) {
      const end = (await bot.wait('EndGame')).data;
      assert.equal(end.winner, 'mirn');
      assert.deepEqual(new Set(end.players.filter(player => !player.alive).map(player => player.login)), new Set(candidates));
    }
    await sleep(150);
    assert.equal(viewer.all('ResultMatch').length, 1);
    assert.equal(viewer.all('NightStart').length, 0);
    assert.equal(viewer.all('EndGame').length, 0);
    const status = await request();
    assert.deepEqual([status.phase, status.winner], ['over', 'mirn']);
  });
}

async function humanGame(t, roles) {
  const r = await room(t, roles.length, roles);
  const players = await Promise.all(roles.map((role, i) => r.join('Player' + i, { role })));
  for (const p of players) p.send('ReadyToStart');
  const state = (await players[0].wait('ClassicRoomStart')).data;
  const seats = state.NamePlayers.map(name => players.find(p => p.name === name));
  const viewer = await r.watch('Spectator');
  viewer.send('SendMessage', { PlayerName: seats[0].name, message: 'spoof' });
  viewer.send('EmulateTimer');
  for (const [i, p] of seats.entries()) {
    p.send('SendMessage', { message: 'speech ' + i });
    await viewer.wait('NewMessage', i + 1);
  }
  await viewer.wait('FinishBalagan');
  for (const p of seats) {
    assert.equal(p.all('NewMessage').length, seats.length - 1);
    assert.equal(p.all('FinishBalagan').length, 1);
  }
  async function vote(target) {
    const prev = viewer.all('GolosVotesResult').length;
    const before = viewer.all('Golos').length;
    for (const [i, p] of seats.entries()) {
      p.send('Golosovanie', { PlayerName: target(i).name });
      const e = await viewer.wait('Golos', before + i + 1);
      assert.equal(e.data.nick, p.name);
    }
    await viewer.wait('GolosVotesResult', prev + 1);
  }
  return { ...r, players, seats, viewer, vote };
}

test('20 clients, day, night, private targets and sound for dead players and late viewers', async t => {
  const roles = [1, 1, 6, 11, 12, 13, 15, 9, 2, 2, 2, 2, 4, 3, 7, 10, 8, 14, 16, 5];
  const { players, seats, viewer, watch, vote } = await humanGame(t, roles);
  const dead = players[8];
  await vote(() => dead);
  const trial = await watch('Trial');
  assert.deepEqual(trial.snapshot.arDieGolos, [dead.name]);
  assert.equal(trial.snapshot.GolosVotes.length, 20);
  for (const p of players) p.send('DiePlayer', { etap: 5, Die1: seats.indexOf(dead) });
  await viewer.wait('NightStart');
  const late = await watch('Night');
  assert.equal(late.snapshot.etap, 6);
  assert.equal(late.snapshot.AlivePlayers[seats.indexOf(dead)], false);
  assert.equal(late.snapshot.ShowRolePlayers[seats.indexOf(dead)], true);
  const stages = { 3: 16, 4: 12, 5: 10, 6: 14, 7: 18, 9: 91, 10: 61, 11: 92, 12: 95, 13: 96, 14: 97, 15: 98 };
  const target = players[9];
  const thief = players[roles.indexOf(10)];
  thief.send('NightAct', { PlayerName: players[16].name, Etap: 61 });
  await late.wait('NightAct');
  for (const [i, p] of players.entries()) {
    const et = stages[roles[i]];
    if (et && et !== 61) {
      const action = { PlayerName: target.name, Etap: et, dataFromRole: 3 };
      p.send('NightAct', action);
      p.send('NightAct', action);
    }
  }
  for (const p of players.slice(0, 7)) p.send('VoteMafia', { PlayerName: players[10].name });
  await late.wait('DiePlayersNight');
  const expected = [8, ...Object.values(stages)].sort((a, b) => a - b);
  for (const p of [...players, viewer, late]) {
    const moves = p.all('NightAct').map(e => e.data);
    const ownStage = stages[roles[players.indexOf(p)]];
    assert.deepEqual(moves.map(m => m.Etap).sort((a, b) => a - b), expected.filter(n => n !== ownStage), p.name);
    assert.equal(p.all('DiePlayersNight').length, 1);
    assert.equal(p.all('DiePlayersNight')[0].rest.length, 5);
  }
  for (const p of [viewer, late, dead]) {
    assert.equal(p.all('VoteMafia').length, 0);
    assert.equal(p.all('NightActResult').length, 0);
    for (const { data } of p.all('NightAct')) {
      if (data.Etap === 61) assert.equal(data.PlayerName, players[16].name);
      else assert.deepEqual([data.soundOnly, data.PlayerName], [true, '']);
    }
  }
});

test('Tied vote, revote, one verdict and individual match results', async t => {
  const { seats, players, viewer, vote } = await humanGame(t, [1, 2, 2, 2, 2, 2, 2, 2, 3, 4]);
  await vote(i => players[i % 2]);
  for (const p of seats) p.send('VoteCart', { KazPomilRevote: 3 });
  await viewer.wait('VoteCartResult');
  assert.equal(viewer.all('VoteCartGolos').length, 10);
  for (const p of seats) assert.equal(p.all('VoteCartGolos').length, 9);
  await vote(() => players[0]);
  viewer.send('DiePlayer', { etap: 5, Die1: seats.indexOf(players[1]) });
  for (const p of players) p.send('DiePlayer', { etap: 5, Die1: seats.indexOf(players[0]) });
  await viewer.wait('ResultMatch');
  assert.equal(viewer.all('EndGame').length, 0);
  for (const p of players) {
    assert.deepEqual((await p.wait('EndGame')).rest, [0, p === players[0] ? 'Lose' : 'Win', false]);
    assert.equal(p.all('ResultMatch').length, 1);
    assert.equal(p.all('ResultMatch')[0].data, 32);
  }
});
