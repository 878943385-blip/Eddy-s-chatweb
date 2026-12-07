// 微聊 server.js — 后端服务
// 功能：注册登录 / 好友 / 实时聊天 / 语音视频通话信令 / 朋友圈
const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 12 * 1024 * 1024 });

app.use(express.json({ limit: '12mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// ---------- 数据库 ----------
const db = new DatabaseSync(path.join(__dirname, 'weiliao.db'));
db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password TEXT NOT NULL,
  nickname TEXT NOT NULL,
  avatar_color TEXT DEFAULT '#07C160',
  bio TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS friend_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_id INTEGER NOT NULL,
  to_id INTEGER NOT NULL,
  status TEXT DEFAULT 'pending',
  created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS friendships (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_a INTEGER NOT NULL,
  user_b INTEGER NOT NULL,
  created_at TEXT DEFAULT (datetime('now','localtime')),
  UNIQUE(user_a, user_b)
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sender_id INTEGER NOT NULL,
  receiver_id INTEGER NOT NULL,
  type TEXT DEFAULT 'text',
  content TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS chat_state (
  user_id INTEGER NOT NULL,
  friend_id INTEGER NOT NULL,
  last_read_id INTEGER DEFAULT 0,
  PRIMARY KEY (user_id, friend_id)
);
CREATE TABLE IF NOT EXISTS moments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  text TEXT DEFAULT '',
  images TEXT DEFAULT '[]',
  created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS moment_likes (
  moment_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  PRIMARY KEY (moment_id, user_id)
);
CREATE TABLE IF NOT EXISTS moment_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  moment_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now','localtime'))
);
`);
fs.mkdirSync(path.join(__dirname, 'uploads'), { recursive: true });

// ---------- 工具 ----------
const hash = (s) => crypto.createHash('sha256').update('weiliao:' + s).digest('hex');
const tokens = new Map(); // token -> userId
function authUser(req) {
  const t = (req.headers.authorization || '').replace('Bearer ', '');
  const uid = tokens.get(t);
  if (!uid) return null;
  return db.prepare('SELECT id, username, nickname, avatar_color, bio FROM users WHERE id = ?').get(uid) || null;
}
const publicUser = (u) => u && { id: u.id, username: u.username, nickname: u.nickname, avatar_color: u.avatar_color, bio: u.bio };
function areFriends(a, b) {
  return !!db.prepare('SELECT 1 FROM friendships WHERE (user_a=? AND user_b=?) OR (user_a=? AND user_b=?)').get(a, b, b, a);
}
function friendIds(uid) {
  return db.prepare('SELECT CASE WHEN user_a=? THEN user_b ELSE user_a END AS fid FROM friendships WHERE user_a=? OR user_b=?').all(uid, uid, uid).map(r => r.fid);
}
function saveBase64Image(dataUrl) {
  const m = /^data:(image\/(png|jpeg|jpg|gif|webp));base64,(.+)$/.exec(dataUrl || '');
  if (!m) return null;
  const ext = m[2] === 'jpeg' ? 'jpg' : m[2];
  const buf = Buffer.from(m[3], 'base64');
  if (buf.length > 8 * 1024 * 1024) return null;
  const name = crypto.randomBytes(12).toString('hex') + '.' + ext;
  fs.writeFileSync(path.join(__dirname, 'uploads', name), buf);
  return '/uploads/' + name;
}

// ---------- 认证 API ----------
app.post('/api/register', (req, res) => {
  const { username, password, nickname } = req.body || {};
  if (!username || !/^[a-zA-Z0-9_]{3,20}$/.test(username)) return res.json({ ok: false, msg: '用户名需为 3-20 位字母数字下划线' });
  if (!password || password.length < 6) return res.json({ ok: false, msg: '密码至少 6 位' });
  if (!nickname || nickname.length > 20) return res.json({ ok: false, msg: '请填写昵称（20 字以内）' });
  if (db.prepare('SELECT 1 FROM users WHERE username=?').get(username)) return res.json({ ok: false, msg: '用户名已被占用' });
  const colors = ['#07C160', '#10AEFF', '#FA9D3B', '#F76355', '#9F7BE1', '#48A5C3'];
  const info = db.prepare('INSERT INTO users (username,password,nickname,avatar_color) VALUES (?,?,?,?)')
    .run(username, hash(password), nickname.trim(), colors[Math.floor(Math.random() * colors.length)]);
  res.json({ ok: true, userId: info.lastInsertRowid });
});
app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  const u = db.prepare('SELECT * FROM users WHERE username=?').get(username || '');
  if (!u || u.password !== hash(password || '')) return res.json({ ok: false, msg: '用户名或密码错误' });
  const token = crypto.randomBytes(24).toString('hex');
  tokens.set(token, u.id);
  res.json({ ok: true, token, user: publicUser(u) });
});
app.get('/api/me', (req, res) => {
  const u = authUser(req);
  if (!u) return res.status(401).json({ ok: false, msg: '未登录' });
  res.json({ ok: true, user: u });
});
app.post('/api/profile', (req, res) => {
  const u = authUser(req);
  if (!u) return res.status(401).json({ ok: false });
  const { nickname, bio, avatar_color } = req.body || {};
  if (nickname) db.prepare('UPDATE users SET nickname=? WHERE id=?').run(String(nickname).slice(0, 20), u.id);
  if (bio !== undefined) db.prepare('UPDATE users SET bio=? WHERE id=?').run(String(bio).slice(0, 100), u.id);
  if (avatar_color && /^#[0-9A-Fa-f]{6}$/.test(avatar_color)) db.prepare('UPDATE users SET avatar_color=? WHERE id=?').run(avatar_color, u.id);
  res.json({ ok: true, user: db.prepare('SELECT id,username,nickname,avatar_color,bio FROM users WHERE id=?').get(u.id) });
});

// ---------- 好友 API ----------
app.get('/api/friends', (req, res) => {
  const u = authUser(req); if (!u) return res.status(401).json({ ok: false });
  const fids = friendIds(u.id);
  const list = fids.length ? db.prepare(`SELECT id,username,nickname,avatar_color,bio FROM users WHERE id IN (${fids.map(() => '?').join(',')}) ORDER BY nickname`).all(...fids) : [];
  res.json({ ok: true, friends: list });
});
app.get('/api/friend_requests', (req, res) => {
  const u = authUser(req); if (!u) return res.status(401).json({ ok: false });
  const rows = db.prepare(`SELECT r.id, r.from_id, u.nickname, u.username, u.avatar_color, r.created_at
    FROM friend_requests r JOIN users u ON u.id = r.from_id
    WHERE r.to_id=? AND r.status='pending' ORDER BY r.id DESC`).all(u.id);
  res.json({ ok: true, requests: rows });
});
app.post('/api/friends/search', (req, res) => {
  const u = authUser(req); if (!u) return res.status(401).json({ ok: false });
  const kw = String((req.body || {}).keyword || '').trim();
  if (!kw) return res.json({ ok: true, users: [] });
  const rows = db.prepare(`SELECT id,username,nickname,avatar_color,bio FROM users
    WHERE (username LIKE ? OR nickname LIKE ?) AND id != ? LIMIT 20`).all(`%${kw}%`, `%${kw}%`, u.id);
  res.json({ ok: true, users: rows.map(r => ({ ...r, is_friend: areFriends(u.id, r.id) })) });
});
app.post('/api/friends/request', (req, res) => {
  const u = authUser(req); if (!u) return res.status(401).json({ ok: false });
  const targetId = (req.body || {}).userId;
  if (!targetId || targetId === u.id) return res.json({ ok: false, msg: '参数错误' });
  if (areFriends(u.id, targetId)) return res.json({ ok: false, msg: '已经是好友了' });
  const dup = db.prepare(`SELECT 1 FROM friend_requests WHERE from_id=? AND to_id=? AND status='pending'`).get(u.id, targetId);
  if (dup) return res.json({ ok: false, msg: '已发送过申请，等待对方确认' });
  // 如果对方也申请过我，直接互为好友
  const reverse = db.prepare(`SELECT id FROM friend_requests WHERE from_id=? AND to_id=? AND status='pending'`).get(targetId, u.id);
  if (reverse) {
    db.prepare(`UPDATE friend_requests SET status='accepted' WHERE id=?`).run(reverse.id);
    db.prepare('INSERT OR IGNORE INTO friendships (user_a,user_b) VALUES (?,?)').run(Math.min(u.id, targetId), Math.max(u.id, targetId));
    notify(targetId, 'friend_changed');
    return res.json({ ok: true, msg: '对方也向你申请过，已直接成为好友' });
  }
  db.prepare('INSERT INTO friend_requests (from_id,to_id) VALUES (?,?)').run(u.id, targetId);
  notify(targetId, 'friend_request', { from: publicUser(u) });
  res.json({ ok: true, msg: '申请已发送' });
});
app.post('/api/friends/respond', (req, res) => {
  const u = authUser(req); if (!u) return res.status(401).json({ ok: false });
  const { requestId, accept } = req.body || {};
  const r = db.prepare(`SELECT * FROM friend_requests WHERE id=? AND to_id=? AND status='pending'`).get(requestId, u.id);
  if (!r) return res.json({ ok: false, msg: '申请不存在或已处理' });
  if (accept) {
    db.prepare(`UPDATE friend_requests SET status='accepted' WHERE id=?`).run(r.id);
    db.prepare('INSERT OR IGNORE INTO friendships (user_a,user_b) VALUES (?,?)').run(Math.min(r.from_id, u.id), Math.max(r.from_id, u.id));
    notify(r.from_id, 'friend_accepted', { user: publicUser(u) });
    notify(r.from_id, 'friend_changed');
  } else {
    db.prepare(`UPDATE friend_requests SET status='rejected' WHERE id=?`).run(r.id);
  }
  res.json({ ok: true });
});
app.post('/api/friends/remove', (req, res) => {
  const u = authUser(req); if (!u) return res.status(401).json({ ok: false });
  const fid = (req.body || {}).userId;
  db.prepare('DELETE FROM friendships WHERE (user_a=? AND user_b=?) OR (user_a=? AND user_b=?)').run(u.id, fid, fid, u.id);
  notify(fid, 'friend_changed');
  res.json({ ok: true });
});

// ---------- 消息 API ----------
app.get('/api/messages/:friendId', (req, res) => {
  const u = authUser(req); if (!u) return res.status(401).json({ ok: false });
  const fid = Number(req.params.friendId);
  if (!areFriends(u.id, fid)) return res.json({ ok: false, msg: '非好友' });
  const before = Number(req.query.before || 0);
  const rows = before
    ? db.prepare(`SELECT * FROM messages WHERE ((sender_id=? AND receiver_id=?) OR (sender_id=? AND receiver_id=?)) AND id < ? ORDER BY id DESC LIMIT 30`).all(u.id, fid, fid, u.id, before)
    : db.prepare(`SELECT * FROM messages WHERE (sender_id=? AND receiver_id=?) OR (sender_id=? AND receiver_id=?) ORDER BY id DESC LIMIT 30`).all(u.id, fid, fid, u.id);
  const unread = db.prepare(`SELECT COUNT(*) c FROM messages WHERE sender_id=? AND receiver_id=?`).get(fid, u.id).c;
  res.json({ ok: true, messages: rows.reverse() });
});
app.post('/api/messages/read', (req, res) => {
  const u = authUser(req); if (!u) return res.status(401).json({ ok: false });
  const fid = (req.body || {}).friendId;
  const last = db.prepare(`SELECT MAX(id) m FROM messages WHERE (sender_id=? AND receiver_id=?) OR (sender_id=? AND receiver_id=?)`).get(u.id, fid, fid, u.id).m || 0;
  db.prepare(`INSERT INTO chat_state (user_id,friend_id,last_read_id) VALUES (?,?,?)
    ON CONFLICT(user_id,friend_id) DO UPDATE SET last_read_id=?`).run(u.id, fid, last, last);
  res.json({ ok: true });
});
app.get('/api/conversations', (req, res) => {
  const u = authUser(req); if (!u) return res.status(401).json({ ok: false });
  const fids = friendIds(u.id);
  const list = fids.map(fid => {
    const friend = db.prepare('SELECT id,username,nickname,avatar_color FROM users WHERE id=?').get(fid);
    const last = db.prepare(`SELECT * FROM messages WHERE (sender_id=? AND receiver_id=?) OR (sender_id=? AND receiver_id=?) ORDER BY id DESC LIMIT 1`).get(u.id, fid, fid, u.id);
    const unread = db.prepare(`SELECT COUNT(*) c FROM messages WHERE sender_id=? AND receiver_id=? AND id > COALESCE((SELECT last_read_id FROM chat_state WHERE user_id=? AND friend_id=?),0)`).get(fid, u.id, u.id, fid).c;
    return { friend, last: last || null, unread };
  }).filter(x => x.friend).sort((a, b) => (b.last?.id || 0) - (a.last?.id || 0));
  res.json({ ok: true, conversations: list });
});
app.get('/api/unread', (req, res) => {
  const u = authUser(req); if (!u) return res.status(401).json({ ok: false });
  const rows = db.prepare(`SELECT m.sender_id fid, COUNT(*) c FROM messages m
    WHERE m.receiver_id=? AND m.id > COALESCE((SELECT last_read_id FROM chat_state s WHERE s.user_id=? AND s.friend_id=m.sender_id),0)
    GROUP BY m.sender_id`).all(u.id, u.id);
  res.json({ ok: true, unread: rows });
});

// ---------- 上传 ----------
app.post('/api/upload', (req, res) => {
  const u = authUser(req); if (!u) return res.status(401).json({ ok: false });
  const url = saveBase64Image((req.body || {}).dataUrl);
  if (!url) return res.json({ ok: false, msg: '图片无效或超过 8MB' });
  res.json({ ok: true, url });
});

// ---------- 朋友圈 API ----------
app.get('/api/moments', (req, res) => {
  const u = authUser(req); if (!u) return res.status(401).json({ ok: false });
  const fids = [...friendIds(u.id), u.id];
  const rows = db.prepare(`SELECT * FROM moments WHERE user_id IN (${fids.map(() => '?').join(',')}) ORDER BY id DESC LIMIT 50`).all(...fids);
  res.json({ ok: true, moments: decorateMoments(rows, u.id) });
});
app.get('/api/moments/mine', (req, res) => {
  const u = authUser(req); if (!u) return res.status(401).json({ ok: false });
  const rows = db.prepare(`SELECT * FROM moments WHERE user_id=? ORDER BY id DESC LIMIT 50`).all(u.id);
  res.json({ ok: true, moments: decorateMoments(rows, u.id) });
});
function decorateMoments(rows, uid) {
  const authors = {};
  return rows.map(m => {
    if (!authors[m.user_id]) authors[m.user_id] = publicUser(db.prepare('SELECT * FROM users WHERE id=?').get(m.user_id));
    const likes = db.prepare(`SELECT u.id, u.nickname FROM moment_likes l JOIN users u ON u.id=l.user_id WHERE l.moment_id=?`).all(m.id);
    const comments = db.prepare(`SELECT c.id, c.user_id, c.text, c.created_at, u.nickname FROM moment_comments c JOIN users u ON u.id=c.user_id WHERE c.moment_id=? ORDER BY c.id`).all(m.id);
    return { ...m, images: JSON.parse(m.images || '[]'), author: authors[m.user_id], likes, comments, liked: likes.some(l => l.id === uid) };
  });
}
app.post('/api/moments', (req, res) => {
  const u = authUser(req); if (!u) return res.status(401).json({ ok: false });
  const { text, images } = req.body || {};
  const imgs = (Array.isArray(images) ? images : []).slice(0, 9).filter(i => /^\/uploads\//.test(i));
  if (!text && !imgs.length) return res.json({ ok: false, msg: '说点什么或发张图吧' });
  db.prepare('INSERT INTO moments (user_id,text,images) VALUES (?,?,?)').run(u.id, String(text || '').slice(0, 1000), JSON.stringify(imgs));
  for (const fid of friendIds(u.id)) notify(fid, 'moments_changed');
  res.json({ ok: true });
});
app.post('/api/moments/:id/like', (req, res) => {
  const u = authUser(req); if (!u) return res.status(401).json({ ok: false });
  const m = db.prepare('SELECT * FROM moments WHERE id=?').get(req.params.id);
  if (!m) return res.json({ ok: false, msg: '动态不存在' });
  const liked = db.prepare('SELECT 1 FROM moment_likes WHERE moment_id=? AND user_id=?').get(m.id, u.id);
  if (liked) db.prepare('DELETE FROM moment_likes WHERE moment_id=? AND user_id=?').run(m.id, u.id);
  else db.prepare('INSERT INTO moment_likes (moment_id,user_id) VALUES (?,?)').run(m.id, u.id);
  notify(m.user_id, 'moments_changed');
  res.json({ ok: true, liked: !liked });
});
app.post('/api/moments/:id/comment', (req, res) => {
  const u = authUser(req); if (!u) return res.status(401).json({ ok: false });
  const m = db.prepare('SELECT * FROM moments WHERE id=?').get(req.params.id);
  const text = String((req.body || {}).text || '').trim();
  if (!m || !text) return res.json({ ok: false, msg: '评论不能为空' });
  db.prepare('INSERT INTO moment_comments (moment_id,user_id,text) VALUES (?,?,?)').run(m.id, u.id, text.slice(0, 200));
  notify(m.user_id, 'moments_changed');
  res.json({ ok: true });
});
app.post('/api/moments/:id/delete', (req, res) => {
  const u = authUser(req); if (!u) return res.status(401).json({ ok: false });
  const m = db.prepare('SELECT * FROM moments WHERE id=?').get(req.params.id);
  if (!m || m.user_id !== u.id) return res.json({ ok: false, msg: '只能删除自己的动态' });
  db.prepare('DELETE FROM moments WHERE id=?').run(m.id);
  db.prepare('DELETE FROM moment_likes WHERE moment_id=?').run(m.id);
  db.prepare('DELETE FROM moment_comments WHERE moment_id=?').run(m.id);
  for (const fid of friendIds(u.id)) notify(fid, 'moments_changed');
  res.json({ ok: true });
});

// ---------- Socket.IO（实时消息 + 通话信令）----------
const online = new Map(); // userId -> Set<socketId>
function notify(userId, event, data = {}) {
  const sockets = online.get(userId);
  if (sockets) for (const s of sockets) io.to(s).emit(event, data);
}
io.use((socket, next) => {
  const uid = tokens.get(socket.handshake.auth?.token);
  if (!uid) return next(new Error('unauthorized'));
  socket.userId = uid;
  next();
});
io.on('connection', (socket) => {
  const uid = socket.userId;
  if (!online.has(uid)) online.set(uid, new Set());
  online.get(uid).add(socket.uidEnsure = socket.id);
  for (const fid of friendIds(uid)) notify(fid, 'presence', { userId: uid, online: true });

  socket.on('chat_msg', (msg, ack) => {
    const fid = Number(msg?.to);
    const text = String(msg?.content || '');
    if (!areFriends(uid, fid) || !text) return ack && ack({ ok: false });
    const type = msg.type === 'image' ? 'image' : 'text';
    const info = db.prepare('INSERT INTO messages (sender_id,receiver_id,type,content) VALUES (?,?,?,?)').run(uid, fid, type, text.slice(0, 2000));
    const saved = db.prepare('SELECT * FROM messages WHERE id=?').get(info.lastInsertRowid);
    notify(fid, 'new_msg', saved);
    ack && ack({ ok: true, msg: saved });
  });
  socket.on('chat_read', ({ friendId }) => {
    const last = db.prepare(`SELECT MAX(id) m FROM messages WHERE (sender_id=? AND receiver_id=?) OR (sender_id=? AND receiver_id=?)`).get(uid, friendId, friendId, uid).m || 0;
    db.prepare(`INSERT INTO chat_state (user_id,friend_id,last_read_id) VALUES (?,?,?)
      ON CONFLICT(user_id,friend_id) DO UPDATE SET last_read_id=?`).run(uid, friendId, last, last);
    notify(friendId, 'peer_read', { userId: uid });
  });
  socket.on('typing', ({ to }) => notify(Number(to), 'typing', { userId: uid }));

  // ----- WebRTC 通话信令 -----
  socket.on('call_invite', ({ to, video }) => {
    const target = online.get(Number(to));
    if (!target) return socket.emit('call_unavailable');
    for (const s of target) if (s !== socket.id) io.to(s).emit('call_incoming', { from: uid, video: !!video });
  });
  const relay = (evt) => socket.on(evt, (d) => {
    const target = online.get(Number(d?.to));
    if (target) for (const s of target) if (s !== socket.id) io.to(s).emit(evt, { ...d, from: uid });
  });
  ['call_accept', 'call_reject', 'call_offer', 'call_answer', 'call_candidate', 'call_end'].forEach(relay);

  socket.on('disconnect', () => {
    const set = online.get(uid);
    if (set) { set.delete(socket.id); if (!set.size) online.delete(uid); }
    if (!online.has(uid)) for (const fid of friendIds(uid)) notify(fid, 'presence', { userId: uid, online: false });
  });
});

server.listen(PORT, () => console.log(`微聊已启动: http://localhost:${PORT}`));
