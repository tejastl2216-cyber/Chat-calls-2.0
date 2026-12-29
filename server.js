const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Server } = require('socket.io');
const Database = require('better-sqlite3');

const PORT = Number(process.env.PORT) || 10000;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const DB_FILE = path.join(DATA_DIR, 'chat-calls.sqlite');
const SESSION_DAYS = 30;
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new Database(DB_FILE);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL COLLATE NOCASE UNIQUE,
    password_salt TEXT NOT NULL, password_hash TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS profiles (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    display_name TEXT NOT NULL DEFAULT '', bio TEXT NOT NULL DEFAULT '', avatar_data TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at);
  CREATE TABLE IF NOT EXISTS rooms (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL COLLATE NOCASE UNIQUE,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL, created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    text TEXT NOT NULL CHECK(length(text) <= 2000), created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS messages_room_idx ON messages(room_id, id);
  CREATE TABLE IF NOT EXISTS private_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    recipient_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    text TEXT NOT NULL CHECK(length(text) <= 2000), created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS private_pair_idx ON private_messages(sender_id, recipient_id, id);
`);
const now = Date.now();
for (const name of ['general', 'random', 'gaming']) {
  db.prepare('INSERT OR IGNORE INTO rooms(name, created_at) VALUES(?, ?)').run(name, now);
}

const authAttempts = new Map();
const onlineSockets = new Map();
const activeRoomBySocket = new Map();
const socketsByUser = new Map();
const rateLimit = (key, limit = 15) => {
  const time = Date.now();
  const recent = (authAttempts.get(key) || []).filter(t => time - t < 60_000);
  if (recent.length >= limit) { authAttempts.set(key, recent); return false; }
  recent.push(time); authAttempts.set(key, recent); return true;
};
const cleanUsername = value => String(value || '').trim();
const validUsername = value => /^[A-Za-z0-9_-]{3,24}$/.test(value);
const tokenHash = token => crypto.createHash('sha256').update(token).digest('hex');
const publicProfile = userId => db.prepare(`SELECT u.id, u.username, p.display_name AS displayName, p.bio, p.avatar_data AS avatar
  FROM users u JOIN profiles p ON p.user_id=u.id WHERE u.id=?`).get(userId);
function createSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const created = Date.now(), expires = created + SESSION_DAYS * 86400000;
  db.prepare('INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES(?,?,?,?)')
    .run(tokenHash(token), userId, expires, created);
  return { token, expiresAt: expires };
}
function lookupSession(token) {
  if (!token || typeof token !== 'string' || token.length > 200) return null;
  const session = db.prepare(`SELECT s.user_id AS id, s.expires_at FROM sessions s
    WHERE s.token_hash=? AND s.expires_at>?`).get(tokenHash(token), Date.now());
  return session ? { id: session.id, expiresAt: session.expires_at } : null;
}
function sendJson(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin'
  });
  res.end(JSON.stringify(body));
}
function readBody(req, max = 1_200_000) {
  return new Promise((resolve, reject) => {
    let raw = '', tooLarge = false;
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > max) { tooLarge = true; reject(Object.assign(new Error('Request body is too large.'), { status: 413 })); req.destroy(); }
    });
    req.on('end', () => {
      if (tooLarge) return;
      try { resolve(JSON.parse(raw || '{}')); }
      catch { reject(Object.assign(new Error('Invalid JSON request.'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}
function requireUser(req, res) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const session = lookupSession(token);
  if (!session) { sendJson(res, 401, { error: 'Your session has expired. Please log in again.' }); return null; }
  return { ...session, token };
}
function roomName(raw) {
  const name = String(raw || '').trim().toLowerCase();
  return /^[a-z0-9_-]{1,32}$/.test(name) ? name : '';
}
const roomRow = name => db.prepare('SELECT id,name FROM rooms WHERE name=?').get(name);
function messageShape(row) {
  return { id: row.id, username: row.username, displayName: row.display_name || row.username,
    text: row.text, time: row.created_at };
}
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const route = url.pathname;
    if (req.method === 'GET' && route === '/health') return sendJson(res, 200, { status: 'ok' });
    if (req.method === 'POST' && (route === '/api/register' || route === '/api/login')) {
      if (!rateLimit(req.socket.remoteAddress || 'unknown', 12)) return sendJson(res, 429, { error: 'Too many attempts. Try again in a minute.' });
      const body = await readBody(req, 10_000);
      const username = cleanUsername(body.username), password = body.password;
      if (!validUsername(username)) return sendJson(res, 400, { error: 'Username must be 3–24 characters using letters, numbers, underscores or hyphens.' });
      if (typeof password !== 'string' || password.length < 8 || password.length > 128)
        return sendJson(res, 400, { error: 'Password must be 8–128 characters.' });
      let user;
      if (route.endsWith('register')) {
        const salt = crypto.randomBytes(16).toString('hex');
        const hash = crypto.scryptSync(password, salt, 64).toString('hex');
        try {
          const result = db.prepare('INSERT INTO users(username,password_salt,password_hash,created_at) VALUES(?,?,?,?)').run(username, salt, hash, Date.now());
          db.prepare('INSERT INTO profiles(user_id,display_name) VALUES(?,?)').run(result.lastInsertRowid, username);
          user = db.prepare('SELECT id,username FROM users WHERE id=?').get(result.lastInsertRowid);
        } catch (error) {
          if (String(error.code).includes('CONSTRAINT')) return sendJson(res, 409, { error: 'That username is already taken.' });
          throw error;
        }
      } else {
        user = db.prepare('SELECT * FROM users WHERE username=? COLLATE NOCASE').get(username);
        if (!user) return sendJson(res, 401, { error: 'Incorrect username or password.' });
        const check = crypto.scryptSync(password, user.password_salt, 64);
        const expected = Buffer.from(user.password_hash, 'hex');
        if (check.length !== expected.length || !crypto.timingSafeEqual(check, expected))
          return sendJson(res, 401, { error: 'Incorrect username or password.' });
      }
      const session = createSession(user.id);
      return sendJson(res, 200, { ...session, user: publicProfile(user.id) });
    }
    if (req.method === 'GET' && route === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
      return fs.createReadStream(path.join(__dirname, 'index.html')).pipe(res);
    }
    if (route.startsWith('/api/')) {
      const auth = requireUser(req, res); if (!auth) return;
      if (req.method === 'GET' && route === '/api/session') return sendJson(res, 200, { user: publicProfile(auth.id), expiresAt: auth.expiresAt });
      if (req.method === 'POST' && route === '/api/logout') {
        db.prepare('DELETE FROM sessions WHERE token_hash=?').run(tokenHash(auth.token));
        return sendJson(res, 200, { ok: true });
      }
      if (route === '/api/profile' && req.method === 'PATCH') {
        const body = await readBody(req);
        const displayName = String(body.displayName ?? '').trim();
        const bio = String(body.bio ?? '').trim();
        const avatar = body.avatar === undefined ? undefined : String(body.avatar);
        if (displayName.length > 40 || bio.length > 240) return sendJson(res, 400, { error: 'Display name is limited to 40 characters and bio to 240.' });
        if (avatar !== undefined) {
          if (avatar && (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(avatar) || avatar.length > 700_000))
            return sendJson(res, 400, { error: 'Choose a PNG, JPEG or WebP profile image smaller than 500 KB.' });
          if (avatar) {
            const mime = avatar.match(/^data:image\/(png|jpeg|webp);base64,/)[1];
            const bytes = Buffer.from(avatar.split(',')[1], 'base64');
            const valid = (mime === 'png' && bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) ||
              (mime === 'jpeg' && bytes[0] === 0xff && bytes[1] === 0xd8) ||
              (mime === 'webp' && bytes.toString('ascii',0,4) === 'RIFF' && bytes.toString('ascii',8,12) === 'WEBP');
            if (!valid || bytes.length > 512_000) return sendJson(res, 400, { error: 'That image is invalid or larger than 500 KB.' });
          }
        }
        if (avatar === undefined) db.prepare('UPDATE profiles SET display_name=?,bio=? WHERE user_id=?').run(displayName || publicProfile(auth.id).username, bio, auth.id);
        else db.prepare('UPDATE profiles SET display_name=?,bio=?,avatar_data=? WHERE user_id=?').run(displayName || publicProfile(auth.id).username, bio, avatar, auth.id);
        return sendJson(res, 200, { user: publicProfile(auth.id) });
      }
      if (req.method === 'GET' && route === '/api/rooms') {
        return sendJson(res, 200, { rooms: db.prepare('SELECT name FROM rooms ORDER BY name').all().map(r => ({ ...r, online: onlineSockets.get(r.name)?.size || 0 })) });
      }
      if (req.method === 'POST' && route === '/api/rooms') {
        const body = await readBody(req, 10_000), name = roomName(body.name);
        if (!name) return sendJson(res, 400, { error: 'Room names may contain letters, numbers, underscores and hyphens (up to 32 characters).' });
        try { db.prepare('INSERT INTO rooms(name,created_by,created_at) VALUES(?,?,?)').run(name, auth.id, Date.now()); }
        catch (error) { if (String(error.code).includes('CONSTRAINT')) return sendJson(res, 409, { error: 'That room already exists.' }); throw error; }
        return sendJson(res, 201, { name });
      }
      if (req.method === 'GET' && route === '/api/users') {
        const q = String(url.searchParams.get('q') || '').trim().slice(0, 24);
        if (q.length < 2) return sendJson(res, 200, { users: [] });
        const users = db.prepare(`SELECT u.id,u.username,p.display_name AS displayName,p.bio,p.avatar_data AS avatar
          FROM users u JOIN profiles p ON p.user_id=u.id WHERE u.id<>? AND (u.username LIKE ? OR p.display_name LIKE ?) LIMIT 20`)
          .all(auth.id, `%${q}%`, `%${q}%`).map(u => ({ ...u, online: (socketsByUser.get(u.id)?.size || 0) > 0 }));
        return sendJson(res, 200, { users });
      }
      if (req.method === 'GET' && route === '/api/messages/search') {
        const room = roomName(url.searchParams.get('room')), q = String(url.searchParams.get('q') || '').trim().slice(0, 100);
        const record = room && roomRow(room);
        if (!record || !q) return sendJson(res, 200, { messages: [] });
        const results = db.prepare(`SELECT m.id,u.username,p.display_name,m.text,m.created_at FROM messages m JOIN users u ON u.id=m.user_id
          JOIN profiles p ON p.user_id=u.id WHERE m.room_id=? AND m.text LIKE ? ORDER BY m.id DESC LIMIT 50`)
          .all(record.id, `%${q}%`).map(messageShape);
        return sendJson(res, 200, { messages: results });
      }
      const privateMatch = route.match(/^\/api\/private\/(\d+)$/);
      if (req.method === 'GET' && privateMatch) {
        const otherId = Number(privateMatch[1]);
        if (otherId === auth.id || !db.prepare('SELECT id FROM users WHERE id=?').get(otherId)) return sendJson(res, 404, { error: 'User not found.' });
        const rows = db.prepare(`SELECT pm.id,pm.text,pm.created_at,pm.sender_id,u.username,p.display_name FROM private_messages pm
          JOIN users u ON u.id=pm.sender_id JOIN profiles p ON p.user_id=u.id
          WHERE (pm.sender_id=? AND pm.recipient_id=?) OR (pm.sender_id=? AND pm.recipient_id=?) ORDER BY pm.id DESC LIMIT 100`)
          .all(auth.id, otherId, otherId, auth.id).reverse();
        return sendJson(res, 200, { messages: rows.map(r => ({ id:r.id, text:r.text, time:r.created_at, userId:r.sender_id, username:r.username, displayName:r.display_name })) });
      }
      return sendJson(res, 404, { error: 'API endpoint not found.' });
    }
    if (req.method === 'GET' && route === '/socket.io/socket.io.js') return sendJson(res, 404, { error: 'Socket.IO serves this asset.' });
    return sendJson(res, 404, { error: 'Not found.' });
  } catch (error) {
    console.error('Request failed:', error.message);
    if (!res.headersSent) sendJson(res, error.status || 500, { error: error.status ? error.message : 'The server could not complete that request.' });
    else res.destroy();
  }
});
const io = new Server(server, { maxHttpBufferSize: 1e6 });
io.use((socket, next) => {
  const session = lookupSession(socket.handshake.auth?.token);
  if (!session) return next(new Error('Session expired. Please log in again.'));
  socket.userId = session.id;
  socket.username = db.prepare('SELECT username FROM users WHERE id=?').get(session.id)?.username;
  next();
});
function emitOnline(room) {
  const ids = onlineSockets.get(room) || new Set();
  const users = [...new Map([...ids].map(id => {
    const socket = io.sockets.sockets.get(id); return socket ? [socket.userId, publicProfile(socket.userId)] : null;
  }).filter(Boolean)).values()];
  io.to(`room:${room}`).emit('online', users);
}
io.on('connection', socket => {
  if (!socketsByUser.has(socket.userId)) socketsByUser.set(socket.userId, new Set());
  socketsByUser.get(socket.userId).add(socket.id);
  socket.join(`user:${socket.userId}`);
  socket.on('join', payload => {
    const name = roomName(payload?.room), room = name && roomRow(name);
    if (!room) return socket.emit('app-error', 'That room does not exist.');
    const old = activeRoomBySocket.get(socket.id);
    if (old) { socket.leave(`room:${old}`); onlineSockets.get(old)?.delete(socket.id); emitOnline(old); }
    activeRoomBySocket.set(socket.id, name); socket.join(`room:${name}`);
    if (!onlineSockets.has(name)) onlineSockets.set(name, new Set());
    onlineSockets.get(name).add(socket.id);
    const history = db.prepare(`SELECT m.id,u.username,p.display_name,m.text,m.created_at FROM messages m
      JOIN users u ON u.id=m.user_id JOIN profiles p ON p.user_id=u.id WHERE m.room_id=? ORDER BY m.id DESC LIMIT 100`).all(room.id).reverse().map(messageShape);
    socket.emit('history', { room: name, messages: history }); emitOnline(name);
  });
  socket.on('message', payload => {
    const name = activeRoomBySocket.get(socket.id), room = name && roomRow(name);
    const text = typeof payload?.text === 'string' ? payload.text.trim() : '';
    if (!room || !text || text.length > 2000) return;
    const result = db.prepare('INSERT INTO messages(room_id,user_id,text,created_at) VALUES(?,?,?,?)').run(room.id, socket.userId, text, Date.now());
    const profile = publicProfile(socket.userId);
    io.to(`room:${name}`).emit('message', { id: result.lastInsertRowid, username: profile.username, displayName: profile.displayName, text, time: Date.now() });
  });
  socket.on('typing', active => {
    const name = activeRoomBySocket.get(socket.id);
    if (name) socket.to(`room:${name}`).emit('typing', { username: socket.username, active: Boolean(active) });
  });
  socket.on('private-message', payload => {
    const recipientId = Number(payload?.recipientId), text = typeof payload?.text === 'string' ? payload.text.trim() : '';
    if (!Number.isSafeInteger(recipientId) || recipientId === socket.userId || !text || text.length > 2000 || !db.prepare('SELECT id FROM users WHERE id=?').get(recipientId)) return;
    const time = Date.now();
    const result = db.prepare('INSERT INTO private_messages(sender_id,recipient_id,text,created_at) VALUES(?,?,?,?)').run(socket.userId, recipientId, text, time);
    const profile = publicProfile(socket.userId);
    const message = { id: result.lastInsertRowid, senderId: socket.userId, recipientId, username: profile.username, displayName: profile.displayName, text, time };
    io.to(`user:${socket.userId}`).to(`user:${recipientId}`).emit('private-message', message);
  });
  socket.on('call-join', payload => {
    const name = roomName(payload?.room);
    if (!name || activeRoomBySocket.get(socket.id) !== name) return;
    const callRoom = `call:${name}`;
    const peers = [...(io.sockets.adapter.rooms.get(callRoom) || new Set())].filter(id => id !== socket.id);
    socket.join(callRoom); socket.emit('call-peers', peers);
    socket.to(callRoom).emit('peer-joined', { id: socket.id, username: socket.username });
  });
  socket.on('call-leave', payload => {
    const name = roomName(payload?.room);
    if (name) { socket.to(`call:${name}`).emit('peer-left', socket.id); socket.leave(`call:${name}`); }
  });
  socket.on('signal', payload => {
    const targetId = payload?.to, name = activeRoomBySocket.get(socket.id);
    if (typeof targetId !== 'string' || !name || !io.sockets.sockets.get(targetId)?.rooms.has(`call:${name}`) || !socket.rooms.has(`call:${name}`)) return;
    io.to(targetId).emit('signal', { from: socket.id, data: payload.data });
  });
  socket.on('disconnect', () => {
    const name = activeRoomBySocket.get(socket.id);
    if (name) { onlineSockets.get(name)?.delete(socket.id); emitOnline(name); activeRoomBySocket.delete(socket.id); }
    const calls = [...socket.rooms].filter(room => room.startsWith('call:'));
    for (const room of calls) socket.to(room).emit('peer-left', socket.id);
    const sockets = socketsByUser.get(socket.userId); sockets?.delete(socket.id);
    if (sockets && !sockets.size) socketsByUser.delete(socket.userId);
  });
});
setInterval(() => db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now()), 60 * 60 * 1000).unref();
server.listen(PORT, '0.0.0.0', () => console.log(`Chat-calls 3.0 listening on ${PORT}; database: ${DB_FILE}`));
