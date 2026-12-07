// 微聊前端主逻辑
const token = localStorage.getItem('weiliao_token');
if (!token) location.href = '/index.html';

let me = null;
let socket = null;
let friends = [];
let conversations = [];
let requests = [];
let onlineSet = new Set();
let view = 'chat';
let currentFriend = null;
let msgCache = new Map(); // friendId -> {list, hasMore}
let callState = null;
let typingTimer = null;
let friendTimers = new Map();

const $mid = document.getElementById('mid');
const $main = document.getElementById('main');
const $overlays = document.getElementById('overlays');

// ---------- 工具 ----------
async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token, ...(opts.headers || {}) }
  });
  if (res.status === 401) { localStorage.removeItem('weiliao_token'); location.href = '/index.html'; throw new Error('unauthorized'); }
  return res.json();
}
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function toast(msg, isErr) {
  const t = document.createElement('div');
  t.className = 'toast' + (isErr ? ' err' : '');
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 2200);
}
function avatarEl(user, size = 42) {
  const d = document.createElement('div');
  d.className = 'avatar';
  d.style.cssText = `width:${size}px;height:${size}px;background:${user?.avatar_color || '#07C160'};font-size:${Math.round(size * 0.42)}px;border-radius:${Math.round(size * 0.24)}px`;
  d.textContent = (user?.nickname || '?').slice(0, 1);
  return d;
}
function fmtTime(s) {
  const d = new Date(s.replace(' ', 'T'));
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toTimeString().slice(0, 5);
  return `${d.getMonth() + 1}-${d.getDate()}`;
}
function fmtFull(s) { return s.replace('T', ' ').slice(5, 16); }

// ---------- 初始化 ----------
async function init() {
  const r = await api('/api/me');
  if (!r.ok) return;
  me = r.user;
  socket = io({ auth: { token } });
  bindSocket();
  await Promise.all([loadFriends(), loadConversations(), loadRequests()]);
  render();
}
async function loadFriends() { const r = await api('/api/friends'); if (r.ok) friends = r.friends; }
async function loadConversations() { const r = await api('/api/conversations'); if (r.ok) conversations = r.conversations; }
async function loadRequests() { const r = await api('/api/friend_requests'); if (r.ok) requests = r.requests; }

// ---------- Socket ----------
function bindSocket() {
  socket.on('new_msg', (msg) => {
    const peer = msg.sender_id === me.id ? msg.receiver_id : msg.sender_id;
    const cache = msgCache.get(peer);
    if (cache) { cache.list.push(msg); }
    if (currentFriend === peer) {
      socket.emit('chat_read', { friendId: peer });
      renderChatBody();
    } else {
      loadConversations().then(render);
    }
  });
  socket.on('presence', ({ userId, online: on }) => {
    on ? onlineSet.add(userId) : onlineSet.delete(userId);
    if (view === 'contacts') render();
    if (currentFriend === userId) renderChatHead();
  });
  socket.on('typing', ({ userId }) => {
    if (currentFriend !== userId) return;
    const el = document.getElementById('typingHint');
    if (el) { el.textContent = '对方正在输入…'; }
    clearTimeout(friendTimers.get('typing'));
    friendTimers.set('typing', setTimeout(() => { const e = document.getElementById('typingHint'); if (e) e.textContent = ''; }, 2500));
  });
  socket.on('friend_request', () => { loadRequests().then(render); toast('收到一条好友申请'); });
  socket.on('friend_accepted', ({ user }) => { toast(user?.nickname + ' 已同意你的好友申请'); refreshFriends(); });
  socket.on('friend_changed', refreshFriends);
  socket.on('moments_changed', () => { if (view === 'moments') loadMoments().then(render); });

  // 通话信令
  socket.on('call_incoming', onCallIncoming);
  socket.on('call_accept', onCallAccept);
  socket.on('call_reject', () => { cleanupCall(); toast('对方已拒绝'); });
  socket.on('call_unavailable', () => { cleanupCall(); toast('对方不在线'); });
  socket.on('call_offer', onCallOffer);
  socket.on('call_answer', onCallAnswer);
  socket.on('call_candidate', onCallCandidate);
  socket.on('call_end', () => { cleanupCall(); });
}
async function refreshFriends() {
  await Promise.all([loadFriends(), loadConversations()]);
  render();
}

// ---------- 侧栏导航 ----------
document.querySelectorAll('.rail-item').forEach(el => {
  el.addEventListener('click', () => {
    view = el.dataset.view;
    document.querySelectorAll('.rail-item').forEach(x => x.classList.toggle('active', x === el));
    if (view === 'moments') loadMoments();
    if (view === 'profile') loadMineMomentsCount();
    render();
  });
});

// ---------- 渲染总入口 ----------
function render() {
  renderBadges();
  if (view === 'chat') { renderChatMid(); if (currentFriend) renderChatMain(); else renderEmptyMain('选择一个会话开始聊天'); }
  else if (view === 'contacts') { renderContactsMid(); renderContactsMain(); }
  else if (view === 'moments') { renderMomentsMid(); renderMomentsMain(); }
  else if (view === 'profile') { renderProfileMid(); renderProfileMain(); }
}
function renderBadges() {
  const totalUnread = conversations.reduce((s, c) => s + c.unread, 0);
  const b1 = document.getElementById('badgeChat');
  b1.style.display = totalUnread ? 'flex' : 'none';
  b1.textContent = totalUnread > 99 ? '99+' : totalUnread;
  const b2 = document.getElementById('badgeContacts');
  b2.style.display = requests.length ? 'flex' : 'none';
  b2.textContent = requests.length;
}
function renderEmptyMain(text) {
  $main.innerHTML = `<div class="empty-main"><p>${esc(text)}</p></div>`;
}

// ---------- 聊天：中列 ----------
function renderChatMid() {
  $mid.innerHTML = `
    <div class="mid-head"><h2>聊天</h2></div>
    <div class="mid-scroll" id="convList"></div>`;
  const list = document.getElementById('convList');
  if (!conversations.length) {
    list.innerHTML = `<div class="empty-hint">还没有会话<br>去「通讯录」添加好友吧</div>`;
    return;
  }
  conversations.forEach(c => {
    const row = document.createElement('div');
    row.className = 'list-item' + (currentFriend === c.friend.id ? ' active' : '');
    const lastText = c.last ? (c.last.type === 'image' ? '[图片]' : c.last.content) : '打个招呼吧';
    const sub = c.last && c.last.sender_id === me.id ? '我: ' + lastText : lastText;
    row.innerHTML = `
      <div class="li-body-wrap" style="display:flex;align-items:center;gap:12px;flex:1;min-width:0"></div>`;
    const wrap = row.querySelector('.li-body-wrap');
    wrap.appendChild(avatarEl(c.friend));
    const body = document.createElement('div');
    body.className = 'li-body';
    body.innerHTML = `
      <div class="li-title"><span class="li-name">${esc(c.friend.nickname)}</span>
        <span class="li-time">${c.last ? fmtTime(c.last.created_at) : ''}</span></div>
      <div class="li-sub"><span>${esc(sub)}</span></div>`;
    wrap.appendChild(body);
    if (c.unread) {
      const badge = document.createElement('span');
      badge.className = 'li-badge';
      badge.textContent = c.unread > 99 ? '99+' : c.unread;
      row.appendChild(badge);
    }
    row.onclick = () => openChat(c.friend.id);
    list.appendChild(row);
  });
}
async function openChat(fid) {
  currentFriend = fid;
  if (!msgCache.has(fid)) {
    const r = await api('/api/messages/' + fid);
    if (r.ok) msgCache.set(fid, { list: r.messages, hasMore: r.messages.length >= 30 });
  }
  socket.emit('chat_read', { friendId: fid });
  const conv = conversations.find(c => c.friend.id === fid);
  if (conv) conv.unread = 0;
  render();
}
function friendById(id) { return friends.find(f => f.id === id) || (conversations.find(c => c.friend.id === id) || {}).friend; }

function renderChatMain() {
  const f = friendById(currentFriend);
  if (!f) return;
  $main.innerHTML = `
    <div class="chat-head" id="chatHead"></div>
    <div class="chat-body" id="chatBody"></div>
    <div class="chat-foot">
      <div class="typing-hint" id="typingHint"></div>
      <div class="chat-tools">
        <button class="icon-btn" id="emojiBtn" title="表情">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="8.5"/><path d="M8.5 14.5c.9 1.2 2.1 1.8 3.5 1.8s2.6-.6 3.5-1.8"/><circle cx="9" cy="10" r="0.8" fill="currentColor"/><circle cx="15" cy="10" r="0.8" fill="currentColor"/></svg>
        </button>
        <button class="icon-btn" id="imgBtn" title="发送图片">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><circle cx="9" cy="10" r="1.8"/><path d="M4.5 17.5 10 12.5l4 3.5 3-2.5 3 2.5"/></svg>
        </button>
        <input type="file" id="imgInput" accept="image/*" style="display:none">
        <div style="flex:1"></div>
        <button class="icon-btn" id="voiceCallBtn" title="语音通话">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6.5 3.5h3l1.5 4-2 1.5a12.5 12.5 0 0 0 6 6l1.5-2 4 1.5v3c0 1-.8 2-2 2A16.5 16.5 0 0 1 4.5 5.5c0-1.2 1-2 2-2z"/></svg>
        </button>
        <button class="icon-btn" id="videoCallBtn" title="视频通话">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="6" width="13" height="12" rx="2.5"/><path d="M15.5 10.5 21.5 7.5v9l-6-3"/></svg>
        </button>
      </div>
      <div class="chat-input-row">
        <textarea id="chatInput" placeholder="输入消息…"></textarea>
        <button class="btn" id="sendBtn" style="align-self:flex-end">发送</button>
      </div>
    </div>`;
  renderChatHead();
  renderChatBody();
  bindChatEvents();
}
function renderChatHead() {
  const f = friendById(currentFriend);
  const head = document.getElementById('chatHead');
  if (!head || !f) return;
  const online = onlineSet.has(f.id);
  head.innerHTML = '';
  const dot = document.createElement('span');
  dot.className = 'dot' + (online ? ' on' : '');
  dot.title = online ? '在线' : '离线';
  head.appendChild(dot);
  const h3 = document.createElement('h3');
  h3.textContent = f.nickname;
  head.appendChild(h3);
  const status = document.createElement('span');
  status.style.cssText = 'font-size:13px;color:var(--text-2)';
  status.textContent = online ? '在线' : '离线';
  head.appendChild(status);
}
function renderChatBody() {
  const body = document.getElementById('chatBody');
  const cache = msgCache.get(currentFriend);
  if (!body || !cache) return;
  body.innerHTML = '';
  if (cache.hasMore) {
    const load = document.createElement('div');
    load.className = 'chat-load';
    load.innerHTML = `<button>查看更早的消息</button>`;
    load.querySelector('button').onclick = async () => {
      const first = cache.list[0];
      const r = await api('/api/messages/' + currentFriend + '?before=' + first.id);
      if (r.ok && r.messages.length) {
        cache.list = r.messages.concat(cache.list);
        cache.hasMore = r.messages.length >= 30;
        renderChatBody();
      } else { cache.hasMore = false; load.remove(); toast('没有更早的消息了'); }
    };
    body.appendChild(load);
  }
  cache.list.forEach(m => body.appendChild(msgRow(m)));
  body.scrollTop = body.scrollHeight;
}
function msgRow(m) {
  const mine = m.sender_id === me.id;
  const row = document.createElement('div');
  row.className = 'msg-row' + (mine ? ' mine' : '');
  const sender = mine ? me : friendById(m.sender_id);
  row.appendChild(avatarEl(sender, 36));
  const col = document.createElement('div');
  col.style.maxWidth = 'calc(100% - 120px)';
  if (m.type === 'image') {
    const img = document.createElement('img');
    img.src = m.content;
    img.className = 'bubble';
    img.style.padding = '4px';
    img.onclick = () => showImage(m.content);
    col.appendChild(img);
  } else {
    const b = document.createElement('div');
    b.className = 'bubble';
    b.textContent = m.content;
    col.appendChild(b);
  }
  const meta = document.createElement('div');
  meta.className = 'msg-meta';
  meta.textContent = fmtFull(m.created_at) + (mine ? (msgCache.get(currentFriend)?.list.at(-1)?.id === m.id ? '' : '') : '');
  meta.textContent = fmtFull(m.created_at);
  col.appendChild(meta);
  row.appendChild(col);
  return row;
}
function bindChatEvents() {
  const input = document.getElementById('chatInput');
  const send = document.getElementById('sendBtn');
  const doSend = () => {
    const text = input.value.trim();
    if (!text) return;
    socket.emit('chat_msg', { to: currentFriend, content: text, type: 'text' }, (ack) => {
      if (ack.ok) { const c = msgCache.get(currentFriend); if (c) c.list.push(ack.msg); renderChatBody(); socket.emit('chat_read', { friendId: currentFriend }); loadConversations().then(renderBadges); }
      else toast('发送失败', true);
    });
    input.value = '';
  };
  send.onclick = doSend;
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); doSend(); }
  });
  let typingSent = 0;
  input.addEventListener('input', () => {
    if (Date.now() - typingSent > 1500) { typingSent = Date.now(); socket.emit('typing', { to: currentFriend }); }
  });
  // 表情
  const emojis = ['😀','😄','😂','😊','😍','🤔','😅','😭','😡','👍','🙏','🎉','❤️','🌹','🍺','☕','🌚','🐶','😴','🥳','😤','💪','👏','🫡'];
  document.getElementById('emojiBtn').onclick = () => {
    const old = document.getElementById('emojiPop');
    if (old) { old.remove(); return; }
    const pop = document.createElement('div');
    pop.className = 'emoji-pop';
    pop.id = 'emojiPop';
    emojis.forEach(e => {
      const b = document.createElement('button');
      b.textContent = e;
      b.onclick = () => { input.value += e; pop.remove(); input.focus(); };
      pop.appendChild(b);
    });
    document.querySelector('.chat-foot').style.position = 'relative';
    document.querySelector('.chat-foot').appendChild(pop);
  };
  // 图片
  document.getElementById('imgBtn').onclick = () => document.getElementById('imgInput').click();
  document.getElementById('imgInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) { toast('图片不能超过 8MB', true); return; }
    toast('图片发送中…');
    const dataUrl = await readAsDataURL(file);
    const up = await api('/api/upload', { method: 'POST', body: JSON.stringify({ dataUrl }) });
    if (!up.ok) { toast(up.msg || '上传失败', true); return; }
    socket.emit('chat_msg', { to: currentFriend, content: up.url, type: 'image' }, (ack) => {
      if (ack.ok) { const c = msgCache.get(currentFriend); if (c) c.list.push(ack.msg); renderChatBody(); loadConversations().then(renderBadges); }
    });
    e.target.value = '';
  });
  // 通话
  document.getElementById('voiceCallBtn').onclick = () => startCall(false);
  document.getElementById('videoCallBtn').onclick = () => startCall(true);
}
function readAsDataURL(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = reject;
    r.readAsDataURL(file);
  });
}
function showImage(src) {
  const v = document.createElement('div');
  v.className = 'img-viewer';
  v.innerHTML = `<img src="${esc(src)}">`;
  v.onclick = () => v.remove();
  $overlays.appendChild(v);
}

// ---------- 通讯录 ----------
function renderContactsMid() {
  $mid.innerHTML = `
    <div class="mid-head"><h2>通讯录</h2></div>
    <div class="mid-foot"><button class="btn-plain" id="addFriendBtn" style="width:100%">+ 添加好友</button></div>
    <div class="mid-scroll" id="contactList"></div>`;
  const list = document.getElementById('contactList');
  if (requests.length) {
    const label = document.createElement('div');
    label.className = 'section-label';
    label.textContent = `新朋友（${requests.length}）`;
    list.appendChild(label);
    requests.forEach(r => {
      const row = document.createElement('div');
      row.className = 'req-item';
      row.appendChild(avatarEl(r, 36));
      const name = document.createElement('div');
      name.innerHTML = `<div style="font-size:14px">${esc(r.nickname)}</div><div style="font-size:12px;color:var(--text-2)">${esc(r.username)}</div>`;
      row.appendChild(name);
      const actions = document.createElement('div');
      actions.className = 'req-actions';
      actions.innerHTML = `<button class="btn">同意</button><button class="btn-plain">拒绝</button>`;
      const [ok, no] = actions.querySelectorAll('button');
      ok.onclick = async (e) => { e.stopPropagation(); await api('/api/friends/respond', { method: 'POST', body: JSON.stringify({ requestId: r.id, accept: true }) }); await refreshFriends(); toast('已同意'); };
      no.onclick = async (e) => { e.stopPropagation(); await api('/api/friends/respond', { method: 'POST', body: JSON.stringify({ requestId: r.id, accept: false }) }); await loadRequests(); render(); };
      row.appendChild(actions);
      list.appendChild(row);
    });
  }
  const label = document.createElement('div');
  label.className = 'section-label';
  label.textContent = `好友（${friends.length}）`;
  list.appendChild(label);
  if (!friends.length) list.insertAdjacentHTML('beforeend', `<div class="empty-hint">还没有好友</div>`);
  friends.forEach(f => {
    const row = document.createElement('div');
    row.className = 'list-item';
    row.appendChild(avatarEl(f));
    const body = document.createElement('div');
    body.className = 'li-body';
    body.innerHTML = `
      <div class="li-title"><span class="li-name">${esc(f.nickname)}</span>
        <span class="dot ${onlineSet.has(f.id) ? 'on' : ''}"></span></div>
      <div class="li-sub">${esc(f.username)}</div>`;
    row.appendChild(body);
    row.onclick = () => { selectedContact = f.id; renderContactsMain(); };
    list.appendChild(row);
  });
  document.getElementById('addFriendBtn').onclick = openAddFriend;
}
let selectedContact = null;
function renderContactsMain() {
  const f = friendById(selectedContact);
  if (!f) return renderEmptyMain('选择一位好友查看资料');
  const online = onlineSet.has(f.id);
  $main.innerHTML = `<div class="contact-detail">
    <div class="cd-card">
      <div id="cdAvatar"></div>
      <h3>${esc(f.nickname)}</h3>
      <div class="cd-user">用户名：${esc(f.username)} · ${online ? '在线' : '离线'}</div>
      <div class="cd-bio">${esc(f.bio || '这个人很懒，什么都没写')}</div>
      <div class="cd-actions">
        <button class="btn" id="cdChat">发消息</button>
        <button class="btn-plain" id="cdVoice">语音通话</button>
        <button class="btn-plain" id="cdVideo">视频通话</button>
      </div>
      <div style="margin-top:18px"><button id="cdRemove" style="font-size:13px;color:var(--danger)">删除好友</button></div>
    </div>
  </div>`;
  document.getElementById('cdAvatar').appendChild(avatarEl(f, 72));
  document.getElementById('cdChat').onclick = () => {
    document.querySelector('.rail-item[data-view="chat"]').click();
    openChat(f.id);
  };
  document.getElementById('cdVoice').onclick = () => startCall(false, f.id);
  document.getElementById('cdVideo').onclick = () => startCall(true, f.id);
  document.getElementById('cdRemove').onclick = async () => {
    if (!confirm(`确定删除好友「${f.nickname}」吗？聊天记录将保留但无法再联系。`)) return;
    await api('/api/friends/remove', { method: 'POST', body: JSON.stringify({ userId: f.id }) });
    if (currentFriend === f.id) currentFriend = null;
    await refreshFriends();
    toast('已删除');
  };
}
async function openAddFriend() {
  const mask = document.createElement('div');
  mask.className = 'modal-mask';
  mask.innerHTML = `
    <div class="modal">
      <h3>添加好友</h3>
      <div class="search-row">
        <input id="searchInput" placeholder="输入用户名或昵称搜索">
        <button class="btn" id="searchGo">搜索</button>
      </div>
      <div class="search-result" id="searchResult" style="max-height:280px;overflow-y:auto"></div>
      <div class="modal-btns"><button class="btn-plain" id="searchClose">关闭</button></div>
    </div>`;
  $overlays.appendChild(mask);
  const input = mask.querySelector('#searchInput');
  const result = mask.querySelector('#searchResult');
  const doSearch = async () => {
    const kw = input.value.trim();
    if (!kw) return;
    const r = await api('/api/friends/search', { method: 'POST', body: JSON.stringify({ keyword: kw }) });
    result.innerHTML = '';
    if (!r.users.length) { result.innerHTML = '<div class="empty-hint">没有找到用户</div>'; return; }
    r.users.forEach(u => {
      const item = document.createElement('div');
      item.className = 'sr-item';
      item.appendChild(avatarEl(u, 36));
      const info = document.createElement('div');
      info.innerHTML = `<div style="font-size:14px">${esc(u.nickname)}</div><div style="font-size:12px;color:var(--text-2)">${esc(u.username)}</div>`;
      item.appendChild(info);
      if (!u.is_friend) {
        const b = document.createElement('button');
        b.className = 'btn';
        b.textContent = '加好友';
        b.onclick = async () => {
          const rr = await api('/api/friends/request', { method: 'POST', body: JSON.stringify({ userId: u.id }) });
          toast(rr.msg || '已发送');
          b.textContent = '已申请';
          b.disabled = true;
        };
        item.appendChild(b);
      } else {
        const s = document.createElement('span');
        s.style.cssText = 'font-size:13px;color:var(--accent);margin-left:auto';
        s.textContent = '已是好友';
        item.appendChild(s);
      }
      result.appendChild(item);
    });
  };
  mask.querySelector('#searchGo').onclick = doSearch;
  input.addEventListener('keydown', e => { if (e.key === 'Enter') doSearch(); });
  mask.querySelector('#searchClose').onclick = () => mask.remove();
  mask.addEventListener('click', e => { if (e.target === mask) mask.remove(); });
  setTimeout(() => input.focus(), 50);
}

// ---------- 朋友圈 ----------
let moments = [];
async function loadMoments() { const r = await api('/api/moments'); if (r.ok) moments = r.moments; }
function renderMomentsMid() {
  $mid.innerHTML = `
    <div class="mid-head"><h2>朋友圈</h2></div>
    <div style="padding:10px 16px;display:flex;align-items:center;gap:12px" id="momMe"></div>
    <div class="mid-scroll"><div class="empty-hint">这里展示你和好友的最新动态<br>发布入口在右侧</div></div>`;
  const box = document.getElementById('momMe');
  box.appendChild(avatarEl(me, 42));
  const info = document.createElement('div');
  info.innerHTML = `<div style="font-size:15px">${esc(me.nickname)}</div><div style="font-size:12px;color:var(--text-2)">我 · ${moments.filter(m => m.author.id === me.id).length} 条动态</div>`;
  box.appendChild(info);
}
function renderMomentsMain() {
  $main.innerHTML = `
    <div class="moments-wrap"><div class="moments-inner">
      <div class="composer">
        <textarea id="momText" placeholder="这一刻的想法…"></textarea>
        <div class="composer-imgs" id="momImgs"></div>
        <div class="composer-actions">
          <div style="display:flex;gap:6px;align-items:center">
            <button class="icon-btn" id="momImgBtn" title="添加图片">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><circle cx="9" cy="10" r="1.8"/><path d="M4.5 17.5 10 12.5l4 3.5 3-2.5 3 2.5"/></svg>
            </button>
            <input type="file" id="momImgInput" accept="image/*" multiple style="display:none">
            <span style="font-size:12px;color:var(--text-2)" id="momImgCount"></span>
          </div>
          <button class="btn" id="momPublish">发布</button>
        </div>
      </div>
      <div id="momList"></div>
    </div></div>`;
  const imgs = [];
  const renderImgs = () => {
    const box = document.getElementById('momImgs');
    box.innerHTML = '';
    imgs.forEach((src, i) => {
      const wrap = document.createElement('div');
      wrap.style.position = 'relative';
      const img = document.createElement('img');
      img.src = src; img.className = 'img-thumb';
      const rm = document.createElement('span');
      rm.className = 'img-remove'; rm.textContent = '×';
      rm.onclick = () => { imgs.splice(i, 1); renderImgs(); };
      wrap.appendChild(img); wrap.appendChild(rm);
      box.appendChild(wrap);
    });
    document.getElementById('momImgCount').textContent = imgs.length ? `${imgs.length}/9` : '';
  };
  document.getElementById('momImgBtn').onclick = () => document.getElementById('momImgInput').click();
  document.getElementById('momImgInput').addEventListener('change', async (e) => {
    for (const file of [...e.target.files]) {
      if (imgs.length >= 9) { toast('最多 9 张图', true); break; }
      if (file.size > 8 * 1024 * 1024) { toast('有图片超过 8MB，已跳过', true); continue; }
      const up = await api('/api/upload', { method: 'POST', body: JSON.stringify({ dataUrl: await readAsDataURL(file) }) });
      if (up.ok) { imgs.push(up.url); renderImgs(); }
    }
    e.target.value = '';
  });
  document.getElementById('momPublish').onclick = async () => {
    const text = document.getElementById('momText').value.trim();
    if (!text && !imgs.length) { toast('说点什么或发张图吧', true); return; }
    const r = await api('/api/moments', { method: 'POST', body: JSON.stringify({ text, images: imgs }) });
    if (!r.ok) { toast(r.msg || '发布失败', true); return; }
    await loadMoments();
    render();
    toast('已发布');
  };
  renderMomentList();
}
function renderMomentList() {
  const list = document.getElementById('momList');
  if (!list) return;
  list.innerHTML = '';
  if (!moments.length) { list.innerHTML = '<div class="empty-hint">还没有动态，发第一条朋友圈吧</div>'; return; }
  moments.forEach(m => list.appendChild(momentCard(m)));
}
function momentCard(m) {
  const card = document.createElement('div');
  card.className = 'moment-card';
  const head = document.createElement('div');
  head.className = 'm-head';
  head.appendChild(avatarEl(m.author, 40));
  const nameWrap = document.createElement('div');
  nameWrap.innerHTML = `<div class="m-name">${esc(m.author.nickname)}</div>`;
  head.appendChild(nameWrap);
  const time = document.createElement('span');
  time.className = 'm-time';
  time.textContent = fmtFull(m.created_at);
  head.appendChild(time);
  card.appendChild(head);
  if (m.text) {
    const t = document.createElement('div');
    t.className = 'm-text';
    t.textContent = m.text;
    card.appendChild(t);
  }
  if (m.images.length) {
    const imgs = document.createElement('div');
    imgs.className = 'm-imgs';
    m.images.forEach(src => {
      const img = document.createElement('img');
      img.src = src;
      img.onclick = () => showImage(src);
      imgs.appendChild(img);
    });
    card.appendChild(imgs);
  }
  // 操作行
  const actions = document.createElement('div');
  actions.className = 'm-actions';
  const likeBtn = document.createElement('button');
  likeBtn.className = m.liked ? 'liked' : '';
  likeBtn.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="${m.liked ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.8"><path d="M12 20.5C7 16.5 3.5 13.3 3.5 9.6 3.5 7 5.5 5 8 5c1.6 0 3.1.8 4 2.1C12.9 5.8 14.4 5 16 5c2.5 0 4.5 2 4.5 4.6 0 3.7-3.5 6.9-8.5 10.9z"/></svg> ${m.likes.length || '赞'}`;
  likeBtn.onclick = async () => {
    const r = await api(`/api/moments/${m.id}/like`, { method: 'POST' });
    if (r.ok) { m.liked = r.liked; m.likes = r.liked ? [...m.likes, { id: me.id, nickname: me.nickname }] : m.likes.filter(l => l.id !== me.id); renderMomentList(); }
  };
  actions.appendChild(likeBtn);
  const cBtn = document.createElement('button');
  cBtn.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.5 11.5a7.7 7.7 0 0 1-7.8 7.6 8.4 8.4 0 0 1-3.3-.6L4.5 19.6l1-3.4a7.4 7.4 0 0 1-1.5-4.7A7.7 7.7 0 0 1 11.8 4a7.7 7.7 0 0 1 8.7 7.5z"/></svg> ${m.comments.length || '评论'}`;
  cBtn.onclick = () => {
    const existing = card.querySelector('.comment-row');
    if (existing) { existing.remove(); return; }
    const row = document.createElement('div');
    row.className = 'comment-row';
    row.innerHTML = `<input placeholder="友善评论…"><button class="btn" style="font-size:13px;padding:7px 14px">发送</button>`;
    const inp = row.querySelector('input');
    const send = async () => {
      const text = inp.value.trim();
      if (!text) return;
      const r = await api(`/api/moments/${m.id}/comment`, { method: 'POST', body: JSON.stringify({ text }) });
      if (r.ok) { m.comments.push({ id: Date.now(), user_id: me.id, text, nickname: me.nickname }); renderMomentList(); }
    };
    row.querySelector('button').onclick = send;
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') send(); });
    card.appendChild(row);
    setTimeout(() => inp.focus(), 30);
  };
  actions.appendChild(cBtn);
  if (m.author.id === me.id) {
    const del = document.createElement('button');
    del.textContent = '删除';
    del.style.color = 'var(--danger)';
    del.onclick = async () => {
      if (!confirm('确定删除这条动态吗？')) return;
      await api(`/api/moments/${m.id}/delete`, { method: 'POST' });
      moments = moments.filter(x => x.id !== m.id);
      renderMomentList();
      toast('已删除');
    };
    actions.appendChild(del);
  }
  card.appendChild(actions);
  if (m.likes.length) {
    const lk = document.createElement('div');
    lk.className = 'm-likes';
    lk.textContent = '❤ ' + m.likes.map(l => l.nickname).join('、');
    card.appendChild(lk);
  }
  if (m.comments.length) {
    const cs = document.createElement('div');
    cs.className = 'm-comments';
    m.comments.forEach(c => {
      const line = document.createElement('div');
      line.className = 'm-comment';
      line.innerHTML = `<b>${esc(c.nickname)}</b>：${esc(c.text)}`;
      cs.appendChild(line);
    });
    card.appendChild(cs);
  }
  return card;
}

// ---------- 个人页 ----------
let myMomentCount = 0;
async function loadMineMomentsCount() { const r = await api('/api/moments/mine'); if (r.ok) myMomentCount = r.moments.length; }
const colorOptions = ['#07C160', '#10AEFF', '#FA9D3B', '#F76355', '#9F7BE1', '#48A5C3', '#5F5E5A'];
function renderProfileMid() {
  $mid.innerHTML = `
    <div class="mid-head"><h2>我</h2></div>
    <div style="padding:10px 16px;display:flex;align-items:center;gap:12px" id="pfMe"></div>
    <div class="mid-scroll"><div class="empty-hint">头像颜色、昵称、签名<br>都可以在右侧修改</div></div>`;
  const box = document.getElementById('pfMe');
  box.appendChild(avatarEl(me, 46));
  const info = document.createElement('div');
  info.innerHTML = `<div style="font-size:15px">${esc(me.nickname)}</div><div style="font-size:12px;color:var(--text-2)">${esc(me.username)}</div>`;
  box.appendChild(info);
}
function renderProfileMain() {
  $main.innerHTML = `
    <div class="profile-wrap"><div class="profile-card">
      <h3>个人资料</h3>
      <div style="display:flex;justify-content:center;margin-bottom:22px" id="pfAvatar"></div>
      <div class="pf-row"><label>头像颜色</label><div class="color-row" id="colorRow"></div></div>
      <div class="pf-row"><label>昵称</label><input id="pfNick" maxlength="20" value="${esc(me.nickname)}"></div>
      <div class="pf-row"><label>个性签名</label><input id="pfBio" maxlength="100" value="${esc(me.bio || '')}" placeholder="一句话介绍自己"></div>
      <div class="pf-row"><label>用户名（不可修改）</label><input value="${esc(me.username)}" disabled style="color:var(--text-2)"></div>
      <div class="pf-actions">
        <button class="btn" id="pfSave">保存</button>
        <button class="btn-plain" id="pfLogout">退出登录</button>
      </div>
    </div></div>`;
  let selColor = me.avatar_color;
  const renderAvatar = () => {
    const box = document.getElementById('pfAvatar');
    box.innerHTML = '';
    box.appendChild(avatarEl({ ...me, avatar_color: selColor }, 84));
  };
  renderAvatar();
  const row = document.getElementById('colorRow');
  colorOptions.forEach(c => {
    const s = document.createElement('div');
    s.className = 'color-swatch' + (c === selColor ? ' sel' : '');
    s.style.background = c;
    s.onclick = () => { selColor = c; row.querySelectorAll('.color-swatch').forEach(x => x.classList.remove('sel')); s.classList.add('sel'); renderAvatar(); };
    row.appendChild(s);
  });
  document.getElementById('pfSave').onclick = async () => {
    const r = await api('/api/profile', {
      method: 'POST',
      body: JSON.stringify({ nickname: document.getElementById('pfNick').value.trim(), bio: document.getElementById('pfBio').value.trim(), avatar_color: selColor })
    });
    if (r.ok) { me = r.user; render(); toast('已保存'); }
  };
  document.getElementById('pfLogout').onclick = () => {
    localStorage.removeItem('weiliao_token');
    location.href = '/index.html';
  };
}

// ---------- 通话（WebRTC）----------
const rtcConfig = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:stun.qq.com:3478' }
  ]
};
function startCall(video, peerId) {
  if (callState) { toast('正在通话中', true); return; }
  const fid = peerId || currentFriend;
  const f = friendById(fid);
  if (!f) { toast('请先选择好友', true); return; }
  callState = { role: 'caller', peerId: fid, video, pc: null, localStream: null, status: 'inviting' };
  renderCallOverlay();
  socket.emit('call_invite', { to: fid, video });
  setCallStatus('等待对方接听…');
  callState.timeout = setTimeout(() => { if (callState && callState.status === 'inviting') { socket.emit('call_end', { to: fid }); cleanupCall(); toast('对方无响应'); } }, 30000);
}
function renderCallOverlay() {
  if (!callState) return;
  const f = friendById(callState.peerId) || {};
  $overlays.innerHTML = `
    <div class="call-overlay">
      ${callState.video ? `<div class="call-videos"><video class="remote" id="remoteVideo" autoplay playsinline></video><video class="local" id="localVideo" autoplay playsinline muted></video></div>` : ''}
      <div class="call-avatar" id="callAvatar" style="background:${f.avatar_color || '#07C160'}">${esc((f.nickname || '?').slice(0, 1))}</div>
      <div class="call-name">${esc(f.nickname || '')}</div>
      <div class="call-status" id="callStatus">${callState.status === 'incoming' ? (callState.video ? '邀请你视频通话' : '邀请你语音通话') : '连接中…'}</div>
      <div class="call-btns" id="callBtns"></div>
    </div>`;
  const btns = document.getElementById('callBtns');
  if (callState.status === 'incoming') {
    btns.innerHTML = `
      <div class="incoming-actions">
        <button id="rejectBtn"><span class="call-btn hangup" style="display:flex">
          <svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round"><path d="M4 12c4.5-4.5 11.5-4.5 16 0M6.5 14.5 5 17m13-2.5 1.5 2.5" opacity="0"/><path d="M2.5 10.5C7.5 5.5 16.5 5.5 21.5 10.5l-3 3c-1.5-1.5-3.4-2.3-6.5-2.3s-5 .8-6.5 2.3z" fill="#fff" stroke="none"/></svg>
        </span>拒绝</button>
        <button id="acceptBtn"><span class="call-btn" style="background:var(--accent);display:flex">
          <svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round"><path d="M2.5 13.5C7.5 8.5 16.5 8.5 21.5 13.5l-3 3c-1.5-1.5-3.4-2.3-6.5-2.3s-5 .8-6.5 2.3z" fill="#fff" stroke="none"/></svg>
        </span>接听</button>
      </div>`;
    document.getElementById('rejectBtn').onclick = () => { socket.emit('call_reject', { to: callState.peerId }); cleanupCall(); };
    document.getElementById('acceptBtn').onclick = acceptIncoming;
  } else {
    const hangup = document.createElement('button');
    hangup.className = 'call-btn hangup';
    hangup.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round"><path d="M2.5 13.5C7.5 8.5 16.5 8.5 21.5 13.5l-3 3c-1.5-1.5-3.4-2.3-6.5-2.3s-5 .8-6.5 2.3z" fill="#fff" stroke="none"/><path d="M4 4 20 20" stroke="#fff"/></svg>`;
    hangup.onclick = () => { socket.emit('call_end', { to: callState.peerId }); cleanupCall(); };
    btns.appendChild(hangup);
    if (callState.status === 'active') {
      const mute = document.createElement('button');
      mute.className = 'call-btn mute-off';
      mute.id = 'muteBtn';
      mute.textContent = '静音';
      mute.style.fontSize = '14px';
      mute.onclick = () => {
        const track = callState.localStream?.getAudioTracks()[0];
        if (track) { track.enabled = !track.enabled; mute.textContent = track.enabled ? '静音' : '取消静音'; }
      };
      btns.appendChild(mute);
    }
  }
  if (callState.video && callState.localStream) {
    const lv = document.getElementById('localVideo');
    if (lv) lv.srcObject = callState.localStream;
  }
  if (callState.remoteStream) {
    const rv = document.getElementById('remoteVideo');
    if (rv) rv.srcObject = callState.remoteStream;
    if (callState.status === 'active') setCallStatus('通话中');
  }
}
function setCallStatus(t) { const el = document.getElementById('callStatus'); if (el) el.textContent = t; }
async function acceptIncoming() {
  try {
    callState.status = 'connecting';
    setCallStatus('连接中…');
    callState.localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: callState.video });
    socket.emit('call_accept', { to: callState.peerId });
    renderCallOverlay();
  } catch (e) {
    toast('无法访问麦克风/摄像头：' + e.message, true);
    socket.emit('call_reject', { to: callState.peerId });
    cleanupCall();
  }
}
function createPeer() {
  const pc = new RTCPeerConnection(rtcConfig);
  callState.localStream.getTracks().forEach(t => pc.addTrack(t, callState.localStream));
  pc.onicecandidate = (e) => { if (e.candidate) socket.emit('call_candidate', { to: callState.peerId, candidate: e.candidate }); };
  pc.ontrack = (e) => {
    callState.remoteStream = e.streams[0];
    const rv = document.getElementById('remoteVideo');
    if (rv) rv.srcObject = e.streams[0];
    if (callState.video) document.getElementById('callAvatar').style.display = 'none';
    setCallStatus('通话中');
  };
  pc.onconnectionstatechange = () => {
    if (['failed', 'disconnected', 'closed'].includes(pc.connectionState) && callState) {
      socket.emit('call_end', { to: callState.peerId });
      cleanupCall();
    }
  };
  return pc;
}
async function onCallAccept({ from }) {
  if (!callState || callState.role !== 'caller' || from !== callState.peerId) return;
  clearTimeout(callState.timeout);
  try {
    callState.status = 'connecting';
    setCallStatus('连接中…');
    callState.localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: callState.video });
    renderCallOverlay();
    callState.pc = createPeer();
    const offer = await callState.pc.createOffer();
    await callState.pc.setLocalDescription(offer);
    socket.emit('call_offer', { to: from, sdp: offer });
  } catch (e) {
    toast('无法访问麦克风/摄像头：' + e.message, true);
    socket.emit('call_end', { to: from });
    cleanupCall();
  }
}
async function onCallOffer({ from, sdp }) {
  if (!callState || from !== callState.peerId) return;
  callState.pc = createPeer();
  await callState.pc.setRemoteDescription(new RTCSessionDescription(sdp));
  const answer = await callState.pc.createAnswer();
  await callState.pc.setLocalDescription(answer);
  socket.emit('call_answer', { to: from, sdp: answer });
}
async function onCallAnswer({ from, sdp }) {
  if (!callState || from !== callState.peerId) return;
  await callState.pc.setRemoteDescription(new RTCSessionDescription(sdp));
  callState.status = 'active';
}
async function onCallCandidate({ from, candidate }) {
  if (!callState || from !== callState.peerId) return;
  try { await callState.pc.addIceCandidate(new RTCIceCandidate(candidate)); } catch (e) { /* ignore */ }
}
function cleanupCall() {
  if (!callState) { $overlays.innerHTML = ''; return; }
  clearTimeout(callState.timeout);
  callState.pc?.close();
  callState.localStream?.getTracks().forEach(t => t.stop());
  callState = null;
  $overlays.innerHTML = '';
}
function onCallIncoming({ from, video }) {
  if (callState) { socket.emit('call_reject', { to: from }); return; }
  const f = friendById(from);
  if (!f) { socket.emit('call_reject', { to: from }); return; }
  callState = { role: 'callee', peerId: from, video, status: 'incoming', pc: null, localStream: null };
  renderCallOverlay();
}

// ---------- 启动 ----------
init();
