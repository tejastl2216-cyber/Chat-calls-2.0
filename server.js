const http = require('http'), fs = require('fs'), crypto = require('crypto');
const { Server } = require('socket.io');
const DB = 'data.json';
const db = fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB)) : { users: {}, rooms: {} };
const save = () => fs.writeFileSync(DB, JSON.stringify(db));
const hash = (p, s) => crypto.scryptSync(p, s, 32).toString('hex');
const sessions = new Map(), tries = new Map();

const server = http.createServer((req, res) => {
  if (req.url.split('?')[0] !== '/') { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  fs.createReadStream(__dirname + '/index.html').pipe(res);
});
const io = new Server(server, { maxHttpBufferSize: 1e5 });
const members = room => [...io.sockets.sockets.values()].filter(s => s.data.room === room);
const presence = room => io.to(room).emit('online', members(room).map(s => s.data.name));

io.on('connection', socket => {
  const d = socket.data;
  const on = (ev, fn) => socket.on(ev, (data, ack) => {
    try { fn(data || {}, typeof ack === 'function' ? ack : () => {}); }
    catch (e) { console.error(e); }
  });
  const leaveCall = () => { if (d.call) socket.to(d.call).emit('peer-left', socket.id); if (d.call) socket.leave(d.call); d.call = null; };
  const login = (name, ack, token = crypto.randomUUID()) => { d.name = name; sessions.set(token, name); ack({ name, token }); };

  on('auth', ({ mode, name, password, token }, ack) => {
    if (token) return sessions.has(token) ? login(sessions.get(token), ack, token) : ack({ error: 'Please log in again.' });
    const ip = socket.handshake.address, now = Date.now();
    const recent = (tries.get(ip) || []).filter(t => now - t < 60000);
    if (recent.length >= 10) return ack({ error: 'Too many tries. Wait a minute.' });
    tries.set(ip, [...recent, now]);
    name = String(name || '').trim().toLowerCase(); password = String(password || '');
    if (!/^[a-z0-9_]{3,20}$/.test(name) || password.length < 8 || password.length > 100)
      return ack({ error: 'Username: 3-20 letters or numbers. Password: at least 8 characters.' });
    const user = Object.hasOwn(db.users, name) ? db.users[name] : null;
    if (mode === 'signup') {
      if (user || name in {}) return ack({ error: 'That username is taken.' });
      const salt = crypto.randomBytes(16).toString('hex');
      db.users[name] = { salt, hash: hash(password, salt) }; save();
    } else if (!user || user.hash !== hash(password, user.salt)) return ack({ error: 'Wrong username or password.' });
    login(name, ack);
  });

  on('join', ({ room }, ack) => {
    if (!d.name) return;
    leaveCall();
    if (d.room) { const old = d.room; socket.leave(old); d.room = null; presence(old); }
    room = 'r:' + (String(room || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 30) || 'lobby');
    d.room = room; socket.join(room); presence(room);
    ack({ room: room.slice(2), history: db.rooms[room] || [] });
  });

  on('message', ({ text }) => {
    text = String(text || '').slice(0, 4000);
    if (!d.room || !text.trim()) return;
    const msg = { name: d.name, text, time: Date.now() };
    db.rooms[d.room] = [...(db.rooms[d.room] || []), msg].slice(-100); save();
    io.to(d.room).emit('message', msg);
  });

  on('call-join', (_, ack) => {
    if (!d.room || d.call) return;
    const call = 'c:' + d.room, peers = [...(io.sockets.adapter.rooms.get(call) || [])];
    if (peers.length >= 4) return ack({ error: 'This call is full (4 people).' });
    d.call = call; socket.join(call);
    ack({ peers });
  });
  on('call-leave', leaveCall);
  on('signal', ({ to, data }) => {
    const other = io.sockets.sockets.get(to);
    if (d.call && other?.data.call === d.call) other.emit('signal', { from: socket.id, data });
  });

  socket.on('disconnecting', leaveCall);
  socket.on('disconnect', () => d.room && presence(d.room));
});

const port = process.env.PORT || 3000;
server.listen(port, () => console.log('Open http://localhost:' + port));
