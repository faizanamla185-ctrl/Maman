// MAMAN server. It owns the board, timer and scores; browsers only send taps.
const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { pingInterval: 5000, pingTimeout: 8000, maxHttpBufferSize: 2000 });
// Only these three files are public (all files sit in one folder).
const page = (file) => (req, res) => res.sendFile(path.join(__dirname, file));
app.get('/', page('index.html'));
app.get('/style.css', page('style.css'));
app.get('/script.js', page('script.js'));

const PORT = process.env.PORT || 3000;
const ROUND_SECONDS = 20;
const WIN_STARS = 3;                 // first to win 3 rounds wins the match
const rooms = new Map();             // code -> room
const wrongCodes = new Map();        // ip -> { count, since }

/* ---------- helpers ---------- */
const cleanName = (n) => {
  const name = typeof n === 'string' ? n.trim() : '';
  return /^[\p{L}\p{M}\p{N} _-]{1,12}$/u.test(name) ? name : null;
};

function newCode() {
  let code;
  do {
    code = String(crypto.randomInt(1000, 10000));   // 4-digit Room Code
  } while (rooms.has(code));
  return code;
}

const newPlayer = (name, socket) => ({
  name, socketId: socket.id, token: crypto.randomBytes(16).toString('hex'),
  online: true, leftAt: 0, stars: 0, points: 0, again: false, lockedUntil: 0,
});

// Send the same picture of the game to both players (never send the secret tokens).
function sendState(room) {
  io.to(room.code).emit('state', {
    code: room.code,
    phase: room.phase,
    round: room.round,
    time: Math.ceil(room.time),
    message: room.message,
    winner: room.winner,
    board: room.board.map((item) => (item ? item.type : '')),
    players: room.players.map((p) => p && {
      name: p.name, online: p.online, stars: p.stars, points: p.points, again: p.again,
    }),
  });
}

/* ---------- game flow ---------- */
function toLobby(room) {
  Object.assign(room, { phase: 'lobby', round: 0, time: 0, message: '', winner: -1, board: Array(16).fill(null) });
  room.players.forEach((p) => p && Object.assign(p, { stars: 0, points: 0, again: false }));
}

function startCountdown(room) {
  room.phase = 'countdown';
  room.countdown = 3;
  room.board.fill(null);
}

function startRound(room) {
  room.round += 1;
  room.roundLeft = ROUND_SECONDS;
  room.message = '';
  room.players.forEach((p) => { p.points = 0; });
  startCountdown(room);
}

function startMatch(room) {
  toLobby(room);
  startRound(room);
}

function endRound(room) {
  const [a, b] = room.players;
  room.board.fill(null);
  if (a.points === b.points) {
    room.message = 'Round tied. No star!';
  } else {
    const winner = a.points > b.points ? 0 : 1;
    room.players[winner].stars += 1;
    room.message = `${room.players[winner].name} wins the round!`;
    if (room.players[winner].stars >= WIN_STARS) {
      room.phase = 'over';
      room.winner = winner;
      return;
    }
  }
  room.phase = 'roundEnd';
  room.pause = 3;
}

function updateBoard(room, dt) {
  room.board.forEach((item, i) => {
    if (item && (item.life -= dt) <= 0) room.board[i] = null;
  });
  room.spawnIn -= dt;
  const empty = room.board.map((item, i) => (item ? -1 : i)).filter((i) => i >= 0);
  if (room.spawnIn <= 0 && 16 - empty.length < 4) {
    const roll = Math.random();
    const type = roll < 0.65 ? 'ladoo' : roll < 0.8 ? 'gold' : 'chilli';
    room.board[empty[crypto.randomInt(empty.length)]] = { type, life: type === 'gold' ? 1.3 : 2 };
    room.spawnIn = 0.45;
  }
}

/** Remove a player for good. An unfinished match goes to the other player. */
function removePlayer(room, slot) {
  const other = room.players[1 - slot];
  const leaver = room.players[slot];
  room.players[slot] = null;
  if (!other) { rooms.delete(room.code); return; }
  if (room.phase !== 'lobby' && room.phase !== 'over') {
    room.phase = 'over';
    room.winner = 1 - slot;
    room.board.fill(null);
  }
  room.message = `${leaver.name} left the game.`;
  sendState(room);
}

// One clock for every room, 10 times a second.
let last = Date.now();
setInterval(() => {
  const now = Date.now();
  const dt = Math.min((now - last) / 1000, 0.5);
  last = now;

  for (const room of rooms.values()) {
    // Free seats of players who did not reconnect in time.
    const grace = room.phase === 'lobby' ? 300000 : 60000;
    room.players.forEach((p, i) => {
      if (p && !p.online && now - p.leftAt > grace) removePlayer(room, i);
    });
    if (!rooms.has(room.code)) continue;

    if (room.phase === 'countdown') {
      room.countdown -= dt;
      room.time = room.countdown;
      if (room.countdown <= 0) { room.phase = 'playing'; room.time = room.roundLeft; room.spawnIn = 0; }
    } else if (room.phase === 'playing') {
      room.roundLeft -= dt;
      room.time = Math.max(0, room.roundLeft);
      updateBoard(room, dt);
      if (room.roundLeft <= 0) endRound(room);
    } else if (room.phase === 'roundEnd') {
      room.pause -= dt;
      if (room.pause <= 0) startRound(room);
    } else continue;           // lobby, paused, over: nothing is ticking
    sendState(room);
  }
}, 100);

/* ---------- messages from browsers ---------- */
io.on('connection', (socket) => {
  const forwarded = socket.handshake.headers['x-forwarded-for'];
  const ip = forwarded ? forwarded.split(',').pop().trim() : socket.handshake.address;
  const fail = (text, code = 'error') => socket.emit('problem', { text, code });

  const myRoom = () => rooms.get(socket.data.code);
  const mySlot = (room) => (room ? room.players.findIndex((p) => p && p.socketId === socket.id) : -1);

  function enter(room, slot) {
    socket.data.code = room.code;
    socket.join(room.code);
    socket.emit('joined', { code: room.code, slot, token: room.players[slot].token });
    sendState(room);
  }

  function leave() {
    const room = myRoom();
    const slot = mySlot(room);
    socket.data.code = null;
    if (slot < 0) return;
    socket.leave(room.code);
    removePlayer(room, slot);
  }

  function tooManyWrong() {
    const entry = wrongCodes.get(ip);
    return entry && Date.now() - entry.since < 60000 && entry.count >= 10;
  }
  function countWrong() {
    let entry = wrongCodes.get(ip);
    if (!entry || Date.now() - entry.since > 60000) wrongCodes.set(ip, (entry = { count: 0, since: Date.now() }));
    entry.count += 1;
  }

  socket.on('create', (data) => {
    const name = cleanName(data && data.name);
    if (!name) return fail('Enter a name (1-12 letters or numbers).');
    if (rooms.size >= 500) return fail('Server is full. Try later.');
    leave();
    const room = { code: newCode(), players: [newPlayer(name, socket), null] };
    toLobby(room);
    rooms.set(room.code, room);
    enter(room, 0);
  });

  socket.on('join', (data) => {
    const name = cleanName(data && data.name);
    const code = String((data && data.code) || '').toUpperCase();
    if (!name) return fail('Enter a name (1-12 letters or numbers).');
    if (tooManyWrong()) return fail('Too many wrong codes. Wait a minute.');
    if (!/^[0-9]{4}$/.test(code)) return fail('The Room Code has 4 numbers.');
    const room = rooms.get(code);
    if (!room) { countWrong(); return fail('Room not found.'); }
    if (mySlot(room) >= 0) return;
    const slot = room.players.findIndex((p) => !p);
    if (slot < 0) return fail('Room is full. Only 2 players.');
    leave();
    room.players[slot] = newPlayer(name, socket);
    toLobby(room);
    enter(room, slot);
  });

  // Reconnect using the secret token saved in the browser.
  socket.on('rejoin', (data) => {
    const room = rooms.get(data && data.code);
    const slot = room ? room.players.findIndex((p) => p && p.token === data.token) : -1;
    if (slot < 0) return fail('That room has closed.', 'gone');
    const player = room.players[slot];
    player.socketId = socket.id;
    player.online = true;
    if (room.phase === 'paused' && room.players.every((p) => p && p.online)) {
      if (room.before === 'roundEnd') room.phase = 'roundEnd';
      else startCountdown(room);
    }
    enter(room, slot);
  });

  socket.on('start', () => {
    const room = myRoom();
    if (mySlot(room) < 0 || room.phase !== 'lobby') return;
    if (!room.players.every((p) => p && p.online)) return fail('Waiting for the second player.');
    startMatch(room);
    sendState(room);
  });

  socket.on('tap', (tile) => {
    const room = myRoom();
    const slot = mySlot(room);
    if (slot < 0 || room.phase !== 'playing') return;
    if (!Number.isInteger(tile) || tile < 0 || tile > 15) return;
    const player = room.players[slot];
    const now = Date.now();
    if (now < player.lockedUntil) return;            // stops auto-clickers from spamming
    const item = room.board[tile];
    if (!item) { player.lockedUntil = now + 400; return; }
    room.board[tile] = null;
    player.lockedUntil = now + (item.type === 'chilli' ? 1000 : 120);
    const change = item.type === 'ladoo' ? 1 : item.type === 'gold' ? 3 : -2;
    player.points = Math.max(0, player.points + change);
    io.to(room.code).emit('hit', { slot, tile, change });
    sendState(room);
  });

  socket.on('again', () => {
    const room = myRoom();
    const slot = mySlot(room);
    if (slot < 0 || room.phase !== 'over' || !room.players[1 - slot]) return;
    room.players[slot].again = true;
    if (room.players.every((p) => p.again && p.online)) startMatch(room);
    sendState(room);
  });

  socket.on('lobby', () => {
    const room = myRoom();
    if (mySlot(room) < 0 || room.phase !== 'over') return;
    toLobby(room);
    sendState(room);
  });

  socket.on('leave', leave);

  socket.on('disconnect', () => {
    const room = myRoom();
    const slot = mySlot(room);
    if (slot < 0) return;                            // already replaced by a reconnect
    const player = room.players[slot];
    player.online = false;
    player.leftAt = Date.now();
    player.again = false;
    if (['countdown', 'playing', 'roundEnd'].includes(room.phase)) {
      room.before = room.phase;
      room.phase = 'paused';
    }
    sendState(room);
  });
});

server.listen(PORT, () => console.log(`MAMAN is running: http://localhost:${PORT}`));
