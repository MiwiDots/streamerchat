// StreamerChat frontend
// Communicates with Go backend via Wails runtime events.

const MAX_MESSAGES = 500;
const SEND_TARGETS = ['Twitch', 'YouTube', 'Both'];

// State
let users = new Map(); // key: platform:lowerusername -> {userId, username, displayName, platform, isMod, isVIP, isSub, isBroadcaster, isBot}
// Per-user message log for the current session. Keyed by the same
// platform:lowerusername key as `users`; each entry is an array of
// {ts, text} newest-appended-last. Capped at USER_MSG_CAP per user
// so a spammer can't OOM the tab, and at USER_MSG_TOTAL_CAP lines over
// all users so a long stream with thousands of chatters can't either:
// the users who chatted least recently are dropped first (the Map is
// kept in "last chatted" order). Cleared on profile switch.
const userMessages = new Map();
const USER_MSG_CAP = 1000;
const USER_MSG_TOTAL_CAP = 30000;
let userMessagesTotal = 0;

function logUserMessage(key, entry) {
  let log = userMessages.get(key);
  if (log) userMessages.delete(key); // re-insert below: most recent last
  else log = [];
  userMessages.set(key, log);
  log.push(entry);
  userMessagesTotal++;
  if (log.length > USER_MSG_CAP) {
    userMessagesTotal -= log.length - USER_MSG_CAP;
    log.splice(0, log.length - USER_MSG_CAP);
  }
  while (userMessagesTotal > USER_MSG_TOTAL_CAP && userMessages.size > 1) {
    const oldest = userMessages.keys().next().value;
    userMessagesTotal -= userMessages.get(oldest).length;
    userMessages.delete(oldest);
  }
}
let roles = { mods: new Set(), vips: new Set(), bots: new Set(), broadcaster: '' };
let selectedUser = null;
let sendTarget = 0;
let ytEnabled = false;
// 7TV/BTTV/FFZ emotes of this channel + globals: name -> image URL. Loaded
// as a whole from the backend (refreshEmoteMap) so rendering a message
// resolves words locally instead of one backend call per word.
let emoteMap = new Map();
let emoteMapReq = 0; // a slower, older reply must not overwrite a newer map

// Badge lookups made before the backend finished loading return nothing.
// Caching those misses forever hid every badge for the whole session, so
// misses expire after MISS_TTL_MS and are all dropped on the "ready" event.
// The map is insertion-ordered, so evicting the first key drops the oldest
// entry.
const MISS_TTL_MS = 15000;
const CACHE_MAX = 3000;
const badgeMiss = new Map(); // "set/version" -> expiry timestamp
function capMap(m, max) {
  while (m.size > max) m.delete(m.keys().next().value);
}
function missActive(m, key) {
  const exp = m.get(key);
  if (exp === undefined) return false;
  if (exp > Date.now()) return true;
  m.delete(key);
  return false;
}

// Chat rendering is async (backend lookups for emotes/badges), so messages
// are rendered through a single promise chain: DOM order == arrival order.
// renderGen is bumped on profile switch so renders still pending for the old
// profile are dropped instead of appearing in the new profile's chat.
// Every Wails event listener is registered through whenRuntime(). The
// boot runner at the very end of this file waits for the Wails runtime,
// runs all registrations in order, and only THEN calls
// App.FrontendReady() — the backend buffers events until that call, so
// nothing emitted during startup (auth problems, "ready", first chat
// lines) is lost. Before, some listeners were registered only if the
// runtime happened to exist at script-eval time and were never retried.
const runtimeReadyCallbacks = [];
function whenRuntime(fn) { runtimeReadyCallbacks.push(fn); }

// Go lookups (emotes/badges) are awaited inside the serialized render
// chain; if one never answered, every later message would wait forever
// and chat would silently freeze. withTimeout resolves to `fallback`
// after `ms` instead.
const LOOKUP_TIMEOUT_MS = 3000;
function withTimeout(promise, ms, fallback) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    Promise.resolve(promise).then(
      (v) => { clearTimeout(timer); resolve(v); },
      () => { clearTimeout(timer); resolve(fallback); },
    );
  });
}

let renderGen = 0;
let renderChain = Promise.resolve();
function enqueueRender(msg) {
  const gen = renderGen;
  renderChain = renderChain
    .then(() => renderMessage(msg, gen))
    .catch((e) => console.error('render failed', e));
  return renderChain;
}

// DOM
const chatEl = document.getElementById('chat');
const userListEl = document.getElementById('userList');
const userTitleEl = document.getElementById('userTitle');
const activityListEl = document.getElementById('activityList');
const activityTitleEl = document.getElementById('activityTitle');

// Sidebar tabs: click a .sidebar-tab to swap between the Users pane
// and the Activity pane. Both panes stay in the DOM so scroll
// position + rendered content survive switching.
document.querySelectorAll('.sidebar-tab').forEach(btn => {
  btn.addEventListener('click', () => {
    const key = btn.dataset.side;
    document.querySelectorAll('.sidebar-tab').forEach(b => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.sidebar-pane').forEach(p => p.classList.toggle('active', p.dataset.sidePane === key));
  });
});

// Activity feed state — every EventSub event we receive appended
// newest-last. Cap at 500 rows so a hype train can't grow the DOM
// without bound; older rows scroll out of history.
const activityLog = [];
const ACTIVITY_CAP = 500;
const inputEl = document.getElementById('msgInput');
const inputLabelEl = document.getElementById('inputLabel');
const ytPillEl = document.getElementById('ytPill');
const modalBgEl = document.getElementById('modalBg');
const modalUserEl = document.getElementById('modalUser');
const modalInfoEl = document.getElementById('modalInfo');
const modalCloseEl = document.getElementById('modalClose');
const modalMsgsEl = document.getElementById('modalMsgs');

// Helpers
function el(tag, attrs, ...children) {
  const e = document.createElement(tag);
  if (attrs) {
    for (const k in attrs) {
      if (k === 'class') e.className = attrs[k];
      else if (k === 'style') e.setAttribute('style', attrs[k]);
      else if (k.startsWith('on') && typeof attrs[k] === 'function') e[k] = attrs[k];
      else e.setAttribute(k, attrs[k]);
    }
  }
  for (const c of children) {
    if (c == null || c === false) continue;
    e.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
  }
  return e;
}

function userKey(platform, username) {
  return platform + ':' + username.toLowerCase();
}

// readableColor boosts too-dark hex colors so usernames stay legible on
// the dark chat background — same behavior as Twitch's "Readable
// Colors" filter. Uses PERCEIVED brightness (YIQ luminance) not raw
// HSL lightness, because blue at "50% lightness" has very low
// perceived luminance (0.114 weight) and looks pitch black. The naive
// L-threshold approach missed pure blue entirely. Here we iterate HSL
// L upward keeping hue+saturation until the resulting color hits the
// perceived-brightness target.
function readableColor(hex) {
  if (!hex || typeof hex !== 'string') return '#ffffff';
  let m = hex.replace('#', '');
  if (m.length === 3) m = m.split('').map(c => c + c).join('');
  if (m.length !== 6) return hex;
  const r0 = parseInt(m.slice(0, 2), 16);
  const g0 = parseInt(m.slice(2, 4), 16);
  const b0 = parseInt(m.slice(4, 6), 16);
  // YIQ perceived luminance on the 0..255 scale. Target ≥ 150 keeps
  // even deep-blue readable on our #16161c-ish dark background.
  const y0 = 0.299 * r0 + 0.587 * g0 + 0.114 * b0;
  if (y0 >= 150) return hex;

  const r = r0 / 255, g = g0 / 255, b = b0 / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let h = 0, s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r: h = (g - b) / d + (g < b ? 6 : 0); break;
      case g: h = (b - r) / d + 2; break;
      case b: h = (r - g) / d + 4; break;
    }
    h /= 6;
  }
  const hue2rgb = (p, q, t) => {
    if (t < 0) t += 1; if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  const toRGB = (nl) => {
    const q = nl < 0.5 ? nl * (1 + s) : nl + s - nl * s;
    const p = 2 * nl - q;
    return [
      Math.round(hue2rgb(p, q, h + 1 / 3) * 255),
      Math.round(hue2rgb(p, q, h) * 255),
      Math.round(hue2rgb(p, q, h - 1 / 3) * 255),
    ];
  };
  // Walk L upward from max(l, 0.5) in 5% steps until YIQ hits the
  // target. For pure blue this lands around L=0.85; for red/green
  // more like L=0.6. Capped at 0.95 so we never blow all the way to
  // white and lose the user's chosen hue entirely.
  let nl = Math.max(l, 0.5);
  let out = toRGB(nl);
  while (nl < 0.95) {
    const y = 0.299 * out[0] + 0.587 * out[1] + 0.114 * out[2];
    if (y >= 150) break;
    nl += 0.05;
    out = toRGB(nl);
  }
  return '#' + out.map(v => v.toString(16).padStart(2, '0')).join('');
}

function applyRoles(u) {
  const name = u.username.toLowerCase();
  if (name === roles.broadcaster.toLowerCase()) u.isBroadcaster = true;
  if (roles.mods.has(name)) u.isMod = true;
  if (roles.vips.has(name)) u.isVIP = true;
  if (roles.bots.has(name)) u.isBot = true;
}

function rolePriority(u) {
  if (u.isBot) return 5;
  if (u.isBroadcaster) return 0;
  if (u.isMod) return 1;
  if (u.isVIP) return 2;
  if (u.isSub) return 3;
  return 4;
}

// One shared collator: localeCompare builds a new one per comparison.
// sensitivity "base" also makes the order case-insensitive.
const userCollator = new Intl.Collator(undefined, { sensitivity: 'base' });

function sortedUsers() {
  return Array.from(users.values()).sort((a, b) => {
    const pa = rolePriority(a), pb = rolePriority(b);
    if (pa !== pb) return pa - pb;
    return userCollator.compare(a.displayName || a.username, b.displayName || b.username);
  });
}

// Cache for the three well-known global badge image URLs. Resolved from the
// Go-side BadgeRegistry once it has loaded global badges; until then we fall
// back to the colored letter so the list never shows nothing.
const roleBadgeUrls = {};

async function preloadRoleBadges() {
  const wants = [
    ['broadcaster', '1'],
    ['moderator', '1'],
    ['vip', '1'],
    ['subscriber', '0'],
  ];
  let gotAny = false;
  for (const [setID, version] of wants) {
    try {
      const url = await window.go.main.App.LookupBadge('', setID, version);
      if (url) { roleBadgeUrls[setID] = url; gotAny = true; }
    } catch (e) {}
  }
  if (gotAny) refreshUserList();
}

function renderRoleBadge(u) {
  if (u.isBot) return el('span', { class: 'role-bot' }, '~');
  const tryImg = (setID, fallbackLetter, fallbackCls) => {
    const url = roleBadgeUrls[setID];
    if (url) return el('img', { class: 'role-badge-img', src: url, alt: setID, title: setID });
    return el('span', { class: fallbackCls }, fallbackLetter);
  };
  if (u.isBroadcaster) return tryImg('broadcaster', 'B', 'role-b');
  if (u.isMod) return tryImg('moderator', 'M', 'role-m');
  if (u.isVIP) return tryImg('vip', 'V', 'role-v');
  if (u.isSub) return tryImg('subscriber', 'S', 'role-s');
  return el('span', null, ' ');
}

// Activity feed rendering. Each event type gets an icon + a
// human-readable header line + optional detail. Kept declarative
// (formatActivity → {icon, action, detail}) so adding a new event
// type is a single-branch change.
function formatActivity(ev) {
  const meta = ev.meta || {};
  switch (ev.type) {
    case 'follow':
      return { icon: '❤', action: 'followed', detail: '' };
    case 'subscribe':
      return {
        icon: '★',
        action: meta.isGift ? `got a gifted ${tierLabel(meta.tier)} sub` : `subscribed (${tierLabel(meta.tier)})`,
        detail: '',
      };
    case 'resub': {
      const months = meta.cumulativeMonths ? `${meta.cumulativeMonths}mo total` : '';
      const streak = meta.streakMonths ? `, ${meta.streakMonths}mo streak` : '';
      return {
        icon: '★',
        action: `resubbed (${tierLabel(meta.tier)})${months || streak ? ' — ' + months + streak : ''}`,
        detail: ev.message || '',
      };
    }
    case 'gift':
      return {
        icon: '🎁',
        action: `gifted ${meta.total || '?'} × ${tierLabel(meta.tier)} sub${meta.total > 1 ? 's' : ''}`,
        detail: meta.cumulativeTotal ? `${meta.cumulativeTotal} total gifted in this channel` : '',
      };
    case 'raid':
      return { icon: '⚔', action: `raided with ${meta.viewers || 0} viewers`, detail: '' };
    case 'cheer':
      return { icon: '💎', action: `cheered ${meta.bits || 0} bits`, detail: ev.message || '' };
    case 'reward':
      return {
        icon: '◆',
        action: `redeemed ${meta.reward || 'a reward'}${meta.cost ? ` (${meta.cost} pts)` : ''}`,
        detail: ev.message || '',
      };
    case 'power_up': {
      const names = { gigantify_an_emote: 'Gigantify', message_effect: 'Message Effect', celebration: 'Celebration' };
      const what = meta.powerUp === 'custom' ? (meta.title || 'Custom Power-up') : (names[meta.powerUp] || 'Power-up');
      const emote = meta.emoteName ? ` (${meta.emoteName})` : '';
      return { icon: '⚡', action: `used ${what}${emote} — ${meta.bits || 0} bits`, detail: ev.message || '' };
    }
    case 'hype_train': {
      const phase = meta.phase || '';
      if (phase === 'end') {
        return { icon: '🚂', action: `hype train ended at level ${meta.level || '?'}`, detail: '' };
      }
      if (phase === 'begin') {
        return { icon: '🚂', action: `hype train started (level ${meta.level || 1})`, detail: '' };
      }
      const goal = meta.goal || 1, prog = meta.progress || 0;
      const pct = Math.min(100, Math.round((prog / goal) * 100));
      return { icon: '🚂', action: `hype train level ${meta.level || '?'} — ${pct}%`, detail: '' };
    }
    default:
      return { icon: '•', action: ev.type, detail: '' };
  }
}
function tierLabel(t) {
  return ({ '1000': 'T1', '2000': 'T2', '3000': 'T3', 'Prime': 'Prime' }[t] || t || 'T1');
}
function appendActivityRow(ev) {
  const { icon, action, detail } = formatActivity(ev);
  const d = new Date(ev.timestamp || Date.now());
  const tsStr = String(d.getHours()).padStart(2, '0') + ':' +
    String(d.getMinutes()).padStart(2, '0') + ':' +
    String(d.getSeconds()).padStart(2, '0');
  const row = el('div', { class: 'activity-row', 'data-etype': ev.type });
  const head = el('div', { class: 'activity-head' },
    el('span', { class: 'activity-icon' }, icon),
    el('span', { class: 'activity-user' }, ev.user || ''),
    el('span', { class: 'activity-action' }, ' ' + action),
    el('span', { class: 'activity-ts' }, tsStr));
  row.appendChild(head);
  if (detail) row.appendChild(el('div', { class: 'activity-detail' }, detail));
  activityListEl.appendChild(row);
}
function renderActivity() {
  activityListEl.replaceChildren();
  for (const ev of activityLog) appendActivityRow(ev);
  activityTitleEl.textContent = `Activity (${activityLog.length})`;
}

// The list is rebuilt at most once per frame: a burst of JOINs or new
// chatters used to re-sort and rebuild it once per event.
let userListFrame = 0;
function refreshUserList() {
  if (userListFrame) return;
  userListFrame = requestAnimationFrame(() => {
    userListFrame = 0;
    renderUserList();
  });
}

function renderUserList() {
  const sorted = sortedUsers();
  userTitleEl.textContent = `Users (${sorted.length})`;
  userListEl.replaceChildren(...sorted.map(u => {
    const div = el('div', { class: 'user' + (selectedUser && selectedUser.userId === u.userId ? ' selected' : '') }, renderRoleBadge(u), ' ', u.displayName || u.username);
    div.onclick = () => openUserModal(u);
    return div;
  }));
}

function addOrUpdateUser(msg) {
  if (!msg.username) return;
  const key = userKey(msg.platform, msg.username);
  let u = users.get(key);
  const changed = !u;
  if (!u) {
    u = {
      userId: msg.userId || '',
      username: msg.username,
      displayName: msg.displayName || msg.username,
      platform: msg.platform,
      isMod: !!msg.isMod,
      isVIP: !!msg.isVIP,
      isSub: !!msg.isSub,
      isBroadcaster: !!msg.isBroadcaster,
      isBot: false,
    };
    applyRoles(u);
    users.set(key, u);
  } else {
    let mut = false;
    if (msg.isMod && !u.isMod) { u.isMod = true; mut = true; }
    if (msg.isVIP && !u.isVIP) { u.isVIP = true; mut = true; }
    if (msg.isSub && !u.isSub) { u.isSub = true; mut = true; }
    if (msg.isBroadcaster && !u.isBroadcaster) { u.isBroadcaster = true; mut = true; }
    if (msg.displayName && u.displayName !== msg.displayName) { u.displayName = msg.displayName; }
    if (msg.userId && !u.userId) { u.userId = msg.userId; }
    return mut;
  }
  return changed;
}

// Badge URL lookup with cache
const badgeCache = new Map();
async function lookupBadge(setID, version) {
  const key = setID + '/' + version;
  if (badgeCache.has(key)) return badgeCache.get(key);
  if (missActive(badgeMiss, key)) return '';
  const gen = renderGen;
  let url = '';
  try { url = await withTimeout(window.go.main.App.LookupBadge('', setID, version), LOOKUP_TIMEOUT_MS, ''); } catch (e) {}
  // A profile switch while the lookup was in flight invalidates the answer.
  if (gen !== renderGen) return url;
  if (url) {
    badgeCache.set(key, url);
    capMap(badgeCache, CACHE_MAX);
  } else {
    badgeMiss.set(key, Date.now() + MISS_TTL_MS);
    capMap(badgeMiss, CACHE_MAX);
  }
  return url;
}
async function renderBadges(badges) {
  const fragment = document.createDocumentFragment();
  if (!badges) return fragment;
  for (const b of badges) {
    const url = await lookupBadge(b.name, b.version);
    if (url) {
      fragment.appendChild(el('img', { class: 'badge-img', src: url, alt: b.name, title: b.name }));
    }
  }
  return fragment;
}

// Emote map: fetched on "ready" and whenever the backend finished
// (re)loading an emote set ("emotesChanged").
async function refreshEmoteMap() {
  const req = ++emoteMapReq;
  let m = null;
  try {
    m = await withTimeout(window.go.main.App.GetEmoteMap(), LOOKUP_TIMEOUT_MS, null);
  } catch (e) {
    console.error('emote map load failed', e);
  }
  if (req !== emoteMapReq || !m) return;
  emoteMap = new Map(Object.entries(m));
}

// Render text with emote substitution.
// Native Twitch emotes come from msg.twitchEmotes positions (rune-indexed).
// 3rd party emotes (7TV/BTTV/FFZ) matched by word lookup.
async function renderText(text, nativeEmotes, gifs) {
  const fragment = document.createDocumentFragment();
  const runes = Array.from(text);

  // Build native emote map by start position
  const nativeMap = new Map();
  if (nativeEmotes) {
    for (const e of nativeEmotes) {
      if (e.start >= 0 && e.end < runes.length) {
        nativeMap.set(e.start, { end: e.end, id: e.id });
      }
    }
  }
  // GIFs posted in chat (Twitch "gifs" tag): the placeholder text range
  // ("[Yes GIF by …]") is replaced by the image. Twitch requires using the
  // URL exactly as provided; only https URLs are accepted.
  if (gifs) {
    for (const g of gifs) {
      if (g && g.start >= 0 && g.end < runes.length && typeof g.url === 'string' && g.url.startsWith('https://')) {
        nativeMap.set(g.start, { end: g.end, gifUrl: g.url, alt: runes.slice(g.start, g.end + 1).join('') });
      }
    }
  }

  let i = 0;
  while (i < runes.length) {
    if (nativeMap.has(i) && nativeMap.get(i).gifUrl) {
      const g = nativeMap.get(i);
      fragment.appendChild(el('img', { class: 'chat-gif', src: g.gifUrl, alt: g.alt, title: g.alt }));
      i = g.end + 1;
      continue;
    }
    // Native emote at this position?
    if (nativeMap.has(i)) {
      const e = nativeMap.get(i);
      const url = `https://static-cdn.jtvnw.net/emoticons/v2/${e.id}/default/dark/2.0`;
      fragment.appendChild(el('img', { class: 'emote', src: url, alt: '' }));
      i = e.end + 1;
      continue;
    }

    // Space?
    if (runes[i] === ' ') {
      fragment.appendChild(document.createTextNode(' '));
      i++;
      continue;
    }

    // Word
    const wordStart = i;
    while (i < runes.length && runes[i] !== ' ' && !nativeMap.has(i)) {
      i++;
    }
    const word = runes.slice(wordStart, i).join('');

    // 3rd party emote?
    const emoteUrl = emoteMap.get(word);
    if (emoteUrl) {
      fragment.appendChild(el('img', { class: 'emote', src: emoteUrl, alt: word, title: word }));
    } else {
      fragment.appendChild(document.createTextNode(word));
    }
  }

  return fragment;
}

// Deleted-message state (item: moderation removals). Chat messages carry
// data-msg-id / data-user / data-platform so moderation events can find them.
// Attribute values are compared in JS, never interpolated into a selector.
function markDeleted(div) {
  if (div.classList.contains('deleted')) return;
  div.classList.add('deleted');
  // A deleted first message is no longer worth highlighting; dropping the
  // label also keeps the "first two children" rule below correct.
  div.classList.remove('first-msg', 'returning-chatter', 'watch-streak', 'highlighted-msg', 'reward-msg', 'powerup-gigantify', 'powerup-effect');
  for (const label of div.querySelectorAll('.first-msg-label, .returning-chatter-label, .watch-streak-label, .highlighted-msg-label, .reward-msg-label, .powerup-label')) label.remove();
  // Keep timestamp + platform badge (first two children), drop the rest
  // (username, emotes, text) so the deleted content is no longer shown.
  while (div.childNodes.length > 2) div.removeChild(div.lastChild);
  div.appendChild(document.createTextNode(' '));
  div.appendChild(el('span', { class: 'system deleted-text' }, '<message deleted>'));
}
function markMessages(pred) {
  for (const m of chatEl.querySelectorAll('.msg[data-user]')) {
    if (pred(m.dataset)) markDeleted(m);
  }
}

async function renderMessage(msg, gen = renderGen) {
  // Appends the finished row unless the profile changed while we awaited.
  const commit = (div) => {
    if (gen !== renderGen) return;
    chatEl.appendChild(div);
    applySearchToRow(div, chatEl);
    trimAndScroll();
  };
  const ts = new Date(msg.timestamp || Date.now());
  const tsStr = String(ts.getHours()).padStart(2, '0') + ':' + String(ts.getMinutes()).padStart(2, '0');

  const div = el('div', { class: 'msg' });
  div.dataset.type = msg.type || 'chat'; // used by chat search (is:sub, is:system, …)
  div.appendChild(el('span', { class: 'ts' }, tsStr));

  const platformBadge = msg.platform === 'youtube'
    ? el('span', { class: 'badge badge-yt' }, 'YT')
    : el('span', { class: 'badge badge-tw' }, 'TW');
  div.appendChild(platformBadge);
  div.appendChild(document.createTextNode(' '));

  const type = msg.type || 'chat';

  if (type === 'join') {
    div.appendChild(el('span', { class: 'system' }, `-> ${msg.username} joined`));
    commit(div);
    return;
  }
  if (type === 'part') {
    div.appendChild(el('span', { class: 'system' }, `<- ${msg.username} left`));
    commit(div);
    return;
  }
  if (type === 'system') {
    div.appendChild(el('span', { class: 'system' }, msg.text || ''));
    commit(div);
    return;
  }
  if (type === 'sub' || type === 'giftsub' || type === 'raid' || type === 'membership' || type === 'announcement') {
    // Sub tier (msg-param-sub-plan): tier 2/3 get a shimmering card,
    // tier 1 / Prime a small badge. Gift bombs show the count.
    if ((type === 'sub' || type === 'giftsub') && msg.subTier > 0) {
      div.classList.add('sub-card', 'sub-tier-' + msg.subTier);
      const label = msg.subPrime ? 'PRIME' : 'TIER ' + msg.subTier;
      div.appendChild(el('span', { class: 'sub-tier-badge' }, label + (msg.giftCount > 1 ? ' × ' + msg.giftCount : '')));
    }
    div.appendChild(el('span', { class: 'super' }, '★'));
    div.appendChild(el('span', { class: 'system' }, ' ' + (msg.text || '')));
    commit(div);
    return;
  }
  if (type === 'redemption') {
    // Channel-points redemption (EventSub): "🎁 Max redeemed Hydrate! · 500".
    // The viewer's typed text (if the reward asks for it) arrives as its
    // own chat message with a reward marker, so it isn't repeated here.
    div.classList.add('redemption');
    div.dataset.user = (msg.username || '').toLowerCase();
    const who = msg.displayName || msg.username || '?';
    div.appendChild(el('span', { class: 'redemption-icon' }, '🎁 '));
    div.appendChild(el('span', { class: 'redemption-text' },
      i18n.t('redeemed', { user: who, reward: msg.rewardTitle || '?' })));
    if (msg.rewardCost > 0) {
      div.appendChild(el('span', { class: 'redemption-cost' }, ' · ' + i18n.t('redeemedCost', { n: msg.rewardCost.toLocaleString() })));
    }
    commit(div);
    return;
  }
  if (type === 'ban' || type === 'timeout') {
    if (gen === renderGen && msg.targetUsername) {
      const target = msg.targetUsername.toLowerCase();
      const plat = msg.platform || 'twitch';
      markMessages(d => d.user === target && d.platform === plat);
    }
    div.appendChild(el('span', { class: 'super', style: 'color:#ff4444' }, '⛔'));
    div.appendChild(el('span', { class: 'system' }, ' ' + (msg.text || '')));
    commit(div);
    return;
  }
  if (type === 'deleted') {
    // Mark the original line and do not echo the deleted text in the notice.
    const who = (msg.targetUsername || msg.username || '').toLowerCase();
    if (gen === renderGen && msg.id) markMessages(d => d.msgId === msg.id);
    div.appendChild(el('span', { class: 'system' }, `[deleted] message from ${msg.targetUsername || msg.username || who}`));
    commit(div);
    return;
  }
  if (type === 'clearchat') {
    if (gen === renderGen) markMessages(() => true);
    div.appendChild(el('span', { class: 'system' }, '--- Chat cleared ---'));
    commit(div);
    return;
  }

  // Regular chat message
  if (msg.id) div.dataset.msgId = msg.id;
  div.dataset.user = (msg.username || '').toLowerCase();
  div.dataset.platform = msg.platform || 'twitch';
  addReplyContext(div, msg);
  // Twitch "first-msg": the user's very first message in this channel.
  // Highlighted like Twitch does for the broadcaster/mods so new chatters
  // can be welcomed. The label is a block line ABOVE the message, so it is
  // inserted as the first child (the timestamp is already in the row).
  // Twitch watch streak shared by the viewer (USERNOTICE viewermilestone):
  // rendered as a normal chat line (name, badges, their message) with an
  // orange streak marker above it, so it stands out from regular chat.
  if (type === 'watchstreak') {
    div.classList.add('watch-streak');
    const label = msg.streak > 0 ? i18n.t('watchStreak', { n: msg.streak }) : i18n.t('watchStreakNoCount');
    div.insertBefore(el('div', { class: 'watch-streak-label' }, '🔥 ' + label), div.firstChild);
  } else if (msg.powerUp === 'gigantify') {
    // Bits Power-up "Gigantify an Emote": the last emote is shown huge
    // (see applyGigantify after the text is rendered).
    div.classList.add('powerup-gigantify');
    div.insertBefore(el('div', { class: 'powerup-label' }, '⚡ ' + i18n.t('powerUpGigantify')), div.firstChild);
  } else if (msg.powerUp === 'effect') {
    // Bits Power-up "Message Effect": animated row; known effect ids get
    // their own palette, unknown ones a generic one.
    const fx = /^[a-z0-9-]+$/i.test(msg.animationId || '') ? msg.animationId.toLowerCase() : 'generic';
    div.classList.add('powerup-effect', 'fx-' + fx);
    div.insertBefore(el('div', { class: 'powerup-label' }, '✨ ' + i18n.t('powerUpEffect')), div.firstChild);
  } else if (msg.highlighted) {
    // "Highlight My Message" channel-points reward — as loud as on Twitch.
    div.classList.add('highlighted-msg');
    div.insertBefore(el('div', { class: 'highlighted-msg-label' }, '✨ ' + i18n.t('highlightedMessage')), div.firstChild);
  } else if (msg.rewardId) {
    // Text a viewer typed for a channel-points reward (custom-reward-id).
    div.classList.add('reward-msg');
    div.insertBefore(el('div', { class: 'reward-msg-label' }, '🎁 ' + i18n.t('rewardMessage')), div.firstChild);
  } else if (msg.firstMsg) {
    div.classList.add('first-msg');
    div.insertBefore(el('div', { class: 'first-msg-label' }, '✦ ' + i18n.t('firstMessage')), div.firstChild);
  } else if (msg.returningChatter) {
    // Twitch "returning-chatter": a viewer coming back. Subtler marker
    // than a first message (thin bar + small label, no tint).
    div.classList.add('returning-chatter');
    div.insertBefore(el('div', { class: 'returning-chatter-label' }, '↺ ' + i18n.t('returningChatter')), div.firstChild);
  }
  if (msg.isSharedChat && msg.sourceChannel) {
    div.appendChild(el('span', { class: 'shared-tag' }, `[${msg.sourceChannel}]`));
  }
  if (msg.badges && msg.badges.length > 0) {
    div.appendChild(await renderBadges(msg.badges));
  } else {
    if (msg.isBroadcaster) div.appendChild(el('span', { class: 'role-b role-prefix' }, 'BC'));
    if (msg.isMod) div.appendChild(el('span', { class: 'role-m role-prefix' }, '[M]'));
    if (msg.isVIP) div.appendChild(el('span', { class: 'role-v role-prefix' }, '[V]'));
    if (msg.isSub) div.appendChild(el('span', { class: 'role-s role-prefix' }, '[S]'));
  }

  if (type === 'superchat' && msg.superChatAmount) {
    div.appendChild(el('span', { class: 'super' }, `[${msg.superChatAmount}]`));
  }

  const name = msg.displayName || msg.username;
  const color = readableColor(msg.color || '#ffffff');
  // 7TV paid users may have a paint (gradient/animated color) applied
  // to their username, or a 7TV badge. Look the sender up in the map
  // the EventAPI WS populates; fall back to plain Twitch color.
  const stv = msg.userId ? sevenTVByUser.get(msg.userId) : null;
  const usernameStyle = stv && stv.paintCSS ? stv.paintCSS : ('color:' + color);
  const usernameEl = el('span', { class: 'username', style: usernameStyle }, name);
  if (stv && stv.badgeURL) {
    div.appendChild(el('img', { class: 'badge-img stv-badge', src: stv.badgeURL, title: stv.badgeName || '7TV' }));
  }
  usernameEl.onclick = () => {
    const u = users.get(userKey(msg.platform, msg.username)) || {
      userId: msg.userId, username: msg.username, displayName: msg.displayName,
      platform: msg.platform, isMod: msg.isMod, isVIP: msg.isVIP, isSub: msg.isSub,
      isBroadcaster: msg.isBroadcaster, isBot: false,
    };
    openUserModal(u, msg.id);
  };
  div.appendChild(usernameEl);
  if (type !== 'watchstreak' || msg.text) div.appendChild(document.createTextNode(': '));

  const textFragment = await renderText(msg.text || '', msg.twitchEmotes, msg.gifs);
  div.appendChild(textFragment);

  if (msg.bits > 0) {
    div.appendChild(el('span', { class: 'bits' }, ` [${msg.bits} bits]`));
  }

  applyGigantify(div, msg);
  addReplyButton(div, msg);
  commit(div);
}

// Sticky follow state: we don't re-measure scroll geometry on every
// append (which breaks under ctrl+wheel zoom and tall multi-line
// messages). Instead we set true/false from the user's own scroll
// input, with 40px slack so rounding / image reflow doesn't kick us
// out of follow mode by accident.
let followingBottom = true;
chatEl.addEventListener('scroll', () => {
  const nearBottom = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 40;
  followingBottom = nearBottom;
});

function trimAndScroll() {
  while (chatEl.childElementCount > MAX_MESSAGES) {
    chatEl.removeChild(chatEl.firstChild);
  }
  if (followingBottom) {
    chatEl.scrollTop = chatEl.scrollHeight;
    // Late-loading images / emotes can push the bottom out by a pixel
    // after we just landed there. Re-stick on the next frame.
    requestAnimationFrame(() => {
      if (followingBottom) chatEl.scrollTop = chatEl.scrollHeight;
    });
  }
}

// === Modal ===

// Incremented per card open so a slow GetUserInfo reply for a previous user
// can't render into the card of the user opened after it.
let userCardReq = 0;

async function openUserModal(u, msgId) {
  const req = ++userCardReq;
  selectedUser = { ...u, msgId: msgId || '' };
  modalUserEl.textContent = u.displayName || u.username;
  modalInfoEl.textContent = 'Loading user info...';
  renderUserMessages(u);
  modalBgEl.classList.remove('hidden');
  refreshUserList();

  if (u.userId) {
    try {
      const info = await window.go.main.App.GetUserInfo(u.userId);
      if (req !== userCardReq || !selectedUser) return;
      if (info) renderModalInfo(info);
    } catch (e) {
      if (req !== userCardReq || !selectedUser) return;
      modalInfoEl.textContent = 'Failed to load info: ' + e;
    }
  } else {
    modalInfoEl.textContent = 'No user ID - cannot fetch info';
  }
}

// renderUserMessages fills the modal-msgs box with every message this
// user has sent in the current session. Newest at the bottom so the
// scroll starts at the most recent line (matches how chat itself flows).
function renderUserMessages(u) {
  if (!modalMsgsEl) return;
  modalMsgsEl.replaceChildren();
  const key = userKey(u.platform, u.username);
  const log = userMessages.get(key) || [];
  const title = el('div', { class: 'modal-msgs-title' }, `Messages this session (${log.length})`);
  modalMsgsEl.appendChild(title);
  if (log.length === 0) {
    modalMsgsEl.appendChild(el('div', { class: 'modal-msgs-empty' }, 'no messages yet'));
    return;
  }
  for (const m of log) {
    const d = new Date(m.ts);
    const tsStr = String(d.getHours()).padStart(2, '0') + ':' +
      String(d.getMinutes()).padStart(2, '0') + ':' +
      String(d.getSeconds()).padStart(2, '0');
    modalMsgsEl.appendChild(el('div', { class: 'modal-msg' },
      el('span', { class: 'modal-msg-ts' }, tsStr),
      m.text));
  }
  // Scroll to newest (bottom) after DOM commits.
  requestAnimationFrame(() => { modalMsgsEl.scrollTop = modalMsgsEl.scrollHeight; });
}

function renderModalInfo(info) {
  modalInfoEl.replaceChildren();
  if (info.isBot) {
    modalInfoEl.appendChild(el('div', { class: 'bad' }, '⚠ KNOWN BOT'));
  }
  if (info.isFollower) {
    modalInfoEl.appendChild(el('div', { class: 'ok' }, `✓ Follows since ${info.followedAt} (${info.followAge})`));
  } else {
    modalInfoEl.appendChild(el('div', { class: 'label' }, '✗ Not following'));
  }
  if (info.createdAt) {
    modalInfoEl.appendChild(el('div', { class: 'label' }, `Account: ${info.createdAt} (${info.accountAge})`));
  }
  if (info.description) {
    modalInfoEl.appendChild(el('div', { class: 'desc' }, info.description));
  }
}

function closeModal() {
  modalBgEl.classList.add('hidden');
  if (typeof resetWarnRow === 'function') resetWarnRow();
  selectedUser = null;
  refreshUserList();
}

modalCloseEl.onclick = closeModal;
modalBgEl.onclick = (e) => { if (e.target === modalBgEl) closeModal(); };

// User-card moderation buttons. One delegated handler on the button bar
// (the timeout buttons are generated from the configurable presets), so
// only elements with data-action inside the card trigger ModAction.
const modalBtnsEl = document.querySelector('#modal .modal-btns');
modalBtnsEl.addEventListener('click', async (e) => {
  const btn = e.target.closest('.btn[data-action]');
  if (!btn || !selectedUser) return;
  const action = btn.dataset.action;
  const label = btn.textContent.trim();
  const who = selectedUser.displayName || selectedUser.username;
  try {
    const result = await window.go.main.App.ModAction(action, selectedUser.userId, selectedUser.msgId || '');
    enqueueRender({
      type: 'system', platform: 'twitch', timestamp: Date.now(),
      text: result ? `Mod action error: ${result}` : `>>> ${label} → ${who}`,
    });
  } catch (err) {
    console.error(err);
  }
  closeModal();
});

// Timeout buttons from the presets (seconds), e.g. 600 → "10m".
let timeoutPresets = [60, 600, 3600, 86400];
function formatTimeoutLabel(secs) {
  if (secs % 86400 === 0) return (secs / 86400) + 'd';
  if (secs % 3600 === 0) return (secs / 3600) + 'h';
  if (secs % 60 === 0) return (secs / 60) + 'm';
  return secs + 's';
}
function renderTimeoutButtons() {
  const host = document.getElementById('timeoutBtns');
  host.replaceChildren(...timeoutPresets.map((s) =>
    el('button', { class: 'btn', 'data-action': 'timeout:' + s, title: 'Timeout ' + formatTimeoutLabel(s) }, formatTimeoutLabel(s))));
}
renderTimeoutButtons();
whenRuntime(() => {
  window.go.main.App.GetTimeoutPresets().then((p) => {
    if (Array.isArray(p) && p.length) { timeoutPresets = p; renderTimeoutButtons(); fillTimeoutPresetsInput(); }
  }).catch(() => {});
});

// Settings → Twitch → Moderation: edit the timeout buttons.
const timeoutPresetsInput = document.getElementById('timeoutPresetsInput');
const timeoutPresetsStatus = document.getElementById('timeoutPresetsStatus');
function fillTimeoutPresetsInput() { timeoutPresetsInput.value = timeoutPresets.map(formatTimeoutLabel).join(', '); }
fillTimeoutPresetsInput();
document.getElementById('timeoutPresetsSave').addEventListener('click', async () => {
  const err = await window.go.main.App.SetTimeoutPresets(timeoutPresetsInput.value);
  if (err) {
    timeoutPresetsStatus.textContent = err;
    timeoutPresetsStatus.style.color = '#ff6b6b';
    return;
  }
  const p = await window.go.main.App.GetTimeoutPresets();
  if (Array.isArray(p) && p.length) timeoutPresets = p;
  renderTimeoutButtons();
  fillTimeoutPresetsInput();
  timeoutPresetsStatus.textContent = i18n.t('timeoutPresetsSaved');
  timeoutPresetsStatus.style.color = '#7fdc7f';
});

// ⚠ Warn: inline reason field in the card (no browser prompt dialogs).
const warnRowEl = document.getElementById('warnRow');
const warnReasonInput = document.getElementById('warnReasonInput');
function resetWarnRow() { warnRowEl.classList.add('hidden'); warnReasonInput.value = ''; }
document.getElementById('warnToggleBtn').addEventListener('click', () => {
  warnRowEl.classList.toggle('hidden');
  warnReasonInput.placeholder = i18n.t('warnReasonPlaceholder');
  if (!warnRowEl.classList.contains('hidden')) warnReasonInput.focus();
});
async function sendWarning() {
  if (!selectedUser) return;
  const reason = warnReasonInput.value.trim();
  if (!reason) { warnReasonInput.focus(); return; }
  const who = selectedUser.displayName || selectedUser.username;
  let err = '';
  try { err = await window.go.main.App.WarnUser(selectedUser.userId, reason); } catch (e) { err = String(e); }
  enqueueRender({
    type: 'system', platform: 'twitch', timestamp: Date.now(),
    text: err ? `Mod action error: ${err}` : `>>> ⚠ ${who}: ${reason}`,
  });
  closeModal();
}
document.getElementById('warnSendBtn').addEventListener('click', sendWarning);
warnReasonInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); sendWarning(); } });

// === Input ===

function updateInputLabel() {
  const target = SEND_TARGETS[sendTarget];
  const prefix = target === 'YouTube' ? 'YT' : target === 'Both' ? 'TW+YT' : 'TW';
  inputLabelEl.textContent = prefix + ' >';
  inputLabelEl.style.color = target === 'YouTube' ? '#ff0000' : '#9146ff';
}

// Mirrors the command set in internal/twitch/slash.go. Order matters
// for Tab cycling — listed alphabetically so /v Tab gives /vip first
// then /vipoff alias, etc. /help and command synonyms (/so, /subs)
// are included so they autocomplete too.
const SLASH_COMMANDS = [
  '/announce', '/announceblue', '/announcegreen', '/announceorange', '/announcepurple',
  '/ban', '/clear',
  '/emoteonly', '/emoteonlyoff',
  '/followers', '/followersoff',
  '/help',
  '/mod',
  '/raid', '/shoutout', '/so',
  '/slow', '/slowoff',
  '/subs', '/subscribers', '/subscribersoff', '/subsoff',
  '/timeout',
  '/unban', '/unmod', '/unraid', '/untimeout', '/unvip',
  '/vip',
  '/warn', '/banid', '/shield', '/shieldoff',
  '/poll', '/endpoll',
  '/prediction', '/lockprediction', '/cancelprediction', '/resolveprediction',
  '/clip', '/marker', '/settitle', '/setgame',
];
let slashTabState = null; // {prefix, matches, index} while cycling
let mentionTabState = null; // {tokenStart, prefix, matches, index} for @ Tab

// currentMentionToken finds an @-prefixed word the cursor is on/after.
// Returns {start, prefix} where prefix is the text after "@" up to the
// cursor, or null if the cursor isn't in an @-token. Handles both the
// case where the user is mid-typing (@mi|) and Tab-cycling after a
// space isn't hit yet.
function currentMentionToken() {
  const val = inputEl.value;
  const caret = inputEl.selectionStart || 0;
  // Walk backwards from caret to find "@" or a space.
  let i = caret - 1;
  while (i >= 0 && val[i] !== ' ' && val[i] !== '@') i--;
  if (i < 0 || val[i] !== '@') return null;
  // Everything from the "@" to the caret is the prefix (excluding "@").
  return { start: i, prefix: val.slice(i + 1, caret).toLowerCase() };
}

function mentionCandidates(prefix) {
  const out = [];
  for (const u of users.values()) {
    if (u.platform !== 'twitch') continue;
    if (u.isBot) continue;
    const name = (u.displayName || u.username).toLowerCase();
    if (name.startsWith(prefix) || u.username.toLowerCase().startsWith(prefix)) {
      out.push(u.username);
    }
  }
  return out.sort((a, b) => a.localeCompare(b));
}

inputEl.addEventListener('keydown', async (e) => {
  // A cycle is "active" while the input still holds exactly what the last Tab
  // wrote. The inserted text ends in a space, so without this check the second
  // Tab no longer looked like a "/cmd" or "@mention" prefix and focus left the
  // input instead of cycling.
  const slashActive = !!slashTabState && inputEl.value === slashTabState.applied;
  const mentionActive = !!mentionTabState && inputEl.value === mentionTabState.applied;

  if (e.key === 'Tab' && (slashActive || (inputEl.value.startsWith('/') && !inputEl.value.includes(' ')))) {
    e.preventDefault();
    if (slashActive) {
      slashTabState.index = (slashTabState.index + (e.shiftKey ? -1 : 1) + slashTabState.matches.length) % slashTabState.matches.length;
    } else {
      const typed = inputEl.value.toLowerCase();
      const stripped = typed.slice(1); // drop the leading "/"
      const matches = SLASH_COMMANDS.filter(c => c.slice(1).startsWith(stripped));
      if (matches.length === 0) return;
      slashTabState = { matches, index: 0, applied: '' };
    }
    inputEl.value = slashTabState.matches[slashTabState.index] + ' ';
    slashTabState.applied = inputEl.value;
    return;
  }
  // @-mention Tab completion: like slash but for usernames in the
  // current user list. Cursor position matters — a Tab in the middle
  // of "hey @mi | rest" still cycles the @mi token in place.
  if (e.key === 'Tab' && (mentionActive || currentMentionToken())) {
    e.preventDefault();
    if (mentionActive) {
      mentionTabState.index = (mentionTabState.index + (e.shiftKey ? -1 : 1) + mentionTabState.matches.length) % mentionTabState.matches.length;
    } else {
      const tok = currentMentionToken();
      const matches = mentionCandidates(tok.prefix);
      if (matches.length === 0) return;
      mentionTabState = { start: tok.start, matches, index: 0, applied: '', insertLen: 0, caret: 0 };
    }
    const st = mentionTabState;
    const pick = st.matches[st.index];
    const before = inputEl.value.slice(0, st.start);
    // First Tab replaces "@prefix" up to the caret; later Tabs replace the
    // previously inserted "@name " so the rest of the line is preserved.
    const after = inputEl.value.slice(st.insertLen ? st.start + st.insertLen : (inputEl.selectionStart || 0));
    const insert = '@' + pick + ' ';
    inputEl.value = before + insert + after;
    st.insertLen = insert.length;
    st.applied = inputEl.value;
    const newCaret = before.length + insert.length;
    inputEl.setSelectionRange(newCaret, newCaret);
    return;
  }
  // Anything other than Tab resets both cycle states so the next Tab
  // starts fresh from whatever prefix the caret is on.
  if (e.key !== 'Tab' && e.key !== 'Shift') { slashTabState = null; mentionTabState = null; }

  if (e.key === 'Enter') {
    const text = inputEl.value.trim();
    if (text) {
      const target = SEND_TARGETS[sendTarget];
      // Clear before awaiting so a fast second Enter can't send the same
      // text twice.
      inputEl.value = '';
      let failed = false;
      // Twitch (also for "Both"). Errors are reported by the backend as
      // system lines in chat.
      if (target !== 'YouTube') {
        try {
          // Reply target applies to Twitch only (YouTube has no threads).
          if (replyTarget) await window.go.main.App.SendReply(text, replyTarget.id);
          else await window.go.main.App.SendMessage(text);
        } catch (err) {
          console.error(err);
          failed = true;
        }
      }
      // YouTube: returns '' on success or a user-facing error string.
      // Slash commands are Twitch-only, so "Both" doesn't forward them.
      if (target !== 'Twitch' && !(target === 'Both' && text.startsWith('/'))) {
        let err = '';
        try { err = await window.go.main.App.SendYouTubeMessage(text); } catch (e) { err = String(e); }
        if (err) {
          enqueueRender({
            type: 'system', platform: 'youtube', timestamp: Date.now(),
            text: i18n.t('ytSendFailed', { err }),
          });
          // Only YouTube was targeted: give the text back to retry.
          if (target === 'YouTube') failed = true;
        }
      }
      if (failed && !inputEl.value) inputEl.value = text;
      if (!failed) clearReplyTarget();
    }
  } else if (e.key === 'Escape') {
    if (!modalBgEl.classList.contains('hidden')) {
      closeModal();
    } else if (replyTarget) {
      clearReplyTarget();
    }
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'F2' && ytEnabled) {
    sendTarget = (sendTarget + 1) % 3;
    updateInputLabel();
    e.preventDefault();
  } else if (e.key === 'Escape' && !modalBgEl.classList.contains('hidden')) {
    closeModal();
  }
});

// === Wails events ===

function setupEvents() {

  window.runtime.EventsOn('emotesChanged', () => refreshEmoteMap());
  window.runtime.EventsOn('ready', (data) => {
    // No dedicated "badges loaded" event exists; "ready" is the closest
    // signal, so forget misses recorded before it.
    badgeMiss.clear();
    refreshEmoteMap();
    ytEnabled = !!data.youtube;
    if (ytEnabled) ytPillEl.classList.remove('hidden');
    if (data.username) setLoggedInUI(true, data.username);
    applyShowTimestamps(data.showTimestamps !== false);
    // Backend loads global badges async. Try a few times so we catch it
    // whether ready fires before or after the badge load finishes.
    preloadRoleBadges();
    setTimeout(preloadRoleBadges, 1500);
    setTimeout(preloadRoleBadges, 4000);
  });

  // EventSub activity — one row per event goes into the Activity
  // sidebar pane. Fired by the backend eventsub client running in
  // its own goroutine per profile.
  window.runtime.EventsOn('activity', (ev) => {
    activityLog.push(ev);
    if (activityLog.length > ACTIVITY_CAP) activityLog.splice(0, activityLog.length - ACTIVITY_CAP);
    appendActivityRow(ev);
    // Keep the DOM in step with the capped log; rows used to pile up forever.
    while (activityListEl.childElementCount > ACTIVITY_CAP) {
      activityListEl.removeChild(activityListEl.firstChild);
    }
    activityTitleEl.textContent = `Activity (${activityLog.length})`;
    // Auto-scroll only if user is already near the bottom, so
    // scrolling up to inspect an older event doesn't get yanked.
    const nearBottom = activityListEl.scrollHeight - activityListEl.scrollTop - activityListEl.clientHeight < 60;
    if (nearBottom) {
      activityListEl.scrollTop = activityListEl.scrollHeight;
    }
  });

  window.runtime.EventsOn('chat', (msg) => {
    enqueueRender(msg);
    // Stream Together: messages from a co-hosted channel show up in our
    // stream with isSharedChat=true. Render them in chat (users want to
    // see them), but DON'T add their author to our sidebar — that
    // sidebar tracks who's in OUR channel, not the merged pool.
    if (msg.type === 'chat' && msg.username && !msg.isSharedChat) {
      const changed = addOrUpdateUser(msg);
      if (changed) refreshUserList();
      playChatSound();
      // Append to the per-user session log so the user-card modal can
      // show the full history of what this person said, not just the
      // last few lines from the visible chat scroll.
      if (msg.text) {
        logUserMessage(userKey(msg.platform, msg.username), { ts: msg.timestamp || Date.now(), text: msg.text });
      }
    }
    // Ban/timeout: the target vanishes from chat — drop them from the
    // sidebar too so it doesn't show ghost users. Twitch doesn't send
    // an IRC PART for banned users, so without this they'd stick.
    if ((msg.type === 'ban' || msg.type === 'timeout') && msg.targetUsername) {
      const key = userKey(msg.platform || 'twitch', msg.targetUsername);
      if (users.delete(key)) refreshUserList();
    }
  });

  // Authoritative chatter list from Helix (polled every 60s by the
  // backend). This is the ground truth for who's in the channel —
  // anyone in our sidebar not in this list has left, so we prune.
  // Role flags are preserved because the roles come from a separate
  // event that populated `roles.*` sets.
  window.runtime.EventsOn('chattersAuthoritative', (list) => {
    const wantedKeys = new Set(list.map(c => userKey('twitch', c.username)));
    let changed = false;
    for (const key of Array.from(users.keys())) {
      // Only prune Twitch users — Helix chatters endpoint knows
      // nothing about YouTube viewers.
      if (!key.startsWith('twitch:')) continue;
      if (!wantedKeys.has(key)) {
        users.delete(key);
        changed = true;
      }
    }
    for (const c of list) {
      const key = userKey('twitch', c.username);
      if (!users.has(key)) {
        const u = {
          userId: c.userId || '', username: c.username, displayName: c.username, platform: 'twitch',
          isMod: false, isVIP: false, isSub: false, isBroadcaster: false, isBot: false,
        };
        applyRoles(u);
        users.set(key, u);
        changed = true;
      } else if (c.userId) {
        users.get(key).userId = c.userId;
      }
    }
    if (changed) refreshUserList();
  });

  // 7TV cosmetic entitlements pushed from the EventAPI WebSocket on
  // the backend. Each event affects one Twitch user_id; we store the
  // paint CSS + badge URL flatly so renderMessage can look them up.
  window.runtime.EventsOn('sevenTVCosmetic', (c) => {
    if (!c || !c.userID) return;
    sevenTVByUser.set(c.userID, {
      paintCSS: c.paintCSS || '',
      badgeURL: c.badgeURL || '',
      badgeName: c.badgeName || '',
    });
  });

  window.runtime.EventsOn('joinPart', (jp) => {
    const key = userKey(jp.platform, jp.username);
    if (jp.isJoin) {
      if (!users.has(key)) {
        const u = {
          userId: '', username: jp.username, displayName: jp.username, platform: jp.platform,
          isMod: false, isVIP: false, isSub: false, isBroadcaster: false, isBot: false,
        };
        applyRoles(u);
        users.set(key, u);
        if (showJoinPart) {
          enqueueRender({ type: 'join', platform: jp.platform, username: jp.username, timestamp: Date.now() });
        }
        refreshUserList();
      }
    } else {
      if (users.delete(key)) {
        if (showJoinPart) {
          enqueueRender({ type: 'part', platform: jp.platform, username: jp.username, timestamp: Date.now() });
        }
        refreshUserList();
      }
    }
  });

  window.runtime.EventsOn('chatters', (list) => {
    for (const c of list) {
      const key = userKey('twitch', c.username);
      if (!users.has(key)) {
        const u = {
          userId: c.userId || '', username: c.username, displayName: c.username, platform: 'twitch',
          isMod: false, isVIP: false, isSub: false, isBroadcaster: false, isBot: false,
        };
        applyRoles(u);
        users.set(key, u);
      } else if (c.userId) {
        users.get(key).userId = c.userId;
      }
    }
    refreshUserList();
  });

  window.runtime.EventsOn('roles', (data) => {
    if (data.broadcaster) roles.broadcaster = data.broadcaster;
    // The backend omits mods/vips/bots on a Helix error (keep the previous
    // list) and sends null for an empty list (a Go nil slice) — that must
    // clear the list, otherwise removing the last mod/VIP never shows.
    const toSet = (v) => new Set((Array.isArray(v) ? v : []).map(x => String(x).toLowerCase()));
    const prev = { mods: roles.mods, vips: roles.vips, bots: roles.bots };
    if ('mods' in data) roles.mods = toSet(data.mods);
    if ('vips' in data) roles.vips = toSet(data.vips);
    if ('bots' in data) roles.bots = toSet(data.bots);
    // applyRoles only ever sets flags, so clear the ones whose name just left
    // a list (flags learned from chat tags for other users stay untouched).
    for (const u of users.values()) {
      const name = u.username.toLowerCase();
      if (prev.mods.has(name) && !roles.mods.has(name)) u.isMod = false;
      if (prev.vips.has(name) && !roles.vips.has(name)) u.isVIP = false;
      if (prev.bots.has(name) && !roles.bots.has(name)) u.isBot = false;
    }
    // Apply to all users
    for (const u of users.values()) applyRoles(u);
    refreshUserList();
  });
}

whenRuntime(setupEvents);
updateInputLabel();
inputEl.focus();

// === Cursor-stuck workaround for mouse-sharing software ===
// Synergy / Barrier / Mouse Without Borders / Logitech Flow inject synthetic
// mouse events that don't carry a proper mouseleave on transition; WebView2
// then never clears its "navigating" cursor state and shows the loading
// spinner over the window indefinitely. We override `cursor` on the body
// whenever the user interacts (move/over/click/key/focus). mouseenter
// doesn't bubble, so we listen on bubbling counterparts (mouseover/
// pointerover) which fire whenever the cursor moves over any element.
let cursorBumpQueued = false;
function bumpCursorState() {
  if (cursorBumpQueued) return;
  cursorBumpQueued = true;
  document.body.style.cursor = 'default';
  requestAnimationFrame(() => {
    document.body.style.cursor = '';
    cursorBumpQueued = false;
  });
}
window.addEventListener('focus', bumpCursorState);
window.addEventListener('blur', bumpCursorState);
document.addEventListener('mouseover', bumpCursorState);
document.addEventListener('pointerover', bumpCursorState);
document.addEventListener('mousemove', bumpCursorState);
document.addEventListener('keydown', bumpCursorState);

// === Frameless window controls ===
function bindWindowBtn(id, fn) {
  const elBtn = document.getElementById(id);
  if (!elBtn) return;
  elBtn.addEventListener('click', () => {
    try { fn(); } catch (e) { console.error('window control', e); }
  });
}
bindWindowBtn('winMinBtn', () => window.runtime.WindowMinimise());
bindWindowBtn('winMaxBtn', () => window.runtime.WindowToggleMaximise());
bindWindowBtn('winCloseBtn', () => window.runtime.Quit());

// === Sunset notice ===
// StreamerChat is retired in favour of ChatHub. Every start shows a
// notice with a download button; "Later" closes it until the next start.
const sunsetModalBg = document.getElementById('sunsetModalBg');
const sunsetDownloadBtn = document.getElementById('sunsetDownloadBtn');
function closeSunsetNotice() { sunsetModalBg.classList.add('hidden'); }
document.getElementById('sunsetLaterBtn').addEventListener('click', closeSunsetNotice);
sunsetDownloadBtn.addEventListener('click', async () => {
  sunsetDownloadBtn.disabled = true;
  try {
    // The backend picks the ChatHub build of this app's update channel.
    const url = await window.go.main.App.ChatHubDownloadURL();
    if (url) window.go.main.App.OpenURL(url);
  } catch (e) {
    console.error('ChatHub download link failed', e);
  }
  sunsetDownloadBtn.disabled = false;
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !sunsetModalBg.classList.contains('hidden')) closeSunsetNotice();
});
whenRuntime(() => sunsetModalBg.classList.remove('hidden'));

// === Boot-time silent update check (auto-banner if newer release exists) ===
let pendingUpdateUrl = '';
async function initUpdateBanner() {
  const banner = document.getElementById('updateBanner');
  const text = document.getElementById('updateText');
  const installBtn = document.getElementById('updateInstallBtn');
  const dismissBtn = document.getElementById('updateDismissBtn');
  if (!banner) return;

  try {
    const res = await window.go.main.App.CheckUpdate();
    if (res && res.available) {
      pendingUpdateUrl = res.downloadUrl || '';
      text.textContent = 'Update available: ' + (res.latest || '?') +
        (res.current ? ' (you have v' + res.current + ')' : '');
      banner.classList.remove('hidden');
    }
  } catch (e) {}

  if (installBtn) {
    installBtn.addEventListener('click', () => applyUpdateFlow(text, installBtn, pendingUpdateUrl));
  }
  if (dismissBtn) {
    dismissBtn.addEventListener('click', () => banner.classList.add('hidden'));
  }
}
initUpdateBanner();

async function applyUpdateFlow(statusEl, btn, url) {
  if (!url) {
    statusEl.textContent = 'No installable asset for this platform — see GitHub releases.';
    return;
  }
  btn.disabled = true;
  statusEl.textContent = 'Downloading…';
  try {
    // No URL is passed: the backend re-resolves the release itself and
    // verifies the download's SHA-256 (see selfupdate.Update). `url` here
    // only tells us an installable asset exists.
    const err = await window.go.main.App.ApplyUpdate();
    if (err) {
      statusEl.textContent = 'Update failed: ' + err;
      btn.disabled = false;
    }
    // success: backend relaunches, this window dies.
  } catch (e) {
    statusEl.textContent = 'Update failed: ' + String(e);
    btn.disabled = false;
  }
}

// === Settings modal (gear icon in titlebar) ===
const settingsBtn = document.getElementById('settingsBtn');
const settingsModalBg = document.getElementById('settingsModalBg');
const settingsClose = document.getElementById('settingsClose');
const settingsDone = document.getElementById('settingsDone');
const settingsVersion = document.getElementById('settingsVersion');

// 7TV paint/badge cosmetics keyed by Twitch user_id. Populated by the
// "sevenTVCosmetic" Wails event the backend emits when its EventAPI
// WebSocket learns about a paint/badge entitlement.
const sevenTVByUser = new Map();

// === Settings tabs ===
document.querySelectorAll('.settings-tab-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const key = btn.dataset.tab;
    document.querySelectorAll('.settings-tab-btn').forEach(b => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.settings-pane').forEach(p => p.classList.toggle('active', p.dataset.pane === key));
  });
});

// === i18n: hydrate locale from backend, apply on change ===
(async () => {
  try {
    const loc = await window.go.main.App.GetLocale();
    if (loc) i18n.setLocale(loc);
  } catch (_) {}
  i18n.applyI18n();
})();
const localeSelect = document.getElementById('localeSelect');
if (localeSelect) {
  (async () => {
    try {
      const cur = await window.go.main.App.GetLocale();
      if (cur) localeSelect.value = cur;
    } catch (_) {}
  })();
  localeSelect.addEventListener('change', async () => {
    const loc = localeSelect.value;
    i18n.setLocale(loc);
    try { await window.go.main.App.SetLocale(loc); } catch (_) {}
  });
}

// === Font-size: slider + Ctrl+/-/0 + Ctrl+wheel ===
let chatFontSize = 14;
function applyFontSize(px) {
  chatFontSize = Math.max(10, Math.min(28, px | 0));
  document.documentElement.style.setProperty('--chat-font-size', chatFontSize + 'px');
  const lbl = document.getElementById('fontSizeLabel');
  if (lbl) lbl.textContent = chatFontSize + ' px';
  const range = document.getElementById('fontSizeRange');
  if (range) range.value = String(chatFontSize);
}
(async () => {
  try {
    const px = await window.go.main.App.GetFontSize();
    applyFontSize(px || 14);
  } catch (_) { applyFontSize(14); }
})();
async function persistFontSize() {
  try { await window.go.main.App.SetFontSize(chatFontSize); } catch (_) {}
}
const fontSizeRange = document.getElementById('fontSizeRange');
if (fontSizeRange) {
  fontSizeRange.addEventListener('input', () => applyFontSize(+fontSizeRange.value));
  fontSizeRange.addEventListener('change', persistFontSize);
}
document.addEventListener('keydown', (e) => {
  if (!e.ctrlKey || e.altKey || e.metaKey) return;
  if (e.key === '+' || e.key === '=') {
    e.preventDefault();
    applyFontSize(chatFontSize + 1);
    persistFontSize();
  } else if (e.key === '-' || e.key === '_') {
    e.preventDefault();
    applyFontSize(chatFontSize - 1);
    persistFontSize();
  } else if (e.key === '0') {
    e.preventDefault();
    applyFontSize(14);
    persistFontSize();
  }
});
document.addEventListener('wheel', (e) => {
  if (!e.ctrlKey) return;
  e.preventDefault();
  applyFontSize(chatFontSize + (e.deltaY < 0 ? 1 : -1));
  persistFontSize();
}, { passive: false });

// === join/part visibility toggle ===
let showJoinPart = true;
const showJoinPartCheckbox = document.getElementById('showJoinPartCheckbox');
if (showJoinPartCheckbox) {
  (async () => {
    try {
      const v = await window.go.main.App.GetShowJoinPart();
      showJoinPart = !!v;
      showJoinPartCheckbox.checked = showJoinPart;
    } catch (_) {}
  })();
  showJoinPartCheckbox.addEventListener('change', async () => {
    showJoinPart = !!showJoinPartCheckbox.checked;
    try { await window.go.main.App.SetShowJoinPart(showJoinPart); } catch (_) {}
  });
}
const checkUpdateBtn = document.getElementById('checkUpdateBtn');
const updateStatusEl = document.getElementById('updateStatus');
const updateApplyRow = document.getElementById('updateApplyRow');
const applyUpdateBtn = document.getElementById('applyUpdateBtn');
const updateChannelSelect = document.getElementById('updateChannelSelect');
if (updateChannelSelect) {
  (async () => {
    try {
      const cur = await window.go.main.App.GetUpdateChannel();
      if (cur) updateChannelSelect.value = cur;
    } catch (_) {}
  })();
  updateChannelSelect.addEventListener('change', async () => {
    try {
      await window.go.main.App.SetUpdateChannel(updateChannelSelect.value);
    } catch (_) {}
  });
}
const autostartSection = document.getElementById('autostartSection');
const autostartCheckbox = document.getElementById('autostartCheckbox');

async function openSettings() {
  settingsModalBg.classList.remove('hidden');
  try {
    settingsVersion.textContent = 'v' + (await window.go.main.App.GetVersion());
  } catch (e) {}
  if (showTimestampsCheckbox) {
    showTimestampsCheckbox.checked = !document.body.classList.contains('no-ts');
  }
  // YouTube config: show whatever's saved so the user can see/edit it.
  try {
    const yt = await window.go.main.App.GetYouTubeConfig();
    if (yt) {
      document.getElementById('ytEnabledCheckbox').checked = !!yt.enabled;
      document.getElementById('ytHandleInput').value = yt.channelHandle || '';
    }
  } catch (e) {}
  // Reflect current login state in the UI every time settings opens.
  // We treat presence of an active IRC connection / non-empty token as
  // logged-in; the backend will refine this via the ready/loginResult events.
  // For boot-after-revocation cases this is "Not logged in" by default.
  // Hide previous run's "available" hint until user re-checks.
  updateApplyRow.classList.add('hidden');
  updateStatusEl.textContent = '';
  // Show autostart row only on Windows.
  try {
    const a = await window.go.main.App.AutostartStatus();
    if (a && a.supported) {
      autostartSection.classList.remove('hidden');
      autostartCheckbox.checked = !!a.enabled;
      showAutostartHint(a.blocked ? i18n.t('autostartBlocked') : '');
    } else {
      autostartSection.classList.add('hidden');
    }
  } catch (e) {
    autostartSection.classList.add('hidden');
  }
}
function closeSettings() { settingsModalBg.classList.add('hidden'); }

// === Account profiles ===
// Lists every saved Twitch+YouTube account context, lets the user
// switch via the titlebar dropdown or manage them in Settings →
// Accounts. Backend sends a "profileSwitched" event on switch which
// clears chat / user list and triggers a fresh ready event.
const profileBtnEl = document.getElementById('profileBtn');
const profileBtnNameEl = document.getElementById('profileBtnName');
const profileMenuEl = document.getElementById('profileMenu');
const profilesListEl = document.getElementById('profilesList');
const addProfileBtn = document.getElementById('addProfileBtn');
const newProfileNameEl = document.getElementById('newProfileName');

let cachedProfiles = [];

async function refreshProfiles() {
  try {
    cachedProfiles = await window.go.main.App.ListProfiles() || [];
  } catch (_) { cachedProfiles = []; }
  // Titlebar button text
  const active = cachedProfiles.find(p => p.active);
  if (active && profileBtnNameEl) {
    profileBtnNameEl.textContent = active.name + (active.username ? ` (${active.username})` : '');
  }
  // Settings list (re-rendered each open)
  if (profilesListEl) renderProfilesList();
}

function renderProfilesList() {
  if (!profilesListEl) return;
  profilesListEl.replaceChildren();
  for (const p of cachedProfiles) {
    const row = el('div', { class: 'profile-row' + (p.active ? ' active' : '') });
    const info = el('div', { style: 'flex:1;display:flex;flex-direction:column;' });
    info.appendChild(el('span', { class: 'profile-name' }, p.name));
    if (p.username) info.appendChild(el('span', { class: 'profile-meta' }, '@' + p.username));
    else info.appendChild(el('span', { class: 'profile-meta' }, '(not logged in)'));
    row.appendChild(info);
    if (!p.active) {
      const switchBtn = el('button', { class: 'btn' }, 'Switch');
      switchBtn.addEventListener('click', () => switchToProfile(p.id));
      row.appendChild(switchBtn);
    }
    const renameBtn = el('button', { class: 'btn' }, '✎');
    renameBtn.title = 'Rename';
    renameBtn.addEventListener('click', () => {
      const newName = prompt('Rename profile:', p.name);
      if (newName && newName.trim() && newName !== p.name) {
        window.go.main.App.RenameProfile(p.id, newName.trim()).then(refreshProfiles);
      }
    });
    row.appendChild(renameBtn);
    if (cachedProfiles.length > 1 && !p.active) {
      const removeBtn = el('button', { class: 'btn' }, '✕');
      removeBtn.title = 'Remove';
      removeBtn.addEventListener('click', () => {
        if (confirm(`Remove profile "${p.name}"? This deletes its saved tokens.`)) {
          window.go.main.App.RemoveProfile(p.id).then(refreshProfiles);
        }
      });
      row.appendChild(removeBtn);
    }
    profilesListEl.appendChild(row);
  }
}

async function switchToProfile(id) {
  try {
    const err = await window.go.main.App.SwitchProfile(id);
    if (err) { alert('Switch failed: ' + err); return; }
  } catch (e) { alert('Switch failed: ' + e); }
  // Backend emits "profileSwitched" which clears state — no need to do
  // anything here on success.
  closeProfileMenu();
}

function openProfileMenu() {
  if (!profileMenuEl) return;
  profileMenuEl.replaceChildren();
  for (const p of cachedProfiles) {
    const item = el('div', { class: 'pm-item' + (p.active ? ' active' : '') });
    item.appendChild(el('span', {}, p.name));
    if (p.username) item.appendChild(el('span', { class: 'pm-tag' }, '@' + p.username));
    item.addEventListener('click', () => {
      if (!p.active) switchToProfile(p.id);
      else closeProfileMenu();
    });
    profileMenuEl.appendChild(item);
  }
  profileMenuEl.appendChild(el('div', { class: 'pm-sep' }));
  const manage = el('div', { class: 'pm-item pm-add' }, '⚙  Manage accounts…');
  manage.addEventListener('click', () => {
    closeProfileMenu();
    openSettings();
    // Switch to accounts tab
    document.querySelectorAll('.settings-tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === 'accounts'));
    document.querySelectorAll('.settings-pane').forEach(p => p.classList.toggle('active', p.dataset.pane === 'accounts'));
  });
  profileMenuEl.appendChild(manage);

  // Position under the button
  const rect = profileBtnEl.getBoundingClientRect();
  profileMenuEl.style.top = (rect.bottom + 4) + 'px';
  profileMenuEl.style.left = rect.left + 'px';
  profileMenuEl.classList.remove('hidden');
}
function closeProfileMenu() { if (profileMenuEl) profileMenuEl.classList.add('hidden'); }

if (profileBtnEl) {
  profileBtnEl.addEventListener('click', (e) => {
    e.stopPropagation();
    if (profileMenuEl.classList.contains('hidden')) openProfileMenu();
    else closeProfileMenu();
  });
}
document.addEventListener('click', (e) => {
  if (profileMenuEl && !profileMenuEl.classList.contains('hidden')) {
    if (!profileMenuEl.contains(e.target) && e.target !== profileBtnEl) closeProfileMenu();
  }
});

async function submitNewProfile() {
  let name = (newProfileNameEl && newProfileNameEl.value || '').trim();
  if (!name) {
    // Auto-pick a sensible default so an empty click still does
    // something — much better UX than silently no-op'ing.
    name = 'Account ' + (cachedProfiles.length + 1);
  }
  try {
    const id = await window.go.main.App.AddProfile(name);
    if (!id) {
      alert('AddProfile returned no id — backend may be stuck. Check log.');
      return;
    }
    if (newProfileNameEl) newProfileNameEl.value = '';
    await refreshProfiles();
    if (confirm(`Switch to "${name}" now? You'll need to log in to Twitch in the new profile.`)) {
      await switchToProfile(id);
    }
  } catch (e) {
    alert('Add failed: ' + e);
  }
}

if (addProfileBtn) {
  addProfileBtn.addEventListener('click', submitNewProfile);
}
if (newProfileNameEl) {
  newProfileNameEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitNewProfile();
    }
  });
}

// Clear chat + user list when backend signals a profile switch is in
// progress. The fresh "ready" event arrives moments later from the
// new profile's bootSequence.
function setupProfileSwitchedListener() {
  window.runtime.EventsOn('profileSwitched', () => {
    // Drop renders still pending for the old profile, and everything that
    // was resolved against the old profile's channel/roles/emotes.
    renderGen++;
    chatEl.replaceChildren();
    clearReplyTarget();
    // AutoMod queue belongs to the previous profile's channel.
    automodItems.clear();
    automodListEl.querySelectorAll('.automod-card').forEach((c) => c.remove());
    const amEmpty = automodListEl.querySelector('.automod-empty');
    if (amEmpty) amEmpty.classList.remove('hidden');
    renderAutomodBadge();
    roles = { mods: new Set(), vips: new Set(), bots: new Set(), broadcaster: '' };
    badgeCache.clear();
    badgeMiss.clear();
    // Old channel's emotes; the new profile's "ready" loads its map.
    emoteMapReq++;
    emoteMap = new Map();
    for (const k of Object.keys(roleBadgeUrls)) delete roleBadgeUrls[k];
    users.clear();
    userMessages.clear();
    userMessagesTotal = 0;
    activityLog.length = 0;
    renderActivity();
    refreshUserList();
    refreshProfiles();
  });
  // Backend fires activityReset alongside profileSwitched — treat
  // as belt-and-suspenders so the feed is guaranteed empty even if
  // ordering ever changes.
  window.runtime.EventsOn('activityReset', () => {
    activityLog.length = 0;
    renderActivity();
  });
}
whenRuntime(setupProfileSwitchedListener);

// === Chat stats pane ===
// The backend counts every viewer's chat lines per session and leaves
// bots out when the snapshot is taken (so bot-list edits apply to what
// was already counted). The pane polls only while it is visible.
const STATS_POLL_MS = 3000;
const statsPaneEl = document.querySelector('.sidebar-pane[data-side-pane="stats"]');
const statsTopEl = document.getElementById('statsTop');
const statsSummaryEl = document.getElementById('statsSummary');
let lastStats = null;
let statsReq = 0; // drops a slow reply that a newer request (or reset) overtook

function statsVisible() {
  return statsPaneEl.classList.contains('active') && !document.hidden;
}

async function refreshStats() {
  const req = ++statsReq;
  try {
    const snap = await window.go.main.App.GetChatStats();
    if (req !== statsReq) return;
    lastStats = snap;
    renderStats();
  } catch (e) {
    console.error('stats refresh failed', e);
  }
}

function renderStats() {
  const snap = lastStats;
  if (!snap) {
    statsTopEl.replaceChildren();
    statsSummaryEl.replaceChildren();
    return;
  }
  const top = Array.isArray(snap.top) ? snap.top : [];
  if (top.length === 0) {
    statsTopEl.replaceChildren(el('div', { class: 'stats-empty' }, i18n.t('statsEmpty')));
  } else {
    const max = Math.max(1, top[0].messages || 0);
    statsTopEl.replaceChildren(...top.map((c, i) => {
      const name = c.displayName || c.username;
      // Prefer the user-list entry: it carries the roles the card shows.
      const u = users.get(userKey(c.platform, c.username)) ||
        { userId: c.userId || '', username: c.username, displayName: name, platform: c.platform };
      const pct = Math.round((c.messages / max) * 100);
      const row = el('div', { class: 'stats-row' },
        el('span', { class: 'stats-rank' }, String(i + 1)),
        c.platform === 'youtube'
          ? el('span', { class: 'badge badge-yt' }, 'YT')
          : el('span', { class: 'badge badge-tw' }, 'TW'),
        el('span', { class: 'stats-name', title: name }, name),
        el('span', { class: 'stats-count' }, String(c.messages)),
        el('div', { class: 'stats-bar' }, el('div', { class: 'stats-bar-fill', style: 'width:' + pct + '%' })));
      row.onclick = () => openUserModal(u);
      return row;
    }));
  }
  const since = new Date(snap.since);
  const lines = [
    i18n.t('statsSummary', { msgs: snap.messages || 0, chatters: snap.chatters || 0 }),
    i18n.t('statsSince', { time: String(since.getHours()).padStart(2, '0') + ':' + String(since.getMinutes()).padStart(2, '0') }),
  ];
  if (snap.ignoredMessages > 0) lines.push(i18n.t('statsBotsHidden', { n: snap.ignoredMessages }));
  statsSummaryEl.replaceChildren(...lines.map((l) => el('div', null, l)));
}

document.querySelector('.sidebar-tab[data-side="stats"]').addEventListener('click', () => refreshStats());
document.addEventListener('visibilitychange', () => { if (statsVisible()) refreshStats(); });
document.getElementById('statsReset').addEventListener('click', async () => {
  statsReq++; // a poll already in flight must not paint the old numbers back
  try {
    await window.go.main.App.ResetChatStats();
  } catch (e) {
    console.error('stats reset failed', e);
  }
  refreshStats();
});
i18n.onLocaleChange(renderStats);
whenRuntime(() => {
  setInterval(() => { if (statsVisible()) refreshStats(); }, STATS_POLL_MS);
  // The backend resets the counts on a profile switch.
  window.runtime.EventsOn('profileSwitched', () => {
    statsReq++;
    lastStats = null;
    renderStats();
    if (statsVisible()) refreshStats();
  });
});

// Settings → General: users hidden from the stats (bots).
const statsIgnoredInput = document.getElementById('statsIgnoredInput');
const statsIgnoredStatus = document.getElementById('statsIgnoredStatus');
async function loadStatsIgnored() {
  try {
    const list = await window.go.main.App.GetStatsIgnoredUsers();
    statsIgnoredInput.value = Array.isArray(list) ? list.join(', ') : '';
  } catch (e) {
    console.error('load stats ignore list failed', e);
  }
}
whenRuntime(loadStatsIgnored);
document.getElementById('statsIgnoredSave').addEventListener('click', async () => {
  let err;
  try {
    err = await window.go.main.App.SetStatsIgnoredUsers(statsIgnoredInput.value);
  } catch (e) {
    err = String(e);
  }
  if (err) {
    statsIgnoredStatus.textContent = err;
    statsIgnoredStatus.style.color = '#ff6b6b';
    return;
  }
  await loadStatsIgnored();
  statsIgnoredStatus.textContent = i18n.t('statsIgnoredSaved');
  statsIgnoredStatus.style.color = '#7fdc7f';
  refreshStats();
});
// Initial hydrate (delayed so wails runtime is up).
setTimeout(refreshProfiles, 200);

if (settingsBtn) settingsBtn.addEventListener('click', openSettings);
if (settingsClose) settingsClose.addEventListener('click', closeSettings);
if (settingsDone) settingsDone.addEventListener('click', closeSettings);
settingsModalBg.addEventListener('click', (e) => { if (e.target === settingsModalBg) closeSettings(); });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !settingsModalBg.classList.contains('hidden')) closeSettings();
});

if (checkUpdateBtn) {
  checkUpdateBtn.addEventListener('click', async () => {
    updateStatusEl.textContent = 'Checking…';
    updateApplyRow.classList.add('hidden');
    pendingUpdateUrl = '';
    try {
      const res = await window.go.main.App.CheckUpdate();
      if (res.error) { updateStatusEl.textContent = 'Failed: ' + res.error; return; }
      if (!res.available) {
        updateStatusEl.textContent = 'Up to date (v' + (res.current || '?') + ')';
        return;
      }
      updateStatusEl.textContent = 'Update available: ' + (res.latest || '?');
      if (res.downloadUrl) {
        pendingUpdateUrl = res.downloadUrl;
        updateApplyRow.classList.remove('hidden');
      } else {
        updateStatusEl.textContent += ' — no Windows asset, see GitHub';
      }
    } catch (e) {
      updateStatusEl.textContent = 'Failed: ' + String(e);
    }
  });
}
if (applyUpdateBtn) {
  applyUpdateBtn.addEventListener('click', () => applyUpdateFlow(updateStatusEl, applyUpdateBtn, pendingUpdateUrl));
}
// === Per-message chat sound ===
// On every incoming chat message, optionally play either a user-supplied .wav
// (loaded once into a data URL via the backend so WebView2 can play it from
// the embedded asset origin) or a built-in oscillator beep. Throttled so a
// burst of messages can't melt the user's ears.
let chatSoundEnabled = false;
let chatSoundVolume = 0.6;
let chatSoundDataUrl = ''; // empty => use built-in oscillator
let chatSoundAudio = null; // pre-built Audio element when we have a data URL
let chatSoundLastPlayed = 0;
const CHAT_SOUND_MIN_INTERVAL_MS = 150;

function rebuildChatSoundAudio() {
  if (!chatSoundDataUrl) { chatSoundAudio = null; return; }
  try {
    chatSoundAudio = new Audio(chatSoundDataUrl);
    chatSoundAudio.preload = 'auto';
    chatSoundAudio.volume = chatSoundVolume;
  } catch (e) {
    console.error('chat sound audio init failed', e);
    chatSoundAudio = null;
  }
}

function playChatSound() {
  if (!chatSoundEnabled) return;
  const now = Date.now();
  if (now - chatSoundLastPlayed < CHAT_SOUND_MIN_INTERVAL_MS) return;
  chatSoundLastPlayed = now;
  if (chatSoundAudio) {
    try {
      // Clone so overlapping calls don't restart the same node.
      const a = chatSoundAudio.cloneNode();
      a.volume = chatSoundVolume;
      a.play().catch(() => {});
    } catch (e) {}
    return;
  }
  // Fallback: built-in short beep via Web Audio.
  try {
    const ctx = ensureBeepCtx();
    if (!ctx) return;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.frequency.value = 660;
    gain.gain.value = 0.06 * chatSoundVolume;
    osc.start();
    setTimeout(() => { osc.stop(); }, 80);
  } catch (e) {}
}

let beepCtx = null;
function ensureBeepCtx() {
  if (!beepCtx) {
    try { beepCtx = new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { return null; }
  }
  if (beepCtx.state === 'suspended') beepCtx.resume().catch(() => {});
  return beepCtx;
}
document.addEventListener('click', ensureBeepCtx, { once: true });
document.addEventListener('keydown', ensureBeepCtx, { once: true });

// Wire up settings UI
const chatSoundCheckbox = document.getElementById('chatSoundCheckbox');
const chatSoundPickBtn = document.getElementById('chatSoundPickBtn');
const chatSoundClearBtn = document.getElementById('chatSoundClearBtn');
const chatSoundFileLabel = document.getElementById('chatSoundFile');
const chatSoundVolumeInput = document.getElementById('chatSoundVolume');
const chatSoundVolumeLabel = document.getElementById('chatSoundVolumeLabel');
const chatSoundTestBtn = document.getElementById('chatSoundTestBtn');

// The label's text is runtime state, so it has no data-i18n (applyI18n would
// overwrite it on a language change); it is re-rendered via onLocaleChange.
let chatSoundFile = '';
function renderChatSoundFile() {
  if (chatSoundFileLabel) chatSoundFileLabel.textContent = chatSoundFile || i18n.t('builtInBeepLabel');
}
i18n.onLocaleChange(renderChatSoundFile);
renderChatSoundFile();

async function loadChatSoundConfig() {
  try {
    const c = await window.go.main.App.GetChatSoundConfig();
    chatSoundEnabled = !!c.enabled;
    chatSoundVolume = Math.max(0, Math.min(100, c.volume || 60)) / 100;
    if (chatSoundCheckbox) chatSoundCheckbox.checked = chatSoundEnabled;
    if (chatSoundVolumeInput) chatSoundVolumeInput.value = String(Math.round(chatSoundVolume * 100));
    if (chatSoundVolumeLabel) chatSoundVolumeLabel.textContent = String(Math.round(chatSoundVolume * 100));
    chatSoundFile = c.file || '';
    renderChatSoundFile();
    chatSoundDataUrl = c.file ? await window.go.main.App.LoadChatSoundData() : '';
    rebuildChatSoundAudio();
  } catch (e) {}
}
loadChatSoundConfig();

if (chatSoundCheckbox) {
  chatSoundCheckbox.addEventListener('change', () => {
    chatSoundEnabled = chatSoundCheckbox.checked;
    try { window.go.main.App.SetChatSoundEnabled(chatSoundEnabled); } catch (e) {}
  });
}
if (chatSoundPickBtn) {
  chatSoundPickBtn.addEventListener('click', async () => {
    try {
      const path = await window.go.main.App.PickChatSoundFile();
      if (path) {
        chatSoundFile = path;
        renderChatSoundFile();
        chatSoundDataUrl = await window.go.main.App.LoadChatSoundData();
        rebuildChatSoundAudio();
      }
    } catch (e) { alert('Pick failed: ' + e); }
  });
}
if (chatSoundClearBtn) {
  chatSoundClearBtn.addEventListener('click', async () => {
    try { await window.go.main.App.ClearChatSoundFile(); } catch (e) {}
    chatSoundDataUrl = '';
    chatSoundAudio = null;
    chatSoundFile = '';
    renderChatSoundFile();
  });
}
if (chatSoundVolumeInput) {
  chatSoundVolumeInput.addEventListener('input', () => {
    const v = parseInt(chatSoundVolumeInput.value, 10) || 0;
    chatSoundVolume = v / 100;
    if (chatSoundAudio) chatSoundAudio.volume = chatSoundVolume;
    if (chatSoundVolumeLabel) chatSoundVolumeLabel.textContent = String(v);
  });
  chatSoundVolumeInput.addEventListener('change', () => {
    const v = parseInt(chatSoundVolumeInput.value, 10) || 0;
    try { window.go.main.App.SetChatSoundVolume(v); } catch (e) {}
  });
}
if (chatSoundTestBtn) {
  chatSoundTestBtn.addEventListener('click', () => {
    const prev = chatSoundEnabled;
    chatSoundEnabled = true;
    chatSoundLastPlayed = 0; // bypass throttle
    playChatSound();
    chatSoundEnabled = prev;
  });
}

// === Timestamps toggle ===
function applyShowTimestamps(show) {
  document.body.classList.toggle('no-ts', !show);
}
const showTimestampsCheckbox = document.getElementById('showTimestampsCheckbox');
if (showTimestampsCheckbox) {
  showTimestampsCheckbox.addEventListener('change', () => {
    const show = showTimestampsCheckbox.checked;
    applyShowTimestamps(show);
    try { window.go.main.App.SetShowTimestamps(show); } catch (e) {}
  });
}

// === YouTube settings ===
const ytSaveBtn = document.getElementById('ytSaveBtn');
const ytStatus = document.getElementById('ytStatus');
const ytEnabledCheckbox = document.getElementById('ytEnabledCheckbox');
const ytHandleInput = document.getElementById('ytHandleInput');
// Runtime status text (no data-i18n, same reason as the sound label).
let ytStatusState = { kind: 'hint' };
function renderYtStatus() {
  if (!ytStatus) return;
  const st = ytStatusState;
  let color = '';
  if (st.kind === 'hint') ytStatus.textContent = i18n.t('ytStatus');
  else if (st.kind === 'saved') { ytStatus.textContent = i18n.t('ytSaved', { handle: st.handle }); color = '#7fdc7f'; }
  else if (st.kind === 'disabled') { ytStatus.textContent = i18n.t('ytDisabled'); color = '#7fdc7f'; }
  else { ytStatus.textContent = i18n.t('ytFailed', { err: st.err }); color = '#ff6b6b'; }
  ytStatus.style.color = color;
}
i18n.onLocaleChange(renderYtStatus);
renderYtStatus();
if (ytSaveBtn) {
  ytSaveBtn.addEventListener('click', async () => {
    const enabled = !!ytEnabledCheckbox.checked;
    const handle = ytHandleInput.value;
    try {
      const err = await window.go.main.App.SetYouTubeConfig(enabled, handle);
      if (err) {
        ytStatusState = { kind: 'failed', err: String(err) };
        renderYtStatus();
      } else {
        ytStatusState = enabled ? { kind: 'saved', handle: handle || '' } : { kind: 'disabled' };
        renderYtStatus();
        // Re-read so we get the normalized handle ("@" prepended etc.)
        try {
          const yt = await window.go.main.App.GetYouTubeConfig();
          if (yt) ytHandleInput.value = yt.channelHandle || '';
        } catch (e) {}
      }
    } catch (e) {
      ytStatusState = { kind: 'failed', err: String(e) };
      renderYtStatus();
    }
  });
}

// === Twitch login (device-code flow) ===
const authInfo = document.getElementById('authInfo');
const loginBtn = document.getElementById('loginBtn');
const logoutBtn = document.getElementById('logoutBtn');
const authHelp = document.getElementById('authHelp');
const authUrl = document.getElementById('authUrl');
const authCode = document.getElementById('authCode');

// authInfo has no data-i18n: its text depends on login state, so it is
// rendered from authState and re-rendered on language change.
let authState = { loggedIn: false, username: '' };
function renderAuthInfo() {
  if (!authInfo) return;
  authInfo.textContent = authState.loggedIn
    ? i18n.t('loggedInAs', { name: authState.username || '?' })
    : i18n.t('notLoggedIn');
}
function setLoggedInUI(loggedIn, username) {
  if (!authInfo) return;
  authState = { loggedIn: !!loggedIn, username: username || '' };
  renderAuthInfo();
  if (loggedIn) {
    loginBtn.classList.add('hidden');
    logoutBtn.classList.remove('hidden');
  } else {
    loginBtn.classList.remove('hidden');
    logoutBtn.classList.add('hidden');
  }
}
i18n.onLocaleChange(renderAuthInfo);
renderAuthInfo();

if (loginBtn) {
  loginBtn.addEventListener('click', async () => {
    loginBtn.disabled = true;
    loginBtn.textContent = 'Requesting…';
    try {
      const res = await window.go.main.App.StartLogin();
      if (res.error) {
        alert('Login failed: ' + res.error);
        loginBtn.disabled = false;
        loginBtn.textContent = 'Login';
        return;
      }
      authUrl.textContent = res.verificationUri;
      authUrl.onclick = () => window.go.main.App.OpenURL(res.verificationUri);
      authCode.textContent = res.userCode;
      authHelp.classList.remove('hidden');
      loginBtn.textContent = 'Waiting…';
      window.go.main.App.OpenURL(res.verificationUri);
    } catch (e) {
      alert('Login error: ' + e);
      loginBtn.disabled = false;
      loginBtn.textContent = 'Login';
    }
  });
}
if (logoutBtn) {
  logoutBtn.addEventListener('click', async () => {
    try { await window.go.main.App.Logout(); } catch (e) {}
    setLoggedInUI(false, '');
  });
}

// Backend tells us when device-code polling finished.
whenRuntime(() => {
  window.runtime.EventsOn('loginResult', (data) => {
    if (!data) return;
    if (data.error) {
      alert('Login failed: ' + data.error);
      authHelp.classList.add('hidden');
      loginBtn.disabled = false;
      loginBtn.textContent = 'Login';
      return;
    }
    if (data.success) {
      authHelp.classList.add('hidden');
      loginBtn.disabled = false;
      loginBtn.textContent = 'Login';
      setLoggedInUI(true, data.username);
    }
  });
  // Backend emits 'authExpired' when boot validate + refresh both
  // fail OR when we switch to a profile that has no Twitch token yet.
  // Auto-open settings and jump straight to the Twitch tab so the
  // Login button is one click away — no hunting through tabs.
  window.runtime.EventsOn('authExpired', () => {
    setLoggedInUI(false, '');
    if (settingsModalBg && settingsModalBg.classList.contains('hidden')) {
      openSettings();
    }
    document.querySelectorAll('.settings-tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === 'twitch'));
    document.querySelectorAll('.settings-pane').forEach(p => p.classList.toggle('active', p.dataset.pane === 'twitch'));
  });
});

if (autostartCheckbox) {
  autostartCheckbox.addEventListener('change', async () => {
    const want = autostartCheckbox.checked;
    let err = '';
    try {
      err = await window.go.main.App.SetAutostart(want);
    } catch (e) {
      err = String(e);
    }
    if (err) {
      autostartCheckbox.checked = !want; // revert UI on failure
      showAutostartHint(i18n.t('autostartError', { err }), true);
      return;
    }
    showAutostartHint('');
  });
}

// Hint under the autostart checkbox: Windows blocked the entry, or an
// error from the last change. Empty text hides it.
function showAutostartHint(text, isError) {
  const hintEl = document.getElementById('autostartHint');
  if (!hintEl) return;
  hintEl.textContent = text;
  hintEl.classList.toggle('hidden', !text);
  hintEl.classList.toggle('error', !!isError);
}

// === YouTube login (send support) ===
const ytAuthInfoEl = document.getElementById('ytAuthInfo');
const ytLoginBtn = document.getElementById('ytLoginBtn');
const ytLogoutBtn = document.getElementById('ytLogoutBtn');
// Status text is runtime state (no data-i18n); re-rendered on locale change.
let ytLoginState = 'unknown'; // 'unknown' | 'in' | 'out' | 'opening'
function renderYTLogin() {
  if (!ytAuthInfoEl) return;
  const s = ytLoginState;
  ytAuthInfoEl.textContent = s === 'in' ? i18n.t('ytConnected')
    : s === 'opening' ? i18n.t('ytLoginOpening')
    : s === 'out' ? i18n.t('ytNotConnected') : '';
  ytAuthInfoEl.style.color = s === 'in' ? '#4ade80' : s === 'opening' ? '#fbbf24' : '#ff5555';
  ytLoginBtn.classList.toggle('hidden', s === 'in');
  ytLogoutBtn.classList.toggle('hidden', s !== 'in');
}
i18n.onLocaleChange(renderYTLogin);
function setYTLogin(state) { ytLoginState = state; renderYTLogin(); }

if (ytLoginBtn && ytLogoutBtn) {
  ytLoginBtn.addEventListener('click', async () => {
    ytLoginBtn.disabled = true;
    setYTLogin('opening');
    try {
      const err = await window.go.main.App.StartYouTubeLogin();
      if (err) {
        alert('YouTube login failed: ' + err);
        setYTLogin('out');
      } else {
        setYTLogin('in');
      }
    } catch (e) {
      alert('YouTube login error: ' + e);
      setYTLogin('out');
    }
    ytLoginBtn.disabled = false;
  });
  ytLogoutBtn.addEventListener('click', async () => {
    try { await window.go.main.App.LogoutYouTube(); } catch (e) {}
    setYTLogin('out');
  });
}
whenRuntime(() => {
  window.runtime.EventsOn('youtubeLoginChanged', (data) => {
    setYTLogin(data && data.loggedIn ? 'in' : 'out');
  });
  window.go.main.App.HasYouTubeLogin().then((has) => setYTLogin(has ? 'in' : 'out')).catch(() => {});
});

// === Chat search (Ctrl+F) ===
// Filters the visible chat in place: non-matching rows are hidden, the
// match count is shown, Esc restores everything. New messages arriving
// while the search is open are filtered too.
// Syntax (space-separated, all terms must match, "!" negates a term):
//   free text             message text contains it (case-insensitive)
//   from:<user>           sent by that user
//   has:link|emote|gif    contains a link / emote / GIF
//   is:first-msg|returning|deleted|highlighted|redemption|sub|raid|
//      mention|watchstreak|system
const SEARCH_DEBOUNCE_MS = 120;
const searchState = { open: false, terms: [], timer: null, container: null };
const searchInputEl = el('input', { class: 'chat-search-input', type: 'text', spellcheck: 'false', autocomplete: 'off' });
const searchCountEl = el('span', { class: 'chat-search-count' }, '');
const searchCloseEl = el('span', { class: 'chat-search-close', title: 'Esc' }, '✕');
const searchBarEl = el('div', { class: 'chat-search hidden' },
  el('span', { class: 'chat-search-icon' }, '🔍'), searchInputEl, searchCountEl, searchCloseEl);

function renderSearchPlaceholder() { searchInputEl.placeholder = i18n.t('searchPlaceholder'); }
renderSearchPlaceholder();
if (i18n.onLocaleChange) i18n.onLocaleChange(() => { renderSearchPlaceholder(); if (searchState.open) applySearch(); });

function parseSearchQuery(q) {
  const terms = [];
  for (let tok of q.trim().split(/\s+/)) {
    if (!tok) continue;
    let neg = false;
    if (tok.length > 1 && tok[0] === '!') { neg = true; tok = tok.slice(1); }
    const m = /^(from|has|is):(.+)$/i.exec(tok);
    if (m) terms.push({ neg, kind: m[1].toLowerCase(), value: m[2].toLowerCase().replace(/^@/, '') });
    else terms.push({ neg, kind: 'text', value: tok.toLowerCase() });
  }
  return terms;
}

function searchTermMatches(row, t) {
  const text = row.textContent.toLowerCase();
  const type = row.dataset.type || '';
  switch (t.kind) {
    case 'from': return (row.dataset.user || '') === t.value;
    case 'has':
      if (t.value === 'link') return !!row.querySelector('a') || /https?:\/\/|www\./i.test(text);
      if (t.value === 'emote') return !!row.querySelector('img.emote');
      if (t.value === 'gif') return !!row.querySelector('img.chat-gif');
      return false;
    case 'is':
      switch (t.value) {
        case 'first-msg': case 'first': return row.classList.contains('first-msg');
        case 'returning': return row.classList.contains('returning-chatter');
        case 'deleted': return row.classList.contains('deleted');
        case 'highlighted': return row.classList.contains('highlighted-msg');
        case 'redemption': case 'reward': return type === 'redemption' || row.classList.contains('reward-msg');
        case 'sub': return type === 'sub' || type === 'giftsub';
        case 'raid': return type === 'raid';
        case 'watchstreak': case 'streak': return type === 'watchstreak';
        case 'system': return type === 'system' || type === 'join' || type === 'part' || !row.dataset.user;
        case 'mention': return searchIsMention(row, text);
        case 'reply': return !!row.querySelector('.reply-context');
        case 'powerup': return row.classList.contains('powerup-gigantify') || row.classList.contains('powerup-effect');
        case 'automod': return type === 'automod';
        default: return false;
      }
    default: return text.includes(t.value);
  }
}

function searchRowMatches(row) {
  for (const t of searchState.terms) {
    if (searchTermMatches(row, t) === t.neg) return false;
  }
  return true;
}

// Re-filters the whole current container (or clears the filter).
function applySearch() {
  const container = searchContainer();
  if (searchState.container && searchState.container !== container) clearSearchIn(searchState.container);
  searchState.container = container;
  if (!container) return;
  if (!searchState.open || searchState.terms.length === 0) {
    clearSearchIn(container);
    searchCountEl.textContent = '';
    return;
  }
  let n = 0;
  for (const row of container.querySelectorAll('.msg')) {
    const ok = searchRowMatches(row);
    row.classList.toggle('search-hidden', !ok);
    if (ok) n++;
  }
  searchCountEl.textContent = i18n.t('searchCount', { n });
  container.scrollTop = container.scrollHeight;
}

function clearSearchIn(container) {
  for (const row of container.querySelectorAll('.msg.search-hidden')) row.classList.remove('search-hidden');
}

// Called for every newly appended row.
function applySearchToRow(row, container) {
  if (!searchState.open || searchState.terms.length === 0 || container !== searchState.container) return;
  const ok = searchRowMatches(row);
  row.classList.toggle('search-hidden', !ok);
  if (ok) {
    const n = container.querySelectorAll('.msg:not(.search-hidden)').length;
    searchCountEl.textContent = i18n.t('searchCount', { n });
  }
}

function openSearch() {
  searchState.open = true;
  searchBarEl.classList.remove('hidden');
  searchInputEl.focus();
  searchInputEl.select();
  applySearch();
}

function closeSearch() {
  searchState.open = false;
  searchState.terms = [];
  searchInputEl.value = '';
  searchBarEl.classList.add('hidden');
  if (searchState.container) clearSearchIn(searchState.container);
  searchCountEl.textContent = '';
}

searchInputEl.addEventListener('input', () => {
  clearTimeout(searchState.timer);
  searchState.timer = setTimeout(() => {
    searchState.terms = parseSearchQuery(searchInputEl.value);
    applySearch();
  }, SEARCH_DEBOUNCE_MS);
});
searchInputEl.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeSearch(); }
});
searchCloseEl.addEventListener('click', closeSearch);
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
    e.preventDefault();
    openSearch();
  }
});

// streamerchat: one chat container; the bar sits above it in the panel.
chatEl.parentElement.insertBefore(searchBarEl, chatEl);
function searchContainer() { return chatEl; }
function searchIsMention(row, text) {
  const me = (authState && authState.username || '').toLowerCase();
  return !!me && row.dataset.user !== me && new RegExp('(^|[^a-z0-9_])@?' + me.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|[^a-z0-9_])').test(text);
}

// Gigantify an Emote: Twitch enlarges the LAST emote of the message.
// Use the largest CDN scale for it (3.0 = 112px source) so it stays sharp.
function applyGigantify(div, msg) {
  if (msg.powerUp !== 'gigantify') return;
  const emotes = div.querySelectorAll('img.emote');
  const last = emotes[emotes.length - 1];
  if (!last) return;
  last.classList.add('giant-emote');
  if (last.src.includes('static-cdn.jtvnw.net/emoticons/v2/')) last.src = last.src.replace(/\/2\.0$/, '/3.0');
}

// === Reply threads ===
// Messages that answer another message get a "↪ @user: original" line
// (click jumps to the original if it's still in the chat). Hovering a
// Twitch message shows a ↩ button; the next message is then sent as a
// reply (chip above the input, ✕ or Esc cancels).
let replyTarget = null; // { id, user, text, channel }
const replyChipEl = el('div', { class: 'reply-chip hidden' });
inputEl.closest('.input-row').parentElement.insertBefore(replyChipEl, inputEl.closest('.input-row'));

function setReplyTarget(t) { replyTarget = t; renderReplyChip(); inputEl.focus(); }
function clearReplyTarget() { replyTarget = null; renderReplyChip(); }
function renderReplyChip() {
  if (!replyTarget) { replyChipEl.classList.add('hidden'); replyChipEl.replaceChildren(); return; }
  const x = el('span', { class: 'reply-chip-close', title: 'Esc' }, '✕');
  x.addEventListener('click', clearReplyTarget);
  replyChipEl.replaceChildren(
    el('span', { class: 'reply-chip-label' }, '↩ ' + i18n.t('replyingTo', { user: replyTarget.user })),
    el('span', { class: 'reply-chip-text' }, replyTarget.text), x);
  replyChipEl.classList.remove('hidden');
}
if (i18n.onLocaleChange) i18n.onLocaleChange(renderReplyChip);

// Context line on a reply. Inserted first, so marker labels (inserted
// later at the top) end up above it.
function addReplyContext(div, msg) {
  if (!msg.replyParentUser && !msg.replyParentId) return;
  const body = msg.replyParentBody || '';
  const ctx = el('div', { class: 'reply-context', title: body },
    '↪ @' + (msg.replyParentUser || '?') + (body ? ': ' + body : ''));
  if (msg.replyParentId) ctx.addEventListener('click', () => jumpToMessage(div.parentElement, msg.replyParentId));
  div.insertBefore(ctx, div.firstChild);
}

// ↩ button at the end of a Twitch chat message.
function addReplyButton(div, msg) {
  if (msg.platform !== 'twitch' || !msg.id || msg.historical) return;
  const b = el('span', { class: 'reply-btn', title: i18n.t('reply') }, '↩');
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    setReplyTarget({ id: msg.id, user: msg.displayName || msg.username || '?', text: msg.text || '', channel: msg.channel });
  });
  div.appendChild(b);
}

function jumpToMessage(container, id) {
  if (!container) return;
  for (const row of container.querySelectorAll('.msg')) {
    if (row.dataset.msgId === id) {
      row.scrollIntoView({ block: 'center', behavior: 'smooth' });
      row.classList.add('flash');
      setTimeout(() => row.classList.remove('flash'), 1600);
      return;
    }
  }
}

// === AutoMod queue ===
// Messages AutoMod held for review (EventSub automod.message.hold) appear
// as a card in chat AND in the sidebar's AutoMod tab, each with
// Approve / Deny (App.AutoModAction → Helix). automod.message.update
// resolves them everywhere — also when another moderator acted or the
// message expired. Resolved entries stay visible (greyed) with the result.
const AUTOMOD_LIST_MAX = 200;
const automodListEl = document.getElementById('automodList');
const automodBadgeEl = document.getElementById('automodBadge');
const automodItems = new Map(); // messageId -> { status, views: [elements] }

function automodPendingCount() {
  let n = 0;
  for (const it of automodItems.values()) if (it.status === 'pending') n++;
  return n;
}
function renderAutomodBadge() {
  const n = automodPendingCount();
  automodBadgeEl.textContent = String(n);
  automodBadgeEl.classList.toggle('hidden', n === 0);
}

function automodReasonText(h) {
  if (h.reason === 'blocked_term') return i18n.t('automodBlockedTerm');
  if (h.reason === 'blocked_link') return i18n.t('automodBlockedLink');
  const cat = h.category ? String(h.category) : 'AutoMod';
  return h.level ? `${cat} · ${i18n.t('automodLevel', { n: h.level })}` : cat;
}

// One card element; used both in chat and in the sidebar list.
function buildAutomodCard(h, inChat) {
  const card = el('div', { class: 'automod-card' + (inChat ? ' msg automod-in-chat' : '') });
  if (inChat) { card.dataset.type = 'automod'; card.dataset.user = (h.login || '').toLowerCase(); }
  card.appendChild(el('div', { class: 'automod-head' },
    el('span', { class: 'automod-shield' }, '🛡 '),
    el('span', { class: 'automod-title' }, i18n.t('automodHeld', { user: h.user || h.login || '?' })),
    el('span', { class: 'automod-reason' }, automodReasonText(h))));
  card.appendChild(el('div', { class: 'automod-text' }, h.text || ''));
  const actions = el('div', { class: 'automod-actions' });
  const allow = el('button', { class: 'btn automod-allow' }, '✓ ' + i18n.t('automodAllow'));
  const deny = el('button', { class: 'btn automod-deny' }, '✕ ' + i18n.t('automodDeny'));
  const act = async (ok) => {
    allow.disabled = deny.disabled = true;
    let err = '';
    try { err = await window.go.main.App.AutoModAction(h.messageId, ok); } catch (e) { err = String(e); }
    if (err) {
      allow.disabled = deny.disabled = false;
      actions.dataset.error = err;
      actions.title = err;
      enqueueRender({ type: 'system', platform: 'twitch', timestamp: Date.now(), text: 'AutoMod: ' + err });
      return;
    }
    resolveAutomod(h.messageId, ok ? 'approved' : 'denied', '');
  };
  allow.addEventListener('click', () => act(true));
  deny.addEventListener('click', () => act(false));
  actions.append(allow, deny);
  card.appendChild(actions);
  return card;
}

function addAutomodHold(h) {
  if (!h || !h.messageId || automodItems.has(h.messageId)) return;
  const sideCard = buildAutomodCard(h, false);
  const chatCard = buildAutomodCard(h, true);
  automodItems.set(h.messageId, { status: 'pending', views: [sideCard, chatCard] });
  const empty = automodListEl.querySelector('.automod-empty');
  if (empty) empty.classList.add('hidden');
  automodListEl.insertBefore(sideCard, automodListEl.firstChild); // newest on top
  while (automodListEl.querySelectorAll('.automod-card').length > AUTOMOD_LIST_MAX) {
    const last = [...automodListEl.querySelectorAll('.automod-card')].pop();
    for (const [id, it] of automodItems) if (it.views[0] === last) automodItems.delete(id);
    last.remove();
  }
  // Append through the render chain so the card lands in arrival order
  // relative to chat messages that are still being rendered.
  const gen = renderGen;
  renderChain = renderChain.then(() => {
    if (gen !== renderGen) return;
    chatEl.appendChild(chatCard);
    applySearchToRow(chatCard, chatEl);
    trimAndScroll();
  });
  renderAutomodBadge();
}

function resolveAutomod(messageId, status, moderator) {
  const it = automodItems.get(messageId);
  if (!it || it.status !== 'pending') return;
  it.status = status;
  const label = status === 'approved' ? '✓ ' + i18n.t('automodApproved')
    : status === 'denied' ? '✕ ' + i18n.t('automodDenied')
    : '⌛ ' + i18n.t('automodExpired');
  for (const v of it.views) {
    v.classList.add('automod-resolved', 'automod-' + status);
    const actions = v.querySelector('.automod-actions');
    if (actions) actions.replaceChildren(el('span', { class: 'automod-result' }, label + (moderator ? ' · ' + moderator : '')));
  }
  renderAutomodBadge();
}

whenRuntime(() => {
  window.runtime.EventsOn('automodHold', addAutomodHold);
  window.runtime.EventsOn('automodUpdate', (u) => {
    if (u && u.messageId) resolveAutomod(u.messageId, u.status || 'expired', u.moderator || '');
  });
});

// === Emote picker + ":name" Tab completion ===
// A 😀 button next to the input opens a searchable grid of the emotes
// usable here (Twitch channel + global, 7TV / BTTV / FFZ channel sets and
// globals; from App.GetEmotePicker). Clicking inserts the name at the
// cursor. Typing ":ke" + Tab completes emote names (Tab again cycles).
const EMOTE_PICKER_CACHE_MS = 5 * 60 * 1000;
const EMOTE_COMPLETE_MIN = 2; // characters after ":" before Tab completes
const emotePickerCache = new Map(); // key -> { at, sections }
const emotePicker = { open: false, key: null, sections: [], complete: null };

const emotePickerBtn = el('button', { class: 'emote-picker-btn', type: 'button', title: 'Emotes' }, '😀');
inputEl.parentElement.insertBefore(emotePickerBtn, inputEl);
const emoteSearchEl = el('input', { class: 'emote-picker-search', type: 'text', autocomplete: 'off', spellcheck: 'false' });
const emoteGridEl = el('div', { class: 'emote-picker-grid' });
const emotePickerEl = el('div', { class: 'emote-picker hidden' }, emoteSearchEl, emoteGridEl);
document.body.appendChild(emotePickerEl);

async function loadEmotePicker() {
  const key = 'self';
  const hit = emotePickerCache.get(key);
  if (hit && Date.now() - hit.at < EMOTE_PICKER_CACHE_MS) return hit.sections;
  let sections = [];
  try { sections = (await window.go.main.App.GetEmotePicker()) || []; } catch (e) { console.error('emote picker', e); }
  emotePickerCache.set(key, { at: Date.now(), sections });
  return sections;
}

function emoteSectionTitle(s) {
  const src = { twitch: 'Twitch', '7tv': '7TV', bttv: 'BTTV', ffz: 'FFZ' }[s.source] || s.source;
  return src + ' · ' + (s.scope === 'channel' ? i18n.t('emoteScopeChannel') : i18n.t('emoteScopeGlobal'));
}

function renderEmotePicker() {
  const q = emoteSearchEl.value.trim().toLowerCase();
  const nodes = [];
  for (const s of emotePicker.sections) {
    const list = q ? s.emotes.filter((e) => e.name.toLowerCase().includes(q)) : s.emotes;
    if (!list.length) continue;
    nodes.push(el('div', { class: 'emote-picker-title' }, emoteSectionTitle(s) + ' (' + list.length + ')'));
    const grid = el('div', { class: 'emote-picker-row' });
    for (const e of list) {
      const b = el('button', { class: 'emote-picker-item', type: 'button', title: e.name },
        el('img', { src: e.url, alt: e.name, loading: 'lazy' }));
      b.addEventListener('click', () => insertEmoteName(e.name));
      grid.appendChild(b);
    }
    nodes.push(grid);
  }
  if (!nodes.length) {
    nodes.push(el('div', { class: 'emote-picker-empty' }, emotePicker.sections.length ? i18n.t('emoteNoMatch') : i18n.t('emotePickerEmpty')));
  }
  emoteGridEl.replaceChildren(...nodes);
}

async function openEmotePicker() {
  emotePicker.open = true;
  emoteSearchEl.placeholder = i18n.t('emoteSearch');
  emoteSearchEl.value = '';
  emoteGridEl.replaceChildren(el('div', { class: 'emote-picker-empty' }, i18n.t('tabPreviewLoading')));
  positionEmotePicker();
  emotePickerEl.classList.remove('hidden');
  emoteSearchEl.focus();
  emotePicker.key = 'self';
  emotePicker.sections = await loadEmotePicker();
  if (emotePicker.open) renderEmotePicker();
}
function closeEmotePicker() {
  emotePicker.open = false;
  emotePickerEl.classList.add('hidden');
}
function positionEmotePicker() {
  const r = inputEl.closest('.input-row').getBoundingClientRect();
  emotePickerEl.style.bottom = (window.innerHeight - r.top + 6) + 'px';
  emotePickerEl.style.left = Math.max(8, r.left) + 'px';
}

function insertEmoteName(name) {
  const input = inputEl;
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? start;
  const before = input.value.slice(0, start);
  const after = input.value.slice(end);
  const pre = before && !/\s$/.test(before) ? ' ' : '';
  const post = after.startsWith(' ') ? '' : ' ';
  input.value = before + pre + name + post + after;
  const caret = (before + pre + name + post).length;
  input.focus();
  input.setSelectionRange(caret, caret);
}

emotePickerBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (emotePicker.open) closeEmotePicker(); else openEmotePicker();
});
emoteSearchEl.addEventListener('input', renderEmotePicker);
emoteSearchEl.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeEmotePicker(); inputEl.focus(); }
});
document.addEventListener('mousedown', (e) => {
  if (emotePicker.open && !emotePickerEl.contains(e.target) && e.target !== emotePickerBtn) closeEmotePicker();
});
window.addEventListener('resize', () => { if (emotePicker.open) positionEmotePicker(); });

// ":name" + Tab completion. Runs after the app's own Tab handlers and only
// acts if none of them handled the key (defaultPrevented).
inputEl.addEventListener('keydown', async (e) => {
  if (e.key !== 'Tab') { if (e.key !== 'Shift') emotePicker.complete = null; return; }
  if (e.defaultPrevented) return;
  const input = inputEl;
  const st = emotePicker.complete;
  if (st && input.value === st.applied) {
    e.preventDefault();
    st.index = (st.index + (e.shiftKey ? -1 : 1) + st.matches.length) % st.matches.length;
    applyEmoteCompletion(st);
    return;
  }
  const caret = input.selectionStart ?? input.value.length;
  const m = /(^|\s):([^\s:]+)$/.exec(input.value.slice(0, caret));
  if (!m || m[2].length < EMOTE_COMPLETE_MIN) return;
  e.preventDefault();
  const prefix = m[2].toLowerCase();
  const names = [...new Set((await loadEmotePicker()).flatMap((s) => s.emotes.map((x) => x.name)))];
  const starts = names.filter((n) => n.toLowerCase().startsWith(prefix));
  const contains = names.filter((n) => !n.toLowerCase().startsWith(prefix) && n.toLowerCase().includes(prefix));
  const matches = [...starts.sort(), ...contains.sort()];
  if (!matches.length) return;
  emotePicker.complete = { start: caret - m[2].length - 1, end: caret, matches, index: 0, applied: '' };
  applyEmoteCompletion(emotePicker.complete);
});
function applyEmoteCompletion(st) {
  const input = inputEl;
  const pick = st.matches[st.index] + ' ';
  input.value = input.value.slice(0, st.start) + pick + input.value.slice(st.end);
  st.end = st.start + pick.length;
  st.applied = input.value;
  input.setSelectionRange(st.end, st.end);
}

// Boot runner (keep at the very END of the file so every whenRuntime()
// registration above is queued): wait for the Wails runtime + bindings,
// register all listeners, then tell the backend to flush its buffered
// startup events.
(function bootFrontend() {
  if (!window.runtime || !window.runtime.EventsOn || !window.go || !window.go.main) {
    setTimeout(bootFrontend, 50);
    return;
  }
  for (const fn of runtimeReadyCallbacks) {
    try { fn(); } catch (e) { console.error('listener setup failed', e); }
  }
  window.go.main.App.FrontendReady().catch((e) => console.error('FrontendReady failed', e));
})();
