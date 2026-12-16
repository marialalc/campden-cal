// Questions by email ("which weekends from March to April are free?", "what's on Friday?").
// Claude only turns the question into a small query: a date range, the days a slot may start on, and how many
// days in a row it lasts (or "agenda": just list what is on). Everything else happens here, in code, from the
// Campden calendar, so the answer is exact and no calendar titles ever go to Claude.
// The answers never say "busy": an event may belong to only one of the two of us, so we list what is on and let
// the reader decide. Yearly events (birthdays, anniversaries) never count against a day; they are only mentioned.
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
const SHOW_SOME = 25;
const MAX_AGENDA_DAYS = 31;
const SHOW_AGENDA_LINES = 70;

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
  if (q.mode === 'agenda') {
    // what is on: any period up to a month, past or future
    if (to > plus(from, MAX_AGENDA_DAYS - 1)) return { problem: 'agendalong' };
    return { query: { mode: 'agenda', from, to } };
  }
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
  return { query: { mode: 'free', from, to, starts: starts.length ? starts : [0, 1, 2, 3, 4, 5, 6], length, noun: tidy(q.noun, 40) || 'slots', within } };
}

// Which dates an event covers (first and last, inclusive) and whether it takes the whole day or more.
export function cover(ev) {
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

const toItems = (events) => events.map((ev) => ({ ...cover(ev), title: tidy(ev.title, 80) || '(no title)', clock: clock(ev), dow: dow(String(ev.start).slice(0, 10)), yearly: Boolean(ev.yearly), allDay: Boolean(ev.allDay), time: String(ev.start).slice(11, 16) }));

export function findSlots(query, events) {
  const items = toItems(events);
  const out = { free: [], some: [] };
  const last = plus(query.to, -(query.length - 1));
  for (let d = query.from; d <= last; d = plus(d, 1)) {
    if (!query.starts.includes(dow(d))) continue;
    const end = plus(d, query.length - 1);
    if (query.within.length && !query.within.some((r) => d >= r.from && end <= r.to)) continue;
    const hits = items.filter((it) => it.s <= end && it.e >= d);
    const real = hits.filter((h) => !h.yearly);
    const marks = hits.filter((h) => h.yearly);
    const slot = { start: d, end, events: real, marks };
    (real.length ? out.some : out.free).push(slot);
  }
  return out;
}

function slotText(slot, year) {
  const withYear = (d) => d.slice(0, 4) !== year;
  return slot.end === slot.start ? dayText(slot.start, withYear(slot.start)) : dayText(slot.start, false) + ' to ' + dayText(slot.end, withYear(slot.end));
}

const eventText = (b) => b.title + (b.clock ? ' (' + WD[b.dow] + ' ' + b.clock + ')' : '');
const alsoText = (slot) => (slot.marks.length ? ' (also ' + slot.marks.slice(0, 3).map((m) => m.title).join(', ') + (slot.marks.length > 3 ? ' and ' + (slot.marks.length - 3) + ' more' : '') + ')' : '');

export function answerText(query, found) {
  const year = query.from.slice(0, 4);
  const noun = query.noun;
  const lines = [noun.charAt(0).toUpperCase() + noun.slice(1) + ' from ' + dayText(query.from, true) + ' to ' + dayText(query.to, true) + ':'];
  if (found.free.length) {
    lines.push('', 'Nothing on (' + found.free.length + '):');
    lines.push(...found.free.slice(0, SHOW_FREE).map((s) => '- ' + slotText(s, year) + alsoText(s)));
    if (found.free.length > SHOW_FREE) lines.push('- and ' + (found.free.length - SHOW_FREE) + ' more');
  } else {
    lines.push('', 'Every one of them has something on it.');
  }
  if (found.some.length) {
    lines.push('', 'With something on (' + found.some.length + '), so you can decide:');
    lines.push(...found.some.slice(0, SHOW_SOME).map((s) => '- ' + slotText(s, year) + ': ' + s.events.slice(0, 3).map(eventText).join('; ') + (s.events.length > 3 ? '; and ' + (s.events.length - 3) + ' more' : '') + alsoText(s)));
    if (found.some.length > SHOW_SOME) lines.push('- and ' + (found.some.length - SHOW_SOME) + ' more');
  }
  if (!found.free.length && !found.some.length) {
    lines.push('', 'I found no ' + noun + ' that fit those dates.');
  }
  lines.push('', 'An event on a day may be only one of yours, so I list what is on instead of calling a day busy. Birthdays and other yearly events never count against a day.');
  lines.push('I only look at the Campden calendar, not work calendars or anyone else\'s.' + (query.within.length ? ' I only checked the dates you gave me.' : ''));
  return lines.join('\n');
}

// "What is on Friday?": every event for the days asked about, no verdict.
function agendaText(query, events) {
  const items = toItems(events);
  const perDay = new Map();
  for (let d = query.from; d <= query.to; d = plus(d, 1)) {
    const here = items.filter((it) => it.s <= d && it.e >= d);
    if (!here.length) continue;
    // yearly first, then all-day, then by time
    const rank = (it) => (it.yearly ? 0 : it.allDay || it.e > it.s ? 1 : 2);
    here.sort((a, b) => rank(a) - rank(b) || a.time.localeCompare(b.time) || a.title.localeCompare(b.title));
    perDay.set(d, here);
  }
  const one = query.from === query.to;
  const range = one ? dayText(query.from, true) : dayText(query.from, true) + ' to ' + dayText(query.to, true);
  const lines = [];
  if (!perDay.size) {
    lines.push(one ? 'There is nothing on the Campden calendar for ' + range + '.' : 'There is nothing on the Campden calendar from ' + range + '.');
  } else {
    lines.push(one ? 'On the Campden calendar for ' + range + ':' : 'On the Campden calendar from ' + range + ':');
    let shown = 0;
    let hidden = 0;
    for (const [d, list] of perDay) {
      if (shown >= SHOW_AGENDA_LINES) { hidden++; continue; }
      if (!one) lines.push('', dayText(d, false));
      for (const it of list) {
        lines.push('- ' + (it.clock && !it.allDay ? it.clock + ' ' : '') + it.title + (it.e > it.s && !it.yearly ? ' (until ' + dayText(it.e, false) + ')' : ''));
        shown++;
      }
    }
    if (hidden) lines.push('', 'and ' + hidden + ' more day' + (hidden > 1 ? 's' : '') + ' with events. Ask about a shorter period to see them.');
  }
  lines.push('', 'This is everything on the calendar, whether it belongs to one of you or both. I only look at the Campden calendar, not work calendars or anyone else\'s.');
  return lines.join('\n');
}

// One call for the mail handler: the reply text, plus a few words for the log (never titles).
export function answerFor(query, events) {
  if (query.mode === 'agenda') return { text: agendaText(query, events), summary: 'agenda' };
  const found = findSlots(query, events);
  return { text: answerText(query, found), summary: found.free.length + ' clear, ' + found.some.length + ' with events' };
}

export const PROBLEM_TEXT = {
  unclear: 'I could not tell which dates to look at. Tell me the period, for example "which weekends are free from March to April" or "free Fridays in May".',
  past: 'Those dates are already in the past. Which dates should I look at?',
  long: 'That is more than a year of dates. Try a shorter period, for example "free weekends from March to May".',
  agendalong: 'That is more than a month of dates. Try a shorter period, for example "what is on next weekend?" or "what is on in March?".',
};
