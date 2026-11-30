const $ = (sel) => document.querySelector(sel);
const grid = $('#grid');
const empty = $('#empty');
const logBody = $('#log');
const chipsEl = $('#chips');
const toasts = $('#toasts');

const state = {
  status: null,
  shop: null,
  progress: null,
  filter: 'all',
  search: '',
  connected: false,
  rendered: new Map(),
  prevStatus: new Map(),
  hideProgressTimer: null,
  realName: null,
  mask: null,
  tipShown: false,
};

const FILTERS = [
  { id: 'all', label: 'All', test: () => true },
  { id: 'free', label: 'Free', test: (o) => ['free', 'failed', 'working'].includes(o.status) },
  { id: 'claimed', label: 'Claimed', test: (o) => o.status === 'claimed' },
  { id: 'owned', label: 'Owned', test: (o) => o.status === 'owned' },
  { id: 'paid', label: 'Paid', test: (o) => ['paid', 'realmoney'].includes(o.status) },
  { id: 'other', label: 'Other', test: (o) => ['excluded', 'expired'].includes(o.status) },
];

const fmt = (n) => (n === null || n === undefined ? '–' : Number(n).toLocaleString('en-US'));
const fmtDate = (iso) => {
  if (!iso) return null;
  const d = new Date(iso);
  const opts = { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' };
  if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
  return d.toLocaleString(undefined, opts);
};
const fmtDuration = (ms) => {
  if (ms <= 0) return '0:00';
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
};
const timeStr = (t) => new Date(t).toLocaleTimeString(undefined, { hour12: false });

// ---------- toasts ----------
function toast(msg, type = 'info', ms = 4200) {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = maskText(msg);
  toasts.appendChild(el);
  setTimeout(() => {
    el.classList.add('leaving');
    setTimeout(() => el.remove(), 320);
  }, ms);
}

// ---------- privacy ----------
// Press and hold the username (or right-click it) to blur it or sail under a pirate alias.
function wirePrivacyMenu(em, s) {
  if (!em) return;
  let timer = null;
  const open = (x, y) => openPrivacyMenu(s, x, y);
  em.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    timer = setTimeout(() => {
      timer = null;
      const r = em.getBoundingClientRect();
      open(r.left, r.bottom + 6);
    }, 500);
  });
  const cancel = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  em.addEventListener('pointerup', cancel);
  em.addEventListener('pointerleave', cancel);
  em.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    open(e.clientX, e.clientY);
  });
}

function openPrivacyMenu(s, x, y) {
  const menu = $('#privacyMenu');
  const current = s.settings?.privacy || 'real';
  menu.innerHTML = '';
  const option = (label, value, active) => {
    const b = document.createElement('button');
    b.className = `pm-item${active ? ' active' : ''}`;
    b.innerHTML = `<span>${label}</span>${active ? '<i>✓</i>' : ''}`;
    b.onclick = () => {
      closePrivacyMenu();
      api('/api/settings', { privacy: value }).catch((err) => toast(err.message, 'error'));
    };
    menu.appendChild(b);
  };
  option('Show real name', 'real', current === 'real');
  option('Blur my name', 'blur', current === 'blur');
  option('Pirate alias', 'pirate', current === 'pirate');
  if (current === 'pirate') {
    const b = document.createElement('button');
    b.className = 'pm-item';
    b.innerHTML = '<span>Shuffle a new alias</span><i>↻</i>';
    b.onclick = () => {
      closePrivacyMenu();
      api('/api/settings', { regenerateAlias: true }).then((st) => toast(`Now sailing as ${st.alias}.`, 'info')).catch((err) => toast(err.message, 'error'));
    };
    menu.appendChild(b);
  }
  menu.classList.remove('hidden');
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(x, window.innerWidth - rect.width - 12)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - rect.height - 12)}px`;
  setTimeout(() => document.addEventListener('pointerdown', outsideClose, { once: true }), 0);
}

function outsideClose(e) {
  if (!$('#privacyMenu').contains(e.target)) closePrivacyMenu();
  else document.addEventListener('pointerdown', outsideClose, { once: true });
}

function closePrivacyMenu() {
  $('#privacyMenu').classList.add('hidden');
}

function maskText(text) {
  const name = state.realName;
  if (!state.mask || !name) return text;
  return String(text).split(name).join(state.mask);
}

// ---------- log ----------
function addLog(entry, animate = true) {
  const stick = logBody.scrollHeight - logBody.scrollTop - logBody.clientHeight < 40;
  const placeholder = logBody.querySelector('.log-empty');
  if (placeholder) placeholder.remove();
  const line = document.createElement('div');
  line.className = `line l-${entry.level || 'info'}`;
  if (!animate) line.style.animation = 'none';
  const time = document.createElement('time');
  time.textContent = timeStr(entry.t);
  const span = document.createElement('span');
  span.textContent = maskText(entry.msg);
  line.append(time, span);
  logBody.appendChild(line);
  while (logBody.children.length > 300) logBody.firstChild.remove();
  if (stick) logBody.scrollTop = logBody.scrollHeight;
}

// ---------- status / hero ----------
function renderStatus() {
  const s = state.status;
  if (!s) return;
  const auth = s.auth?.state;
  const acc = s.account;
  const title = $('#heroTitle');
  const sub = $('#heroSub');
  const running = !!s.run;
  const assure = $('#heroAssure');
  const chip = (icon, text, gold = false) => `<span${gold ? ' class="gold"' : ''}>${icon}${escapeHtml(text)}</span>`;
  const ICONS = {
    lock: '<svg viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="10" rx="2" fill="none" stroke="currentColor" stroke-width="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4" fill="none" stroke="currentColor" stroke-width="2"/></svg>',
    bolt: '<svg viewBox="0 0 24 24"><path d="M13 2 4 14h7l-1 8 9-12h-7l1-8Z" fill="currentColor"/></svg>',
    clock: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 7v5l3 2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
    box: '<svg viewBox="0 0 24 24"><path d="M12 2 2 7l10 5 10-5-10-5Zm-10 10 10 5 10-5M2 17l10 5 10-5" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>',
  };

  if (auth === 'ok') {
    const until = fmtDate(acc?.pirateUntil);
    const tokens = acc?.delilah ? Object.keys(acc.delilah) : [];
    const privacy = s.settings?.privacy || 'real';
    const realName = acc?.displayName || 'pirate';
    const shown = privacy === 'pirate' ? s.settings?.alias || 'Pirate' : realName;
    title.innerHTML = `<em class="${privacy === 'blur' ? 'blurred' : ''}" title="${privacy === 'real' ? 'Hold to hide your name' : 'Hold to change privacy'}">${escapeHtml(shown)}</em>`;
    wirePrivacyMenu(title.querySelector('em'), s);
    state.realName = realName;
    state.mask = privacy === 'pirate' ? (s.settings?.alias || 'Pirate') : privacy === 'blur' ? '••••••' : null;
    if (!state.tipShown) {
      state.tipShown = true;
      setTimeout(() => toast('Press and hold your name to blur it or sail under a pirate alias.', 'info', 7000), 800);
    }
    sub.innerHTML = until
      ? `Pirate Shop is <strong>active</strong> until <strong>${until}</strong>. <span class="pill">${fmt(s.counts.free)} free</span> items are up for grabs right now.`
      : `You're logged in, but there's no active Pirate Shop window on this account. The tool only ever claims stuff that costs 0 V-Bucks, so nothing gets spent.`;
    let chips = '';
    if (tokens.length) {
      const t = acc.delilah[tokens[0]];
      chips += chip(ICONS.clock, `${tokens[0]} token: ${fmtDate(t.startDate)} to ${fmtDate(t.endDate)}`, true);
    }
    if (until) chips += chip(ICONS.box, 'Bundles go first, 3 to 7 s between claims');
    if (s.rateLimitedUntil) chips += chip(ICONS.clock, `Cooling down after a rate limit, retrying around ${new Date(s.rateLimitedUntil).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`, true);
    assure.innerHTML = chips;
  } else if (auth === 'logged_out') {
    title.textContent = 'Log in to start';
    sub.innerHTML = `Hit <strong>Log in</strong> below and a sign-in window opens for your Epic Games account (2FA is supported too!).`;
    assure.innerHTML = chip(ICONS.lock, 'Epic Games session stays only on this PC') + chip(ICONS.bolt, 'Claims go straight from this PC to the Epic Games API');
    state.realName = null;
    state.mask = null;
  } else {
    title.textContent = 'One sec';
    sub.textContent = 'Talking to the local server...';
    assure.innerHTML = '';
  }

  const c = s.counts || {};
  $('#statTotal').textContent = fmt(c.total);
  $('#statFree').textContent = fmt(c.free);
  $('#statClaimed').textContent = fmt(c.claimed);
  $('#statOwned').textContent = fmt(c.owned);
  $('#freeBadge').textContent = fmt(c.free);

  const redeem = $('#redeemAll');
  redeem.disabled = running || auth !== 'ok' || !c.free;
  redeem.classList.toggle('working', running);
  $('#stopBtn').classList.toggle('hidden', !running);

  const loginBtn = $('#loginBtn');
  const logoutBtn = $('#logoutBtn');
  loginBtn.classList.toggle('hidden', auth === 'ok' && !s.loginBusy);
  logoutBtn.classList.toggle('hidden', auth !== 'ok');
  loginBtn.disabled = !!s.loginBusy;
  loginBtn.classList.toggle('working', !!s.loginBusy);
  $('#loginLabel').textContent = s.loginBusy ? 'Waiting for login...' : s.session?.exists && auth === 'logged_out' ? 'Log in again' : 'Log in';

  $('#autoToggle').checked = !!s.settings?.auto;
  $('#interval').value = String(s.settings?.intervalMinutes || 360);
  $('#manual').classList.toggle('hidden', auth === 'ok');
  renderChips();
}

function renderChips() {
  const offers = state.shop?.offers || [];
  chipsEl.innerHTML = '';
  for (const f of FILTERS) {
    const count = offers.filter(f.test).length;
    const b = document.createElement('button');
    b.className = `chip${state.filter === f.id ? ' active' : ''}`;
    b.innerHTML = `${f.label}<em>${count}</em>`;
    b.onclick = () => {
      state.filter = f.id;
      renderChips();
      renderShop();
    };
    chipsEl.appendChild(b);
  }
}

// ---------- shop grid ----------
function visibleOffers() {
  const offers = state.shop?.offers || [];
  const f = FILTERS.find((x) => x.id === state.filter) || FILTERS[0];
  const q = state.search.trim().toLowerCase();
  return offers.filter((o) => {
    if (!f.test(o)) return false;
    if (!q) return true;
    return `${o.title} ${o.type} ${(o.sections || []).join(' ')}`.toLowerCase().includes(q);
  });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function badgeFor(o) {
  switch (o.status) {
    case 'owned': return { text: 'OWNED', cls: 'muted' };
    case 'paid': return { text: `${fmt(o.finalPrice)} VB`, cls: 'muted' };
    case 'realmoney': return { text: 'REAL $', cls: 'muted' };
    case 'excluded': return { text: 'EXCLUDED', cls: 'muted' };
    case 'expired': return { text: 'GONE', cls: 'muted' };
    case 'failed': return { text: 'FAILED', cls: 'red' };
    default: return { text: 'FREE', cls: '' };
  }
}

function makeTile(o, index, isNew) {
  const el = document.createElement('article');
  el.className = 'tile enter';
  el.style.animationDelay = `${Math.min(index * 35, 700)}ms`;
  el.style.setProperty('--c1', o.color1);
  el.style.setProperty('--c2', o.color2);
  el.dataset.id = o.offerId;

  const media = document.createElement('div');
  media.className = 'tile-media';
  if (o.image) {
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = o.title;
    img.addEventListener('error', () => img.classList.add('hidden'));
    img.src = '/img?u=' + encodeURIComponent(o.image);
    media.appendChild(img);
  } else {
    const ph = document.createElement('div');
    ph.className = 'tile-placeholder';
    ph.innerHTML = '<svg viewBox="0 0 24 24"><path d="M12 2 2 7l10 5 10-5-10-5Zm-10 10 10 5 10-5M2 17l10 5 10-5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>';
    media.appendChild(ph);
  }
  const type = document.createElement('div');
  type.className = 'tile-type';
  type.textContent = o.type;
  const badge = document.createElement('div');
  badge.className = 'badge';
  media.append(type, badge);

  const body = document.createElement('div');
  body.className = 'tile-body';
  const h = document.createElement('h4');
  h.textContent = o.title;
  const meta = document.createElement('div');
  meta.className = 'tile-meta';
  const section = document.createElement('span');
  section.className = 'section';
  section.textContent = (o.sections || [])[0] || '';
  const price = document.createElement('span');
  price.className = 'price';
  meta.append(section, price);
  const reason = document.createElement('div');
  reason.className = 'reason';
  const claim = document.createElement('button');
  claim.className = 'claim';
  claim.textContent = o.status === 'failed' ? 'Retry' : 'Claim';
  claim.onclick = (e) => {
    e.stopPropagation();
    claimItem(o.offerId);
  };
  body.append(h, meta, reason, claim);

  const overlay = document.createElement('div');
  overlay.className = 'overlay';
  const ring = document.createElement('div');
  ring.className = 'ring';
  overlay.append(ring, document.createElement('span'));

  el.append(media, body, overlay);
  el._parts = { badge, price, reason, claim, overlay, ring };
  return el;
}

function updateTile(el, o) {
  const parts = el._parts;
  const was = state.prevStatus.get(o.offerId);
  el.dataset.status = o.status;

  const b = badgeFor(o);
  parts.badge.textContent = b.text;
  parts.badge.className = `badge ${b.cls}`;
  parts.badge.classList.toggle('hidden', o.status === 'claimed');

  parts.price.textContent = ['free', 'working', 'claimed', 'failed'].includes(o.status)
    ? 'Free'
    : o.status === 'owned'
      ? 'In locker'
      : o.status === 'paid'
        ? `${fmt(o.finalPrice)} V-Bucks`
        : o.status === 'realmoney' ? 'Real money' : o.status === 'excluded' ? 'Not included' : 'Unavailable';
  parts.price.classList.toggle('free', ['free', 'working', 'claimed', 'failed'].includes(o.status));

  parts.reason.textContent = o.status === 'failed' ? o.reason || 'Failed last attempt' : o.status === 'excluded' ? 'Excluded from Pirate Shop' : '';

  const running = !!state.status?.run;
  const canClaim = ['free', 'failed'].includes(o.status) && !running && state.status?.auth?.state === 'ok';
  parts.claim.classList.toggle('hidden', !canClaim);
  parts.claim.disabled = running;

  parts.overlay.className = 'overlay';
  if (o.status === 'claimed') {
    parts.overlay.classList.add('claimed', 'show');
    parts.ring.innerHTML = '<svg viewBox="0 0 24 24"><path d="M5 12.5 10 17.5 19 7" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    parts.overlay.lastElementChild.textContent = 'Claimed';
    if (was && was !== 'claimed') {
      parts.ring.style.animation = 'none';
      void parts.ring.offsetWidth;
      parts.ring.style.animation = '';
    }
  } else if (o.status === 'working') {
    parts.overlay.classList.add('working', 'show');
    parts.ring.innerHTML = '';
    parts.overlay.lastElementChild.textContent = 'Claiming...';
  }
  state.prevStatus.set(o.offerId, o.status);
}

function renderShop() {
  const offers = visibleOffers();
  const ids = new Set(offers.map((o) => o.offerId));
  for (const [id, el] of state.rendered) {
    if (!ids.has(id)) {
      el.remove();
      state.rendered.delete(id);
    }
  }
  let freshIndex = 0;
  for (const o of offers) {
    let el = state.rendered.get(o.offerId);
    if (!el) {
      el = makeTile(o, freshIndex++, true);
      state.rendered.set(o.offerId, el);
    }
    updateTile(el, o);
    grid.appendChild(el);
  }
  const none = offers.length === 0;
  empty.classList.toggle('hidden', !none);
  if (none) {
    const s = state.status;
    $('#emptyText').textContent = !state.shop
      ? s?.auth?.state === 'logged_out' ? 'Log in to load the Item Shop.' : 'Loading the Item Shop…'
      : state.search ? `No items match "${state.search}".` : 'Nothing in this list.';
  }
  renderChips();
}

function markWorking(offerId) {
  const el = state.rendered.get(offerId);
  if (!el) return;
  const o = state.shop?.offers.find((x) => x.offerId === offerId);
  if (!o) return;
  updateTile(el, { ...o, status: 'working' });
}

// ---------- progress ----------
function renderProgress(p = state.progress) {
  const bar = $('#progress');
  const running = state.status?.run;
  if (!p && !running) {
    bar.classList.add('hidden');
    return;
  }
  const r = p || running;
  bar.classList.remove('hidden');
  const pct = r.total ? Math.round((r.done / r.total) * 100) : 0;
  $('#progressFill').style.width = `${r.finished ? 100 : pct}%`;
  $('#progressLabel').textContent = r.finished
    ? `Done. ${r.ok} claimed, ${r.failed} failed`
    : r.sessionExpired ? 'Session expired. Log in to continue.' : r.stopped ? 'Stopping...' : `Claiming ${Math.min(r.done + 1, r.total)} of ${r.total}${r.current ? `: ${r.current.title}` : ''}`;
  $('#progressStats').textContent = `${r.ok} claimed, ${r.failed} failed, ${pct}%`;
  if (r.finished) {
    clearTimeout(state.hideProgressTimer);
    const id = r.id;
    state.hideProgressTimer = setTimeout(() => {
      if (state.progress?.id === id && state.progress?.finished && !state.status?.run) {
        bar.classList.add('hidden');
        state.progress = null;
      }
    }, 3200);
  }
}

// ---------- timers ----------
setInterval(() => {
  const s = state.status;
  if (!s) return;
  $('#resetTimer').textContent = s.nextReset ? fmtDuration(s.nextReset - Date.now()) : '–';
  const ns = $('#nextScan');
  if (s.settings?.auto) {
    ns.textContent = s.run ? ', running now' : `, next check in ${fmtDuration((s.nextCheck || Date.now()) - Date.now())}`;
  } else ns.textContent = '';
}, 1000);

// ---------- actions ----------
async function api(path, body) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

async function redeemAll() {
  try {
    await api('/api/redeem', {});
    toast('Started. Bundles go first, then everything else.', 'info');
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function claimItem(offerId) {
  try {
    markWorking(offerId);
    await api('/api/redeem', { offerIds: [offerId] });
  } catch (err) {
    toast(err.message, 'error');
  }
}

$('#redeemAll').onclick = redeemAll;
$('#stopBtn').onclick = () => api('/api/stop').catch((e) => toast(e.message, 'error'));
$('#refreshBtn').onclick = async () => {
  const btn = $('#refreshBtn');
  btn.classList.add('working');
  try {
    await api('/api/refresh');
    toast('Shop refreshed.', 'success', 2200);
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.classList.remove('working');
  }
};
$('#loginBtn').onclick = async () => {
  try {
    await api('/api/login');
    toast('Sign-in window is open. Log in to Epic in there.', 'info');
  } catch (err) {
    toast(err.message, 'error');
  }
};
$('#logoutBtn').onclick = () => api('/api/logout').then(() => toast('Session forgotten.', 'info')).catch((e) => toast(e.message, 'error'));
$('#uaInput').value = navigator.userAgent;
$('#cookieSubmit').onclick = async () => {
  const btn = $('#cookieSubmit');
  btn.disabled = true;
  try {
    const r = await api('/api/cookies', { cookieHeader: $('#cookieInput').value, userAgent: $('#uaInput').value.trim() });
    toast(`Cookies imported${r.displayName ? `, logged in as ${r.displayName}` : ''}.`, 'success');
    $('#cookieInput').value = '';
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
};
$('#autoToggle').onchange = (e) => {
  api('/api/settings', { auto: e.target.checked })
    .then(() => toast(e.target.checked ? 'Auto-plunder is on.' : 'Auto-plunder is off.', 'info', 2200))
    .catch((err) => toast(err.message, 'error'));
};
$('#interval').onchange = (e) => api('/api/settings', { intervalMinutes: Number(e.target.value) }).catch((err) => toast(err.message, 'error'));
$('#search').oninput = (e) => {
  state.search = e.target.value;
  renderShop();
};
$('#clearLog').onclick = () => {
  logBody.innerHTML = '<div class="log-empty">Cleared.</div>';
};

// ---------- SSE ----------
function setConnection(ok, text) {
  state.connected = ok;
  const el = $('#connection');
  el.classList.toggle('ok', ok);
  el.classList.toggle('bad', !ok);
  $('#connectionText').textContent = text || (ok ? 'live' : 'reconnecting');
}

const es = new EventSource('/api/events');
es.addEventListener('open', () => setConnection(true));
es.addEventListener('snapshot', (e) => {
  const d = JSON.parse(e.data);
  state.status = d.status;
  state.shop = d.shop;
  state.progress = d.status?.run || null;
  for (const l of d.logs || []) addLog(l, false);
  if (!d.logs?.length) logBody.innerHTML = '<div class="log-empty">Nothing logged yet.</div>';
  renderStatus();
  renderShop();
  renderProgress();
});
es.addEventListener('status', (e) => {
  state.status = JSON.parse(e.data);
  state.progress = state.status.run || state.progress;
  renderStatus();
  renderShop();
  renderProgress();
});
es.addEventListener('shop', (e) => {
  state.shop = JSON.parse(e.data);
  renderShop();
  renderStatus();
});
es.addEventListener('log', (e) => addLog(JSON.parse(e.data)));
es.addEventListener('progress', (e) => {
  state.progress = JSON.parse(e.data);
  if (state.progress.current?.offerId) markWorking(state.progress.current.offerId);
  renderProgress();
});
es.addEventListener('claimed', (e) => {
  const d = JSON.parse(e.data);
  toast(`${d.title} claimed`, 'success', 3000);
});
es.addEventListener('claimed-item', () => {});
es.onerror = () => setConnection(false);

// Fallback initial fetch in case the SSE snapshot is delayed
fetch('/api/status').then((r) => r.json()).then((s) => { if (!state.status) { state.status = s; renderStatus(); } }).catch(() => {});
