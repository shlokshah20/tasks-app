// Scheduling rules shared by the app and the Worker, so chat messages and notifications always agree.
// Dates are local "YYYY-MM-DD" strings. Times are minutes since local midnight.
(function (root) {
  const DAY = 86400e3;
  const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  const utc = ymd => new Date(ymd + 'T00:00:00Z');
  const addDays = (ymd, n) => new Date(utc(ymd).getTime() + n * DAY).toISOString().slice(0, 10);
  const dayOf = ymd => utc(ymd).getUTCDay();
  const daysBetween = (a, b) => Math.round((utc(b) - utc(a)) / DAY);
  const short = ymd => utc(ymd).getUTCDate() + ' ' + MONTHS[utc(ymd).getUTCMonth()];
  const toMins = hhmm => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };
  const ordinal = n => n + (n % 100 > 10 && n % 100 < 14 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th');

  // repeat: { type: 'daily' | 'weekdays' | 'weekly' | 'monthly', day, time }
  function occurs(rep, ymd) {
    const d = utc(ymd);
    if (rep.type === 'daily') return true;
    if (rep.type === 'weekdays') return d.getUTCDay() >= 1 && d.getUTCDay() <= 5;
    if (rep.type === 'weekly') return d.getUTCDay() === rep.day;
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    return d.getUTCDate() === Math.min(rep.day, last);
  }
  function nextOn(rep, from) {
    for (let i = 0; i < 40; i++) if (occurs(rep, addDays(from, i))) return addDays(from, i);
    return from;
  }
  // Latest occurrence up to `until`, but after `after`.
  function lastOn(rep, until, after) {
    for (let d = until, i = 0; i < 40 && d > after; i++, d = addDays(d, -1)) if (occurs(rep, d)) return d;
    return null;
  }
  function repeatLabel(rep) {
    const when = { daily: 'Every day', weekdays: 'Weekdays', weekly: 'Every ' + DAYS[rep.day], monthly: ordinal(rep.day || 1) + ' of every month' }[rep.type];
    return when + (rep.time ? ', ' + rep.time : '');
  }

  // A task as it stands on `date`: a finished repeating task comes back on its next occurrence.
  // Returns null when there is nothing to do.
  function current(t, date) {
    if (t.status === 'done') {
      const back = t.repeat && t.doneDate ? lastOn(t.repeat, date, t.doneDate) : null;
      return back ? { ...t, status: 'todo', due: back, at: null, atDate: null } : null;
    }
    if (t.repeat && /daily|weekdays/.test(t.repeat.type) && t.due && t.due < date)
      return { ...t, due: lastOn(t.repeat, date, t.due) || t.due };
    return t;
  }
  const dueOf = t => t.due || t.atDate || null;
  const isOverdue = (t, date) => t.status !== 'done' && !!dueOf(t) && dueOf(t) < date;

  function sorter(a, b) {
    const x = (dueOf(a) || '9999') + (a.at || '~'), y = (dueOf(b) || '9999') + (b.at || '~');
    return x < y ? -1 : x > y ? 1 : 0;
  }
  // Everything to look at today: overdue first, then due today, then undated work.
  function todayList(tasks, date) {
    return tasks.map(t => current(t, date))
      .filter(t => t && (t.status === 'doing' || !dueOf(t) || dueOf(t) <= date || t.atDate === date)).sort(sorter);
  }

  const line = (t, date) => t.title + (isOverdue(t, date) ? ' (was due ' + short(dueOf(t)) + ')' : '');

  // Messages that should go out now. `sent` maps message keys to the time they were sent.
  // catchUp: the app was closed, so show today's earlier messages too.
  function messages(tasks, { date, mins, now, daily, sent, catchUp }) {
    const out = [];
    const window = (start, length) => mins >= start && (catchUp || mins < start + length);
    const push = (key, title, body, id) => { if (!sent[key]) out.push({ key, id: id || null, title, body: body || '' }); };
    const live = tasks.map(t => current(t, date)).filter(Boolean);

    for (const t of live) {
      if (t.at && Date.parse(t.at) <= now && (catchUp || now - Date.parse(t.at) < DAY / 2))
        push('r:' + t.id + ':' + t.at, t.title, 'Reply done, in progress or later.', t.id);
      if (t.repeat && t.repeat.time && t.due === date && window(toMins(t.repeat.time), 720))
        push('o:' + t.id + ':' + date, t.title, 'Reply done, in progress or later.', t.id);
      // Nothing happened for three hours after a reminder: ask once.
      for (const key of Object.keys(sent)) {
        if (!/^[ro]:/.test(key) || key.split(':')[1] !== t.id) continue;
        const ago = now - sent[key];
        if (ago > 3 * 3600e3 && ago < 8 * 3600e3 && (t.touched || 0) < sent[key] && mins < 21 * 60 && mins >= 8 * 60)
          push('f:' + key, 'Still open: ' + t.title, 'Is it done?', t.id);
      }
    }

    if (daily && daily.time && window(toMins(daily.time), 240)) {
      const list = todayList(tasks, date);
      if (!list.length) push('m:' + date, 'Good morning', 'Nothing open today.');
      else if (list.length === 1) push('m:' + date, 'Good morning', 'Just one today: ' + line(list[0], date) + '.');
      else push('m:' + date, 'Today: ' + list.length + ' tasks', list.map(t => '- ' + line(t, date)).join('\n'));
    }

    // Mid-afternoon: one question about something overdue or untouched for three days.
    if (window(15 * 60, 180) && !sent['sd:' + date]) {
      const stuck = live.filter(t => {
        const late = isOverdue(t, date);
        const idle = now - (t.touched || now);
        if (sent['s:' + t.id] && now - sent['s:' + t.id] < 3 * DAY) return false;
        if (t.repeat && /daily|weekdays/.test(t.repeat.type)) return false;
        if (!late && dueOf(t) && dueOf(t) > date) return false;
        return late ? idle > DAY / 2 : idle > 3 * DAY;
      }).sort((a, b) => isOverdue(b, date) - isOverdue(a, date) || (a.touched || 0) - (b.touched || 0))[0];
      if (stuck) {
        const late = isOverdue(stuck, date);
        out.push({ key: 's:' + stuck.id, also: 'sd:' + date, id: stuck.id, title: stuck.title,
          body: late ? 'This was due ' + short(dueOf(stuck)) + '. Is it done?'
            : 'No update for ' + Math.floor((now - stuck.touched) / DAY) + ' days. Where is it now?' });
      }
    }

    // Evening: what is due or fixed tomorrow.
    if (window(19 * 60 + 30, 150)) {
      const tomorrow = addDays(date, 1);
      const due = tasks.filter(t => t.status !== 'done' && dueOf(t) === tomorrow && !(t.repeat && /daily|weekdays/.test(t.repeat.type)));
      if (due.length) push('e:' + date, 'Due tomorrow', due.map(t => '- ' + t.title).join('\n') + (due.length > 1 ? '\nAre any done already?' : '\nIs it done already?'), due.length === 1 ? due[0].id : null);
    }
    return out;
  }

  function markSent(sent, list, now) {
    for (const m of list) { sent[m.key] = now; if (m.also) sent[m.also] = now; }
    for (const k of Object.keys(sent)) if (now - sent[k] > 14 * DAY) delete sent[k];
  }

  root.Sched = { DAYS, MONTHS, addDays, dayOf, daysBetween, short, occurs, nextOn, lastOn, repeatLabel, current, dueOf, isOverdue, sorter, todayList, messages, markSent };
})(globalThis);
