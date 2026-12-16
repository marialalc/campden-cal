// Move and cancel events by email ("cancel the dentist", "move the concert to Friday").
// Claude only turns the note into a small request: which event (a few words, a day, a time) and what to do
// (cancel, or the new day and time). It never sees the calendar. Everything else happens here, in code:
// the event is found in the Campden calendar, and only when exactly one event matches is it changed.
// Only a note typed by the verified sender can ask for this, never text inside a forwarded email.
import { plus, cover } from './ask.js';

const TIMEZONE = 'America/Toronto';
const IS_DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
export const MAX_CHANGES = 5;

const tidy = (s, n) => String(s == null ? '' : s).replace(/[\r\n\u0000-\u001f]+/g, ' ').trim().slice(0, n);

// Lower case, no accents, no emoji or punctuation: "🎂 Léa" -> "lea".
export const fold = (s) => String(s == null ? '' : s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

const STOP = new Set([
  'le', 'la', 'les', 'l', 'de', 'du', 'des', 'd', 'un', 'une', 'et', 'au', 'aux', 'chez', 'mon', 'ma', 'mes', 'notre', 'nos', 'pour',
  'the', 'a', 'an', 'my', 'our', 'at', 'to', 'of', 'on', 'in', 'for', 'and', 's',
  'el', 'los', 'las', 'y', 'mi', 'mis', 'del',
]);

const wordTokens = (words) => fold((words || []).join(' ')).split(' ').filter((t) => t.length >= 2 && !STOP.has(t));

// A word matches a word of the title when they are equal, or one starts the other (dentist / dentiste, concert / concerts).
const tokMatch = (w, t) => t === w || (w.length >= 4 && t.startsWith(w)) || (t.length >= 4 && w.startsWith(t));

// What Claude returned -> a safe list of requests, plus the ones we cannot act on (with the reason).
export function normalizeChanges(raw, today) {
  const good = [];
  const unclear = [];
  if (!Array.isArray(raw)) return { good, unclear };
  // A real calendar day, not just something shaped like one ("2026-02-30" is refused).
  const date = (d) => {
    if (!IS_DATE.test(d || '')) return null;
    const t = new Date(d + 'T12:00:00Z');
    return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d ? d : null;
  };
  const time = (t) => (TIME.test(t || '') ? t : null);
  for (const c of raw.slice(0, MAX_CHANGES)) {
    if (!c || typeof c !== 'object') continue;
    const action = c.action === 'move' || c.action === 'cancel' ? c.action : null;
    if (!action) continue;
    const words = (Array.isArray(c.words) ? c.words : []).map((w) => tidy(w, 40)).filter(Boolean).slice(0, 6);
    const label = words.join(' ') || 'that event';
    const on = date(c.on);
    let from = date(c.from);
    let to = date(c.to);
    if (!(from && to && to >= from)) from = to = null;
    const at = time(c.at);
    if (!wordTokens(words).length && !on && !from) {
      unclear.push(label + ': I could not tell which event you mean. Say its name or the day it is on.');
      continue;
    }
    const out = { action, words, label, on, from, to, at };
    if (action === 'move') {
      const nw = { date: date(c.new_date), start: time(c.new_start), end: time(c.new_end), until: date(c.new_until) };
      if (!nw.date && !nw.start && !nw.end && !nw.until) {
        unclear.push(label + ': I could not tell where to move it. Say the new day or time.');
        continue;
      }
      if (nw.date && nw.date < today) {
        unclear.push(label + ': the new day is in the past.');
        continue;
      }
      if (nw.date && nw.date > plus(today, 800)) {
        unclear.push(label + ': the new day is too far away.');
        continue;
      }
      out.new = nw;
    }
    good.push(out);
  }
  return { good, unclear };
}

// Find the event a request is about. Exactly one match is needed to act.
export function findMatches(c, events, today) {
  const items = events.map((ev) => ({ ev, ...cover(ev), toks: fold(ev.title).split(' ').filter(Boolean) }));
  const wanted = wordTokens(c.words);
  const byTitle = wanted.length ? items.filter((it) => wanted.every((w) => it.toks.some((t) => tokMatch(w, t)))) : items;
  let hits;
  if (c.on) hits = byTitle.filter((it) => it.s <= c.on && it.e >= c.on);
  else if (c.from && c.to) hits = byTitle.filter((it) => it.s <= c.to && it.e >= c.from);
  else hits = byTitle.filter((it) => it.e >= today);
  // Asking by day or time alone never reaches birthdays.
  if (!wanted.length) hits = hits.filter((it) => !it.ev.yearly);
  // The time is only a tie-breaker: it narrows the list when it can, and is ignored when it would empty it.
  if (c.at && hits.length > 1) {
    const timed = hits.filter((it) => !it.ev.allDay && String(it.ev.start).slice(11, 16) === c.at);
    if (timed.length) hits = timed;
  }
  // One birthday repeats every year: the next year's copy is the same event.
  const seen = new Set();
  hits = hits.filter((it) => {
    if (!it.ev.yearly) return true;
    const k = fold(it.ev.title);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  hits.sort((a, b) => a.s.localeCompare(b.s) || String(a.ev.start).localeCompare(String(b.ev.start)));
  let nearby = [];
  let onThatDay = [];
  if (!hits.length) {
    if (wanted.length) nearby = byTitle.filter((it) => it.e >= today).sort((a, b) => a.s.localeCompare(b.s)).slice(0, 3);
    if (c.on) onThatDay = items.filter((it) => !it.ev.yearly && it.s <= c.on && it.e >= c.on).slice(0, 5);
  }
  return { hits, nearby, onThatDay };
}

// How an event sits on the calendar, in the same shape the replies print.
export function shapeOf(ev) {
  const co = cover(ev);
  if (ev.yearly) return { date: co.s, start: null, until: null, yearly: true };
  const start = ev.allDay ? null : String(ev.start).slice(11, 16);
  return { date: co.s, start, until: co.e > co.s ? co.e : null, yearly: false };
}

const minutes = (date, hhmm) => Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10), +hhmm.slice(0, 2), +hhmm.slice(3, 5)) / 60000;
const fromMinutes = (m) => {
  const iso = new Date(m * 60000).toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 16) };
};
const daysBetween = (a, b) => Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 86400000);

// What to send to Google, or the reason it cannot be done.
export function planMove(ev, nw, today) {
  if (ev.yearly) return { problem: 'yearly' };
  const co = cover(ev);
  const old = shapeOf(ev);
  if (ev.allDay) {
    if (nw.start || nw.end) return { problem: 'allday-time' };
    const date = nw.date || co.s;
    const last = nw.until || plus(date, daysBetween(co.s, co.e));
    if (last < date) return { problem: 'order' };
    if (date < today) return { problem: 'past' };
    if (date === co.s && last === co.e) return { problem: 'same' };
    return {
      patch: { start: { date }, end: { date: plus(last, 1) } },
      old,
      next: { date, start: null, until: last > date ? last : null, yearly: false },
    };
  }
  if (nw.until) return { problem: 'timed-until' };
  const sDate = String(ev.start).slice(0, 10);
  const sTime = String(ev.start).slice(11, 16);
  const eDate = String(ev.end).slice(0, 10);
  const eTime = String(ev.end).slice(11, 16);
  const date = nw.date || sDate;
  const start = nw.start || sTime;
  let endDate;
  let end;
  if (nw.end) {
    endDate = date;
    end = nw.end;
    if (end <= start) return { problem: 'order' };
  } else if (nw.start) {
    // A new start time keeps how long it lasts.
    const length = Math.max(0, minutes(eDate, eTime) - minutes(sDate, sTime)) || 60;
    const e = fromMinutes(minutes(date, start) + length);
    endDate = e.date;
    end = e.time;
  } else {
    // Only the day changes: same times, every date shifted by the same number of days.
    endDate = plus(eDate, daysBetween(sDate, date));
    end = eTime;
  }
  if (date < today) return { problem: 'past' };
  if (date === sDate && start === sTime && endDate === eDate && end === eTime) return { problem: 'same' };
  return {
    patch: {
      start: { dateTime: date + 'T' + start + ':00', timeZone: TIMEZONE },
      end: { dateTime: endDate + 'T' + end + ':00', timeZone: TIMEZONE },
    },
    old,
    next: { date, start, until: endDate > date ? endDate : null, yearly: false },
  };
}

export const MOVE_PROBLEM = {
  yearly: 'birthdays and anniversaries repeat every year, so I cannot move one. Cancel it and send me the new date.',
  'allday-time': 'it is an all-day event. To give it a time, cancel it and send it again with the time.',
  'timed-until': 'it has a start time, so it cannot be stretched over several days. Cancel it and send it again as a multi-day event.',
  order: 'the end would come before the start.',
  past: 'the new day is in the past.',
  same: 'it is already there, so I left it alone.',
};
