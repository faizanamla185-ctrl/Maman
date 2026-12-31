// MAMAN browser code: show what the server says, send what the player does.
const socket = io();
const $ = (id) => document.getElementById(id);
const AVATARS = ['🦁', '🦚'];
const ICONS = { ladoo: '🟡', gold: '🌟', chilli: '🌶️' };

let session = JSON.parse(sessionStorage.getItem('maman') || 'null'); // {code, slot, token}
let previous = { phase: '', time: 0 };

/* ---------- sound (Web Audio API, no files needed) ---------- */
let audio;
function beep(freq, length = 0.12, delay = 0) {
  if (!audio) return;
  const start = audio.currentTime + delay;
  const osc = audio.createOscillator();
  const gain = audio.createGain();
  osc.frequency.value = freq;
  osc.type = 'triangle';
  gain.gain.setValueAtTime(0.2, start);
  gain.gain.exponentialRampToValueAtTime(0.001, start + length);
  osc.connect(gain).connect(audio.destination);
  osc.start(start);
  osc.stop(start + length);
}
const sounds = {
  click: () => beep(600, 0.06),
  countdown: () => beep(440),
  start: () => beep(880, 0.35),
  point: () => { beep(700); beep(1050, 0.12, 0.08); },
  bad: () => beep(150, 0.3),
  winner: () => [523, 659, 784, 1046].forEach((f, i) => beep(f, 0.25, i * 0.15)),
};
// Phones only allow sound after the first touch.
document.addEventListener('pointerdown', () => {
  audio = audio || new (window.AudioContext || window.webkitAudioContext)();
  audio.resume();
});
document.addEventListener('click', (e) => { if (e.target.closest('button:not(.tile)')) sounds.click(); });

/* ---------- screens ---------- */
function show(id) {
  document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('hidden', s.id !== id));
}
function notice(text) {
  $('notice').textContent = text;
  $('notice').classList.toggle('hidden', !text);
}
function forget() {
  session = null;
  sessionStorage.removeItem('maman');
  show('home');
}

/* ---------- the 16 tiles ---------- */
const tiles = Array.from({ length: 16 }, (_, i) => {
  const tile = document.createElement('button');
  tile.className = 'tile';
  // pointerdown reacts faster than click on phones
  tile.addEventListener('pointerdown', () => {
    if (socket.connected && previous.phase === 'playing') socket.emit('tap', i);
  });
  $('board').appendChild(tile);
  return tile;
});

/* ---------- buttons ---------- */
const myName = () => {
  const name = $('nameInput').value.trim();
  localStorage.setItem('mamanName', name);
  return name;
};
$('nameInput').value = localStorage.getItem('mamanName') || '';
$('createBtn').onclick = () => { notice(''); socket.emit('create', { name: myName() }); };
$('joinBtn').onclick = () => {
  notice('');
  socket.emit('join', { name: myName(), code: $('codeInput').value.trim().toUpperCase() });
};
$('startBtn').onclick = () => socket.emit('start');
$('againBtn').onclick = () => socket.emit('again');
$('lobbyBtn').onclick = () => socket.emit('lobby');
$('roomCode').onclick = () => {
  if (navigator.clipboard) navigator.clipboard.writeText(session.code).then(() => notice('Code copied!'));
};
// Share a link that opens the game with the code already filled in.
$('inviteBtn').onclick = async () => {
  const link = `${location.origin}/?room=${session.code}`;
  const text = `MAMAN khelne aao! Code: ${session.code}\n${link}`;
  try {
    if (navigator.share) await navigator.share({ text });
    else { await navigator.clipboard.writeText(text); notice('Invite copied!'); }
  } catch { notice(`Ye link bhejo: ${link}`); }
};
const invited = new URLSearchParams(location.search).get('room');
if (/^[0-9]{4}$/.test(invited || '')) $('codeInput').value = invited;
document.querySelectorAll('.leave').forEach((button) => {
  button.onclick = () => { socket.emit('leave'); notice(''); forget(); };
});

/* ---------- messages from the server ---------- */
socket.on('connect', () => {                 // also runs after every reconnect
  notice('');
  if (session) socket.emit('rejoin', session);
});
socket.on('disconnect', () => notice('Connection lost. Reconnecting…'));
socket.on('connect_error', () => notice('Cannot reach the server. Retrying…'));

socket.on('joined', (data) => {
  session = data;
  sessionStorage.setItem('maman', JSON.stringify(data));
  previous = { phase: '', time: 0 };
});

socket.on('problem', ({ text, code }) => {
  if (code === 'gone') forget();
  notice(text);
});

socket.on('hit', ({ slot, tile, change }) => {
  const style = slot === session?.slot ? 'mine' : 'theirs';
  tiles[tile].classList.add(style);
  setTimeout(() => tiles[tile].classList.remove(style), 250);
  if (slot === session?.slot) (change > 0 ? sounds.point : sounds.bad)();
});

socket.on('state', (s) => {
  if (!session || s.code !== session.code) return;
  const me = session.slot;
  const other = s.players[1 - me];
  notice(other && !other.online ? `${other.name} disconnected. Waiting up to ${s.phase === 'lobby' ? '5 minutes' : '1 minute'}…` : '');

  if (s.phase === 'lobby') {
    show('lobby');
    $('roomCode').textContent = s.code;
    s.players.forEach((p, i) => {
      $('lobby' + i).textContent = p
        ? `${AVATARS[i]} Player ${i + 1}: ${p.name} ${p.online ? '🟢 Connected' : '🔴 Offline'}`
        : `${AVATARS[i]} Player ${i + 1}: empty`;
    });
    const ready = s.players.every((p) => p && p.online);
    $('startBtn').disabled = !ready;
    $('waiting').textContent = ready ? 'Both players are here!' : s.message || 'Waiting for the second player…';
  } else if (s.phase === 'over') {
    showResult(s, me);
  } else {
    show('game');
    showGame(s, me);
  }

  if (s.phase === 'countdown' && (previous.phase !== 'countdown' || previous.time !== s.time)) sounds.countdown();
  if (s.phase === 'playing' && previous.phase === 'countdown') sounds.start();
  previous = { phase: s.phase, time: s.time };
});

function showGame(s, me) {
  s.players.forEach((p, i) => {
    $('score' + i).classList.toggle('me', i === me);
    if (p) $('score' + i).textContent = `${AVATARS[i]} ${p.name}: ${p.points} pts ${'⭐'.repeat(p.stars)}`;
  });
  $('timer').textContent = s.phase === 'paused' ? '⏸️' : s.phase === 'roundEnd' ? '🏁' : `⏱️ ${s.time}`;
  $('status').textContent = {
    countdown: `Round ${s.round} starts in ${s.time}…`,
    playing: `Round ${s.round}: GO!`,
    roundEnd: s.message,
    paused: 'Game paused',
  }[s.phase];
  s.board.forEach((type, i) => {
    if (tiles[i].dataset.type === type) return;      // only redraw changed tiles
    tiles[i].dataset.type = type;
    tiles[i].innerHTML = type ? `<span>${ICONS[type]}</span>` : '';
  });
}

function showResult(s, me) {
  show('result');
  const won = s.winner === me;
  $('headline').textContent = won ? 'You Win! 🏆' : 'You Lose 😅';
  $('summary').textContent = s.players
    .map((p, i) => (p ? `${p.name}: ${'⭐'.repeat(p.stars) || 'no stars'}` : `Player ${i + 1} left`))
    .join('  |  ');
  const other = s.players[1 - me];
  $('againBtn').disabled = !other || !other.online || s.players[me].again;
  $('againBtn').textContent = s.players[me].again ? 'Waiting for friend…'
    : other?.again ? 'Friend wants a rematch!' : 'Play Again';
  if (previous.phase !== 'over' && won) sounds.winner();
}
