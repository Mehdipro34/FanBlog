/* FanBlog — browser-first social feed using Gun + SEA.
 * A prototype: client quotas and TTL are best-effort, not a global consensus.
 */
(() => {
  'use strict';

  // CONFIG: keep your relay list here. Public peers can disappear or rate-limit.
  const CONFIG = {
    RELAYS: [
      'https://try.axe.eco/gun',
      'https://gun.ankush.one/gun',
      'https://peer.wallie.io/gun',
      'https://gun-manhattan.herokuapp.com/gun'
    ],
    TENOR_API_KEY: '', // Optional: insert your own Tenor API key.
    TENOR_CLIENT_KEY: 'fanblog-web',
    ROOT: 'fanblog-v1',
    DB_NAME: 'fanblog-indexeddb-v1',
    TTL: 86400000,
    TREND_WINDOW: 7200000,
    BUCKET: 600000,
    MAX_POSTS: 3,
    MAX_TRENDS: 50,
    MAX_FOLLOW: 100,
    MAX_DOM: 50,
    PAGE: 20,
    MAX_FOLLOWS: 100,
    MAX_COMMENT: 240
  };
  const TOPICS = ['general', 'gaming', 'music', 'movies', 'anime', 'sports', 'creators'];
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
  const safeUrl = value => { try { const u = new URL(value); return u.protocol === 'https:' ? u.href : ''; } catch { return ''; } };
  const dayKey = time => new Date(time).toISOString().slice(0, 10);
  const bucketKey = time => String(Math.floor(time / CONFIG.BUCKET));
  const initials = value => String(value || 'F').trim().split(/[\s._-]+/).filter(Boolean).slice(0, 2).map(x => x[0]).join('').toUpperCase() || 'F';
  const topicSafe = value => TOPICS.includes(value) ? value : 'general';
  const state = {
    gun: null, user: null, identity: null, profile: null, feed: 'following', topic: 'general',
    followed: new Set(), blocked: new Set(JSON.parse(localStorage.getItem('fanblog-blocked') || '[]')),
    posts: new Map(), seen: new Set(), pending: new Set(), listeners: [], visible: CONFIG.PAGE,
    peers: new Set(), commentsOpen: new Set(), theme: localStorage.getItem('fanblog-theme') || 'dark',
    mediaUrl: '', authMode: 'login', authorCache: new Map(), statusTimer: null, ttlTimer: null
  };

  function toast(message, kind = '') {
    const el = document.createElement('div'); el.className = `toast ${kind}`; el.textContent = message;
    $('#toastArea').append(el); setTimeout(() => el.remove(), 4200);
  }
  function setStatus(text, mode = 'searching') {
    $('#networkText').textContent = text;
    const dot = $('.network-dot'); dot.className = `network-dot ${mode}`;
  }
  function setTheme(theme) {
    state.theme = theme === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = state.theme;
    localStorage.setItem('fanblog-theme', state.theme);
  }
  function toggleTheme() { setTheme(state.theme === 'dark' ? 'light' : 'dark'); }
  function openModal(id) { const node = document.getElementById(id); if (node) node.hidden = false; }
  function closeModal(id) { const node = document.getElementById(id); if (node) node.hidden = true; }

  function startGun() {
    if (!window.Gun || !window.Gun.SEA) { setStatus('Gun не загрузился', 'offline'); toast('Не загрузилась библиотека Gun.js. Проверь подключение к интернету.', 'error'); return; }
    // gun/lib/rindexed.js uses IndexedDB when the file option is set.
    state.gun = Gun({ peers: CONFIG.RELAYS, localStorage: false, file: CONFIG.DB_NAME, retry: 2500 });
    state.user = state.gun.user();
    state.gun.on('hi', peer => { const id = peer && (peer.url || peer.id); if (id) state.peers.add(String(id)); updateNetwork(); });
    state.gun.on('bye', peer => { const id = peer && (peer.url || peer.id); if (id) state.peers.delete(String(id)); updateNetwork(); });
    window.addEventListener('online', updateNetwork);
    window.addEventListener('offline', updateNetwork);
    state.statusTimer = setInterval(updateNetwork, 3500);
    state.ttlTimer = setInterval(expireOld, 30000);
    updateNetwork();
    // Do not automatically authenticate. The private key remains in the user's session.
  }
  function updateNetwork() {
    if (!navigator.onLine) return setStatus('Офлайн · локальная копия', 'offline');
    if (state.peers.size) setStatus(`Сеть подключена · ${state.peers.size} relay`, 'online');
    else setStatus('Поиск relay-узлов…', 'searching');
  }
  function put(chain, value, timeout = 6500) {
    return new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => { if (!done) { done = true; resolve({ ok: 1, local: true, timeout: true }); } }, timeout);
      chain.put(value, ack => {
        if (done) return; done = true; clearTimeout(timer);
        if (ack && ack.err) reject(new Error(String(ack.err))); else resolve(ack || { ok: 1 });
      });
    });
  }
  function once(chain, timeout = 1800) {
    return new Promise(resolve => {
      let done = false;
      const timer = setTimeout(() => finish(null), timeout);
      function finish(value) { if (done) return; done = true; clearTimeout(timer); resolve(value && typeof value === 'object' ? value : null); }
      try { chain.once(value => finish(value)); } catch { finish(null); }
    });
  }
  async function verifyRecord(record) {
    if (!record || typeof record.signed !== 'string' || typeof record.pub !== 'string') return null;
    try {
      const payload = await Gun.SEA.verify(record.signed, record.pub);
      if (!payload || payload.id !== record.id || payload.pub !== record.pub || payload.createdAt !== record.createdAt || payload.topic !== record.topic) return null;
      return payload;
    } catch { return null; }
  }
  const isFresh = time => Number.isFinite(time) && time <= Date.now() && Date.now() - time <= CONFIG.TTL;
  function remaining(time) {
    const ms = CONFIG.TTL - (Date.now() - time);
    if (ms <= 0) return 'Истёк';
    const mins = Math.ceil(ms / 60000), hours = Math.floor(mins / 60), rem = mins % 60;
    return hours ? `${hours}ч ${String(rem).padStart(2, '0')}м` : `${rem}м`;
  }
  const postPath = (topic, bucket, id) => state.gun.get(CONFIG.ROOT).get('topics').get(topic).get(bucket).get(id);
  const interactionPath = id => state.gun.get(CONFIG.ROOT).get('interactions').get(id);

  function setAuthMode(mode) {
    state.authMode = mode;
    $$('.auth-tab').forEach(btn => btn.classList.toggle('active', btn.dataset.authMode === mode));
    $('#authTitle').textContent = mode === 'register' ? 'Создай аккаунт' : 'С возвращением';
    $('#authSubmit').textContent = mode === 'register' ? 'Создать аккаунт' : 'Войти';
    $('#authHint').textContent = mode === 'register' ? 'Никнейм: латиница, цифры, точка, дефис или подчёркивание. Пароль — от 8 символов.' : 'Используй никнейм и пароль, с которыми регистрировался.';
  }
  function validAlias(alias) { return /^[a-zA-Z0-9_.-]{3,24}$/.test(alias); }
  async function authSubmit(event) {
    event.preventDefault();
    if (!state.user) return toast('Gun ещё загружается. Попробуй через несколько секунд.', 'error');
    const alias = $('#authAlias').value.trim(), password = $('#authPassword').value;
    if (!validAlias(alias)) return toast('Никнейм должен содержать 3–24 допустимых символа.', 'error');
    if (password.length < 8) return toast('Пароль должен содержать минимум 8 символов.', 'error');
    const button = $('#authSubmit'); button.disabled = true; button.textContent = 'Подключение…';
    try {
      if (state.authMode === 'register') {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Регистрация не получила ответ. Проверь доступность relay.')), 15000);
          state.user.create(alias, password, ack => { clearTimeout(timer); if (ack && ack.err) reject(new Error(ack.err)); else resolve(ack || {}); });
        });
      }
      await new Promise((resolve, reject) => {
        let settled = false; const timer = setTimeout(() => finish(new Error('Вход не удался. Проверь сеть и пароль.')), 15000);
        function finish(error, value) { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve(value); }
        state.user.auth(alias, password, ack => { if (ack && ack.err) finish(new Error(ack.err)); else if (ack && ack.pub) finish(null, ack); else if (state.user.is && state.user.is.pub) finish(null, state.user.is); });
      });
      await afterAuth(); closeModal('authModal'); $('#authPassword').value = ''; toast(state.authMode === 'register' ? 'Аккаунт создан!' : 'Ты вошёл в FanBlog.', 'success');
    } catch (error) { toast(error.message || 'Не удалось войти.', 'error'); }
    finally { button.disabled = false; button.textContent = state.authMode === 'register' ? 'Создать аккаунт' : 'Войти'; }
  }
  async function afterAuth() {
    const identity = state.user.is; if (!identity || !identity.pub) throw new Error('Gun не вернул публичный ключ.');
    state.identity = identity;
    const profile = await once(state.user.get('fanblogProfile'), 1500);
    state.profile = { name: (profile && profile.name) || identity.alias || 'Участник', bio: (profile && profile.bio) || 'Делюсь тем, что люблю.', pub: identity.pub };
    const following = await once(state.user.get('fanblogFollowing'), 1400);
    state.followed = new Set();
    if (following) Object.entries(following).forEach(([key, value]) => { if (key !== '_' && value && key !== 'undefined') state.followed.add(key); });
    updateProfile(); $('#welcomeCard').hidden = true; $('#composer').hidden = false; $('#accountBtn').textContent = 'Профиль'; await refreshFeed();
  }
  function updateProfile() {
    if (!state.profile) return;
    $('#profileName').textContent = state.profile.name; $('#profileHandle').textContent = `@${state.identity.alias || 'fan'}`; $('#profileBio').textContent = state.profile.bio;
    $('#profileAvatar').textContent = initials(state.profile.name); $('#composerAvatar').textContent = initials(state.profile.name);
    $('#followingCount').textContent = String(state.followed.size); $('#publicKey').textContent = state.identity.pub;
    $('#displayName').value = state.profile.name; $('#bio').value = state.profile.bio;
  }
  async function saveProfile(event) {
    event.preventDefault(); if (!state.identity) return;
    const profile = { name: $('#displayName').value.trim().slice(0, 32) || state.identity.alias, bio: $('#bio').value.trim().slice(0, 120), updatedAt: Date.now() };
    try { await put(state.user.get('fanblogProfile'), profile); state.profile = { ...state.profile, ...profile }; updateProfile(); closeModal('profileModal'); toast('Профиль сохранён.', 'success'); }
    catch (error) { toast(error.message, 'error'); }
  }
  function logout() {
    try { state.user.leave(); } catch {}
    stopListeners(); state.identity = null; state.profile = null; state.followed.clear(); state.posts.clear(); state.seen.clear();
    $('#composer').hidden = true; $('#welcomeCard').hidden = false; $('#accountBtn').textContent = 'Войти';
    $('#profileName').textContent = 'Гость'; $('#profileHandle').textContent = 'Твоё сообщество начинается здесь'; $('#profileBio').textContent = 'Подпишись на интересных авторов и собирай свою ленту.';
    $('#profileAvatar').textContent = 'F'; $('#composerAvatar').textContent = 'F'; $('#followingCount').textContent = '0'; closeModal('profileModal'); refreshFeed(); toast('Ты вышел из аккаунта.');
  }

  function stopListeners() { state.listeners.forEach(chain => { try { chain.off(); } catch {} }); state.listeners = []; state.pending.clear(); state.authorCache.clear(); }
  function subscribe(chain) {
    try { const mapped = chain.map(); mapped.on((record, key) => { if (key !== '_' && record && typeof record === 'object') void receive(record); }); state.listeners.push(mapped); }
    catch (error) { console.warn('Gun subscription error', error); }
  }
  function setFeed(feed) {
    state.feed = feed === 'explore' ? 'explore' : 'following'; state.visible = CONFIG.PAGE;
    $$('.feed-switch-btn,.nav-link[data-feed],.mobile-nav-btn[data-feed]').forEach(btn => { const active = btn.dataset.feed === state.feed; btn.classList.toggle('active', active); if (btn.hasAttribute('aria-selected')) btn.setAttribute('aria-selected', String(active)); });
    $('#feedTitle').textContent = state.feed === 'explore' ? 'Свежие публикации' : 'Моя лента';
    $('#feedKicker').textContent = state.feed === 'explore' ? 'СЕЙЧАС В СООБЩЕСТВАХ' : 'ТВОЙ МИР ИНТЕРЕСОВ';
    $('#feedSubtitle').textContent = state.feed === 'explore' ? 'До 50 постов выбранной темы за последние два часа.' : 'Публикации авторов, на которых ты подписан.';
    refreshFeed();
  }
  function setTopic(topic) {
    state.topic = topicSafe(topic); $('#topicSelect').value = state.topic; $('#composerTopic').textContent = state.topic;
    $$('.topic-chip').forEach(button => button.classList.toggle('active', button.dataset.topic === state.topic)); state.visible = CONFIG.PAGE; refreshFeed();
  }
  async function refreshFeed() {
    stopListeners(); state.posts.clear(); state.seen.clear(); renderFeed(); if (!state.gun) return;
    if (state.feed === 'explore') {
      const now = Date.now(), first = Math.floor((now - CONFIG.TREND_WINDOW) / CONFIG.BUCKET), last = Math.floor(now / CONFIG.BUCKET);
      for (let bucket = first; bucket <= last; bucket++) subscribe(state.gun.get(CONFIG.ROOT).get('topics').get(state.topic).get(String(bucket)));
    } else {
      if (!state.identity) { renderFeed(); return; }
      const authors = [...state.followed].slice(0, CONFIG.MAX_FOLLOWS);
      if (!authors.includes(state.identity.pub)) authors.push(state.identity.pub);
      const days = [dayKey(Date.now()), dayKey(Date.now() - CONFIG.TTL)];
      authors.forEach(pub => days.forEach(day => subscribe(state.gun.user(pub).get('fanblogPosts').get(day))));
    }
    setTimeout(renderFeed, 900);
  }
  async function receive(record) {
    const id = typeof record.id === 'string' ? record.id : '', pub = typeof record.pub === 'string' ? record.pub : '';
    if (!id || !pub || state.blocked.has(pub)) return;
    const key = `${pub}:${id}`; if (state.seen.has(key) || state.pending.has(key)) return; state.pending.add(key);
    try {
      const payload = await verifyRecord(record);
      if (!payload || !Number.isFinite(payload.createdAt) || typeof payload.text !== 'string') return;
      if (!isFresh(payload.createdAt)) { void expireRecord(record); return; }
      if (!TOPICS.includes(payload.topic) || payload.text.length > 500 || (!payload.text.trim() && !payload.mediaUrl)) return;
      if (payload.topic !== state.topic) return;
      if (state.feed === 'following') {
        if (!state.identity) return;
        if (pub !== state.identity.pub && !state.followed.has(pub)) return;
      } else if (Date.now() - payload.createdAt > CONFIG.TREND_WINDOW) return;
      if (!await checkAuthorLimit(payload)) return;
      state.seen.add(key); state.posts.set(key, { key, id, pub, record, payload }); trimPosts(); renderFeed();
    } finally { state.pending.delete(key); }
  }
  async function getAuthorPosts(pub) {
    const now = Date.now(), days = [dayKey(now), dayKey(now - CONFIG.TTL)], found = [];
    for (const day of days) {
      const node = await once(state.gun.user(pub).get('fanblogPosts').get(day), 1700);
      if (!node) continue;
      for (const [id, record] of Object.entries(node)) {
        if (id === '_' || !record) continue;
        const payload = await verifyRecord(record);
        if (payload && payload.pub === pub && isFresh(payload.createdAt)) found.push(payload);
      }
    }
    return found;
  }
  async function checkAuthorLimit(payload) {
    const pub = payload.pub, now = Date.now(), cacheKey = `${pub}:${dayKey(now)}`;
    let promise = state.authorCache.get(cacheKey);
    if (!promise) { promise = getAuthorPosts(pub); state.authorCache.set(cacheKey, promise); setTimeout(() => state.authorCache.delete(cacheKey), 5000); }
    let items = await promise;
    // The topic index can replicate before the author's public index. Retry briefly.
    for (let attempt = 0; !items.some(item => item.id === payload.id) && attempt < 3; attempt++) {
      state.authorCache.delete(cacheKey);
      await new Promise(r => setTimeout(r, 350 * (attempt + 1)));
      items = await getAuthorPosts(pub);
    }
    if (!items.some(item => item.id === payload.id)) return false;
    const ordered = items.filter(item => item.createdAt > now - CONFIG.TTL && item.createdAt <= now).sort((a,b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    return ordered.slice(0, CONFIG.MAX_POSTS).some(item => item.id === payload.id);
  }
  function trimPosts() {
    const limit = state.feed === 'explore' ? CONFIG.MAX_TRENDS : CONFIG.MAX_FOLLOW;
    if (state.posts.size <= limit) return;
    const ordered = [...state.posts.entries()].sort((a,b) => b[1].payload.createdAt - a[1].payload.createdAt);
    const keep = new Set(ordered.slice(0, limit).map(([key]) => key));
    for (const key of state.posts.keys()) if (!keep.has(key)) state.posts.delete(key);
  }
  function sortPosts() { return [...state.posts.values()].filter(item => isFresh(item.payload.createdAt) && !state.blocked.has(item.pub)).sort((a,b) => b.payload.createdAt - a.payload.createdAt); }
  function renderFeed() {
    const all = sortPosts().slice(0, state.feed === 'explore' ? CONFIG.MAX_TRENDS : CONFIG.MAX_FOLLOW);
    const visible = all.slice(0, Math.min(state.visible, CONFIG.MAX_DOM)); const root = $('#feedList');
    if (!visible.length) {
      const guest = state.feed === 'following' && !state.identity;
      root.innerHTML = `<div class="empty-card"><b>${guest ? 'Войди, чтобы открыть свою ленту' : 'Пока здесь тихо'}</b><span>${guest ? 'Открой обзор или создай аккаунт, чтобы подписываться.' : state.feed === 'explore' ? 'В этой теме пока нет свежих публикаций. Попробуй другую категорию.' : 'Подпишись на автора или опубликуй первый пост.'}</span></div>`;
      $('#moreRow').hidden = true; return;
    }
    root.innerHTML = visible.map(renderPost).join('');
    visible.forEach(item => hydrateInteractions(item));
    const more = all.length > visible.length && visible.length < CONFIG.MAX_DOM; $('#moreRow').hidden = !more;
    $('#feedCount').textContent = `${visible.length} из ${all.length}`; $('#moreBtn').disabled = !more;
  }
  function safeLinks(text) {
    return esc(text).replace(/https:\/\/[^\s<]+/g, raw => {
      const clean = raw.replace(/[),.!?]+$/, '');
      try { const u = new URL(clean); if (u.protocol !== 'https:') return raw; return `<a href="${esc(u.href)}" target="_blank" rel="noopener noreferrer">${clean}</a>${raw.slice(clean.length)}`; }
      catch { return raw; }
    });
  }
  function youtubeId(text) { const m = String(text || '').match(/(?:youtu\.be\/|youtube(?:-nocookie)?\.com\/(?:watch\?v=|embed\/|shorts\/))([\w-]{11})/i); return m ? m[1] : ''; }
  function renderPost(item) {
    const p = item.payload, yt = youtubeId(p.text), media = safeUrl(p.mediaUrl || '');
    const date = new Date(p.createdAt).toISOString();
    return `<article class="post-card" data-id="${esc(item.id)}" data-pub="${esc(item.pub)}"><div class="post-avatar">${esc(initials(p.displayName || p.alias))}</div><div class="post-content"><div class="post-header"><b class="post-name">${esc(p.displayName || 'Участник')}</b><span class="post-handle">@${esc(p.alias || item.pub.slice(0,8))}</span><time class="post-date" datetime="${date}">· ${esc(new Date(p.createdAt).toLocaleString())}</time><span class="post-ttl" data-ttl="${p.createdAt}">◷ ${remaining(p.createdAt)}</span></div><div class="post-text">${safeLinks(p.text)}</div><span class="post-topic">#${esc(p.topic)}</span>${media ? `<img class="post-media" src="${esc(media)}" alt="GIF" loading="lazy" referrerpolicy="no-referrer">` : ''}${yt ? `<div class="youtube-preview" role="button" tabindex="0" data-youtube="${esc(yt)}" aria-label="Загрузить видео"><img src="https://i.ytimg.com/vi/${esc(yt)}/hqdefault.jpg" loading="lazy" alt="Видео YouTube"><span class="youtube-play">▶</span></div>` : ''}<div class="post-actions"><button class="post-action" data-action="like">♡ <span class="likes-count">0</span></button><button class="post-action" data-action="comments">Комментарии</button>${state.identity && item.pub !== state.identity.pub ? `<button class="post-action ${state.followed.has(item.pub) ? 'following' : ''}" data-action="follow">${state.followed.has(item.pub) ? '✓ Подписан' : '+ Подписаться'}</button>` : ''}<button class="post-action post-more" data-action="block">•••</button></div><div class="comment-panel" hidden><div class="comment-list"></div><form class="comment-form"><input maxlength="${CONFIG.MAX_COMMENT}" placeholder="Написать комментарий…" aria-label="Комментарий"><button type="submit">Отправить</button></form></div></div></article>`;
  }

  async function publish() {
    if (!state.identity) return openModal('authModal');
    const text = $('#postText').value.trim();
    if (!text && !state.mediaUrl) return toast('Добавь текст или GIF.', 'error');
    if (text.length > 500) return toast('Максимум 500 символов.', 'error');
    if (!state.user._ || !state.user._.sea) return toast('Секретный SEA-ключ не найден. Перезайди в аккаунт.', 'error');
    const button = $('#publishBtn'); button.disabled = true; button.textContent = 'Публикация…';
    try {
      const recent = await getOwnPosts(); if (recent.length >= CONFIG.MAX_POSTS) throw new Error('Можно публиковать не более 3 постов за последние 24 часа.');
      const createdAt = Date.now(), id = `${createdAt.toString(36)}-${crypto.randomUUID().replace(/-/g,'').slice(0,12)}`;
      const payload = { id, pub: state.identity.pub, alias: state.identity.alias || 'fan', displayName: state.profile.name, createdAt, topic: state.topic, text: text.slice(0,500), mediaUrl: safeUrl(state.mediaUrl) || '' };
      const signed = await Gun.SEA.sign(payload, state.user._.sea); if (typeof signed !== 'string') throw new Error('Не удалось подписать публикацию.');
      const record = { id, pub: payload.pub, createdAt, topic: payload.topic, signed };
      // Public author index first; clients use it for SEA verification + best-effort quota check.
      await put(state.user.get('fanblogPosts').get(dayKey(createdAt)).get(id), record);
      await put(postPath(payload.topic, bucketKey(createdAt), id), record);
      $('#postText').value = ''; $('#charCounter').textContent = '0 / 500'; setMedia(''); toast('Публикация отправлена в сеть.', 'success');
      if (state.feed !== 'following') setFeed('following'); else await receive(record);
    } catch (error) { toast(error.message || 'Ошибка публикации.', 'error'); }
    finally { button.textContent = 'Опубликовать ↗'; updatePublish(); }
  }
  async function getOwnPosts() {
    const now = Date.now(), days = [dayKey(now), dayKey(now - CONFIG.TTL)], result = [];
    for (const day of days) { const node = await once(state.user.get('fanblogPosts').get(day), 1600); if (!node) continue; for (const [key, rec] of Object.entries(node)) { if (key === '_' || !rec) continue; const p = await verifyRecord(rec); if (p && p.pub === state.identity.pub && isFresh(p.createdAt)) result.push(p); } }
    return result;
  }
  async function getInteraction(record, pub) {
    if (!record || typeof record.signed !== 'string' || !pub) return null;
    try { const p = await Gun.SEA.verify(record.signed, pub); if (p && p.pub === pub && p.id === record.id && Number.isFinite(p.createdAt)) return p; } catch {}
    return null;
  }
  async function hydrateInteractions(item) {
    const card = $(`.post-card[data-id="${CSS.escape(item.id)}"][data-pub="${CSS.escape(item.pub)}"]`); if (!card) return;
    const likesNode = await once(interactionPath(item.id).get('likes'), 800); const valid = [];
    if (likesNode) for (const [pub, record] of Object.entries(likesNode)) { if (pub === '_' || !record) continue; const p = await getInteraction(record, pub); if (p && isFresh(p.createdAt)) valid.push(pub); else void interactionPath(item.id).get('likes').get(pub).put(null); }
    const likeBtn = $('[data-action="like"]', card); if (likeBtn) { likeBtn.classList.toggle('liked', Boolean(state.identity && valid.includes(state.identity.pub))); likeBtn.innerHTML = `${state.identity && valid.includes(state.identity.pub) ? '♥' : '♡'} <span class="likes-count">${valid.length}</span>`; }
    if (state.commentsOpen.has(item.key)) {
      const comments = await once(interactionPath(item.id).get('comments'), 950), list = $('.comment-list', card); if (!list) return;
      const rows = [];
      if (comments) for (const [id, record] of Object.entries(comments)) { if (id === '_' || !record) continue; const p = await getInteraction(record, record.pub); if (p && isFresh(p.createdAt)) rows.push(p); else void interactionPath(item.id).get('comments').get(id).put(null); }
      rows.sort((a,b) => a.createdAt - b.createdAt);
      list.innerHTML = rows.map(p => `<div class="comment-item"><div class="comment-avatar">${esc(initials(p.displayName))}</div><div class="comment-body"><div class="comment-meta"><b>${esc(p.displayName || 'Участник')}</b><span>${esc(remaining(p.createdAt))}</span></div><div class="comment-text">${esc(p.text)}</div></div></div>`).join('') || '<span class="hint">Пока нет комментариев.</span>';
    }
  }
  async function toggleLike(item, button) {
    if (!state.identity) return openModal('authModal');
    const chain = interactionPath(item.id).get('likes').get(state.identity.pub), prior = await once(chain, 700), old = prior ? await getInteraction(prior, state.identity.pub) : null;
    if (old && isFresh(old.createdAt)) { await put(chain, null); button.classList.remove('liked'); const n = Number($('.likes-count', button).textContent || 0); button.innerHTML = `♡ <span class="likes-count">${Math.max(0,n-1)}</span>`; }
    else { const payload = { id: item.id, pub: state.identity.pub, createdAt: Date.now(), displayName: state.profile.name }; const signed = await Gun.SEA.sign(payload, state.user._.sea); await put(chain, { id: item.id, pub: payload.pub, createdAt: payload.createdAt, signed }); const n = Number($('.likes-count', button).textContent || 0); button.classList.add('liked'); button.innerHTML = `♥ <span class="likes-count">${n+1}</span>`; }
  }
  async function addComment(event, item) {
    event.preventDefault(); if (!state.identity) return openModal('authModal');
    const input = $('input', event.currentTarget), text = input.value.trim(); if (!text) return; if (text.length > CONFIG.MAX_COMMENT) return toast('Комментарий слишком длинный.', 'error');
    const createdAt = Date.now(), id = `${createdAt.toString(36)}-${crypto.randomUUID().replace(/-/g,'').slice(0,10)}`;
    const payload = { id, postId: item.id, pub: state.identity.pub, createdAt, displayName: state.profile.name, text };
    const signed = await Gun.SEA.sign(payload, state.user._.sea); await put(interactionPath(item.id).get('comments').get(id), { id, pub: payload.pub, createdAt, signed });
    input.value = ''; state.commentsOpen.add(item.key); await hydrateInteractions(item);
  }
  async function follow(pub) {
    if (!state.identity) return openModal('authModal'); if (!pub || pub === state.identity.pub) return;
    if (state.followed.has(pub)) { state.followed.delete(pub); await put(state.user.get('fanblogFollowing').get(pub), null); toast('Подписка удалена.'); }
    else { if (state.followed.size >= CONFIG.MAX_FOLLOWS) return toast('Достигнут лимит подписок для этой версии.', 'error'); state.followed.add(pub); await put(state.user.get('fanblogFollowing').get(pub), true); toast('Ты подписался на автора.', 'success'); }
    $('#followingCount').textContent = String(state.followed.size); refreshFeed();
  }
  function block(pub) {
    if (!pub || pub === state.identity?.pub) return; state.blocked.add(pub); localStorage.setItem('fanblog-blocked', JSON.stringify([...state.blocked]));
    for (const [key,item] of state.posts) if (item.pub === pub) state.posts.delete(key); refreshFeed(); toast('Автор скрыт на этом устройстве.');
  }
  async function expireRecord(record) {
    if (!record || !record.topic || !record.createdAt || !state.gun) return;
    // A null write is a replicated tombstone; disconnected copies may remain.
    try { await put(postPath(topicSafe(record.topic), bucketKey(record.createdAt), record.id), null, 1800); } catch {}
    try { await put(interactionPath(record.id), null, 1800); } catch {}
  }
  function expireOld() {
    const now = Date.now();
    for (const [key,item] of state.posts) if (now - item.payload.createdAt > CONFIG.TTL) { state.posts.delete(key); void expireRecord(item.record); }
    $$('.post-ttl').forEach(node => { const at = Number(node.dataset.ttl); node.textContent = `◷ ${remaining(at)}`; node.classList.toggle('urgent', CONFIG.TTL - (Date.now()-at) < 3600000); });
    renderFeed();
  }

  function setMedia(url) { state.mediaUrl = safeUrl(url || ''); $('#mediaPreview').hidden = !state.mediaUrl; if (state.mediaUrl) $('#mediaImage').src = state.mediaUrl; else $('#mediaImage').removeAttribute('src'); updatePublish(); }
  async function searchGifs() {
    const query = $('#gifQuery').value.trim(); if (!query) return;
    if (!CONFIG.TENOR_API_KEY) { $('#gifHint').textContent = 'Tenor API-ключ не указан. Вставь его в CONFIG.TENOR_API_KEY в app.js либо используй прямую HTTPS-ссылку ниже.'; return; }
    $('#gifSearch').disabled = true; $('#gifHint').textContent = 'Ищем GIF…';
    try {
      const url = new URL('https://tenor.googleapis.com/v2/search'); url.searchParams.set('q', query); url.searchParams.set('key', CONFIG.TENOR_API_KEY); url.searchParams.set('client_key', CONFIG.TENOR_CLIENT_KEY); url.searchParams.set('limit','12'); url.searchParams.set('media_filter','tinygif,gif');
      const response = await fetch(url); if (!response.ok) throw new Error(`Tenor: ${response.status}`); const data = await response.json(); $('#gifResults').innerHTML = '';
      (data.results || []).forEach(result => { const media = result.media_formats || {}, src = safeUrl((media.tinygif && media.tinygif.url) || (media.gif && media.gif.url)); if (!src) return; const btn = document.createElement('button'); btn.type = 'button'; btn.className = 'gif-result'; const img = document.createElement('img'); img.src = src; img.alt = result.content_description || 'GIF'; img.loading = 'lazy'; btn.append(img); btn.addEventListener('click', () => { setMedia(src); closeModal('gifModal'); }); $('#gifResults').append(btn); });
      $('#gifHint').textContent = data.results?.length ? 'Выбери GIF — в сеть отправится только ссылка.' : 'Ничего не найдено.';
    } catch (error) { $('#gifHint').textContent = `${error.message}. Можно вставить прямую ссылку.`; }
    finally { $('#gifSearch').disabled = false; }
  }
  function updatePublish() { const text = $('#postText').value.trim(); $('#publishBtn').disabled = !state.identity || (!text && !state.mediaUrl) || text.length > 500; }
  function loadMore() { state.visible = Math.min(state.visible + CONFIG.PAGE, CONFIG.MAX_DOM); renderFeed(); }

  function bindEvents() {
    $('#accountBtn').addEventListener('click', () => state.identity ? openModal('profileModal') : openModal('authModal'));
    $('#welcomeLogin').addEventListener('click', () => openModal('authModal'));
    $('#authForm').addEventListener('submit', authSubmit); $$('.auth-tab').forEach(btn => btn.addEventListener('click', () => setAuthMode(btn.dataset.authMode)));
    $$('[data-close]').forEach(btn => btn.addEventListener('click', () => closeModal(btn.dataset.close)));
    $$('.modal-backdrop').forEach(backdrop => backdrop.addEventListener('click', event => { if (event.target === backdrop) backdrop.hidden = true; }));
    $$('.feed-switch-btn,.nav-link[data-feed],.mobile-nav-btn[data-feed]').forEach(btn => btn.addEventListener('click', () => setFeed(btn.dataset.feed)));
    $('#topicSelect').addEventListener('change', event => setTopic(event.target.value));
    $$('.topic-chip,[data-topic]').forEach(btn => btn.addEventListener('click', () => setTopic(btn.dataset.topic)));
    $('#postText').addEventListener('input', () => { $('#charCounter').textContent = `${$('#postText').value.length} / 500`; updatePublish(); });
    $('#publishBtn').addEventListener('click', publish); $('#gifBtn').addEventListener('click', () => openModal('gifModal'));
    $('#gifSearch').addEventListener('click', searchGifs); $('#gifQuery').addEventListener('keydown', e => { if (e.key === 'Enter') searchGifs(); });
    $('#gifAttach').addEventListener('click', () => { const url = safeUrl($('#gifUrl').value.trim()); if (!url) return toast('Вставь корректную HTTPS-ссылку.', 'error'); setMedia(url); closeModal('gifModal'); });
    $('#removeMedia').addEventListener('click', () => setMedia('')); $('#moreBtn').addEventListener('click', loadMore);
    $('#themeBtn').addEventListener('click', toggleTheme); $('#themeSideBtn').addEventListener('click', toggleTheme);
    $('#profileBtn').addEventListener('click', () => state.identity ? openModal('profileModal') : openModal('authModal'));
    $('#profileForm').addEventListener('submit', saveProfile); $('#logoutBtn').addEventListener('click', logout);
    $('#copyKey').addEventListener('click', async () => { try { await navigator.clipboard.writeText(state.identity.pub); toast('Публичный ключ скопирован.', 'success'); } catch { toast('Выдели ключ и скопируй вручную.'); } });
    $('#mobileCompose').addEventListener('click', () => { if (!state.identity) return openModal('authModal'); $('#composer').scrollIntoView({behavior:'smooth',block:'center'}); $('#postText').focus(); });
    $('#mobileProfile').addEventListener('click', () => state.identity ? openModal('profileModal') : openModal('authModal'));
    $('#feedList').addEventListener('click', event => {
      const preview = event.target.closest('.youtube-preview'); if (preview) { const id = preview.dataset.youtube; preview.innerHTML = `<iframe src="https://www.youtube-nocookie.com/embed/${encodeURIComponent(id)}?autoplay=1" title="YouTube" loading="lazy" allow="autoplay; encrypted-media; picture-in-picture" allowfullscreen></iframe>`; return; }
      const button = event.target.closest('[data-action]'); if (!button) return; const card = button.closest('.post-card'); const item = state.posts.get(`${card.dataset.pub}:${card.dataset.id}`); if (!item) return;
      const action = button.dataset.action;
      if (action === 'like') void toggleLike(item, button).catch(err => toast(err.message, 'error'));
      if (action === 'comments') { const panel = $('.comment-panel', card); panel.hidden = !panel.hidden; if (!panel.hidden) { state.commentsOpen.add(item.key); void hydrateInteractions(item); } else state.commentsOpen.delete(item.key); }
      if (action === 'follow') void follow(item.pub);
      if (action === 'block' && confirm(`Заблокировать @${item.payload.alias || item.pub.slice(0,8)} на этом устройстве?`)) block(item.pub);
    });
    $('#feedList').addEventListener('keydown', event => { if ((event.key === 'Enter' || event.key === ' ') && event.target.classList.contains('youtube-preview')) event.target.click(); });
    $('#feedList').addEventListener('submit', event => { const form = event.target.closest('.comment-form'); if (!form) return; const card = form.closest('.post-card'); const item = state.posts.get(`${card.dataset.pub}:${card.dataset.id}`); if (item) void addComment(event,item).catch(err => toast(err.message,'error')); });
  }
  function boot() {
    setTheme(state.theme); setAuthMode('login'); bindEvents(); startGun();
    $('#composer').hidden = true; $('#welcomeCard').hidden = false; $('#topicSelect').value = state.topic; $('#composerTopic').textContent = state.topic;
    renderFeed();
  }
  boot();
})();