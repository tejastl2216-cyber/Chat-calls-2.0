const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { Server } = require("socket.io");

const PORT = process.env.PORT || 10000;
const DATA_FILE = path.join(__dirname, "data.json");
const sessions = new Map();
const socketsByUser = new Map();
const roomMembers = new Map();
const attempts = new Map();

function readData() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, "utf8")); }
  catch { return { users: {}, rooms: {} }; }
}
let db = readData();
function save() {
  const tmp = DATA_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}
function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return { salt, hash };
}
function safeUser(s) { return String(s || "").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24); }
function json(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
}
function rateLimited(ip) {
  const now = Date.now(), a = (attempts.get(ip) || []).filter(t => now - t < 60000);
  if (a.length >= 12) return true;
  a.push(now); attempts.set(ip, a); return false;
}
const server = http.createServer((req, res) => {
  if (req.method === "POST" && ["/api/register", "/api/login"].includes(req.url)) {
    if (rateLimited(req.socket.remoteAddress || "unknown")) return json(res, 429, { error: "Too many attempts. Try again in a minute." });
    let body = "";
    req.on("data", c => { body += c; if (body.length > 5000) req.destroy(); });
    req.on("end", () => {
      try {
        const { username: raw, password } = JSON.parse(body || "{}");
        const username = safeUser(raw);
        if (username.length < 3 || typeof password !== "string" || password.length < 8 || password.length > 128)
          return json(res, 400, { error: "Use a 3–24 character username and an 8–128 character password." });
        if (req.url === "/api/register") {
          const key = username.toLowerCase();
          if (db.users[key]) return json(res, 409, { error: "That username is already taken." });
          db.users[key] = { username, ...hashPassword(password), createdAt: Date.now() };
          save();
        } else {
          const record = db.users[username.toLowerCase()];
          if (!record) return json(res, 401, { error: "Incorrect username or password." });
          const check = crypto.scryptSync(password, record.salt, 64);
          const expected = Buffer.from(record.hash, "hex");
          if (expected.length !== check.length || !crypto.timingSafeEqual(check, expected))
            return json(res, 401, { error: "Incorrect username or password." });
        }
        const token = crypto.randomBytes(32).toString("hex");
        sessions.set(token, username);
        json(res, 200, { token, username });
      } catch { json(res, 400, { error: "Invalid request." }); }
    });
    return;
  }
  if (req.url === "/health") return json(res, 200, { status: "ok" });
  if (req.url === "/" || req.url === "/index.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
    return fs.createReadStream(path.join(__dirname, "index.html")).pipe(res);
  }
  res.writeHead(404); res.end("Not found");
});
const io = new Server(server, { cors: { origin: true }, maxHttpBufferSize: 1e6 });
io.use((socket, next) => {
  const token = socket.handshake.auth && socket.handshake.auth.token;
  const username = sessions.get(token);
  if (!username) return next(new Error("Authentication required"));
  socket.username = username; socket.token = token; next();
});
function onlineList(room) {
  return [...(roomMembers.get(room) || new Set())].map(id => io.sockets.sockets.get(id)?.username).filter(Boolean);
}
io.on("connection", socket => {
  socket.on("join", payload => {
    const room = String(payload?.room || "").replace(/[^a-z0-9_-]/gi, "").slice(0, 32);
    if (!room) return;
    for (const r of socket.rooms) if (r !== socket.id) {
      socket.leave(r); const set = roomMembers.get(r); if (set) set.delete(socket.id);
    }
    socket.join(room);
    if (!roomMembers.has(room)) roomMembers.set(room, new Set());
    roomMembers.get(room).add(socket.id);
    db.rooms[room] ||= [];
    socket.emit("history", db.rooms[room].slice(-100));
    io.to(room).emit("online", onlineList(room));
  });
  socket.on("message", payload => {
    const room = [...socket.rooms].find(r => r !== socket.id);
    const text = String(payload?.text || "").trim().slice(0, 2000);
    if (!room || !text) return;
    const msg = { username: socket.username, text, time: Date.now() };
    db.rooms[room] ||= []; db.rooms[room].push(msg);
    if (db.rooms[room].length > 300) db.rooms[room] = db.rooms[room].slice(-300);
    save(); io.to(room).emit("message", msg);
  });
  socket.on("call-join", payload => {
    const room = String(payload?.room || "");
    if (socket.rooms.has(room)) socket.to(room).emit("peer-joined", { id: socket.id, username: socket.username });
  });
  socket.on("call-leave", payload => {
    const room = String(payload?.room || "");
    if (socket.rooms.has(room)) socket.to(room).emit("peer-left", socket.id);
  });
  socket.on("signal", data => {
    if (!data || typeof data.to !== "string") return;
    const target = io.sockets.sockets.get(data.to);
    const sharedRoom = target && [...socket.rooms].some(r => r !== socket.id && target.rooms.has(r));
    if (sharedRoom) target.emit("signal", { from: socket.id, data: data.data });
  });
  socket.on("disconnect", () => {
    for (const room of socket.rooms) if (room !== socket.id) {
      const set = roomMembers.get(room); if (set) { set.delete(socket.id); if (!set.size) roomMembers.delete(room); }
      socket.to(room).emit("peer-left", socket.id);
      io.to(room).emit("online", onlineList(room));
    }
  });
});
server.listen(PORT, "0.0.0.0", () => console.log(`Chat-calls listening on ${PORT}`));
