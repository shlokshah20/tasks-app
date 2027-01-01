// Screens, taps and notifications. Task logic is in core.js, scheduling rules in shared.js.
const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const CHECK = '<i><svg viewBox="0 0 24 24"><use href="#i-check"/></svg></i>';
const DOTS = ['#ffd166', '#7df0ff', '#ff9fc4', '#8ff0c0', '#c9b8ff', '#ffa477', '#a8d0ff', '#e6f58b'];

let view = 'chat';
let filter = null;
let showDone = false;
let thinking = false;
let pushOn = null;
let syncTimer = null;

// ---------- Drawing: at most once per frame, and only the screen being looked at ----------
let queued = false;
let chatMoved = false;
function render() {
  if (queued) return;
  queued = true;
  const draw = () => { queued = false; drawNow(); };
  if (document.hidden) setTimeout(draw, 0); else requestAnimationFrame(draw);
}
function renderChat(moved) { chatMoved = chatMoved || !!moved; render(); }
function setThinking(on) { thinking = on; renderChat(true); }

function drawNow() {
  drawHeader();
  if (view === 'chat') { drawGlance(); drawChat(); drawQuick(); }
  if (view === 'tasks') { drawFilters(); drawTasks(); }
  if (view === 'board') { drawFilters(); drawBoard(); }
  if (view === 'settings') drawSettings();
}

function drawHeader() {
  const now = new Date(), h = now.getHours();
  $('dateLine').textContent = now.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' });
  $('heading').textContent = view === 'chat' ? (h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening')
    : { tasks: 'Tasks', board: 'Board', settings: 'Settings' }[view];
  document.documentElement.setAttribute('data-dim', '');
}

const tick = t => `<button class="tick ${t.status === 'doing' ? 'doing' : ''} ${t.status === 'done' ? 'on' : ''}" data-act="${t.status === 'done' ? 'reopen' : 'done'}"
  aria-label="${t.status === 'done' ? 'Reopen' : 'Mark done'}: ${esc(t.title)}">${CHECK}</button>`;

function drawGlance() {
  const left = todayTasks();
  const finished = state.tasks.filter(t => t.status === 'done' && t.doneAt && ymd(new Date(t.doneAt)) === today()).length;
  const total = left.length + finished;
  const late = left.filter(isOverdue).length;
  document.querySelector('#ring .bar').style.strokeDashoffset = 188.5 * (1 - (total ? finished / total : 0));
  document.querySelector('#ring b').textContent = total ? finished + '/' + total : '0';
  $('ring').setAttribute('aria-label', finished + ' of ' + total + ' done today');
  $('glanceHead').textContent = !total ? 'Nothing planned' : !left.length ? 'All done for today' : left.length + ' left today';
  const next = left.filter(t => t.at && Date.parse(t.at) > Date.now()).sort((a, b) => a.at < b.at ? -1 : 1)[0];
  $('glanceSub').textContent = late ? late + (late === 1 ? ' is overdue' : ' are overdue')
    : next ? 'Next: ' + next.title + ', ' + new Date(next.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : !total ? 'Send a task below to start.' : !left.length ? finished + ' finished.' : finished ? finished + ' finished so far.' : 'Tap a circle to tick one off.';
  const html = left.map(t => `<div class="mini ${isOverdue(t) ? 'late' : ''}" data-id="${t.id}">${tick(t)}<button class="name" data-act="open">${esc(t.title)}</button></div>`).join('');
  setHtml($('glanceTasks'), html);
  $('glanceTasks').hidden = !left.length;
}

// Leave the page alone when nothing changed.
function setHtml(el, html) { if (el._html !== html) { el._html = html; el.innerHTML = html; } }

let drawn = null; // messages already on screen, so only new ones animate
function drawChat() {
  const box = $('messages');
  const list = state.chat.slice(-60);
  const html = list.map((m, i) => {
    const fresh = drawn && !drawn.has(m) && i > list.length - 4 ? ' new' : '';
    const live = m.id && state.tasks.some(t => t.id === m.id);
    const link = m.link && /^https:\/\/www\.google\.com\/search\?q=/.test(m.link.url || '')
      ? `<a class="msg bot linkmsg${fresh}" href="${esc(m.link.url)}" target="_blank" rel="noopener noreferrer">Search Google for "${esc(m.link.label)}"</a>` : '';
    if (link) return link;
    if (m.report) return `<div class="msg bot report${fresh}">${esc(m.text)}</div><div class="row reportbtns"><button class="pill" data-copy="${state.chat.indexOf(m)}">Copy</button><button class="pill" data-share="${state.chat.indexOf(m)}">Share</button></div>`;
    return (live ? `<button class="msg bot${fresh}" data-act="open" data-id="${m.id}">${esc(m.text)}</button>` : `<div class="msg ${m.role}${fresh}">${esc(m.text)}</div>`) +
      (m.tag ? `<div class="tag">${esc(m.tag)}</div>` : '');
  }).join('') + (thinking ? '<div class="msg bot dots" aria-label="Reading your message"><i></i><i></i><i></i></div>' : '');
  setHtml(box, html);
  drawn = new Set(list);
  if (chatMoved) { chatMoved = false; box.scrollTop = box.scrollHeight; }
}

function drawQuick() {
  const prompted = state.lastPromptId && openTasks().some(t => t.id === state.lastPromptId);
  const last = [...state.chat].reverse().find(m => m.role === 'bot');
  const options = state.ask && state.ask.ids ? ['Yes', 'No']
    : prompted && last && last.id === state.lastPromptId ? ['Done', 'In progress', ['In 1 hour', 'In 1 hour'], ['Tonight', 'Remind me tonight'], ['Tomorrow morning', 'Remind me tomorrow morning'], ['Next week', 'Remind me next week']]
    : ["What's left?", 'Done for today', 'Weekly summary', 'Help'];
  setHtml($('quick'), options.map(o => { const [label, cmd] = [].concat(o, o); return `<button class="pill" data-quick="${esc(cmd)}">${esc(label)}</button>`; }).join(''));
}

// ---------- Tasks and board ----------
const dot = c => DOTS[Math.max(0, (state.clients || []).indexOf(c)) % DOTS.length];
const shown = t => !filter || clientsOf(t).includes(filter);
let taskQuery = '';
const searched = t => !taskQuery || taskQuery.toLowerCase().split(/\s+/).filter(Boolean).every(w => haystack(t).includes(w));

function drawFilters() {
  const used = (state.clients || []).filter(c => openTasks().some(t => clientsOf(t).includes(c)) || c === filter);
  const html = used.length ? ['', ...used].map(c =>
    `<button class="pill" data-filter="${esc(c)}" aria-pressed="${(filter || '') === c}">${c ? `<span class="client" style="--dot:${dot(c)}">${esc(c)}</span>` : 'All clients'}</button>`).join('') : '';
  document.querySelectorAll('.filters').forEach(el => { setHtml(el, html); el.hidden = !html; });
}

function card(t) {
  const meta = [
    t.priority === 'high' ? '<span class="flag">Priority</span>' : '',
    ...clientsOf(t).map(c => `<span class="client" style="--dot:${dot(c)}">${esc(c)}</span>`),
    t.status !== 'done' && whenLabel(t) ? `<span class="${isOverdue(t) ? 'late' : ''}">${esc(whenLabel(t).replace(/^./, x => x.toUpperCase()))}</span>` : '',
    t.repeat ? `<span>${esc(Sched.repeatLabel(t.repeat))}</span>` : '',
    t.list && t.list.length ? `<span>${t.list.filter(i => i.done).length}/${t.list.length} items</span>` : '',
    t.notes ? '<span>Has notes</span>' : ''
  ].filter(Boolean).join('');
  return `<div class="card glass ${t.status}" data-id="${t.id}">${tick(t)}
    <button class="body" data-act="open"><span class="name">${esc(t.title)}</span>${meta ? `<span class="meta">${meta}</span>` : ''}</button>
    ${t.status === 'todo' ? `<button class="pill" data-act="start" aria-label="Start: ${esc(t.title)}">Start</button>` : ''}</div>`;
}

const lastDone = status => (a, b) => status === 'done' ? (b.doneAt || 0) - (a.doneAt || 0) : byTime(a, b);

function drawTasks() {
  const now = new Set(todayTasks());
  const all = state.tasks.filter(t => shown(t) && searched(t));
  $('clientReportBtn').hidden = !filter;
  if (filter) $('clientReportBtn').textContent = 'Client report for ' + filter;
  // An overdue task sits only in Overdue, as on the Board.
  const late = t => t.status !== 'done' && isOverdue(t);
  const by = s => all.filter(t => t.status === s && !late(t)).sort(lastDone(s));
  const section = (title, items, empty, cls) => items.length || empty
    ? `<h2 class="section ${cls || ''}">${title} <span>${items.length}</span></h2>` + (items.map(card).join('') || `<div class="empty">${empty}</div>`) : '';
  const todo = by('todo'), done = by('done');
  setHtml($('allList'),
    section('Overdue', all.filter(late).sort(byTime), 'Nothing overdue.', 'late') +
    section('In progress', by('doing'), 'Nothing started. Tap Start on a task below.') +
    section('To do', todo.filter(t => now.has(t)), 'Nothing waiting.') +
    section('Coming up', todo.filter(t => !now.has(t)), '') +
    `<details ${showDone ? 'open' : ''}><summary class="section"><svg class="icon" aria-hidden="true"><use href="#i-next"/></svg>Done <span>${done.length}</span></summary>${done.slice(0, 60).map(card).join('')}</details>`);
}

function drawBoard() {
  const heads = { overdue: '#ff7b6e', todo: '#c9d2ff', doing: '#6cc4ff', done: '#8ff0c0' };
  // An overdue task sits only in the Overdue column, whatever its status.
  const late = t => t.status !== 'done' && isOverdue(t);
  const cols = [['overdue', 'Overdue', t => late(t)], ...STATUSES.map(([s, label]) => [s, label, t => t.status === s && !late(t)])];
  setHtml($('board'), cols.map(([key, label, keep]) => {
    const items = state.tasks.filter(t => keep(t) && shown(t)).sort(lastDone(key)).slice(0, 60);
    return `<div class="col" style="--head:${heads[key]}"><h2 class="section" style="margin-top:10px">${label} <span>${items.length}</span></h2>${items.map(card).join('') || `<div class="empty">${key === 'overdue' ? 'Nothing overdue.' : 'Nothing here.'}</div>`}</div>`;
  }).join(''));
}

// ---------- Changing a task by tapping ----------
function change(fn) {
  const before = JSON.stringify(state.tasks);
  fn();
  if (JSON.stringify(state.tasks) !== before) state.undo = before;
  save();
}

function setTask(id, status, el) {
  const t = state.tasks.find(x => x.id === id);
  if (!t) return;
  const apply = () => {
    change(() => applyStatus(t, status));
    const verb = { done: 'Done', doing: 'Started', todo: 'Reopened' }[status];
    toast(status === 'done' && !todayTasks().length ? 'All done for today' : verb + ': ' + t.title, 'Undo', () => { undo(); save(); });
  };
  if (status === 'done' && el) {
    el.classList.add('ticking');
    el.querySelector('.tick').classList.add('on');
    setTimeout(apply, 330);
  } else apply();
}

let toastTimer = null;
function toast(text, action, fn) {
  const el = $('toast'), btn = el.querySelector('button');
  el.querySelector('span').textContent = text;
  btn.hidden = !action;
  btn.textContent = action || '';
  btn.onclick = () => { el.hidden = true; if (fn) fn(); };
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, action === 'Update' ? 20000 : 4500);
}

// ---------- Task sheet ----------
let editing = null;
let editStatus = 'todo';
let editList = [], editPriority = false;
function openSheet(id) {
  const t = id ? state.tasks.find(x => x.id === id) : null;
  if (id && !t) return;
  editing = t;
  editStatus = t ? t.status : 'todo';
  editList = t && t.list ? t.list.map(i => ({ ...i })) : [];
  editPriority = !!(t && t.priority === 'high');
  const r = (t && t.repeat) || {};
  $('fTitle').value = t ? t.title : '';
  $('fClient').innerHTML = `<option value="">${t && !t.client && clientsOf(t).length ? 'From name: ' + esc(clientsOf(t).join(', ')) : 'None'}</option>` +
    (state.clients || []).map(c => `<option>${esc(c)}</option>`).join('');
  $('fClient').value = (t && t.client) || (!t && filter) || '';
  $('fRepeat').value = r.type || '';
  $('fWeekday').innerHTML = Sched.DAYS.map((d, i) => `<option value="${i}">${d}</option>`).join('');
  $('fWeekday').value = r.type === 'weekly' ? r.day : new Date().getDay();
  $('fMonthday').value = r.type === 'monthly' ? r.day : new Date().getDate();
  $('fTime').value = r.time || '';
  $('fDue').value = (t && !t.repeat && t.due) || '';
  $('fAt').value = t && t.at ? localStamp(new Date(t.at)) : '';
  $('fNotes').value = (t && t.notes) || '';
  $('fLinks').innerHTML = (((t && t.notes) || '').match(/https?:\/\/[^\s<>"']+/g) || []).map(u => `<a href="${esc(u)}" target="_blank" rel="noopener">${esc(u)}</a>`).join('');
  $('fDelete').hidden = !t;
  $('fSnooze').hidden = !t || t.status === 'done';
  drawStatus();
  drawList();
  repeatFields();
  if (!$('sheet').open) $('sheet').showModal();
  $('sheet').scrollTop = 0;
  if (t) document.activeElement.blur(); else $('fTitle').focus();
}
function drawList() {
  setHtml($('fList'), editList.map((i, n) => `<div class="check"><label><input type="checkbox" data-item="${n}" ${i.done ? 'checked' : ''}> <span>${esc(i.text)}</span></label><button type="button" class="pill" data-rmitem="${n}" aria-label="Remove ${esc(i.text)}">Remove</button></div>`).join(''));
  $('fPriority').setAttribute('aria-pressed', String(editPriority));
}
function addItem() {
  const text = $('fItem').value.replace(/\s+/g, ' ').trim();
  if (!text || editList.length >= 50) return;
  editList.push({ text: text.slice(0, 120), done: false });
  $('fItem').value = '';
  drawList();
}
function drawStatus() {
  $('fStatus').innerHTML = STATUSES.map(([s, label]) => `<button type="button" class="pill" data-status="${s}" aria-pressed="${s === editStatus}">${label}</button>`).join('');
}
function repeatFields() {
  const type = $('fRepeat').value;
  $('onceFields').hidden = !!type;
  $('repeatFields').hidden = !type;
  $('fWeekdayBox').hidden = type !== 'weekly';
  $('fMonthdayBox').hidden = type !== 'monthly';
}
function saveSheet() {
  const title = $('fTitle').value.replace(/\s+/g, ' ').trim();
  if (!title) return;
  change(() => {
    const t = editing || { id: uid(), at: null, due: null, repeat: null, status: 'todo', touched: Date.now() };
    if (!editing) { state.tasks.push(t); state.lastAddedId = t.id; }
    t.title = title;
    t.client = $('fClient').value || null;
    t.notes = $('fNotes').value.trim();
    if ($('fItem').value.trim()) addItem();
    if (editList.length) t.list = editList.map(i => ({ ...i })); else delete t.list;
    if (editPriority) t.priority = 'high'; else delete t.priority;
    const type = $('fRepeat').value;
    if (type) {
      const rep = { type };
      if (type === 'weekly') rep.day = Number($('fWeekday').value);
      if (type === 'monthly') rep.day = Math.min(31, Math.max(1, Number($('fMonthday').value) || 1));
      if ($('fTime').value) rep.time = $('fTime').value;
      if (JSON.stringify(rep) !== JSON.stringify(t.repeat)) setRepeat(t, rep);
    } else {
      t.repeat = null;
      t.due = $('fDue').value || null;
      t.at = $('fAt').value ? new Date($('fAt').value).toISOString() : t.due && t.due > today() ? new Date(t.due + 'T09:00').toISOString() : null;
    }
    if (t.status !== editStatus) applyStatus(t, editStatus);
  });
  $('sheet').close();
  toast('Saved: ' + title);
}

// ---------- Settings ----------
function drawSettings() {
  $('dailyTime').value = state.daily.time;
  $('dailyOn').checked = !!state.daily.on;
  $('aiOn').checked = state.ai !== false;
  $('reportOn').checked = state.report !== false;
  const rt = state.route || { rules: 0, ai: 0 };
  $('routeStat').textContent = rt.rules + rt.ai ? 'So far: ' + rt.rules + ' messages read by the app itself, ' + rt.ai + ' sent to the AI.' : '';
  if (document.activeElement !== $('clients')) $('clients').value = (state.clients || []).join('\n');
  $('keyStatus').textContent = state.key ? 'This device is paired, so it can use the AI.'
    : 'Not paired, so messages are read with simple rules. Turning on notifications on your registered phone pairs it. On any other device, paste the key here.';
  $('copyKey').hidden = !state.key;
  $('accountGroup').hidden = !auth;
  $('keyGroup').hidden = !!auth;
  $('peopleGroup').hidden = !state.key;
  $('syncGroup').hidden = !state.key;
  if (auth) $('accountText').textContent = 'Signed in as ' + auth.user + '. Your tasks, chat and notes are stored on this device only. Signing out does not delete them.';
}

async function copy(text, done) {
  try { await navigator.clipboard.writeText(text); toast(done); }
  catch (e) { toast('Could not copy. Select the text and copy it.'); }
}

async function savePrivateKey() {
  const key = $('keyInput').value.trim();
  if (!key) return;
  try {
    const res = await fetch(CONFIG.API_BASE + '/pair', { method: 'POST', headers: { 'content-type': 'application/json', 'x-key': key }, body: '{}' });
    if (!res.ok) return toast(res.status === 401 ? 'That key is not right' : 'Server error. Try again.');
    paired(key, (await res.json()).clients);
    $('keyInput').value = '';
    toast('This device is paired');
  } catch (e) { toast('No connection. Try again.'); }
}

function paired(key, clients) {
  if (!key || (state.key === key && state.clients)) return;
  state.key = key;
  if (!state.clients && clients && clients.length) state.clients = clients;
  localStorage.setItem(KEY, JSON.stringify(state));
  document.body.classList.remove('gated');
  render();
  syncData();
}

// ---------- Notifications ----------
function scheduleSync() {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => { syncNow(); syncData(); }, 1500);
}

// ---------- Keeping your devices in step (owner only) ----------
let syncing = false, syncedAt = 0;
function syncSay(text) { const el = $('syncText'); if (el) el.textContent = text; }
function applyRemote(r) {
  const before = JSON.stringify([state.tasks, state.log, state.clients]);
  const local = new Map(state.tasks.map(t => [t.id, t]));
  state.dead = state.dead || {};
  for (const [id, ts] of Object.entries(r.dead || {})) {
    const t = local.get(id);
    if (t && (t.touched || 0) <= ts) { local.delete(id); signatures.delete(id); }
    if (!local.has(id)) state.dead[id] = Math.max(state.dead[id] || 0, ts);
  }
  for (const t of r.tasks || []) {
    const mine = local.get(t.id);
    if (!mine || (t.touched || 0) > (mine.touched || 0)) { local.set(t.id, t); signatures.set(t.id, signature(t)); }
  }
  state.tasks = [...local.values()];
  const seen = new Set(state.log.map(l => l.doneAt + l.title));
  for (const l of r.log || []) if (!seen.has(l.doneAt + l.title)) state.log.push(l);
  const names = new Set((state.clients || []).map(c => c.toLowerCase()));
  for (const c of r.clients || []) if (!names.has(c.toLowerCase())) (state.clients = state.clients || []).push(c);
  for (const id of Object.keys(state.dead)) if (state.dead[id] < Date.now() - 60 * 86400e3) delete state.dead[id];
  return before !== JSON.stringify([state.tasks, state.log, state.clients]);
}
async function syncData(manual) {
  if (auth || !state.key || syncing || navigator.onLine === false) return;
  syncing = true;
  if (manual) syncSay('Syncing…');
  try {
    // The first time, keep a copy of what this device had.
    if (!localStorage.getItem(KEY + '-presync')) localStorage.setItem(KEY + '-presync', JSON.stringify(state));
    const res = await fetch(CONFIG.API_BASE + '/sync', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-key': state.key },
      body: JSON.stringify({ tasks: state.tasks, dead: state.dead || {}, log: state.log, clients: state.clients || [] })
    });
    if (!res.ok) { syncSay(res.status === 401 ? 'The private key is not right on this device.' : 'Could not sync. Will try again.'); return; }
    const changed = applyRemote(await res.json());
    localStorage.setItem(KEY, JSON.stringify(state));
    syncedAt = Date.now();
    syncSay('Synced just now.');
    if (changed) { render(); syncNow(); }
  } catch (e) { syncSay('No connection. Will sync when you are back online.'); console.warn('Sync failed', e); }
  finally { syncing = false; }
}
setInterval(() => { if (!document.hidden) syncData(); }, 60000);
setInterval(() => { if (syncedAt && $('syncText') && /^Synced/.test($('syncText').textContent)) { const m = Math.round((Date.now() - syncedAt) / 60000); $('syncText').textContent = m < 1 ? 'Synced just now.' : 'Synced ' + m + ' min ago.'; } }, 30000);

async function currentSubscription() {
  if (!('serviceWorker' in navigator)) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  return reg && reg.pushManager ? reg.pushManager.getSubscription() : null;
}

// Gives the server what it needs to send reminders while the app is closed. Notes and chat stay here.
async function syncNow() {
  if (auth) return false; // other people's tasks never leave their device
  try {
    const sub = await currentSubscription();
    if (!sub) return false;
    const recent = Date.now() - 40 * 86400e3;
    const res = await fetch(CONFIG.API_BASE + '/subscribe', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-key': state.key || '' },
      body: JSON.stringify({
        subscription: sub.toJSON(), tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
        daily: state.daily.on ? { time: state.daily.time } : null,
        tasks: state.tasks.filter(t => t.status !== 'done' || (t.repeat && (t.doneAt || 0) > recent)).map(forSched)
      })
    });
    if (!res.ok) return res.status === 401 ? 'key' : false;
    const out = await res.json();
    paired(out.key, out.clients);
    return true;
  } catch (e) { console.warn('Sync failed', e); return false; }
}

function showPush(on, text) {
  pushOn = on;
  $('notifStatus').textContent = text;
  $('pushNotice').hidden = on;
  $('enableBtn').hidden = on;
}

const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const NEEDS_HOME = 'On iPhone, open this from its Home Screen icon (Share, then Add to Home Screen), then tap Enable. Needs iOS 16.4 or later.';

async function refreshStatus() {
  if (auth) { $('testBtn').hidden = true; return showPush(true, 'Reminders show here while the app is open. Your tasks are stored on this device only.'); }
  if (!pushSupported()) return showPush(false, NEEDS_HOME);
  try {
    if (Notification.permission !== 'granted' || !(await currentSubscription())) return showPush(false, 'Notifications are off. Tap Enable.');
    const ok = await syncNow();
    if (ok === true) showPush(true, 'Notifications are on.');
    else showPush(false, ok === 'key' ? 'Paste your private key below, then tap Enable.' : 'Could not reach the reminder server. Tap Enable to try again.');
  } catch (e) { showPush(false, 'Could not check notifications: ' + e.message); }
}

async function enableNotifications() {
  if (!pushSupported()) return showPush(false, NEEDS_HOME);
  try {
    if (await Notification.requestPermission() !== 'granted')
      return showPush(false, 'Permission not granted. Allow it in iPhone Settings, Notifications, Tasks.');
    const reg = await navigator.serviceWorker.ready;
    if (!(await reg.pushManager.getSubscription())) {
      const b64 = CONFIG.VAPID_PUBLIC_KEY;
      const raw = atob((b64 + '='.repeat((4 - b64.length % 4) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
      await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: Uint8Array.from(raw, c => c.charCodeAt(0)) });
    }
    await refreshStatus();
  } catch (e) { showPush(false, 'Could not turn on notifications: ' + e.message); }
}

async function testNotification() {
  try {
    const sub = pushSupported() ? await currentSubscription() : null;
    if (!sub) return toast('Turn notifications on first');
    await syncNow();
    const res = await fetch(CONFIG.API_BASE + '/test', { method: 'POST', headers: { 'content-type': 'application/json', 'x-key': state.key || '' }, body: JSON.stringify({ endpoint: sub.endpoint }) });
    const out = await res.json();
    toast(out.ok ? 'Test sent. It should arrive in a few seconds.' : 'Test failed (' + (out.status || out.error) + ')');
  } catch (e) { toast('Test failed: ' + e.message); }
}

// ---------- Wiring ----------
function go(to) {
  view = to;
  document.querySelectorAll('nav button').forEach(b => b.dataset.view === to ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current'));
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + to));
  if (to === 'chat') chatMoved = true;
  if (to === 'settings') loadPeople();
  drawNow();
}

document.addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b) return;
  const d = b.dataset;
  if (d.view) go(d.view);
  else if (d.copy !== undefined || d.share !== undefined) {
    const m = state.chat[Number(d.copy !== undefined ? d.copy : d.share)];
    if (!m || !m.report) return;
    if (d.share !== undefined && navigator.share) navigator.share({ text: m.text }).catch(() => {});
    else navigator.clipboard.writeText(m.text).then(() => toast('Report copied'), () => toast('Could not copy. Select the text instead.'));
  }
  else if (d.rmitem !== undefined) { editList.splice(Number(d.rmitem), 1); drawList(); }
  else if (b.id === 'fPriority') { editPriority = !editPriority; drawList(); }
  else if (b.id === 'fItemAdd') addItem();
  else if (b.id === 'clientReportBtn') { go('chat'); handleText('report for ' + filter); }
  else if (d.quick) { const line = d.quick; runRules(addMsg('user', line), [line]); }
  else if (d.filter !== undefined) { filter = d.filter || null; drawNow(); }
  else if (d.status) { editStatus = d.status; drawStatus(); }
  else if (d.snooze && editing) {
    const when = d.snooze === 'hour' ? new Date(Date.now() + 3600e3) : new Date(Sched.addDays(today(), 1) + 'T09:00');
    const t = editing;
    change(() => remindAt(t, when));
    $('sheet').close();
    toast('Reminder ' + fmt(t.at));
  } else if (d.act) {
    const holder = b.closest('[data-id]');
    if (!holder) return;
    if (d.act === 'open') openSheet(holder.dataset.id);
    else setTask(holder.dataset.id, { done: 'done', reopen: 'todo', start: 'doing' }[d.act], d.act === 'done' ? holder : null);
  }
});
document.addEventListener('change', e => { const i = e.target.dataset && e.target.dataset.item; if (i !== undefined && editList[i]) editList[i].done = e.target.checked; });
$('fItem').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); addItem(); } });
$('taskSearch').addEventListener('input', e => { taskQuery = e.target.value.trim(); drawNow(); });
document.addEventListener('toggle', e => { if (e.target.closest && e.target.closest('#allList')) showDone = e.target.open; }, true);
// Tapping the dimmed area closes a sheet.
document.querySelectorAll('dialog').forEach(d => d.addEventListener('click', e => {
  if (e.target === d && e.clientY < d.getBoundingClientRect().top) d.close();
}));

const chatInput = $('chatInput');
const touch = window.matchMedia('(pointer: coarse)').matches;
function grow() {
  chatInput.style.height = 'auto';
  chatInput.style.height = Math.min(chatInput.scrollHeight, 120) + 'px';
}
$('chatForm').addEventListener('submit', e => {
  e.preventDefault();
  const v = chatInput.value;
  chatInput.value = '';
  grow();
  handleText(v);
});
// Keep the keyboard up after tapping Send.
$('send').addEventListener('pointerdown', e => e.preventDefault());
chatInput.addEventListener('input', grow);
// With a keyboard, Enter sends and Shift+Enter adds a line. On touch screens Return adds a line.
chatInput.addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !touch) { e.preventDefault(); $('chatForm').requestSubmit(); }
});

// Fit the app to the space above the keyboard.
function fit() {
  const vv = window.visualViewport;
  const h = vv ? vv.height : window.innerHeight;
  const typing = document.activeElement === chatInput && window.innerHeight - h > 120;
  document.body.classList.toggle('typing', typing);
  $('app').style.height = typing ? h + 'px' : '';
  $('app').style.top = typing && vv ? vv.offsetTop + 'px' : '';
  if (typing) $('messages').scrollTop = $('messages').scrollHeight;
}
if (window.visualViewport) { visualViewport.addEventListener('resize', fit); visualViewport.addEventListener('scroll', fit); }
chatInput.addEventListener('blur', () => setTimeout(() => { fit(); window.scrollTo(0, 0); }, 50));

$('newBtn').onclick = () => openSheet(null);
$('taskForm').addEventListener('submit', e => { e.preventDefault(); saveSheet(); });
$('fRepeat').addEventListener('change', repeatFields);
$('fClose').onclick = () => $('sheet').close();
$('fDelete').onclick = () => {
  const t = editing;
  change(() => { state.tasks = state.tasks.filter(x => x !== t); });
  $('sheet').close();
  toast('Deleted: ' + t.title, 'Undo', () => { undo(); save(); });
};
$('weekBtn').onclick = () => { $('summaryText').textContent = weeklySummary(); $('week').showModal(); };
$('closeWeek').onclick = () => $('week').close();
$('copyWeek').onclick = async () => { await copy($('summaryText').textContent, 'Summary copied'); $('week').close(); };
$('enableBtn').onclick = enableNotifications;
$('testBtn').onclick = testNotification;
$('pushNotice').onclick = () => go('settings');
$('keyBtn').onclick = savePrivateKey;
$('copyKey').onclick = () => copy(state.key, 'Key copied');
$('dailyTime').addEventListener('change', e => { state.daily.time = e.target.value || '09:00'; save(); });
$('dailyOn').addEventListener('change', e => { state.daily.on = e.target.checked; save(); });
$('reportOn').addEventListener('change', e => { state.report = e.target.checked; save(); });
$('aiOn').addEventListener('change', e => { state.ai = e.target.checked; save(); });
$('clients').addEventListener('change', e => { state.clients = [...new Set(e.target.value.split('\n').map(x => x.trim()).filter(Boolean))]; save(); });
$('exportBtn').onclick = () => {
  // The private key is left out, in case the file is shared.
  const { key, ...rest } = state;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(rest, null, 2)], { type: 'application/json' }));
  a.download = 'tasks-backup.json';
  a.click();
};
$('importFile').addEventListener('change', async e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    if (!Array.isArray(data.tasks)) throw new Error('no tasks');
    state = normalize({ ...data, key: state.key, clients: data.clients || state.clients });
    signatures = new Map(state.tasks.map(t => [t.id, signature(t)]));
    save();
    toast('Imported ' + state.tasks.length + ' tasks');
  } catch (err) { toast('That file is not a valid backup'); }
});

// ---------- Sign in and people ----------
async function api(path, body, headers = {}) {
  const res = await fetch(CONFIG.API_BASE + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body || {}), signal: AbortSignal.timeout(20000) });
  let data = {};
  try { data = await res.json(); } catch (e) { /* no body */ }
  return { ok: res.ok, status: res.status, data };
}

function endSession(note) {
  sessionStorage.setItem('gate-note', note || '');
  localStorage.removeItem(AUTH_KEY);
  location.reload();
}

let gateMode = 'in';
// Only people with the owner's invite link can see "Ask for access".
const hashInvite = (location.hash.match(/join=([a-f0-9]{24})/) || [])[1];
if (hashInvite) { sessionStorage.setItem('invite', hashInvite); history.replaceState(null, '', location.pathname + location.search); }
const invite = sessionStorage.getItem('invite') || '';
function gateSay(text, bad) { $('gateMsg').textContent = text || ''; $('gateMsg').classList.toggle('bad', !!bad); }
function gateSet(mode) {
  gateMode = mode;
  document.querySelectorAll('[data-gate]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.gate === mode)));
  $('gPass2Box').hidden = mode === 'in';
  ['gFullBox', 'gPhoneBox', 'gEmailBox'].forEach(id => { $(id).hidden = mode === 'in'; });
  ['gFull', 'gPhone', 'gEmail'].forEach(id => { $(id).required = mode === 'up'; });
  $('gUserLbl').textContent = mode === 'in' ? 'Name' : 'Sign-in name';
  $('gateLead').textContent = mode === 'in' ? (invite ? 'Sign in, or ask for access with your invite.' : 'Sign in to continue.') : 'Fill this in and the owner will approve it.';
  $('gPass2').required = mode === 'up';
  $('gPass').autocomplete = mode === 'in' ? 'current-password' : 'new-password';
  $('gateGo').textContent = mode === 'in' ? 'Sign in' : 'Ask for access';
  gateSay('');
}
document.querySelectorAll('[data-gate]').forEach(b => b.addEventListener('click', () => gateSet(b.dataset.gate)));
if (invite) { $('gateTabs').hidden = false; gateSet('up'); }

$('gateForm').addEventListener('submit', async e => {
  e.preventDefault();
  const username = $('gUser').value.trim(), password = $('gPass').value;
  if (gateMode === 'up' && password !== $('gPass2').value) return gateSay('The two passwords are not the same.', true);
  $('gateGo').disabled = true;
  gateSay(gateMode === 'in' ? 'Signing in…' : 'Sending…');
  try {
    const r = await api(gateMode === 'in' ? '/login' : '/register', gateMode === 'in' ? { username, password }
      : { username, password, fullName: $('gFull').value.trim(), phone: $('gPhone').value.trim(), email: $('gEmail').value.trim(), invite });
    if (!r.ok && !r.data.status) gateSay(r.data.error || 'Something went wrong. Try again.', true);
    else if (gateMode === 'up') { gateSet('in'); gateSay('Request sent. Sign in once the owner has approved it.'); $('gPass').value = ''; $('gPass2').value = ''; sessionStorage.removeItem('invite'); }
    else if (r.data.status === 'pending') gateSay('Still waiting for the owner to approve you. Try again later.');
    else if (r.data.status === 'rejected') gateSay('Your request was not approved.', true);
    else if (r.data.token) {
      localStorage.setItem(AUTH_KEY, JSON.stringify({ user: r.data.user, token: r.data.token, exp: r.data.exp }));
      location.reload();
      return;
    }
  } catch (err) { gateSay('No connection. Try again.', true); }
  $('gateGo').disabled = false;
});

$('gKeyBtn').onclick = async () => {
  const key = $('gKey').value.trim();
  if (!key) return;
  try {
    const r = await api('/pair', {}, { 'x-key': key });
    if (!r.ok) return gateSay(r.status === 401 ? 'That key is not right.' : 'Server error. Try again.', true);
    paired(key, r.data.clients);
    $('gKey').value = '';
  } catch (err) { gateSay('No connection. Try again.', true); }
};

$('signOut').onclick = () => { if (confirm('Sign out? Your tasks stay on this device and come back when you sign in.')) endSession(''); };

// Owner: who is waiting, and who has access.
let people = [], peopleAt = 0;
const when = ts => ts ? new Date(ts).toLocaleDateString([], { day: 'numeric', month: 'short' }) : 'never';
function drawPeople() {
  const waiting = people.filter(p => p.status === 'pending').length;
  document.querySelector('nav [data-view="settings"]').classList.toggle('dot', waiting > 0);
  $('peopleText').textContent = people.length ? (waiting ? waiting + ' waiting for approval.' : 'Nobody is waiting.') : 'Nobody has asked for access yet.';
  setHtml($('peopleList'), people.map(p => `<div class="person"><div><b>${esc(p.fullName || p.name)}</b>${p.fullName ? ' <small>(' + esc(p.name) + ')</small>' : ''}<br>${p.phone || p.email ? '<small>' + esc(p.phone) + (p.phone && p.email ? ' · ' : '') + esc(p.email) + '</small><br>' : ''}<small>${{ pending: 'Waiting for approval, asked ' + when(p.created), approved: p.lastLogin ? 'Has access, last signed in ' + when(p.lastLogin) : 'Has access, has not signed in yet', rejected: 'Declined' }[p.status]}</small></div>
    <div class="row">${p.status === 'approved'
      ? `<button class="pill" data-pact="reset" data-pname="${esc(p.name)}">New password</button><button class="pill warn" data-pact="remove" data-pname="${esc(p.name)}">Remove</button>`
      : `<button class="pill main" data-pact="approve" data-pname="${esc(p.name)}">Approve</button>` + (p.status === 'pending' ? `<button class="pill warn" data-pact="reject" data-pname="${esc(p.name)}">Decline</button>` : `<button class="pill warn" data-pact="remove" data-pname="${esc(p.name)}">Remove</button>`)}</div></div>`).join(''));
}
async function loadPeople(force) {
  if (!state.key || navigator.onLine === false || (!force && Date.now() - peopleAt < 15000)) return;
  peopleAt = Date.now();
  try {
    const r = await api('/admin/users', {}, { 'x-key': state.key });
    if (!r.ok) return;
    people = r.data.users || [];
    drawPeople();
    const waiting = people.filter(p => p.status === 'pending').map(p => p.name).join(',');
    if (waiting && state.pendingNudge !== waiting) {
      addMsg('bot', 'Waiting for your approval: ' + waiting.replace(/,/g, ', ') + '. Open Settings, People.');
    }
    if (state.pendingNudge !== waiting) { state.pendingNudge = waiting; save(); }
  } catch (e) { console.warn('People unavailable', e); }
}
$('peopleList').addEventListener('click', async e => {
  const b = e.target.closest('button[data-pact]');
  if (!b) return;
  const { pact, pname } = b.dataset;
  if (pact === 'remove' && !confirm('Remove ' + pname + '? Their tasks on their own device are not affected.')) return;
  b.disabled = true;
  try {
    const r = await api('/admin/' + pact, { username: pname }, { 'x-key': state.key });
    if (!r.ok) $('peopleMsg').textContent = 'Could not do that. Try again.';
    else $('peopleMsg').textContent = pact === 'reset' ? 'New password for ' + pname + ': ' + r.data.password + '. Tell them, then they can sign in with it.'
      : { approve: pname + ' can sign in now (it can take a minute to show).', reject: pname + ' was declined.', remove: pname + ' was removed.' }[pact];
    await loadPeople(true);
  } catch (err) { $('peopleMsg').textContent = 'No connection. Try again.'; }
});

$('inviteBtn').onclick = async () => {
  $('inviteBtn').disabled = true;
  try {
    const r = await api('/admin/invite', {}, { 'x-key': state.key });
    if (!r.ok) { $('inviteMsg').textContent = 'Could not create a link. Try again.'; }
    else {
      const link = location.origin + location.pathname + '#join=' + r.data.code;
      let copied = false;
      try { await navigator.clipboard.writeText(link); copied = true; } catch (e) { /* show it instead */ }
      $('inviteMsg').textContent = (copied ? 'Link copied. ' : 'Copy this link: ') + 'It works for ' + r.data.days + ' days and ' + r.data.uses + ' sign-ups. ' + (copied ? '' : link);
    }
  } catch (err) { $('inviteMsg').textContent = 'No connection. Try again.'; }
  $('inviteBtn').disabled = false;
};

// Messages the app did not understand go to the owner's own Cloudflare account for the daily check.
async function sendMisses() {
  if (state.report === false || navigator.onLine === false || !(state.key || auth)) return;
  const unsent = (state.misses || []).filter(m => !m.sent).slice(0, 30);
  if (!unsent.length) return;
  try {
    const r = await api('/report', { misses: unsent.map(m => ({ ts: m.ts, text: m.text, reply: m.reply, kind: m.kind })) }, credentials());
    if (r.ok) { unsent.forEach(m => { m.sent = true; }); localStorage.setItem(KEY, JSON.stringify(state)); }
  } catch (e) { /* try again later */ }
}

// ---------- Start ----------
if (!state.key && !auth) {
  document.body.classList.add('gated');
  const note = sessionStorage.getItem('gate-note');
  if (note) { gateSay(note, true); sessionStorage.removeItem('gate-note'); }
  // The owner's registered phone is recognised by the server and gets its key back without typing it.
  (async () => { if (pushSupported() && Notification.permission === 'granted' && await currentSubscription()) await syncNow(); })().catch(() => {});
}
setInterval(sendMisses, 60000);
setTimeout(sendMisses, 4000);
setTimeout(() => loadPeople(true), 2500);
setTimeout(() => syncData(), 1200);
$('syncBtn').onclick = () => syncData(true);
if (!state.chat.length) addMsg('bot', 'Send me a task, like "Call Sam at 3pm" or "Invoice every Monday". Type help for more.');
chatMoved = true;
drawNow();
// Keep the newest message in view when the space for the chat changes.
let atEnd = true;
$('messages').addEventListener('scroll', () => { const b = $('messages'); atEnd = b.scrollHeight - b.scrollTop - b.clientHeight < 60; }, { passive: true });
new ResizeObserver(() => { if (atEnd) $('messages').scrollTop = $('messages').scrollHeight; }).observe($('messages'));
checkDue();
setInterval(checkDue, 30000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { checkDue(); render(); syncData(); } });

function openFromLink() {
  const m = location.hash.match(/^#task=([\w-]+)$/);
  if (!m) return;
  history.replaceState(null, '', location.pathname);
  openSheet(m[1]);
}
openFromLink();
window.addEventListener('hashchange', openFromLink);

if ('serviceWorker' in navigator) {
  const hadWorker = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js').catch(e => console.warn('Offline copy unavailable', e)).finally(refreshStatus);
  navigator.serviceWorker.addEventListener('message', e => { if (e.data && e.data.open) openSheet(e.data.open); });
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadWorker) toast('New version ready', 'Update', () => location.reload()); });
} else refreshStatus();
