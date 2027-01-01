// State, chat rules and scheduling for the Tasks app. No DOM code here: see ui.js.
// Each signed-in person keeps their tasks under their own name on their own device. The owner's data stays under the original name.
const AUTH_KEY = 'reminder-auth-v1';
const auth = (() => {
  try { const a = JSON.parse(localStorage.getItem(AUTH_KEY)); return a && a.user && a.token && a.exp > Date.now() ? a : null; } catch (e) { return null; }
})();
const KEY = auth ? 'reminder-app-v1:u:' + auth.user : 'reminder-app-v1';
const credentials = () => (typeof state !== 'undefined' && state && state.key) ? { 'x-key': state.key } : auth ? { 'x-session': auth.token } : {};
const STATUSES = [['todo', 'To do'], ['doing', 'In progress'], ['done', 'Done']];
const HELP = 'Send a task, e.g. "Call Sam at 3pm", "Send report by 20th" or "Invoice every Monday".\n' +
  'Replies: banner done · done for today · banner in progress\n' +
  'later · remind me tomorrow · move banner to Friday\n' +
  'note banner: waiting for logo · weekly summary · list · undo\n' +
  'Start with "add" to save anything as a task.';

const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const hhmm = d => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const localStamp = d => ymd(d) + 'T' + hhmm(d);
const today = () => ymd(new Date());

let state; // loaded at the end of this file
let signatures;

function loadState() {
  const raw = localStorage.getItem(KEY);
  try {
    const s = JSON.parse(raw);
    if (s && Array.isArray(s.tasks)) return normalize(s);
  } catch (e) {
    console.error('Could not read saved tasks', e);
    localStorage.setItem(KEY + '-unreadable', raw); // never overwrite the only copy
  }
  return normalize({ tasks: [] });
}

// Brings saved data and imported backups up to the current format.
function normalize(s) {
  const now = Date.now();
  s.sent = s.sent || {};
  s.log = Array.isArray(s.log) ? s.log : [];
  s.misses = Array.isArray(s.misses) ? s.misses : [];
  s.chat = Array.isArray(s.chat) ? s.chat : [];
  s.daily = s.daily && s.daily.time ? s.daily : { time: '09:00', on: true };
  s.tasks = s.tasks.filter(t => t && typeof t.title === 'string').map(old => {
    const t = { ...old };
    t.id = String(t.id || uid()).replace(/[^\w-]/g, '');
    t.status = ['todo', 'doing', 'done'].includes(t.status) ? t.status : 'todo';
    t.at = t.at && !isNaN(Date.parse(t.at)) ? t.at : null;
    t.touched = t.touched || t.doneAt || now;
    if (t.list !== undefined) { t.list = Array.isArray(t.list) ? t.list.filter(i => i && typeof i.text === 'string').slice(0, 50).map(i => ({ text: i.text.slice(0, 120), done: !!i.done })) : []; if (!t.list.length) delete t.list; }
    if (t.priority !== 'high') delete t.priority;
    if (t.doneAt && !t.doneDate) t.doneDate = ymd(new Date(t.doneAt));
    if (t.repeat === undefined) {
      // Older tasks kept "daily" or "weekly" in the name.
      if (/\bdaily\b|\bevery ?day\b/i.test(t.title)) t.repeat = { type: 'daily' };
      else if (/\bweekly\b|\bevery week\b/i.test(t.title)) t.repeat = { type: 'weekly', day: 1 };
      else t.repeat = null;
      t.title = t.title.replace(/\s*\((?:daily|weekly)\)\s*$/i, '');
      if (t.repeat && t.status === 'done' && !t.doneDate) { t.doneAt = now; t.doneDate = ymd(new Date(now)); }
    }
    const due = t.due ? null : t.title.match(/\s*\(due (\d{1,2}) ([a-z]{3})[a-z]*\)\s*$/i);
    const month = due ? Sched.MONTHS.findIndex(m => m.toLowerCase() === due[2].toLowerCase()) : -1;
    if (month >= 0) {
      // The year that puts the date closest to now.
      const year = new Date(now).getFullYear();
      t.due = [year - 1, year, year + 1].map(y => new Date(y, month, Number(due[1])))
        .sort((a, b) => Math.abs(a - now) - Math.abs(b - now)).map(ymd)[0];
      t.title = t.title.slice(0, due.index);
    }
    // A reminder already shown in the chat is not shown again.
    if (t.prompted && t.at) s.sent['r:' + t.id + ':' + t.at] = s.sent['r:' + t.id + ':' + t.at] || now;
    delete t.prompted; delete t.promptedAt; delete t.followedUp;
    return t;
  });
  if (!s.v) {
    if (s.lastDaily === new Date(now).toDateString()) s.sent['m:' + ymd(new Date(now))] = now;
    // "X checked" used to be saved as a new task next to X.
    const extra = s.tasks.filter(t => t.status !== 'done' && / checked$/i.test(t.title) &&
      s.tasks.some(o => o !== t && nameKey(o.title) === nameKey(t.title.replace(/ checked$/i, ''))));
    if (extra.length) {
      s.tasks = s.tasks.filter(t => !extra.includes(t));
      s.chat.push({ role: 'bot', text: 'Removed ' + extra.map(t => '"' + t.title + '"').join(', ') + ', which was saved by mistake.', tag: '' });
    }
    s.v = 2;
  }
  if (s.v < 3) {
    // Earlier versions saved "NYE packages change deadline to Monday" as a second task. Merge such copies into the original.
    const open = s.tasks.filter(t => t.status !== 'done');
    const key = t => words(t.title).join(' ');
    const drop = new Set();
    for (const a of open) {
      if (drop.has(a)) continue;
      for (const b of open) {
        if (a === b || drop.has(b)) continue;
        const ka = key(a), kb = key(b);
        const same = ka && ka === kb;
        const folded = ka && kb !== ka && (' ' + kb + ' ').includes(' ' + ka + ' ') && CHANGE_WORDS.test(b.title);
        if (!same && !folded) continue;
        for (const f of ['at', 'due', 'notes', 'client']) if (b[f] && (folded || !a[f])) a[f] = b[f];
        drop.add(b);
      }
    }
    if (drop.size) {
      s.tasks = s.tasks.filter(t => !drop.has(t));
      s.chat.push({ role: 'bot', text: 'Merged ' + drop.size + ' duplicate task' + (drop.size > 1 ? 's' : '') + ': ' + [...drop].map(t => t.title).join(', ') + '.', tag: '' });
    }
    s.v = 3;
  }
  delete s.lastDaily; delete s.lastEvening; delete s.repaired; delete s.repaired2;
  return s;
}

function signature(t) {
  return JSON.stringify([t.title, t.status, t.at, t.due, t.repeat, t.notes, t.client, t.priority, t.list]);
}

function save() {
  // Note when each task last changed, so follow-ups only ask about stalled ones.
  // Remember what was deleted, so other devices delete it too. A task that came back (undo) counts as edited now.
  const here = new Set(state.tasks.map(t => t.id));
  for (const id of [...signatures.keys()]) if (!here.has(id)) { signatures.delete(id); if (state.key) (state.dead = state.dead || {})[id] = Date.now(); }
  for (const t of state.tasks) {
    if (state.dead && state.dead[t.id]) { delete state.dead[t.id]; t.touched = Date.now(); }
    const sig = signature(t);
    if (signatures.get(t.id) !== sig) { if (signatures.has(t.id) || !t.touched) t.touched = Date.now(); signatures.set(t.id, sig); }
  }
  try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) { console.error('Could not save', e); }
  render();
  scheduleSync();
}

// The fields the scheduler needs, with the reminder's local date worked out.
const forSched = t => ({
  id: t.id, title: t.title, status: t.status, due: t.due || null, at: t.at || null, repeat: t.repeat || null,
  atDate: t.at ? ymd(new Date(t.at)) : null, doneDate: t.doneDate || null, touched: t.touched || 0
});
const byTime = (a, b) => (b.priority === 'high') - (a.priority === 'high') || Sched.sorter(forSched(a), forSched(b));
const openTasks = () => state.tasks.filter(t => t.status !== 'done').sort(byTime);
const isOverdue = t => Sched.isOverdue(Sched.current(forSched(t), today()) || forSched(t), today());
const todayTasks = () => Sched.todayList(state.tasks.map(forSched), today()).map(x => state.tasks.find(t => t.id === x.id));

function fmt(iso) {
  return iso ? new Date(iso).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '';
}

// ---------- Clients ----------
// A task belongs to the client set on it, or to any client named in its title.
function clientsOf(t) {
  if (t.client) return [t.client];
  const title = ' ' + t.title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ') + ' ';
  return (state.clients || []).filter(c => title.includes(' ' + c.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() + ' '));
}
const findClient = name => (state.clients || []).find(c => c.toLowerCase() === String(name || '').trim().toLowerCase()) || null;

// ---------- Weekly summary ----------
function weeklySummary() {
  const since = Date.now() - 7 * 86400e3;
  const done = [...state.tasks.filter(t => t.status === 'done' && t.doneAt >= since), ...state.log.filter(l => l.doneAt >= since)];
  const groups = new Map();
  const put = (t, kind) => {
    for (const name of clientsOf(t).length ? clientsOf(t) : ['Other']) {
      if (!groups.has(name)) groups.set(name, { done: new Map(), open: [] });
      const g = groups.get(name);
      if (kind === 'done') g.done.set(t.title, (g.done.get(t.title) || 0) + 1);
      else g.open.push(t.title + (isOverdue(t) ? ' (overdue)' : ''));
    }
  };
  done.forEach(t => put(t, 'done'));
  openTasks().forEach(t => put(t, 'open'));
  const start = Sched.short(ymd(new Date(since + 86400e3))), end = Sched.short(today());
  if (!groups.size) return 'Week of ' + start + ' to ' + end + '\nNothing finished or open.';
  const names = [...groups.keys()].sort((a, b) => (a === 'Other') - (b === 'Other') || a.localeCompare(b));
  return 'Week of ' + start + ' to ' + end + '\n\n' + names.map(n => {
    const g = groups.get(n);
    return n + '\n' + [
      ...[...g.done].map(([title, count]) => 'Done: ' + title + (count > 1 ? ' (' + count + ' times)' : '')),
      ...g.open.map(title => 'Open: ' + title)
    ].join('\n');
  }).join('\n\n');
}

// ---------- Messages the app did not understand ----------
// Kept for the daily check, which asks what to fix. Only the message and the reply are saved.
const MISS = /No open task matches|No repeating task|Which one|Which task|which task|Task not found|Not added|What should I call it|Which date for|Nothing was due today|couldn.t|do not understand/i;
function noteMiss(text, reply, kind) {
  text = String(text || '').trim().slice(0, 300);
  if (!text) return;
  if (state.misses.some(m => m.text === text && Date.now() - m.ts < 6 * 3600e3)) return;
  state.misses.push({ ts: Date.now(), text, reply: String(reply || '').slice(0, 200), kind, sent: false });
  if (state.misses.length > 100) state.misses = state.misses.slice(-100);
}

// ---------- Chat ----------
function addMsg(role, text, extra) {
  const m = { role, text, tag: '', ...extra };
  state.chat.push(m);
  if (state.chat.length > 120) state.chat = state.chat.slice(-120);
  try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) { console.error('Could not save', e); }
  renderChat(true);
  return m;
}

function summarize(tags) {
  const counts = {};
  tags.forEach(t => counts[t] = (counts[t] || 0) + 1);
  return Object.entries(counts).map(([k, v]) => v > 1 ? `${k} ×${v}` : k).join(', ');
}

// ---------- Matching tasks by name ----------
const STOP = new Set(['the', 'a', 'an', 'for', 'of', 'and', 'to', 'is', 'are', 'on', 'my', 'task']);
const words = s => String(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').split(' ')
  .filter(w => w && !STOP.has(w)).map(w => w.length > 3 ? w.replace(/s$/, '') : w);

const nameKey = s => words(s).filter(w => w !== 'daily').join(' ');
const splitNames = s => s.split(/\s*(?:,|&|\+|\band\b)\s*/i).filter(Boolean);

// The open tasks named by "A and B", when every part is one of them.
function severalNamed(text, list) {
  const parts = splitNames(text);
  if (parts.length < 2 || list.some(t => nameKey(t.title) === nameKey(text))) return [];
  const each = parts.map(p => matches(p, list));
  return each.every(f => f.length === 1) ? [...new Set(each.map(f => f[0]))] : [];
}

// All tasks in `list` that the query could mean. An exact name wins over a partial one.
function matches(query, list) {
  const q = words(query);
  if (!q.length) return [];
  const exact = list.filter(t => nameKey(t.title) === nameKey(query));
  if (exact.length) return exact;
  return list.filter(t => {
    const title = words(t.title);
    return q.every(w => title.some(x => x === w || (w.length >= 4 && x.startsWith(w))));
  });
}

// With no name, only act on the reminder just sent, or on the single task in progress.
function currentTask() {
  const open = openTasks();
  const prompted = open.find(t => t.id === state.lastPromptId);
  if (prompted) return prompted;
  const doing = open.filter(t => t.status === 'doing');
  return doing.length === 1 ? doing[0] : null;
}

function applyStatus(t, status) {
  t.status = status;
  if (status === 'done') {
    t.doneAt = Date.now();
    // Finishing a repeating task early counts for the occurrence it was due on.
    t.doneDate = t.repeat && t.due > today() ? t.due : today();
  } else {
    delete t.doneAt;
    delete t.doneDate;
  }
}

function pushDone(title, from) {
  state.tasks.push({ id: uid(), title, at: null, due: null, repeat: null, client: (from && from.client) || null,
    status: 'done', touched: Date.now(), doneAt: Date.now(), doneDate: today() });
}

const names = list => list.slice(0, 4).map(t => '"' + t.title + '"').join(' or ');

// "Reports: A, B, C" with only A done: keep B and C open.
function splitList(t, query) {
  const m = t.title.match(/^([^:;]{2,30}):\s*([^;]+)$/);
  if (!m) return null;
  const items = m[2].split(/\s*(?:,|\band\b)\s*/i).filter(Boolean);
  const head = words(m[1]);
  const q = words(query).filter(w => !head.includes(w));
  if (items.length < 2 || !q.length) return null;
  const hit = items.filter(it => words(it).every(w => q.includes(w)) || q.every(w => words(it).includes(w)));
  const covered = q.every(w => hit.some(it => words(it).includes(w)));
  if (!hit.length || hit.length === items.length || !covered) return null;
  t.title = m[1] + ': ' + items.filter(it => !hit.includes(it)).join(', ');
  const done = m[1] + ': ' + hit.join(', ');
  pushDone(done, t);
  return 'Still open: ' + t.title + '.';
}

function splitPair(t, query) {
  const note = (t.title.match(/\s*\([^)]*\)\s*$/) || [''])[0];
  const halves = t.title.slice(0, t.title.length - note.length).split(/\s+and\s+/i);
  const q = words(query);
  if (halves.length !== 2 || halves.some(h => words(h).length < 2) || !q.length) return null;
  const inHalf = halves.map(h => q.every(w => words(h).includes(w)));
  if (inHalf[0] === inHalf[1]) return null;
  const i = inHalf[0] ? 0 : 1;
  const done = cleanTitle(halves[i]);
  t.title = cleanTitle(halves[1 - i]) + note;
  pushDone(done, t);
  return 'Done: ' + done + '. Still open: ' + t.title + '.';
}

function finishOne(t, query, status, tag) {
  state.lastTouchedId = t.id;
  if (status === 'done') {
    const rest = splitList(t, query) || splitPair(t, query);
    if (rest) return { tag, reply: rest };
  }
  applyStatus(t, status);
  return { tag };
}

function setStatus(query, status, tag) {
  query = (query || '').trim();
  const open = openTasks();
  if (!query) {
    const t = currentTask();
    if (t) { applyStatus(t, status); return { tag }; }
    state.ask = { status, tag };
    return { tag: '', reply: 'Which one? Send its name.' };
  }
  let found = matches(query, open);
  // "the due 12 Dec one": find it by its date.
  const dueDate = !found.length && /\bdue\b/i.test(query) ? parseWhen(query) : null;
  if (dueDate && dueDate.dated) {
    found = open.filter(t => t.due && t.due.slice(5) === ymd(dueDate.when).slice(5));
    if (found.length === 1) query = found[0].title;
  }
  if (found.length === 1) return finishOne(found[0], query, status, tag);
  // "Invoice, banner done": try each name on its own.
  const parts = splitNames(query);
  if (!found.length && parts.length > 1) {
    const each = parts.map(p => matches(p, open));
    if (each.every(f => f.length === 1)) {
      each.forEach(f => applyStatus(f[0], status));
      return { tag };
    }
  }
  if (found.length > 1) {
    state.ask = { status, tag };
    return { tag: '', reply: 'Which one: ' + names(found) + '?' };
  }
  if (matches(query, state.tasks).some(t => t.status === 'done')) return { tag: '', reply: 'Already done.' };
  return { tag: '', reply: 'No open task matches "' + query + '". To save it as new, start with "add".' };
}

function snoozeUntil(date) {
  const t = currentTask() || openTasks().find(x => x.id === state.lastTouchedId);
  if (!t) {
    state.ask = { when: date.toISOString() };
    return { tag: '', reply: 'Which one? Send its name.' };
  }
  return remindAt(t, date);
}

function remindAt(t, date) {
  t.at = date.toISOString();
  state.lastPromptId = t.id;
  return { tag: 'Snoozed', reply: 'Back ' + fmt(t.at) + '.' };
}
const snooze = ms => snoozeUntil(new Date(Date.now() + ms));

// "done for today" closes what is due today. "that's all for today" only says goodnight.
const DONE_TODAY = /^(?:(?:i['’]?m|i am|we['’]?re)\s+)?(?:all\s+)?(?:done|finished|completed)\s+(?:for\s+(?:the\s+)?(?:today|day)|today|today only)$/i;
const SIGN_OFF = /^(?:that['’]?s|thats)\s+(?:all|it)\s+for\s+(?:today|the day)$|^(?:calling it a day|signing off|logging off|wrapping up(?: for (?:today|the day))?)$/i;
function signOff() {
  const late = openTasks().filter(isOverdue).length;
  return { tag: 'Noted', reply: 'Nice work. See you tomorrow.' + (late ? ' Still open: ' + late + ' overdue.' : '') };
}

// "Deadline for the report is today" and "Today it has to be done".
const DEADLINE_IS = /^deadline\s+(?:for|of|on)\s+(.+?)\s+(?:is|to|=|:)\s+(.+)$/i;
const DONE_BY = /^(?:(today|tomorrow|tonight)\s+)?(?:it|this|that)\s+(?:has|have|needs?|must|should)\s+to\s+(?:be\s+)?(?:done|finished|completed)(?:\s+(today|tomorrow|tonight))?$/i;
// "Team sync is tomorrow", also as the answer to "Is it done already?". Not done, just dated.
const DATE_IS = /^(?:(.+?)\s+)?(?:is|are|will be|it['’]?s|its)\s+(?:on\s+|due\s+|by\s+)?(.+)$/i;
function dateIs(line) {
  const m = line.match(DATE_IS);
  if (!m || /\b(done|not|and|but|if|when)\b|[?,;:]/i.test(line)) return null;
  const p = parseWhen(m[2]);
  if (!p.when || p.timed || p.rest.replace(/\W+/g, '')) return null;
  return { name: m[1] && !/^(it|this|that)$/i.test(m[1]) ? m[1] : '', when: p.when };
}
function setDateIs({ name, when }) {
  if (!name) {
    // The task a follow-up just asked about, else the one added or changed last.
    const lastBot = [...state.chat].reverse().find(m => m.role === 'bot');
    const pick = id => id && openTasks().find(x => x.id === id);
    const t = pick(lastBot && lastBot.id) || pick(state.lastAddedId) || pick(state.lastTouchedId);
    return t ? setDateKept(t, when) : { tag: '', reply: 'Which task is that for? Send the name with the date.' };
  }
  const found = matches(name, openTasks());
  if (found.length === 1) return setDateKept(found[0], when);
  if (found.length > 1) return { tag: '', reply: 'Which one: ' + names(found) + '?' };
  return { tag: '', reply: 'No open task matches "' + name + '". To save it as new, start with "add".' };
}
function setDateKept(t, when) {
  const same = t.due === ymd(when);
  state.lastTouchedId = t.id;
  if (!same) t.due = ymd(when);
  return { tag: 'Updated', reply: (same ? 'Yes, ' : '') + t.title + ' is due ' + Sched.short(t.due) + '. Kept open.' };
}
function setDue(t, p) {
  t.due = ymd(p.when);
  state.lastTouchedId = t.id;
  return { tag: 'Updated', reply: t.title + ' is due ' + Sched.short(t.due) + '.' };
}
function setDeadlineNamed(name, whenText) {
  const p = parseWhen(whenText);
  if (!p.when || p.rest.replace(/\W+/g, '')) return { tag: '', reply: 'Which date for the deadline?' };
  const found = matches(name, openTasks());
  if (found.length === 1) return setDue(found[0], p);
  return { tag: '', reply: found.length ? 'Which one: ' + names(found) + '?' : 'No open task matches "' + name + '".' };
}
// "it" is the task just added or changed.
function setDeadlineLatest(day) {
  const t = openTasks().find(x => x.id === state.lastAddedId) || openTasks().find(x => x.id === state.lastTouchedId);
  if (!t || !day) return { tag: '', reply: 'Which task and which date? For example: banner by Friday.' };
  return setDue(t, { when: parseWhen(/^tonight$/i.test(day) ? 'today' : day).when });
}

// Only what belongs to today. Overdue work from earlier days stays open: one tap should not close a missed deadline.
function clearToday() {
  const d = today();
  const mine = todayTasks().filter(t => {
    const x = Sched.current(forSched(t), d) || forSched(t);
    return Sched.dueOf(x) === d || x.atDate === d;
  });
  mine.forEach(t => applyStatus(t, 'done'));
  const late = openTasks().filter(isOverdue).length;
  const rest = late ? 'Still open: ' + late + ' overdue.' : '';
  if (!mine.length) return { tag: 'Noted', reply: 'Nothing was waiting for today, so you are clear. See you tomorrow.' + (rest ? ' ' + rest : '') };
  return { tag: 'Done for today', reply: rest };
}

// What is left today: overdue first, then today, then work in progress and undated tasks.
function todayReply() {
  const d = today();
  const list = todayTasks();
  const finished = state.tasks.filter(t => t.status === 'done' && t.doneAt && ymd(new Date(t.doneAt)) === d).length;
  const later = openTasks().filter(t => !list.includes(t)).length;
  const tail = [finished ? 'Done today: ' + finished + '.' : '', later ? later + ' more coming up.' : ''].filter(Boolean).join(' ');
  if (!list.length) return (finished ? 'All done for today. ' + finished + ' finished.' : 'Nothing left today.') + (later ? ' ' + later + ' more coming up.' : '');
  const view = t => Sched.current(forSched(t), d) || forSched(t);
  const clock = iso => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const label = t => {
    const x = view(t);
    if (Sched.isOverdue(x, d)) return 'was due ' + Sched.short(Sched.dueOf(x));
    if (t.at && ymd(new Date(t.at)) === d) return clock(t.at);
    if (t.repeat && t.repeat.time && x.due === d) return t.repeat.time;
    return Sched.dueOf(x) === d ? 'due today' : '';
  };
  const bucket = t => {
    const x = view(t);
    return Sched.isOverdue(x, d) ? 0 : Sched.dueOf(x) === d || x.atDate === d ? 1 : t.status === 'doing' ? 2 : 3;
  };
  const names = ['Overdue', 'Today', 'In progress', 'No date'];
  const parts = names.map((n, i) => {
    const items = list.filter(t => bucket(t) === i);
    return items.length ? n + '\n' + items.map(t => '- ' + t.title + (label(t) ? ' (' + label(t) + ')' : '')).join('\n') : '';
  }).filter(Boolean);
  return 'Left today: ' + list.length + '\n' + parts.join('\n') + (tail ? '\n' + tail : '');
}

function deleteTask(query) {
  let found = matches(query, openTasks());
  if (!found.length) found = matches(query, state.tasks);
  if (found.length > 1) return { tag: '', reply: 'Which one: ' + names(found) + '? Send delete and the full name.' };
  if (!found.length) return { tag: '', reply: 'No task matches "' + query.trim() + '". To save it as new, start with "add".' };
  state.tasks = state.tasks.filter(x => x.id !== found[0].id);
  return { tag: 'Deleted' };
}

function whenLabel(t) {
  const parts = [];
  if (t.due && !(t.repeat && t.repeat.type === 'daily')) {
    const n = Sched.daysBetween(today(), t.due);
    parts.push(isOverdue(t) ? 'was due ' + Sched.short(t.due) : n === 0 ? 'due today' : n === 1 ? 'due tomorrow' : 'due ' + Sched.short(t.due));
  }
  if (t.at && !(t.due === ymd(new Date(t.at)) && hhmm(new Date(t.at)) === '09:00')) parts.push(fmt(t.at));
  return parts.join(', ');
}

function listOpen(client) {
  const open = openTasks().filter(t => !client || clientsOf(t).includes(client));
  if (!open.length) return client ? 'Nothing open for ' + client + '.' : 'Nothing open.';
  return open.map(t => '- ' + t.title + (whenLabel(t) ? ' (' + whenLabel(t) + ')' : '')).join('\n');
}

// ---------- Repeating tasks ----------
// A finished repeating task comes back on its next occurrence. The finished one is kept for the weekly summary.
function rollover() {
  let changed = false;
  for (const t of state.tasks) {
    if (!t.repeat || t.status !== 'done') continue;
    const back = Sched.current(forSched(t), today());
    if (!back) continue;
    state.log.push({ title: t.title, client: t.client || null, doneAt: t.doneAt });
    Object.assign(t, { status: 'todo', due: back.due, at: null });
    delete t.doneAt; delete t.doneDate;
    changed = true;
  }
  if (changed) state.log = state.log.filter(l => l.doneAt > Date.now() - 60 * 86400e3);
  return changed;
}

const DAY_WORD = '(sun|mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?)(?:day)?';
const dayIndex = w => ['su', 'mo', 'tu', 'we', 'th', 'fr', 'sa'].indexOf(w.slice(0, 2).toLowerCase());

// "every Monday", "1st of every month", "weekdays", "daily". Returns { repeat, rest }.
function parseRepeat(text) {
  let repeat = null;
  let rest = text;
  const tries = [
    [new RegExp('\\b(?:on\\s+)?(?:every|each)\\s+' + DAY_WORD + 's?\\b', 'i'), m => ({ type: 'weekly', day: dayIndex(m[1]) })],
    [new RegExp('\\bon\\s+' + DAY_WORD + 's\\b', 'i'), m => ({ type: 'weekly', day: dayIndex(m[1]) })],
    [/\b(?:on\s+)?(?:every\s+|each\s+)?week\s?days?(?:\s+only)?\b|\bmon(?:day)?\s*(?:-|–|to)\s*fri(?:day)?\b/i, () => ({ type: 'weekdays' })],
    [/\b(?:on\s+)?(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)?\s+(?:day\s+)?(?:of\s+)?(?:every|each)\s+month\b/i, m => ({ type: 'monthly', day: Number(m[1]) })],
    [/\b(?:every\s+month|monthly)\s+on\s+(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)?\b/i, m => ({ type: 'monthly', day: Number(m[1]) })],
    [/\((?:daily|every ?day)\)|\bevery\s?day\b|\bdaily\s*$/i, () => ({ type: 'daily' })],
    [/\((?:weekly)\)|\bevery week\b|\bweekly\s*$/i, () => ({ type: 'weekly', day: new Date().getDay() })],
    [/\((?:monthly)\)|\bevery month\b|\bmonthly\s*$/i, () => ({ type: 'monthly', day: new Date().getDate() })],
  ];
  for (const [re, make] of tries) {
    const m = rest.match(re);
    if (!m) continue;
    repeat = make(m);
    if (repeat.type === 'monthly' && (repeat.day < 1 || repeat.day > 31)) { repeat = null; continue; }
    rest = rest.replace(m[0], ' ');
    break;
  }
  // "Daily standup notes" repeats, and keeps its name.
  if (!repeat && /\bdaily\b/i.test(rest)) repeat = { type: 'daily' };
  return { repeat, rest };
}

function setRepeat(t, repeat) {
  t.repeat = repeat;
  t.at = null;
  t.due = repeat ? Sched.nextOn(repeat, today()) : t.due || null;
}

// ---------- Dates and times ----------
function durationMs(n, unit) {
  const u = unit.toLowerCase();
  if (u.startsWith('w')) return n * 7 * 86400e3;
  if (u.startsWith('d')) return n * 86400e3;
  if (u.startsWith('h')) return n * 3600e3;
  return n * 60e3;
}

const MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const PREFIX = '(?:\\b(?:by|on|due)\\s+(?:the\\s+)?)';

// Parse a date and time out of the text. Returns { when: Date|null, rest: string }.
function parseWhen(text) {
  let s = text;
  const now = new Date();
  const deadline = /\b(?:by|due|before|deadline)\b/i.test(text);
  const take = re => {
    const m = s.match(re);
    if (m) s = s.replace(m[0], ' ');
    return m;
  };

  let m = take(/\bin\s+(\d+)\s*(minutes?|mins?|hours?|hrs?|days?|weeks?)\b/i);
  if (m) return { when: new Date(now.getTime() + durationMs(Number(m[1]), m[2])), rest: s, timed: true, dated: true, deadline };

  const date = new Date(now);
  let hasDate = false;
  let hour = null;
  let min = 0;
  const addDays = n => { date.setDate(date.getDate() + n); hasDate = true; };
  const setDay = (day, month, year) => {
    const d = new Date(now);
    if (month === null) {
      d.setDate(1);
      if (day < now.getDate()) d.setMonth(d.getMonth() + 1);
    } else {
      d.setMonth(month, 1);
    }
    d.setDate(day);
    if (year) d.setFullYear(Number(year));
    // A date from the last week is a passed deadline, not next year's.
    else if (month !== null && d < new Date(now.getTime() - 7 * 86400e3)) d.setFullYear(d.getFullYear() + 1);
    date.setTime(d.getTime());
    hasDate = true;
  };

  if (take(/\bday after tomorrow\b/i)) addDays(2);
  else if (take(/\btomorrow\s+(morning)\b/i)) { addDays(1); hour = 9; }
  else if (take(/\btomorrow\s+afternoon\b/i)) { addDays(1); hour = 15; }
  else if (take(/\btomorrow\s+(evening)\b/i)) { addDays(1); hour = 18; }
  else if (take(/\btomorrow\s+night\b/i)) { addDays(1); hour = 20; }
  else if (take(/\btomorrow\b(?!')/i)) addDays(1);
  else if (take(/\btonight\b/i)) { hour = 20; hasDate = true; }
  else if (take(/\bthis\s+evening\b/i)) { hour = 18; hasDate = true; }
  else if (take(/\bnext\s+week\b/i)) addDays(7);

  if (!hasDate) {
    if ((m = take(new RegExp(PREFIX + '?\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?' + MONTH + '\\b(?:,?\\s+(20\\d\\d)\\b)?', 'i'))) && Number(m[1]) <= 31)
      setDay(Number(m[1]), MONTHS.indexOf(m[2].slice(0, 3).toLowerCase()), m[3]);
    else if ((m = take(new RegExp(PREFIX + '?\\b' + MONTH + '\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,?\\s+(20\\d\\d)\\b)?', 'i'))) && Number(m[2]) <= 31)
      setDay(Number(m[2]), MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()), m[3]);
    else if ((m = take(new RegExp(PREFIX + '(\\d{1,2})(?:st|nd|rd|th)\\b', 'i'))) && Number(m[1]) <= 31)
      setDay(Number(m[1]), null);
    else if ((m = take(new RegExp('\\b(?:by|on|next|this)\\s+(' + DAYS.join('|') + ')\\b', 'i')) ||
                  take(new RegExp('\\b(' + DAYS.join('|') + ')\\s*$', 'i'))))
      addDays((DAYS.indexOf(m[1].toLowerCase()) - now.getDay() + 7) % 7 || 7);
  }
  if (take(/\btoday\b(?!')/i)) hasDate = true;

  m = s.match(/\b(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)\b/i) || s.match(/\bat\s+(\d{1,2})(?:[:.](\d{2}))?\b/i) ||
      s.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
  if (m && Number(m[1]) <= 23 && Number(m[2] || 0) <= 59) {
    let h = Number(m[1]);
    const ap = m[3] ? m[3].toLowerCase() : null;
    if (ap === 'pm' && h < 12) h += 12;
    if (ap === 'am' && h === 12) h = 0;
    if (!ap && h >= 1 && h <= 7) h += 12; // "at 3" means 3pm
    hour = h;
    min = Number(m[2] || 0);
    s = s.replace(m[0], ' ').replace(/\bat\s*(?=\s|$)/i, ' ');
  }

  if (!hasDate && /\bend of (?:the |this )?month\b/i.test(s)) {
    s = s.replace(/\b(?:by|on|at|to)?\s*(?:the\s+)?end of (?:the |this )?month\b/i, ' ');
    date.setMonth(date.getMonth() + 1, 0);
    hasDate = true;
  }
  if (!hasDate && hour === null) return { when: null, rest: s, timed: false, dated: false, deadline: false };
  const timed = hour !== null;
  date.setHours(hour === null ? 9 : hour, min, 0, 0);
  if (!hasDate && date <= now) date.setDate(date.getDate() + 1);
  // "today" with no time, after 9am: remind in an hour instead of in the past.
  if (hour === null && date <= now && ymd(date) === ymd(now)) date.setTime(now.getTime() + 3600e3);
  return { when: date, rest: s, timed, dated: hasDate, deadline };
}

function cleanTitle(s) {
  let t = s.replace(/\s+/g, ' ').trim();
  t = t.replace(/^(remind me to|remind me|i need to|need to|please)\s+/i, '');
  t = t.replace(/^to\s+/i, '');
  t = t.replace(/\s+(at|on|by|due)\s*$/i, '').trim();
  return t.charAt(0).toUpperCase() + t.slice(1);
}

// Names of tasks already listed: offer to tick them off.
function confirmDone(list) {
  state.ask = { status: 'done', tag: 'Done', ids: list.map(t => t.id) };
  return { tag: '', reply: 'Already on your list: ' + list.map(t => t.title).join(', ') + '. Mark done? Say yes.' };
}

function addTask(text) {
  const r = parseRepeat(text);
  const p = parseWhen(r.rest);
  const title = cleanTitle(p.rest);
  if (!title || /^remind( me)?$/i.test(title)) return { tag: '', reply: 'What should I call it?' };
  const same = openTasks().find(t => nameKey(t.title) === nameKey(title)) || existingFor(title);
  if (same && !p.when && !r.repeat && nameKey(same.title) === nameKey(title)) return confirmDone([same]);
  if (same && !p.when && !r.repeat) return { tag: '', reply: 'Which date for ' + same.title + '?' };
  const passed = p.when && p.when <= new Date();
  const t = same || { id: uid(), title, at: null, due: null, repeat: null, client: null, status: 'todo', touched: Date.now() };
  if (!same) state.tasks.push(t);
  state.lastAddedId = t.id;
  const tag = same ? 'Updated' : 'Added';
  if (r.repeat) {
    setRepeat(t, p.timed ? { ...r.repeat, time: hhmm(p.when) } : r.repeat);
    return { tag, reply: Sched.repeatLabel(t.repeat) + '.' };
  }
  if (!p.when) return { tag, reply: 'On your list. Say if it has a date.' };
  if (p.deadline || (p.dated && !p.timed)) t.due = ymd(p.when);
  if (passed) return { tag, reply: 'That time has passed. Send a new one.' };
  t.at = p.when.toISOString();
  return { tag, reply: p.deadline ? 'Due ' + Sched.short(t.due) + '. I will remind you ' + fmt(t.at) + '.' : 'Reminder ' + fmt(t.at) + '.' };
}

// ---------- Acknowledgements and follow-ups ----------
// "yess", "okk" and "thankss" are still yes, ok and thanks.
const squash = x => x.toLowerCase().replace(/(.)\1+/g, '$1').replace(/\s+/g, ' ').trim();
const YES = new Set(['yes', 'yea', 'yeah', 'yep', 'yup', 'ya', 'sure', 'ok', 'okay', 'done', 'yes done', 'correct', 'mark done', 'mark it done', 'mark them done'].map(squash));
const ACK = new Set([...YES, ...['k', 'thanks', 'thank you', 'thx', 'ty', 'hi', 'hello', 'hey', 'no', 'nope', 'cool', 'great', 'good', 'nice', 'noted', 'got it', 'alright', 'all good', 'perfect', 'fine', 'good morning', 'morning', 'good night'].map(squash)]);
const FINISHED = '(?:done|finished|completed|published|sent|submitted|posted|uploaded|launched|delivered|paid|shared|approved|checked|live)';
const LEFT = '(?:left|pending|remaining|not done)';

// A line that is only a date or time, such as "By 15 Dec 4pm".
function timeOnlyLine(line) {
  const p = parseWhen(line);
  const rest = p.rest.replace(/\b(by|at|on|due|for|it|that|this|remind|me|set|a|reminder|time|is|the)\b/gi, ' ').replace(/[\s,.]+/g, '');
  return p.when && !rest ? p.when : null;
}

function setTime(when) {
  const t = openTasks().find(x => x.id === state.lastAddedId);
  if (!t) return { tag: '', reply: 'Which task is that for? Send the name with the time.' };
  if (when <= new Date()) return { tag: '', reply: 'That time has passed. Send a new one for ' + t.title + '.' };
  t.at = when.toISOString();
  if (t.due) t.due = ymd(when);
  return { tag: 'Updated', reply: 'Reminder ' + fmt(t.at) + ' for ' + t.title + '.' };
}

// "Ads are published, banner is left": one part finished, one still open.
function partDone(line) {
  const m = line.match(new RegExp('^(.+?)\\s+(?:(?:is|are|has been|have been|was|were)\\s+)?(?:also\\s+)?' + FINISHED +
    '\\b[\\s,;.]*(?:but\\s+|and\\s+)?(.+?)\\s+(?:(?:is|are)\\s+)?(?:still\\s+)?' + LEFT + '$', 'i'));
  if (!m) return null;
  const finished = matches(m[1], openTasks());
  if (finished.length !== 1) return { tag: '', reply: 'Which task is that? Send its name with done.' };
  const t = finished[0];
  if (!matches(m[2], [t]).length) {
    applyStatus(t, 'done');
    return { tag: 'Done', reply: 'Still open: ' + m[2] + '.' };
  }
  // Both halves are in one task: split it at "and".
  const halves = t.title.split(/\s+and\s+/i);
  const open = halves.length === 2 ? halves.findIndex(h => matches(m[2], [{ title: h }]).length) : -1;
  if (open < 0) {
    t.title += ' (' + m[2] + ' left)';
    return { tag: 'Noted', reply: 'Kept open: ' + t.title + '.' };
  }
  const doneTitle = cleanTitle(halves[1 - open]);
  t.title = cleanTitle(halves[open]);
  pushDone(doneTitle, t);
  return { tag: 'Done', reply: 'Done: ' + doneTitle + '. Still open: ' + t.title + '.' };
}

function logDone(text) {
  if (matches(text, state.tasks).some(t => t.status === 'done')) return { tag: '', reply: 'Already done.' };
  pushDone(cleanTitle(text));
  return { tag: 'Done', reply: 'It was not on your list, so I added it to Done.' };
}

function reopen(t) {
  applyStatus(t, 'todo');
  state.lastTouchedId = t.id;
  return { tag: 'Reopened' };
}

function undo() {
  if (!state.undo) return { tag: '', reply: 'Nothing to undo.' };
  state.tasks = JSON.parse(state.undo);
  return { tag: 'Undone' };
}

// A repeating task ends for good: it stops coming back and is marked done.
function stopRepeating(t) {
  t.repeat = null;
  t.at = null;
  if (t.status !== 'done') applyStatus(t, 'done');
  state.lastTouchedId = t.id;
}

// The task name in "stop the recurring task for X" and similar wording, or null.
function stopQuery(line) {
  let m;
  if ((m = line.match(/^(?:please\s+)?(?:stop|end|cancel|drop|remove|delete|turn off|no more)\s+(?:the\s+)?(?:recurring|repeating|repeat|daily|weekly|monthly)\b\s*(.*?)(?:[.;!]\s+.*)?$/i)) && m[1]) return m[1];
  if ((m = line.match(/^(?:please\s+)?(?:stop|end|cancel)\s+(?:the\s+)?(.+?)\s+(?:recurring|repeating|repeat|daily|weekly|monthly|reminders?)(?:[.;!]\s+.*)?$/i))) return m[1];
  if ((m = line.match(/^stop (?:reminding me|the reminders?)\s+(?:about|for|of|on)\s+(.+?)(?:[.;!]\s+.*)?$/i))) return m[1];
  return null;
}

// "stop the recurring task for orders"
function stopRepeatingNamed(query) {
  query = query.split(/\s*[,;]\s*/)[0].replace(/\b(the|task|tasks|recurring|repeating|reminders?|for|of|about|me|my)\b/gi, ' ').replace(/\s+/g, ' ').trim();
  const found = matches(query, state.tasks.filter(t => t.repeat));
  if (found.length === 1) { stopRepeating(found[0]); return { tag: 'Stopped', reply: found[0].title + ' will not come back.' }; }
  if (found.length > 1) return { tag: '', reply: 'Which one: ' + names(found) + '?' };
  return { tag: '', reply: 'No repeating task matches "' + query + '".' };
}

// A new title that is an open task plus words like "remind" or "change deadline" is a change to that task.
const CHANGE_WORDS = /\b(remind|reminder|deadline|due|change|move|reschedule|postpone|snooze|awaiting|approval)\b/i;
function existingFor(title) {
  if (!CHANGE_WORDS.test(title)) return null;
  const t = ' ' + words(title).join(' ') + ' ';
  return openTasks().find(x => { const k = words(x.title).join(' '); return k && t.includes(' ' + k + ' ') && t.trim() !== k; }) || null;
}

// Corrections, changes and other phrasings that are not new tasks. Returns null if none fit.
function other(line) {
  let m;
  if (/^(undo|undo that|revert)$/i.test(line)) return undo();
  if ((m = line.match(/^(?:reopen|re-open|unmark|not done)\s*:?\s+(.+)$/i))) {
    const found = matches(m[1], state.tasks.filter(t => t.status === 'done'));
    if (found.length === 1) return reopen(found[0]);
  }
  if ((m = line.match(/^(?:all|everything)(?:\s+(?:is|are))?\s+done(?:\s+(?:except|but)\s+(.+))?$/i))) {
    const skip = m[1] ? matches(m[1], openTasks()) : [];
    if (m[1] && !skip.length) return { tag: '', reply: 'Which one should stay open? Send its full name.' };
    const list = openTasks().filter(t => !skip.includes(t));
    if (!list.length) return { tag: '', reply: 'Nothing open.' };
    state.ask = { status: 'done', tag: 'Done', ids: list.map(t => t.id) };
    return { tag: '', reply: 'Mark ' + list.length + ' done?\n' + list.map(t => '- ' + t.title).join('\n') + '\nSay yes.' };
  }
  if ((m = line.match(/^(?:rename|retitle)\s+(?:the\s+)?(.+?)\s+(?:to|as)\s+(.+)$/i))) {
    const found = matches(m[1], state.tasks);
    if (found.length === 1) { found[0].title = m[2].trim().replace(/^./, c => c.toUpperCase()).slice(0, 200); state.lastTouchedId = found[0].id; return { tag: 'Updated', reply: 'Renamed to ' + found[0].title + '.' }; }
    return { tag: '', reply: found.length ? 'Which one: ' + names(found) + '?' : 'No task matches "' + m[1] + '".' };
  }
  const stopping = stopQuery(line);
  if (stopping) return stopRepeatingNamed(stopping);
  if ((m = line.match(/^(?:move|change|shift|reschedule|postpone|push|remind me (?:about|of|for))\s+(.+)$/i))) {
    const p = parseWhen(m[1]);
    const name = p.rest.replace(/\s+/g, ' ').trim().replace(/(\s+(to|till|until|at|on|by|for))+$/i, '');
    const found = p.when ? matches(name, openTasks()) : [];
    if (found.length === 1) {
      const t = found[0];
      const r = remindAt(t, p.when);
      if (/^(move|change|shift|reschedule|postpone|push)/i.test(line) && !t.repeat && (t.due || !p.timed)) t.due = ymd(p.when);
      return { tag: 'Updated', reply: r.reply.replace('Back', 'Reminder') };
    }
  }
  // "note banner: waiting for the logo"
  if ((m = line.match(/^(?:add\s+)?(?:a\s+)?note\s+(?:to|for|on)?\s*(.+?)\s*(?::|\s-\s)\s*(.+)$/i))) {
    const found = matches(m[1], openTasks());
    if (found.length === 1) {
      found[0].notes = [found[0].notes, m[2]].filter(Boolean).join('\n');
      return { tag: 'Note saved' };
    }
  }
  // "banner every Monday" changes a task that is already listed
  const rp = parseRepeat(line);
  if (rp.repeat && rp.rest !== line) {
    const p = parseWhen(rp.rest);
    const found = matches(p.rest.replace(/\b(make|set|repeat|move|change|to|at|on)\b/gi, ' '), openTasks());
    if (found.length === 1) {
      setRepeat(found[0], p.timed ? { ...rp.repeat, time: hhmm(p.when) } : rp.repeat);
      return { tag: 'Updated', reply: Sched.repeatLabel(found[0].repeat) + '.' };
    }
  }
  if ((m = line.match(/^(?:not required|not needed|skip|cancel(?:led)?)(?:\s+today)?\s*:?\s+(.+)$/i)) && matches(m[1], openTasks()).length)
    return setStatus(m[1], 'done', 'Cancelled');
  if ((m = line.match(/^(.+?)\s+(?:(?:is|got|are)\s+)?over$/i)) && matches(m[1], openTasks()).length)
    return setStatus(m[1], 'done', 'Done');
  // "I have published the ads"
  if ((m = line.match(new RegExp('^(?:i|we)(?:[\'’]ve| have)?\\s+(?:just\\s+|already\\s+)?' + FINISHED + '\\s+(?:the\\s+)?(.+)$', 'i'))))
    return matches(m[1], openTasks()).length ? setStatus(m[1], 'done', 'Done') : logDone(m[1]);
  // "Report done public"
  if (!/^(need|remind|get|make sure|have to|want|ensure|to)\b/i.test(line) &&
      (m = line.match(/^(.+?)\s+(?:done|completed|finished)\s+(?!(?:for|by|at|on|today|tomorrow)\b)(.+)$/i)) &&
      matches(m[1] + ' ' + m[2], openTasks()).length === 1)
    return setStatus(m[1] + ' ' + m[2], 'done', 'Done');
  return null;
}

// ---------- One line of user input -> { tag, reply } ----------

// ---------- Checklists, priority, finding tasks and client reports ----------
const progress = t => (t.list || []).filter(i => i.done).length + ' of ' + (t.list || []).length + ' done';
const splitItems = text => text.split(/\s*[,;\n]\s*/).map(x => x.replace(/^[-•*]\s*/, '').trim()).filter(Boolean);
function addItems(q, items) {
  const found = matches(q, openTasks());
  if (found.length !== 1) return { tag: '', reply: found.length ? 'Which one: ' + names(found) + '?' : 'No open task matches "' + q + '".' };
  const t = found[0];
  t.list = t.list || [];
  for (const x of items.slice(0, 30)) if (!t.list.some(i => nameKey(i.text) === nameKey(x))) t.list.push({ text: x.slice(0, 120), done: false });
  t.list = t.list.slice(0, 50);
  state.lastTouchedId = t.id;
  return { tag: 'Checklist', reply: t.title + ': ' + progress(t) + '.' };
}
function tickItem(itemQ, taskQ) {
  const found = matches(taskQ, openTasks().filter(t => (t.list || []).length));
  if (found.length !== 1) return null;
  const t = found[0];
  const hit = matches(itemQ, t.list.filter(i => !i.done).map(i => ({ title: i.text, item: i })));
  if (hit.length !== 1) return null;
  hit[0].item.done = true;
  state.lastTouchedId = t.id;
  if (t.list.every(i => i.done)) {
    state.ask = { ids: [t.id], status: 'done', tag: 'Done' };
    return { tag: 'Ticked', reply: 'Ticked "' + hit[0].item.text + '". Every item on ' + t.title + ' is done. Mark the task done? Say yes.' };
  }
  return { tag: 'Ticked', reply: 'Ticked "' + hit[0].item.text + '". ' + t.title + ': ' + progress(t) + '.' };
}
function showChecklist(q) {
  const found = matches(q, openTasks().filter(t => (t.list || []).length));
  if (found.length !== 1) return null;
  const t = found[0];
  return { tag: '', reply: t.title + ' (' + progress(t) + '):\n' + t.list.map(i => '- ' + i.text + (i.done ? ' (done)' : '')).join('\n') };
}
function setPriority(q, on) {
  const found = matches(q, openTasks());
  if (!found.length) return null; // probably a new task, such as "Flag issue with supplier"
  if (found.length > 1) return { tag: '', reply: 'Which one: ' + names(found) + '?' };
  const t = found[0];
  if (on) t.priority = 'high'; else delete t.priority;
  state.lastTouchedId = t.id;
  return { tag: on ? 'Priority' : 'Updated', reply: on ? t.title + ' is marked high priority. It is listed first.' : t.title + ' is no longer high priority.' };
}
const haystack = t => [t.title, t.notes, t.client, ...(t.list || []).map(i => i.text)].filter(Boolean).join(' ').toLowerCase();
function findTasks(q) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = state.tasks.filter(t => words.every(w => haystack(t).includes(w)));
  if (!hits.length) return { tag: '', reply: 'No task mentions "' + q + '".' };
  const mark = t => t.status === 'done' ? ' (done)' : t.status === 'doing' ? ' (in progress)' : '';
  return { tag: '', reply: hits.length + ' found:\n' + hits.slice(0, 10).map(t => '- ' + t.title + mark(t)).join('\n') + (hits.length > 10 ? '\nand ' + (hits.length - 10) + ' more.' : '') };
}
function clientReport(c, days) {
  const since = Date.now() - days * 86400e3;
  const mine = t => clientsOf(t).includes(c);
  const seen = new Set();
  const finished = [...state.tasks.filter(t => t.status === 'done' && (t.doneAt || 0) >= since && mine(t)).map(t => t.title),
    ...state.log.filter(l => l.client === c && l.doneAt >= since).map(l => l.title)].filter(x => !seen.has(nameKey(x)) && seen.add(nameKey(x)));
  const open = state.tasks.filter(t => t.status !== 'done' && mine(t)).sort(byTime);
  const line = t => '- ' + t.title + (t.list && t.list.length ? ' (' + progress(t) + ')' : '') + (t.due && !(t.repeat) ? (isOverdue(t) ? ', was due ' : ', due ') + Sched.short(t.due) : '');
  const sec = (head, items) => items.length ? head + ' (' + items.length + ')\n' + items.join('\n') : '';
  const late = open.filter(isOverdue), rest = open.filter(t => !isOverdue(t));
  const body = [sec('Done', finished.map(x => '- ' + x)), sec('In progress', rest.filter(t => t.status === 'doing').map(line)),
    sec('Coming up', rest.filter(t => t.status !== 'doing').map(line)), sec('Overdue', late.map(line))].filter(Boolean);
  const head = c + ' update, ' + Sched.short(ymd(new Date(since))) + ' to ' + Sched.short(today());
  return body.length ? head + '\n\n' + body.join('\n\n') : 'Nothing recorded for ' + c + ' in the last ' + days + ' days.';
}
const REPORT_Q = /^(?:(weekly|monthly)\s+)?(?:client\s+)?(?:report|update|summary)\s+(?:for|on|of)\s+(.+)$|^(.+?)\s+(?:(weekly|monthly)\s+)?(?:client\s+)?(?:report|update)$/i;
// Commands about checklists, priority, finding tasks and client reports. Returns null when the line is something else.
function extraCommand(line) {
  let m;
  if ((m = line.match(/^(?:add|put)\s+(?:the\s+)?(?:items?|subtasks?|steps?|points?)\s+(.+?)\s+(?:to|on|in|for)\s+(.+)$/i))) return addItems(m[2], splitItems(m[1]));
  if ((m = line.match(/^(.+?)\s+checklist\s*:\s*(.+)$/i)) || (m = line.match(/^checklist\s+(?:for\s+|on\s+)?(.+?)\s*:\s*(.+)$/i))) return addItems(m[1], splitItems(m[2]));
  if ((m = line.match(/^(?:tick|check|cross)\s+off\s+(.+?)\s+(?:on|in|from|for)\s+(.+)$/i))) { const r = tickItem(m[1], m[2]); if (r) return r; }
  if ((m = line.match(/^(?:show\s+|what(?:'s| is)\s+)?(?:the\s+)?checklist\s+(?:for|on|of)\s+(.+)$/i))) { const r = showChecklist(m[1]); if (r) return r; }
  if ((m = line.match(/^(?:flag|prioriti[sz]e|star)\s+(.+)$/i))) { const r = setPriority(m[1], true); if (r) return r; }
  if ((m = line.match(/^(.+?)\s+(?:is|are)\s+(?:urgent|important|high priority|a priority|top priority)$/i))) { const r = setPriority(m[1], true); if (r) return r; }
  if ((m = line.match(/^(?:unflag|unstar|deprioriti[sz]e)\s+(.+)$/i)) || (m = line.match(/^(?:remove|clear)\s+(?:the\s+)?(?:flag|priority)\s+(?:from|on)\s+(.+)$/i))) { const r = setPriority(m[1], false); if (r) return r; }
  if ((m = line.match(/^(?:find|search)\s+tasks?\s+(?:for\s+|about\s+|with\s+)?(.+)$/i)) || (m = line.match(/^tasks?\s+(?:about|with|mentioning)\s+(.+)$/i))) return findTasks(m[1].trim());
  if ((m = line.match(REPORT_Q))) {
    const c = findClient((m[2] || m[3] || '').trim());
    if (c) { const monthly = /monthly/i.test(m[1] || m[4] || ''); return { tag: 'Report', reply: clientReport(c, monthly ? 30 : 7), report: true }; }
  }
  return null;
}

// Pattern check only, used by the router. extraCommand decides whether the line really is one of these.
const EXTRA_Q = /^(?:(?:add|put)\s+(?:the\s+)?(?:items?|subtasks?|steps?|points?)\s+.+\s+(?:to|on|in|for)\s+.+|.+\s+checklist\s*:\s*.+|checklist\s+.+:\s*.+|(?:tick|check|cross)\s+off\s+.+\s+(?:on|in|from|for)\s+.+|(?:show\s+|what(?:'s| is)\s+)?(?:the\s+)?checklist\s+(?:for|on|of)\s+.+|(?:flag|prioriti[sz]e|star|unflag|unstar)\s+.+|.+\s+(?:is|are)\s+(?:urgent|important|high priority|a priority|top priority)|(?:find|search)\s+tasks?\s+.+|tasks?\s+(?:about|with|mentioning)\s+.+)$/i;
// Messages with an exact answer that the app works out itself, so the AI is never asked.
const CHATTER = /^(lol|lmao|haha+|hehe+|oops|wow|hmm+|oh|ah|sorry\b.*|my bad|ok(?:ay)? thanks?|thanks? (?:a lot|so much)|thank you (?:so much|very much)|you(?:'| a)re (?:great|awesome|good|the best|smart)|good (?:afternoon|evening)|bye|see you|cheers)$/i;
// Telling the app about yourself or your business is not a task: "I have a jewellery brand called X based in Y".
const ABOUT_ME = /^(?:i|we)(?:'m| am| are|'re)?\s*(?:have|own|run|started|work|sell|make|am|are|founded|do)\b.*\b(?:brand|business|company|shop|store|startup|firm|studio|agency|label|called|named|based in|located in|based out of)\b/i;
const ABOUT_TASKY = /\b(?:need to|have to|has to|must|should|remind|tomorrow|tonight|today|every|by (?:mon|tue|wed|thu|fri|sat|sun|\d)|at \d|\d\s?(?:am|pm))\b/i;
const aboutMe = line => ABOUT_ME.test(line) && !ABOUT_TASKY.test(line);
// Searching the web: the app only builds a Google link. Nothing is sent anywhere until the person taps it.
const SEARCH_Q = /^(?:google|search(?: google| the web| online| for)?|look ?up|find online|web search)[:\s]+(.{2,150})$/i;
const searchLink = q => ({ label: q, url: 'https://www.google.com/search?q=' + encodeURIComponent(q) });

const DUE_Q = /^what(?:'?s| is)(?: due| pending| left| on| happening| planned)?(?: for| on)?\s+(tomorrow|(?:next )?(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?|\d{1,2}(?:st|nd|rd|th)?(?: \w+)?)\s*\??$/i;
const TODAY_Q = /^(today|what('?s| is) (left|due|on today|today|pending today|left today|pending|open)( today)?|left today|what do i have( today)?|what'?s on my list( today)?)\s*\??$/i;
const LIST_Q = /^(list|show|tasks|open|pending|all|(show|list)( me)?( my| the)?( open| pending)? (tasks|list))\s*\??$/i;
const CLIENT_Q = /^(?:show|list|what(?:'?s| is)(?: open| left| pending)?(?: for)?)\s+(?:me\s+)?(.+?)(?:\s+tasks)?\??$/i;
function handleLine(raw) {
  let line = raw.replace(/^\s*[-•*]\s+/, '').replace(/[\s.!,;✅✔️👍]+$/u, '').trim();
  line = line.replace(/\b(compelted|complted|compleated|completd|complet|dnoe|doen|donee+)\b/gi, 'done')
    .replace(/\b(ho\s?ga?ya|ho\s?gya)\b/gi, 'done');
  { const keep = state.ask; state.ask = null; const x = extraCommand(line); if (x) return x; state.ask = keep; }
  line = line.replace(/^(?:please\s+)?mark\s+(?:the\s+)?(.+?)\s+(?:as\s+)?(done|complete|completed|finished)$/i, '$1 done')
    .replace(/^(?:please\s+)?(?:tick|check|cross)\s+off\s+(?:the\s+)?(.+)$/i, '$1 done');
  // "Yes the due one is done" means "the due one is done".
  if (!ACK.has(squash(line))) line = line.replace(/^(?:(?:yes+|yeah|yep|ok(?:ay)?|also|and|so)\b[\s,]+)+/i, '');
  const lower = line.toLowerCase();
  const ask = state.ask;
  state.ask = null;
  let m;

  if (ask && ask.ids && YES.has(squash(line))) {
    openTasks().filter(t => ask.ids.includes(t.id)).forEach(t => applyStatus(t, ask.status));
    return { tag: ask.tag };
  }
  if (!line) return { tag: /[👍✅✔]/u.test(raw) ? 'Noted' : '' };
  if (/^(add\s+)?(a\s+)?note\s.+:/i.test(line)) { const n = other(line); if (n) return n; }
  if (/^(weekly|week|this week'?s?)?\s*(summary|report card|recap)$/i.test(line)) return { tag: '', reply: weeklySummary() };
  if ((m = line.match(/^(?:show|list|what(?:'?s| is)(?: open| left| pending)?(?: for)?)\s+(?:me\s+)?(.+?)(?:\s+tasks)?\??$/i)) && findClient(m[1]))
    return { tag: '', reply: listOpen(findClient(m[1])) };
  if ((m = line.match(/^(?:please\s+)?(?:(?:add|create|new)\s+(?:(?:a|an|one)\s+)?(?:new\s+)?(?:task|reminder)(?:\s+(?:for|to))?|add|new task|task)\s*[:-]?\s+(.+)$/i)))
    return addTask(m[1]);
  if (/^(help|\?)$/.test(lower)) return { tag: '', reply: HELP };
  if (TODAY_Q.test(lower))
    return { tag: '', reply: todayReply() };
  if (LIST_Q.test(lower))
    return { tag: '', reply: listOpen() };
  if (ACK.has(squash(line)) && !/\bdone$/i.test(line)) return { tag: 'Noted' };
  if (CHATTER.test(line)) return { tag: 'Noted' };
  if ((m = line.match(SEARCH_Q))) return { tag: 'Search', reply: 'Tap to search Google.', link: searchLink(m[1].trim()) };
  if (aboutMe(line)) return { tag: 'Noted', reply: 'Good to know. I did not save it as a task. To add one, start with "add".' };
  // "what is due tomorrow", "what's on Friday"
  if ((m = line.match(DUE_Q))) {
    const p = parseWhen(m[1]);
    if (p.when) {
      const day = ymd(p.when);
      const list = state.tasks.filter(t => t.status !== 'done' && (t.due === day || (t.at && ymd(new Date(t.at)) === day)));
      return { tag: '', reply: list.length ? 'Due ' + Sched.short(day) + ':\n' + list.map(t => '• ' + t.title).join('\n') : 'Nothing due ' + Sched.short(day) + '.' };
    }
  }

  // Snooze the reminder just sent.
  if (/^(later|snooze|not yet|remind me later|remind later|remind me again)$/.test(lower)) return snooze(3600e3);
  if ((m = line.match(/^(?:(?:remind(?: me)?(?: again)?|later|snooze)\s+)?in\s+(\d+)\s*(minutes?|mins?|hours?|hrs?|days?|weeks?)$/i)))
    return snooze(durationMs(Number(m[1]), m[2]));
  if ((m = line.match(/^(?:remind(?: me)?(?: again)?|later|snooze(?: until| till)?)\s+(.+)$/i))) {
    const p = parseWhen(m[1]);
    if (p.when && !p.rest.trim()) return snoozeUntil(p.when);
  }

  if (DONE_TODAY.test(line)) return clearToday();
  if (SIGN_OFF.test(line)) return signOff();
  if ((m = line.match(DEADLINE_IS))) return setDeadlineNamed(m[1], m[2]);
  if ((m = line.match(DONE_BY))) return setDeadlineLatest(m[1] || m[2]);
  if ((m = dateIs(line))) return setDateIs(m);

  const extra = other(line);
  if (extra) return extra;

  const when = timeOnlyLine(line);
  if (when) return setTime(when);

  const part = partDone(line);
  if (part) return part;

  // Cancelled or dropped.
  if ((m = line.match(/^(.+?)\s+(?:(?:is|are|was|has been)\s+)?(?:over|ended|no longer needed|not needed anymore)$/i)) && matches(m[1], state.tasks.filter(t => t.repeat)).length === 1)
    return stopRepeatingNamed(m[1]);
  if ((m = line.match(/^(.+?)\s+(?:(?:is|are|was|has been)\s+)?(not required|not needed|cancell?ed|cancel|dropped)$/i)))
    return setStatus(m[1], 'done', 'Cancelled');

  // Still open: "X isn't launched yet", "X not done".
  if (/(\bnot|n['’]t)\s+(yet\s+)?(done|finished|completed?|launched|live|ready|sent|published)\b/i.test(line) || /(\bnot|n['’]t)\b.*\byet$/i.test(line))
  {
    const subject = line.split(/\s+(?:is\s+|are\s+|has\s+|have\s+|was\s+)?(?:not\b|isn['’]t\b|aren['’]t\b|hasn['’]t\b|haven['’]t\b)/i)[0];
    const open = matches(subject, openTasks());
    if (open.length === 1) state.lastTouchedId = open[0].id;
    const done = open.length ? [] : matches(subject, state.tasks.filter(t => t.status === 'done'));
    return done.length === 1 ? reopen(done[0]) : { tag: 'Still open' };
  }

  // In progress.
  if (/^(in progress|in process|started|working on it)$/i.test(line)) return setStatus('', 'doing', 'Doing');
  if ((m = line.match(/^(.+?)\s+(?:(?:is|are)\s+)?(?:still\s+)?(in progress|in process|in (?:the )?making|ongoing|being done|started)$/i)))
    return setStatus(m[1], 'doing', 'Doing');
  if ((m = line.match(/^(doing|start|starting|started|working on)\b\s*(.*)$/i))) {
    if (m[2] && !matches(m[2], openTasks()).length) return addTask(line);
    return setStatus(m[2], 'doing', 'Doing');
  }

  // Done: "done X", "done with X", "X done", "X is completed for today".
  if (/\?$/.test(line) && /\b(done|finished|completed|marked|ticked)\b/i.test(line)) {
    const about = line.replace(/\?$/, '').replace(/\b(is|are|was|were|has|have|been|did|you|it|that|this|them|all|mark|marked|tick|ticked|as|done|finished|completed|off|yet)\b/gi, ' ').trim();
    const found = about ? matches(about, state.tasks) : [];
    if (found.length === 1) {
      const t = found[0];
      if (t.status === 'done') return { tag: '', reply: 'Yes, ' + t.title + ' is done.' };
      state.ask = { status: 'done', tag: 'Done', ids: [t.id] };
      return { tag: '', reply: 'Not yet. Mark ' + t.title + ' done? Say yes.' };
    }
    state.ask = { status: 'done', tag: 'Done' };
    return { tag: '', reply: openTasks().length ? 'Still open:\n' + listOpen() + '\nSend the names to tick off.' : 'Yes, nothing is open.' };
  }
  if ((m = line.match(/^(done|finished|completed?)\b\s*:?\s*(.*)$/i))) {
    const query = m[2].replace(/^(with|the)\s+/i, '').replace(/\s+(for today|today|now|already)$/i, '');
    if (/^complete$/i.test(m[1]) && query && !matches(query, openTasks()).length) return addTask(line);
    return setStatus(query, 'done', 'Done');
  }
  if ((m = line.match(/^(.+?)\s+(done|finished|completed|complete)(?:\s+(?:for today|for now|today|now|already|also|too))*$/i))) {
    const query = m[1].replace(/(\s+(is|are|was|were|has been|have been|got|all|also|both))+$/i, '')
      .replace(/^(i(['’]ve| have)?\s+)/i, '').replace(/^(it|that|this)$/i, '');
    return setStatus(query, 'done', 'Done');
  }
  // "Ads are published" reports finished work, unless it is phrased as something to do.
  if (!/^(need|remind|get|make sure|have to|want|ensure|to)\b/i.test(line) &&
      (m = line.match(new RegExp('^(.+?)\\s+(?:(?:is|are|has been|have been|was|were|got)\\s+)?(?:(?:also|now|all)\\s+)?' + FINISHED + '(?:\\s+(?:today|now|also|too))*$', 'i')))) {
    if (matches(m[1], openTasks()).length) return setStatus(m[1], 'done', 'Done');
    return logDone(line);
  }
  if ((m = line.match(new RegExp('^(.+?)\\s+(?:(?:is|are)\\s+)?(?:still\\s+)?' + LEFT + '$', 'i'))) && matches(m[1], openTasks()).length)
    return { tag: 'Still open' };
  if ((m = line.match(new RegExp('^' + FINISHED + '\\s+(?:the\\s+)?(.+)$', 'i'))) && matches(m[1], openTasks()).length === 1)
    return setStatus(m[1], 'done', 'Done');
  if ((m = line.match(/^(delete|remove)\s+(.+)$/i))) return deleteTask(m[2]);

  // Names sent after "Which one?" or a question about done
  if (ask && ask.when && matches(line, openTasks()).length === 1) return remindAt(matches(line, openTasks())[0], new Date(ask.when));
  if (ask && !ask.ids && !ask.when && (matches(line, openTasks()).length || severalNamed(line, openTasks()).length))
    return setStatus(line, ask.status, ask.tag);

  // Questions and chat are not tasks.
  if (/\?$/.test(line) || /^(you|u|why|what|how|did|does|can you|could you|it['’]?s|that['’]?s|this is|i already|i have already|already)\b/i.test(line))
    return { tag: '', reply: 'Not added. To save it as a task, start with "add". To look it up, start with "google".' };

  const listed = severalNamed(line, openTasks());
  if (listed.length) return confirmDone(listed);
  return addTask(line);
}

// ---------- AI reading of messages (Cloudflare Workers AI) ----------
// The phrase rules above stay as the fallback when the AI cannot be reached.
let aiPausedUntil = 0; // set when the free daily AI allowance is used up
const useAI = () => Date.now() >= aiPausedUntil && !!CONFIG.API_BASE && state.ai !== false && !!(state.key || auth) && typeof fetch === 'function' && navigator.onLine !== false;

// ---------- The mediator: decides whether a message needs the AI ----------
// Short, plain messages have one clear reading, so the app's own rules handle them. Anything open to interpretation goes to the AI.
const TASK_VERB = /^(?:remind me to|call|phone|email|mail|text|message|whatsapp|send|buy|pay|book|print|order|follow up|check|review|prepare|submit|file|renew|collect|pick up|drop|schedule|plan|write|update|finish|confirm|arrange|meet|visit|ship|dispatch|invoice|post|upload|design|draft|clean|fix|pack|deliver|courier)\b/i;
const OPEN_TO_READING = /\b(?:and|then|also|but|instead|cancel|stop|delete|remove|change|move|reschedule|postpone|push|rename|no longer|it|its|that|this|them|those|same|again|undo|more|less|only)\b|[?]/i;
const STARTED = /^(.+?)\s+(?:is\s+)?(?:in progress|started|underway)$|^(?:started|starting|start|working on)\s+(.+)$/i;
function route(lines, text) {
  if (lines.length !== 1) return { use: 'ai', why: 'several lines' };
  const line = text.replace(/[\s.!,;]+$/u, '').trim();
  if (fixedCommand(text)) return { use: 'rules', why: 'fixed command' };
  if (/^add\s+\S/i.test(line) && !EXTRA_Q.test(line)) return { use: 'rules', why: 'says add' };
  { const r = line.match(REPORT_Q); if (r && findClient((r[2] || r[3] || '').trim())) return { use: 'rules', why: 'client report' }; }
  if (state.lastPromptId && /^(?:later|snooze|remind me (?:later|tomorrow))$/i.test(line)) return { use: 'rules', why: 'answer to a reminder' };
  const words = line.split(/\s+/).length;
  let m = line.match(STARTED);
  if (m && matches(m[1] || m[2], openTasks()).length === 1) return { use: 'rules', why: 'one task started' };
  if (words >= 2 && words <= 10 && TASK_VERB.test(line) && !OPEN_TO_READING.test(line) && !matches(line, openTasks()).length)
    return { use: 'rules', why: 'plain new task' };
  return { use: 'ai', why: 'open to reading' };
}

// Commands with one fixed meaning do not need the AI.
function fixedCommand(line) {
  const plain = line.replace(/[\s.!,;]+$/u, '').trim();
  if (DONE_TODAY.test(plain) || SIGN_OFF.test(plain) || DEADLINE_IS.test(plain) || DONE_BY.test(plain) || !!dateIs(plain)) return true;
  if (/^(help|\?|list|undo)$/i.test(line) || (state.ask && state.ask.ids && YES.has(squash(line)))) return true;
  // "ok" or "thanks" needs no AI, unless it answers a question.
  const last = [...state.chat].reverse().find(m => m.role === 'bot');
  if (ACK.has(squash(line)) && !/\?/.test(last ? last.text : '')) return true;
  if (/^(weekly )?(summary|recap)$/i.test(line)) return true;
  if (stopQuery(line)) return true;
  const show = line.match(CLIENT_Q);
  if (show && findClient(show[1])) return true;
  if (TODAY_Q.test(line) || LIST_Q.test(line) || DUE_Q.test(line) || CHATTER.test(line) || aboutMe(line) || SEARCH_Q.test(line) || EXTRA_Q.test(line)) return true;
  return plainDone(line);
}

// "banner done" naming exactly one whole task is certain, so it is ticked off at once without waiting for the AI.
function plainDone(line) {
  const m = line.match(/^(.+?)\s+(?:(?:is|are)\s+)?(?:done|finished|completed|checked)(?:\s+(?:for\s+)?today)?[.! ]*$/i) || line.match(/^done(?:\s+with)?\s+(.+?)[.! ]*$/i);
  if (!m || /[,:;\n&?]|\b(and|but|not|all|except|left|both|every)\b|n['’]t\b/i.test(line)) return false;
  const found = matches(m[1], openTasks());
  return found.length === 1 && !/:|\band\b/i.test(found[0].title);
}

let aiStatus = 0;

async function askAI(message, history) {
  // Open tasks, every repeating task (even a finished one), finished tasks the message names, and the latest finished.
  const said = new Set(words(message));
  const finished = state.tasks.filter(t => t.status === 'done');
  const recent = [...finished].sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0)).slice(0, 10);
  const shown = [...new Set([...openTasks(), ...finished.filter(t => t.repeat || words(t.title).some(w => said.has(w))), ...recent])].slice(0, 60);
  const now = new Date();
  const res = await fetch(CONFIG.API_BASE + '/interpret', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...credentials() },
    signal: AbortSignal.timeout(12000),
    body: JSON.stringify({
      message: message.slice(0, 1500),
      now: now.toLocaleDateString('en-GB', { weekday: 'long' }) + ' ' + localStamp(now),
      tasks: shown.map((t, i) => ({ n: i + 1, title: t.title.slice(0, 140), status: t.status, when: t.at ? localStamp(new Date(t.at)) : '',
        due: t.due || '', repeat: t.repeat ? Sched.repeatLabel(t.repeat) : '', client: t.client || '' })),
      clients: state.clients || [],
      chat: history.map(m => ({ role: m.role, text: m.text.slice(0, 300) }))
    })
  });
  aiStatus = res.status;
  if (res.status === 401 && auth && typeof endSession === 'function') endSession('Your sign-in ended. Sign in again.');
  if (res.status === 503 && (await res.json().catch(() => ({}))).error === 'ai limit') {
    aiPausedUntil = Date.now() + 3600e3; // try again in an hour
    throw Object.assign(new Error('AI limit'), { aiLimit: true });
  }
  if (!res.ok) throw new Error('AI ' + res.status);
  return { ...(await res.json()), shown };
}

// Apply the AI's actions, checking each one against the real task list.
function applyActions({ actions, reply, shown }, message = '') {
  // Do not trust a client the message never named, or a note that only repeats the schedule.
  actions = actions.map(a => ({ ...a,
    client: a.client && message.toLowerCase().includes(String(a.client).toLowerCase()) ? a.client : null,
    notes: a.notes && !(a.type === 'add' && (parseRepeat(a.notes).repeat || parseWhen(a.notes).when)) ? a.notes : null }));
  // "The banner is ready" does not finish the banner: only an explicit completion word does.
  if (/\b(?:is|are|was|were)\s+(?:ready|prepared|almost|nearly)\b/i.test(message) && !/\b(?:done|finish\w*|complet\w*|sent|deliver\w*|paid|submitted|ticked)\b/i.test(message))
    actions = actions.filter(a => !(a.type === 'status' && a.status === 'done'));
  if (/^(task |reminder )?(added|updated|done|noted)\.?$/i.test(reply || '')) reply = '';
  const tags = [];
  const notes = [];
  const searches = [];
  const time = w => {
    const d = w ? new Date(w) : null;
    if (!d || isNaN(d)) return null;
    if (d <= new Date()) { notes.push('That time has passed. Send a new one.'); return null; }
    return d.toISOString();
  };
  const day = d => /^\d{4}-\d\d-\d\d/.test(d || '') && !isNaN(Date.parse(d.slice(0, 10))) ? d.slice(0, 10) : null;
  const repeatFrom = a => {
    const rep = { type: a.repeat };
    const on = Number(a.repeatOn);
    const from = new Date((day(a.when) || day(a.due) || today()) + 'T00:00');
    if (rep.type === 'weekly') rep.day = Number.isInteger(on) && on >= 0 && on <= 6 && a.repeatOn !== undefined ? on : from.getDay();
    if (rep.type === 'monthly') rep.day = Number.isInteger(on) && on >= 1 && on <= 31 ? on : from.getDate();
    const clock = (a.when || '').slice(11, 16);
    if (/^\d\d:\d\d$/.test(clock)) rep.time = clock;
    return rep;
  };
  // Set the repeat, deadline and reminder the AI found. Returns false if there were none.
  const schedule = (t, a) => {
    if (['daily', 'weekdays', 'weekly', 'monthly'].includes(a.repeat)) {
      setRepeat(t, repeatFrom(a));
      notes.push(Sched.repeatLabel(t.repeat) + '.');
      return true;
    }
    const due = day(a.due);
    if (due && !t.repeat) t.due = due;
    const at = time(a.when || (due && due > today() ? due + 'T09:00' : ''));
    if (at) { t.at = at; if (t.due && !due && !t.repeat) t.due = ymd(new Date(at)); }
    if (due) notes.push('Due ' + Sched.short(due) + (at ? ', reminder ' + fmt(at) : '') + '.');
    else if (at) notes.push('Reminder ' + fmt(at) + '.');
    return !!(due || at);
  };
  // Do not add a "done" copy of a task the same answer is already ticking off.
  const ticked = actions.filter(a => a.type === 'status' && shown[a.task - 1]).map(a => nameKey(shown[a.task - 1].title));
  for (const a of actions) {
    if (a.type === 'search') { const q = String(a.query || '').replace(/\s+/g, ' ').trim().slice(0, 150); if (q.length > 1) searches.push(q); continue; }
    const t = shown[a.task - 1] && state.tasks.find(x => x.id === shown[a.task - 1].id);
    const title = cleanTitle(String(a.title || '').slice(0, 200));
    if (a.type === 'add' && title) {
      if (a.status === 'done' && ticked.includes(nameKey(title))) continue;
      const same = openTasks().find(x => nameKey(x.title) === nameKey(title));
      if (same) { if (schedule(same, a)) { tags.push('Updated'); state.lastTouchedId = same.id; } continue; }
      // "NYE packages, change deadline to Monday" updates NYE packages, it is not a new task
      const folded = existingFor(title);
      if (folded) { if (schedule(folded, a)) { tags.push('Updated'); state.lastTouchedId = folded.id; } continue; }
      if (a.status === 'done') { pushDone(title, { client: findClient(a.client) }); tags.push('Done'); continue; }
      const task = { id: uid(), title, at: null, due: null, repeat: null, client: findClient(a.client), status: a.status === 'doing' ? 'doing' : 'todo', touched: Date.now() };
      if (a.notes) task.notes = String(a.notes).slice(0, 2000);
      state.tasks.push(task);
      state.lastAddedId = task.id;
      tags.push('Added');
      // The AI sometimes leaves out a date that is plainly in the message: read it here.
      if (!schedule(task, a) && a.status !== 'done') {
        const r = parseRepeat(message), p = parseWhen(r.rest || message);
        if (r.repeat) { setRepeat(task, r.repeat); notes.push(Sched.repeatLabel(task.repeat) + '.'); }
        else if (p.when && p.when > new Date()) {
          if (p.deadline || !p.timed) { task.due = ymd(p.when); notes.push('Due ' + Sched.short(task.due) + '.'); }
          if (p.timed) { task.at = p.when.toISOString(); notes.push('Reminder ' + fmt(task.at) + '.'); }
        }
      }
    } else if (!t) {
      continue;
    } else if (a.type === 'status' && ['todo', 'doing', 'done'].includes(a.status)) {
      if (t.status === a.status) continue;
      applyStatus(t, a.status);
      state.lastTouchedId = t.id;
      tags.push({ todo: 'Reopened', doing: 'Doing', done: 'Done' }[a.status]);
    } else if (a.type === 'remind') {
      if (a.repeat === 'none') setRepeat(t, null);
      if (!schedule(t, a) && a.repeat !== 'none') continue;
      state.lastTouchedId = t.id;
      tags.push('Updated');
    } else if (a.type === 'note' && a.notes) {
      t.notes = [t.notes, String(a.notes).slice(0, 2000)].filter(Boolean).join('\n');
      tags.push('Note saved');
    } else if (a.type === 'client' && findClient(a.client)) {
      t.client = findClient(a.client);
      tags.push('Updated');
    } else if (a.type === 'rename' && title) {
      t.title = title;
      state.lastTouchedId = t.id;
      tags.push('Updated');
    } else if (a.type === 'stop') {
      if (!t.repeat) continue; // only a repeating task can be stopped
      stopRepeating(t);
      tags.push('Stopped');
    } else if (a.type === 'delete') {
      state.tasks = state.tasks.filter(x => x.id !== t.id);
      tags.push('Deleted');
    }
  }
  return { tags: searches.length ? [...tags, 'Search'] : tags, searches, reply: [reply, ...notes.filter(n => !(reply || '').includes(n))].filter(Boolean).join('\n') };
}

let queue = Promise.resolve();

// A message can hold several lines, e.g. "banner done" on each line.
function handleText(raw) {
  const lines = raw.split(/\n+/).map(l => l.trim()).filter(Boolean);
  if (!lines.length) return;
  const text = lines.join('\n');
  const r = useAI() ? route(lines, text) : { use: 'rules', why: 'AI off' };
  state.route = state.route || { rules: 0, ai: 0 };
  state.route[r.use]++;
  if (r.use === 'rules') return runRules(addMsg('user', text), lines);
  const history = state.chat.slice(-6);
  const userMsg = addMsg('user', text);
  setThinking(true);
  // One at a time, so a quick second message sees the result of the first.
  queue = queue.then(async () => {
    let result;
    try {
      result = await askAI(text, history);
    } catch (e) {
      console.warn('AI unavailable, using rules', e);
      setThinking(false);
      // The daily limit is not a wording problem: no miss is saved, and the person is told once.
      if (e && e.aiLimit) addMsg('bot', 'The AI has used its free allowance for now, so I will use basic commands. It is tried again in an hour.');
      else if (aiStatus >= 500) noteMiss(text, 'AI error ' + aiStatus, 'ai-error');
      return runRules(userMsg, lines);
    }
    setThinking(false);
    const before = JSON.stringify(state.tasks);
    const { tags, reply, searches } = applyActions(result, text);
    if (JSON.stringify(state.tasks) !== before) state.undo = before;
    state.ask = null;
    userMsg.tag = summarize(tags);
    save();
    if (!tags.length && (MISS.test(reply) || /\?\s*$/.test(reply))) noteMiss(text, reply, 'unclear');
    if (reply) addMsg('bot', reply);
    for (const q of searches || []) addMsg('bot', 'Tap to search Google.', { link: searchLink(q) });
    if (reply || (searches || []).length) { /* answered */ }
    else if (!tags.length) { addMsg('bot', 'Noted.'); if (!/^(thanks|thank you|ok|okay|hi|hello)\b/i.test(text)) noteMiss(text, 'Noted (nothing changed)', 'no-action'); }
  }).catch(e => { setThinking(false); console.error(e); });
}

function runRules(userMsg, lines) {
  const tags = [];
  const replies = [];
  const parts = lines.flatMap(l => {
    const segs = l.split(/\s*[,;]\s*/);
    const status = /\b(done|completed|finished|in progress|started|working on)$/i;
    return segs.length > 1 && segs.every(x => status.test(x)) ? segs : [l];
  });
  const before = JSON.stringify(state.tasks);
  for (const line of parts) {
    const r = handleLine(line);
    if (r.tag) tags.push(r.tag);
    if (r.reply) replies.push(r.link || r.report ? { text: r.reply, link: r.link, report: r.report } : r.reply);
    if (r.reply && !r.tag && MISS.test(r.reply)) noteMiss(line, r.reply, 'unclear');
    else if (/^undo$/i.test(line)) { const prev = [...state.chat].reverse().filter(m => m.role === 'user')[1]; if (prev) noteMiss(prev.text, 'User undid it', 'undone'); }
  }
  if (JSON.stringify(state.tasks) !== before) state.undo = before;
  userMsg.tag = summarize(tags);
  save();
  for (const r of replies) typeof r === 'string' ? addMsg('bot', r) : addMsg('bot', r.text, r.link ? { link: r.link } : { report: true });
}

// Reminders, the morning list and follow-ups, shown in the chat. The server sends the same ones as notifications.
function checkDue() {
  const changed = rollover();
  const d = new Date();
  const list = Sched.messages(state.tasks.map(forSched), {
    date: ymd(d), mins: d.getHours() * 60 + d.getMinutes(), now: d.getTime(),
    daily: state.daily.on ? state.daily : null, sent: state.sent, catchUp: true
  });
  if (!changed && !list.length) return;
  Sched.markSent(state.sent, list, d.getTime());
  for (const m of list) {
    if (m.id) state.lastPromptId = m.id;
    state.chat.push({ role: 'bot', tag: '', id: m.id || undefined,
      text: /^r:|^o:/.test(m.key) ? 'Reminder: ' + m.title : m.title + (m.body ? '\n' + m.body : '') });
  }
  save();
  renderChat(true);
}

state = loadState();
signatures = new Map(state.tasks.map(t => [t.id, signature(t)]));
