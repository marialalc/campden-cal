// Questions by email ("which weekends from March to April are free?").
// Claude only turns the question into a small query: a date range, the days a slot may start on, and how many
// days in a row it lasts. Everything else happens here, in code, from the Campden calendar, so the answer is exact
// and no calendar titles ever go to Claude.
//
//   weekend (Sat + Sun)          start ['sat'], length 2
//   a Tuesday                    start ['tue'], length 1
//   a whole week                 start ['mon'], length 7
//   long weekend Fri to Mon      start ['fri'], length 4
//   any 3 days in a row          start all seven days, length 3

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const IS_DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_SPAN = 400; // days between from and to
const MAX_LENGTH = 14;
const SHOW_FREE = 40;
const SHOW_ALMOST = 20;
const SHOW_BUSY = 15;

export const plus = (date, n) => {
  const t = new Date(date + 'T12:00:00Z');
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};
const dow = (date) => new Date(date + 'T12:00:00Z').getUTCDay();
const tidy = (s, n) => String(s == null ? '' : s).replace(/[\r\n\u0000-\u001f]+/g, ' ').trim().slice(0, n);

// What Claude returned -> a safe query, or a problem to tell the sender about.
export function normalizeQuery(q, today) {
  if (!q || typeof q !== 'object') return { problem: 'unclear' };
  let from = IS_DATE.test(q.from || '') ? q.from : null;
  const to = IS_DATE.test(q.to || '') ? q.to : null;
  if (!from || !to || to < from) return { problem: 'unclear' };
  if (to < today) return { problem: 'past' };
  if (from < today) from = today;
  if (to > plus(from, MAX_SPAN)) return { problem: 'long' };
  const names = Array.isArray(q.start_weekdays) ? q.start_weekdays.map((d) => String(d).toLowerCase().slice(0, 3)).filter((d) => DAYS.includes(d)) : [];
  const starts = [...new Set(names.map((d) => DAYS.indexOf(d)))];
  const length = Math.min(MAX_LENGTH, Math.max(1, Math.round(Number(q.length_days) || 1)));
  const within = [];
  if (Array.isArray(q.only_within)) {
    for (const r of q.only_within.slice(0, 12)) {
      if (r && IS_DATE.test(r.from || '') && IS_DATE.test(r.to || '') && r.to >= r.from) within.push({ from: r.from, to: r.to });
    }
  }
  return { query: { from, to, starts: starts.length ? starts : [0, 1, 2, 3, 4, 5, 6], length, noun: tidy(q.noun, 40) || 'slots', within } };
}

// Which dates an event covers (first and last, inclusive) and whether it takes the whole day or more.
function cover(ev) {
  const s = String(ev.start).slice(0, 10);
  let e;
  if (ev.allDay) e = plus(String(ev.end).slice(0, 10), -1); // Google's all-day end date is exclusive
  else {
    e = String(ev.end).slice(0, 10);
    if (e > s && String(ev.end).slice(11, 16) === '00:00') e = plus(e, -1);
  }
  if (e < s) e = s;
  return { s, e, hard: Boolean(ev.allDay) || e > s };
}

function clock(ev) {
  const t = String(ev.start).slice(11, 16);
  if (!/^\d\d:\d\d$/.test(t)) return '';
  const [h, m] = t.split(':').map(Number);
  return ((h + 11) % 12 + 1) + (m ? ':' + String(m).padStart(2, '0') : '') + ' ' + (h < 12 ? 'AM' : 'PM');
}

const dayText = (d, withYear) => WD[dow(d)] + ' ' + MON[+d.slice(5, 7) - 1] + ' ' + +d.slice(8, 10) + (withYear ? ', ' + d.slice(0, 4) : '');

export function findSlots(query, events) {
  const items = events.map((ev) => ({ ...cover(ev), title: tidy(ev.title, 80) || '(no title)', clock: clock(ev), dow: dow(String(ev.start).slice(0, 10)) }));
  const out = { free: [], almost: [], busy: [] };
  const last = plus(query.to, -(query.length - 1));
  for (let d = query.from; d <= last; d = plus(d, 1)) {
    if (!query.starts.includes(dow(d))) continue;
    const end = plus(d, query.length - 1);
    if (query.within.length && !query.within.some((r) => d >= r.from && end <= r.to)) continue;
    const hits = items.filter((it) => it.s <= end && it.e >= d);
    const slot = { start: d, end, blockers: hits };
    if (!hits.length) out.free.push(slot);
    else if (hits.every((h) => !h.hard)) out.almost.push(slot);
    else out.busy.push(slot);
  }
  return out;
}

function slotText(slot, year) {
  const withYear = (d) => d.slice(0, 4) !== year;
  return slot.end === slot.start ? dayText(slot.start, withYear(slot.start)) : dayText(slot.start, false) + ' to ' + dayText(slot.end, withYear(slot.end));
}

export function answerText(query, found) {
  const year = query.from.slice(0, 4);
  const noun = query.noun;
  const head = 'Free ' + noun + ' from ' + dayText(query.from, true) + ' to ' + dayText(query.to, true) + ':';
  const lines = [head];
  const blockerText = (b) => b.title + (b.clock ? ' (' + WD[b.dow] + ' ' + b.clock + ')' : '');
  if (found.free.length) {
    lines.push('', 'Fully free (' + found.free.length + '):');
    lines.push(...found.free.slice(0, SHOW_FREE).map((s) => '- ' + slotText(s, year)));
    if (found.free.length > SHOW_FREE) lines.push('- and ' + (found.free.length - SHOW_FREE) + ' more');
  } else {
    lines.push('', 'Nothing is fully free in that range.');
  }
  if (found.almost.length) {
    lines.push('', 'Almost free, only something with a time on it (' + found.almost.length + '):');
    lines.push(...found.almost.slice(0, SHOW_ALMOST).map((s) => '- ' + slotText(s, year) + ': ' + s.blockers.slice(0, 3).map(blockerText).join('; ')));
    if (found.almost.length > SHOW_ALMOST) lines.push('- and ' + (found.almost.length - SHOW_ALMOST) + ' more');
  }
  if (found.busy.length) {
    lines.push('', 'Busy (' + found.busy.length + '):');
    lines.push(...found.busy.slice(0, SHOW_BUSY).map((s) => '- ' + slotText(s, year) + ': ' + s.blockers.filter((b) => b.hard).slice(0, 2).map((b) => b.title).join('; ')));
    if (found.busy.length > SHOW_BUSY) lines.push('- and ' + (found.busy.length - SHOW_BUSY) + ' more');
  }
  if (!found.free.length && !found.almost.length && !found.busy.length) {
    lines.push('', 'I found no ' + noun + ' that fit those dates.');
  }
  lines.push('', 'I only look at the Campden calendar, not work calendars or anyone else\'s.' + (query.within.length ? ' I only checked the dates you gave me.' : ''));
  return lines.join('\n');
}

export const PROBLEM_TEXT = {
  unclear: 'I could not tell which dates to look at. Tell me the period, for example "which weekends are free from March to April" or "free Fridays in May".',
  past: 'Those dates are already in the past. Which dates should I look at?',
  long: 'That is more than a year of dates. Try a shorter period, for example "free weekends from March to May".',
};
