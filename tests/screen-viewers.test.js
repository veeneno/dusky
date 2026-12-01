// quem está assistindo a tela de quem (server/realtime.js: screen_watch -> screen_viewers)
process.env.DUSKY_DB_PATH = ':memory:';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const db = require('../server/db');
const tickets = require('../server/wsTickets');
const realtime = require('../server/realtime');

let server, wss, base;
const sockets = [];
const inbox = new WeakMap();
const pause = () => new Promise((r) => setTimeout(r, 10));
async function until(fn) { for (let i = 0; i < 300; i++) { if (fn()) return; await pause(); } throw Error('timeout'); }
async function connect(user) {
  const ws = new WebSocket(`${base}/ws?ticket=${tickets.issue(user)}`);
  inbox.set(ws, []);
  ws.on('message', (raw) => inbox.get(ws).push(JSON.parse(raw)));
  sockets.push(ws);
  await once(ws, 'open');
  return ws;
}
async function event(ws, type, match = () => true) {
  await until(() => inbox.get(ws).some((x) => x.type === type && match(x)));
  const q = inbox.get(ws);
  return q.splice(q.findIndex((x) => x.type === type && match(x)), 1)[0];
}
const send = (ws, type, data = {}) => ws.send(JSON.stringify({ type, ...data }));
const clearViewers = (ws) => { const q = inbox.get(ws); for (let i = q.length - 1; i >= 0; i--) if (q[i].type === 'screen_viewers') q.splice(i, 1); };
// espera o aviso chegar e fica com o MAIS NOVO (o que vale agora), descartando os anteriores
async function viewersOf(ws, userId) {
  await until(() => inbox.get(ws).some((x) => x.type === 'screen_viewers' && x.userId === userId));
  await new Promise((r) => setTimeout(r, 40));
  const q = inbox.get(ws);
  const mine = q.filter((x) => x.type === 'screen_viewers' && x.userId === userId);
  for (const m of mine) q.splice(q.indexOf(m), 1);
  return mine[mine.length - 1].viewers;
}

before(async () => {
  db.prepare("INSERT INTO users(id,username,password_hash) VALUES(1,'dono','x'),(2,'amigo','x'),(3,'outro','x')").run();
  db.prepare("INSERT INTO servers(id,name,owner_id) VALUES(1,'teste',1)").run();
  db.prepare('INSERT INTO server_members(server_id,user_id) VALUES(1,1),(1,2),(1,3)').run();
  db.prepare("INSERT INTO channels(id,name,type,server_id) VALUES(1,'voz','voice',1)").run();
  server = http.createServer();
  wss = realtime.init(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `ws://127.0.0.1:${server.address().port}`;
});

after(async () => {
  for (const ws of sockets) ws.terminate();
  for (const ws of wss.clients) ws.terminate();
  await new Promise((r) => wss.close(r));
  await new Promise((r) => server.close(r));
  db.close();
});

test('quem assiste aparece pra call inteira, e some quando para, quando a tela para e quando sai', async () => {
  const dono = await connect(1);
  const amigo = await connect(2);
  const outro = await connect(3);
  send(dono, 'voice_join', { channelId: 1 }); await event(dono, 'voice_channel_state');
  send(amigo, 'voice_join', { channelId: 1 }); await event(amigo, 'voice_channel_state');

  // assistir quem não está compartilhando: ignorado
  send(amigo, 'screen_watch', { userId: 1, watching: true });

  send(dono, 'voice_update', { muted: false, deafened: false, cameraOn: false, screenOn: true });
  await event(amigo, 'voice_state_update');

  send(amigo, 'screen_watch', { userId: 1, watching: true });
  assert.deepEqual(await viewersOf(dono, 1), [2]);
  assert.deepEqual(await viewersOf(amigo, 1), [2]);

  // quem entra depois já recebe a lista junto com o estado da call
  send(outro, 'voice_join', { channelId: 1 });
  const snap = await event(outro, 'voice_channel_state');
  assert.deepEqual(snap.screenViewers, { 1: [2] });
  send(outro, 'screen_watch', { userId: 1, watching: true });
  assert.deepEqual(await viewersOf(dono, 1), [2, 3]);

  // repetir não manda de novo; assistir a si mesmo é ignorado
  send(outro, 'screen_watch', { userId: 1, watching: true });
  send(dono, 'screen_watch', { userId: 1, watching: true });
  send(amigo, 'screen_watch', { userId: 1, watching: false });
  assert.deepEqual(await viewersOf(dono, 1), [3]);
  assert.equal(inbox.get(dono).filter((x) => x.type === 'screen_viewers').length, 0);

  // quem assistia saiu da call
  send(outro, 'voice_leave');
  assert.deepEqual(await viewersOf(dono, 1), []);

  // a tela parou: lista vazia, e o "assistindo" antigo não volta sozinho
  send(amigo, 'screen_watch', { userId: 1, watching: true });
  assert.deepEqual(await viewersOf(dono, 1), [2]);
  await pause(); clearViewers(amigo);
  send(dono, 'voice_update', { muted: false, deafened: false, cameraOn: false, screenOn: false });
  assert.deepEqual(await viewersOf(amigo, 1), []);
  send(dono, 'voice_update', { muted: false, deafened: false, cameraOn: false, screenOn: true });
  await event(amigo, 'voice_state_update', (x) => x.screenOn);
  send(amigo, 'screen_watch', { userId: 1, watching: true });
  assert.deepEqual(await viewersOf(dono, 1), [2]);

  // quem compartilhava saiu: a tela some da lista dos outros
  await pause(); clearViewers(amigo);
  send(dono, 'voice_leave');
  assert.deepEqual(await viewersOf(amigo, 1), []);
  send(amigo, 'voice_leave');
});
