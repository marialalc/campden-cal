// Backend: reads and writes the Campden Google Calendar with a service account,
// and reads handwriting with Claude.
// Secrets (set in the Cloudflare dashboard, never in this file):
//   GOOGLE_SERVICE_ACCOUNT  the whole JSON key file
//   CALENDAR_ID             the Campden calendar ID
//   ANTHROPIC_API_KEY       the Claude API key
// Optional: CLAUDE_MODEL (handwriting, defaults to claude-haiku-5-5), CLAUDE_EMAIL_MODEL (email, defaults to claude-sonnet-5-5),
//           EMAIL_ALLOWED (comma list, defaults to the two household addresses), EMAIL_AUTH ("relaxed" skips the sender-verification check)
import { handleEmail } from './email.js';
import { AppError, claudeProblem, googleProblem } from './errors.js';
const SCOPE = 'https://www.googleapis.com/auth/calendar.events';
const DEFAULT_MODEL = 'claude-haiku-5-5';
const TIMEZONE = 'America/Toronto';
const CAKE = '\u{1F382}';
const MAX_YEARLY = 60;
let cached = { token: null, expires: 0 };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const route = ROUTES[url.pathname];
    if (!route) return env.ASSETS.fetch(request);
    try {
      if (request.method !== route.method) return json({ error: 'Method not allowed' }, 405);
      if (route.method === 'POST') checkSameSite(request, url);
      return json(await route.run(request, url, env));
    } catch (err) {
      return json({ error: err.message }, err.status || 500);
    }
  },

  // Mail sent to the Campden address (Cloudflare Email Routing -> this Worker). See email.js.
  async email(message, env) {
    const { EmailMessage } = await import('cloudflare:email');
    await handleEmail(message, env, { insertEvents, listRange, removeEvent, patchEvent, EmailMessage });
  },
};

const ROUTES = {
  '/api/events': { method: 'GET', run: (request, url, env) => listEvents(url, env) },
  '/api/widget': { method: 'GET', run: (request, url, env) => widgetEvents(url, env) },
  '/api/read': { method: 'POST', run: (request, url, env) => readInk(request, env) },
  '/api/create': { method: 'POST', run: (request, url, env) => createEvents(request, env) },
  '/api/undo': { method: 'POST', run: (request, url, env) => undoEvents(request, env) },
  '/api/delete': { method: 'POST', run: (request, url, env) => deleteEvent(request, env) },
  '/api/extend': { method: 'POST', run: (request, url, env) => extendEvent(request, env) },
  '/api/exists': { method: 'POST', run: (request, url, env) => checkEvents(request, env) },
};

function fail(message, status) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// Only this site's own page may post, and only JSON (which browsers refuse to send cross-site without permission).
function checkSameSite(request, url) {
  const origin = request.headers.get('origin');
  if (origin && origin !== url.origin) throw fail('Request refused', 403);
  if (!(request.headers.get('content-type') || '').includes('application/json')) throw fail('Request refused', 415);
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    throw fail('Bad request', 400);
  }
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

// All events between two dates (YYYY-MM-DD), for the email bot's questions.
async function listRange(env, from, to) {
  const url = new URL('https://campden.invalid/api/events');
  url.searchParams.set('from', from);
  url.searchParams.set('to', to);
  return (await listEvents(url, env)).events;
}

async function listEvents(url, env) {
  if (!env.GOOGLE_SERVICE_ACCOUNT) throw new AppError('g-secret', 'Secret GOOGLE_SERVICE_ACCOUNT is missing');
  if (!env.CALENDAR_ID) throw new AppError('g-calendar', 'Secret CALENDAR_ID is missing');
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
  if (!isDate(from) || !isDate(to)) throw new Error('Bad date range');

  const token = await accessToken(env);
  const items = [];
  let pageToken = '';
  do {
    const query = new URLSearchParams({
      timeMin: from + 'T00:00:00+14:00',
      timeMax: to + 'T23:59:59-12:00',
      timeZone: TIMEZONE,
      singleEvents: 'true',
      orderBy: 'startTime',
      maxResults: '250',
    });
    if (pageToken) query.set('pageToken', pageToken);
    const res = await fetch(
      'https://www.googleapis.com/calendar/v3/calendars/' +
        encodeURIComponent(env.CALENDAR_ID.trim()) + '/events?' + query,
      { headers: { authorization: 'Bearer ' + token } },
    );
    if (!res.ok) throw googleProblem(res.status, res.status === 404 ? ' and that the robot is on the share list' : ' (is the Calendar API enabled?)');
    const page = await res.json();
    items.push(...(page.items || []));
    pageToken = page.nextPageToken || '';
  } while (pageToken);

  return {
    events: items.map((e) => ({
      id: e.id,
      title: e.summary || '(no title)',
      start: e.start.date || e.start.dateTime,
      end: e.end.date || e.end.dateTime,
      allDay: Boolean(e.start.date),
      creator: (e.creator && e.creator.email) || '',
      wall: Boolean(e.extendedProperties && e.extendedProperties.private && e.extendedProperties.private.wall),
      src: (e.extendedProperties && e.extendedProperties.private && e.extendedProperties.private.src) || '',
      yearly: isYearly(e),
    })),
  };
}

// For the phone Home Screen widget (Scriptable). Read-only, short range, and only what the picture needs:
// no ids and no addresses. Cloudflare Access lets a service token reach this path only (see the setup notes).
async function widgetEvents(url, env) {
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
  if (!isDate(from) || !isDate(to) || to < from) throw fail('Bad date range', 400);
  const days = (Date.parse(to + 'T12:00:00Z') - Date.parse(from + 'T12:00:00Z')) / 86400000;
  if (days > 70) throw fail('Range too long', 400);
  const { events } = await listEvents(url, env);
  return {
    generated: new Date().toISOString(),
    events: events.map((e) => ({ title: e.title, start: e.start, end: e.end, allDay: e.allDay, yearly: e.yearly })),
  };
}

// A birthday or anniversary: made by Campden (kind=yearly) or marked by hand with the cake in the title.
function isYearly(e) {
  const kind = e.extendedProperties && e.extendedProperties.private && e.extendedProperties.private.kind;
  return kind === 'yearly' || String(e.summary || '').trim().startsWith(CAKE);
}

// ---------- Handwriting -> lines ----------

const READ_PROMPT = `This image is one day of a handwritten family wall calendar: black ink on white, one event per line. The writing is mostly French, sometimes Spanish or English, with first names and nicknames (for example "Éli", "mamá").

Return one item for each handwritten line, top to bottom. Never merge two lines and never split one line.
- Copy the words exactly as written. Keep accents, capitals, and punctuation such as "!" and "/". Do not translate, correct, shorten, or add words.
- If a line contains a time ("18h", "14h30", "6pm", "9:00"), put it in start as 24-hour HH:MM and leave the time out of the title. A range such as "14h-16h" fills start and end. Otherwise start and end are null.
- Ignore doodles, underlines, wavy lines, boxes and smudges.
- If you are not confident you read a line correctly, give your best reading and set unsure to true.
- If there is no writing, return an empty list.`;

const READ_TOOL = {
  name: 'record_lines',
  description: 'Record each handwritten line as one calendar event.',
  input_schema: {
    type: 'object',
    properties: {
      lines: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            start: { type: ['string', 'null'], description: 'HH:MM, 24-hour, or null' },
            end: { type: ['string', 'null'], description: 'HH:MM, 24-hour, or null' },
            unsure: { type: 'boolean' },
          },
          required: ['title', 'start', 'end', 'unsure'],
        },
      },
    },
    required: ['lines'],
  },
};

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

async function readInk(request, env) {
  if (!env.ANTHROPIC_API_KEY) throw new AppError('claude-key', 'Secret ANTHROPIC_API_KEY is missing');
  const body = await readJson(request);
  const image = body.image;
  if (typeof image !== 'string' || image.length < 100 || image.length > 3000000 || !/^[A-Za-z0-9+/=]+$/.test(image)) {
    throw fail('Bad image', 400);
  }
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': env.ANTHROPIC_API_KEY.trim(),
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: (env.CLAUDE_MODEL || DEFAULT_MODEL).trim(),
      max_tokens: 1024,
      tools: [READ_TOOL],
      tool_choice: { type: 'tool', name: READ_TOOL.name },
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: image } },
          { type: 'text', text: READ_PROMPT },
        ],
      }],
    }),
  });
  if (!res.ok) throw await claudeError(res);
  const reply = await res.json();
  const block = (reply.content || []).find((b) => b.type === 'tool_use');
  if (!block || !block.input || !Array.isArray(block.input.lines)) throw new AppError('claude-shape', 'Claude did not return a reading. Try again.');
  const lines = block.input.lines
    .map((l) => ({
      title: String(l.title || '').trim().slice(0, 200),
      start: TIME.test(l.start || '') ? l.start : null,
      end: TIME.test(l.end || '') && TIME.test(l.start || '') ? l.end : null,
      unsure: Boolean(l.unsure),
    }))
    .filter((l) => l.title)
    .slice(0, 20);
  return { lines };
}

async function claudeError(res) {
  let message = '';
  try {
    message = ((await res.json()).error || {}).message || '';
  } catch {}
  return claudeProblem(res.status, message);
}

// ---------- Lines -> Google events ----------

async function createEvents(request, env) {
  const body = await readJson(request);
  return insertEvents(env, Array.isArray(body.events) ? body.events : [], '');
}

// source: '' for the page, 'email' for mail; it is stored on the event so the page can colour it.
async function insertEvents(env, list, source) {
  if (!env.GOOGLE_SERVICE_ACCOUNT) throw new AppError('g-secret', 'Secret GOOGLE_SERVICE_ACCOUNT is missing');
  if (!env.CALENDAR_ID) throw new AppError('g-calendar', 'Secret CALENDAR_ID is missing');
  const allYearly = list.length > 0 && list.every((e) => e && e.yearly === true);
  if (!list.length || list.length > (allYearly ? MAX_YEARLY : 20)) throw fail('Bad request', 400);
  const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
  const plus = (d, n) => {
    const t = new Date(d + 'T12:00:00Z');
    t.setUTCDate(t.getUTCDate() + n);
    return t.toISOString().slice(0, 10);
  };
  const oneHourLater = (hhmm) => {
    const h = Number(hhmm.slice(0, 2)) + 1;
    return h > 23 ? '23:59' : String(h).padStart(2, '0') + hhmm.slice(2);
  };

  const payloads = list.map((e) => {
    let title = String(e.title || '').trim().slice(0, 200);
    if (!title || !isDate(e.date)) throw fail('Bad request', 400);
    if (e.yearly === true) {
      // Every year, all day: one event that repeats, marked with the cake so every calendar app shows it.
      if (!title.startsWith(CAKE)) title = CAKE + ' ' + title.slice(0, 190);
      const yearlyBase = {
        summary: title,
        recurrence: ['RRULE:FREQ=YEARLY'],
        extendedProperties: { private: { wall: '1', kind: 'yearly', ...(source === 'email' ? { src: 'email' } : {}) } },
        start: { date: e.date },
        end: { date: plus(e.date, 1) },
      };
      return { date: e.date, title, body: yearlyBase };
    }
    const until = isDate(e.until) && e.until > e.date ? e.until : null;
    if (until && plus(e.date, 62) < until) throw fail('That event runs too long', 400);
    const base = { summary: title, extendedProperties: { private: source === 'email' ? { wall: '1', src: 'email' } : { wall: '1' } } };
    const where = String(e.location || '').trim().slice(0, 200);
    if (where) base.location = where;
    const notes = String(e.notes || '').trim().slice(0, 300);
    if (notes) base.description = notes;
    let body;
    if (until || !TIME.test(e.start || '')) {
      body = { ...base, start: { date: e.date }, end: { date: plus(until || e.date, 1) } };
    } else {
      const end = TIME.test(e.end || '') && e.end > e.start ? e.end : oneHourLater(e.start);
      body = {
        ...base,
        start: { dateTime: e.date + 'T' + e.start + ':00', timeZone: TIMEZONE },
        end: { dateTime: e.date + 'T' + end + ':00', timeZone: TIMEZONE },
      };
    }
    return { date: e.date, title, body };
  });

  const token = await accessToken(env);
  const base = calendarUrl(env);
  // Skip anything already on that day with the same title (a stale screen or a second tablet can't make doubles).
  const known = {};
  const dates = [...new Set(payloads.map((p) => p.date))].sort();
  if (dates.length <= 5) {
    for (const d of dates) known[d] = await titlesOn(d, base, token);
  } else {
    Object.assign(known, await titlesForDates(dates, base, token));   // one request, not one per day (a Worker may only make 50)
  }
  const created = [];
  const results = [];
  let skipped = 0;
  for (const [i, p] of payloads.entries()) {
    const key = normalize(p.title);
    const hit = known[p.date].get(key);
    if (hit) {
      skipped++;
      results.push({ id: hit.id, title: p.title, time: hit.time, created: false });
      continue;
    }
    const res = await fetch(base, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(p.body),
    });
    if (!res.ok) {
      // Say which events went in and which did not, so a partial failure is never reported as "nothing added".
      const left = payloads.slice(i).filter((q) => !known[q.date].get(normalize(q.title))).map((q) => q.title);
      const err = googleProblem(res.status);
      err.message = (created.length ? 'Added ' + created.length + ' of ' + payloads.length + ', then: ' : '') + err.message;
      err.added = created.map((c) => c.title);
      err.notAdded = left;
      throw err;
    }
    const made = await res.json();
    const time = p.body.start.dateTime ? p.body.start.dateTime.slice(11, 16) : '';
    known[p.date].set(key, { id: made.id, time });
    created.push({ id: made.id, title: p.title });
    results.push({ id: made.id, title: p.title, time, created: true });
  }
  return { added: created.length, skipped, created, results };
}

function calendarUrl(env) {
  return 'https://www.googleapis.com/calendar/v3/calendars/' + encodeURIComponent(env.CALENDAR_ID.trim()) + '/events';
}

function normalize(t) {
  return String(t).toLowerCase().replace(/\s+/g, ' ').trim();
}

async function titlesOn(date, base, token) {
  const query = new URLSearchParams({
    timeMin: date + 'T00:00:00+14:00',
    timeMax: date + 'T23:59:59-12:00',
    timeZone: TIMEZONE,
    singleEvents: 'true',
    maxResults: '250',
  });
  const res = await fetch(base + '?' + query, { headers: { authorization: 'Bearer ' + token } });
  if (!res.ok) throw googleProblem(res.status);
  const titles = new Map();
  for (const e of (await res.json()).items || []) {
    const first = (e.start.date || e.start.dateTime).slice(0, 10);
    const endRaw = e.end.date || e.end.dateTime;
    let last = endRaw.slice(0, 10);
    if (e.start.date || (endRaw.slice(11, 16) === '00:00' && last > first)) {
      const t = new Date(last + 'T12:00:00Z');
      t.setUTCDate(t.getUTCDate() - 1);
      last = t.toISOString().slice(0, 10);
    }
    if (first <= date && date <= last) {
      titles.set(normalize(e.summary || ''), { id: e.id, time: e.start.dateTime ? e.start.dateTime.slice(11, 16) : '' });
    }
  }
  return titles;
}

// Many dates at once (a list of birthdays): read the whole span once and sort it out here.
async function titlesForDates(dates, base, token) {
  const out = {};
  for (const d of dates) out[d] = new Map();
  let pageToken = '';
  do {
    const query = new URLSearchParams({
      timeMin: dates[0] + 'T00:00:00+14:00',
      timeMax: dates[dates.length - 1] + 'T23:59:59-12:00',
      timeZone: TIMEZONE,
      singleEvents: 'true',
      maxResults: '2500',
    });
    if (pageToken) query.set('pageToken', pageToken);
    const res = await fetch(base + '?' + query, { headers: { authorization: 'Bearer ' + token } });
    if (!res.ok) throw googleProblem(res.status);
    const page = await res.json();
    for (const e of page.items || []) {
      const first = (e.start.date || e.start.dateTime).slice(0, 10);
      const endRaw = e.end.date || e.end.dateTime;
      let last = endRaw.slice(0, 10);
      if (e.start.date || (endRaw.slice(11, 16) === '00:00' && last > first)) {
        const t = new Date(last + 'T12:00:00Z');
        t.setUTCDate(t.getUTCDate() - 1);
        last = t.toISOString().slice(0, 10);
      }
      for (const d of dates) {
        if (first <= d && d <= last) out[d].set(normalize(e.summary || ''), { id: e.id, time: e.start.dateTime ? e.start.dateTime.slice(11, 16) : '' });
      }
    }
    pageToken = page.nextPageToken || '';
  } while (pageToken);
  return out;
}

// Undo: removes events the wall created (and only those) by id.
async function undoEvents(request, env) {
  if (!env.GOOGLE_SERVICE_ACCOUNT) throw new AppError('g-secret', 'Secret GOOGLE_SERVICE_ACCOUNT is missing');
  if (!env.CALENDAR_ID) throw new AppError('g-calendar', 'Secret CALENDAR_ID is missing');
  const body = await readJson(request);
  const ids = Array.isArray(body.ids) ? body.ids : [];
  if (!ids.length || ids.length > 20 || !ids.every((id) => /^[A-Za-z0-9_-]{1,100}$/.test(id))) throw fail('Bad request', 400);
  const token = await accessToken(env);
  const base = calendarUrl(env);
  const headers = { authorization: 'Bearer ' + token };
  let removed = 0;
  for (const id of ids) {
    const got = await fetch(base + '/' + id, { headers });
    if (got.status === 404 || got.status === 410) continue;
    if (!got.ok) throw googleProblem(got.status);
    const ev = await got.json();
    if (!(ev.extendedProperties && ev.extendedProperties.private && ev.extendedProperties.private.wall === '1')) continue;
    const del = await fetch(base + '/' + id, { method: 'DELETE', headers });
    if (!del.ok && del.status !== 410) throw googleProblem(del.status);
    removed++;
  }
  return { removed };
}

// ---------- Delete, stretch, and check events ----------

const EVENT_ID = /^[A-Za-z0-9_-]{1,100}$/;

function needSecrets(env) {
  if (!env.GOOGLE_SERVICE_ACCOUNT) throw new AppError('g-secret', 'Secret GOOGLE_SERVICE_ACCOUNT is missing');
  if (!env.CALENDAR_ID) throw new AppError('g-calendar', 'Secret CALENDAR_ID is missing');
}

async function deleteEvent(request, env) {
  needSecrets(env);
  const body = await readJson(request);
  return removeEvent(env, body.id);
}

// Used by the tablet page and by the email bot ("cancel the dentist").
async function removeEvent(env, eventId) {
  needSecrets(env);
  if (!EVENT_ID.test(eventId || '')) throw fail('Bad request', 400);
  const headers = { authorization: 'Bearer ' + (await accessToken(env)) };
  let id = eventId;
  // One year of a birthday is an "instance" (id_20270112). Deleting a birthday removes it for every year.
  if (/_\d{8}$/.test(id)) {
    const got = await fetch(calendarUrl(env) + '/' + id, { headers });
    if (got.ok) {
      const ev = await got.json();
      if (ev.recurringEventId && isYearly(ev)) id = ev.recurringEventId;
    } else if (got.status !== 404 && got.status !== 410) throw googleProblem(got.status);
  }
  const res = await fetch(calendarUrl(env) + '/' + id, { method: 'DELETE', headers });
  if (!res.ok && res.status !== 410 && res.status !== 404) throw googleProblem(res.status);
  return { removed: true };
}

// Change when an event happens (email: "move the dentist to Thursday"). Only the start and end can change,
// and each must be either a plain date or a local date-time in the family's time zone.
async function patchEvent(env, id, patch) {
  needSecrets(env);
  if (!EVENT_ID.test(id || '')) throw fail('Bad request', 400);
  const plain = (p) => p && typeof p === 'object' && typeof p.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.date) && p.dateTime === undefined;
  const timed = (p) => p && typeof p === 'object' && typeof p.dateTime === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(p.dateTime) && p.timeZone === TIMEZONE && p.date === undefined;
  if (!patch || !((plain(patch.start) && plain(patch.end)) || (timed(patch.start) && timed(patch.end)))) throw fail('Bad request', 400);
  const body = plain(patch.start)
    ? { start: { date: patch.start.date }, end: { date: patch.end.date } }
    : { start: { dateTime: patch.start.dateTime, timeZone: TIMEZONE }, end: { dateTime: patch.end.dateTime, timeZone: TIMEZONE } };
  const headers = { authorization: 'Bearer ' + (await accessToken(env)), 'content-type': 'application/json' };
  const res = await fetch(calendarUrl(env) + '/' + id, { method: 'PATCH', headers, body: JSON.stringify(body) });
  if (res.status === 404 || res.status === 410) throw new AppError('g-gone', 'That event no longer exists', { status: 404 });
  if (!res.ok) throw googleProblem(res.status);
  return { ok: true };
}

// Make an all-day event run until a later day.
async function extendEvent(request, env) {
  needSecrets(env);
  const body = await readJson(request);
  if (!EVENT_ID.test(body.id || '') || !/^\d{4}-\d{2}-\d{2}$/.test(body.until || '')) throw fail('Bad request', 400);
  const headers = { authorization: 'Bearer ' + (await accessToken(env)), 'content-type': 'application/json' };
  const url = calendarUrl(env) + '/' + body.id;
  const got = await fetch(url, { headers });
  if (!got.ok) throw (got.status === 404 ? new Error('That event no longer exists') : googleProblem(got.status));
  const ev = await got.json();
  if (!ev.start || !ev.start.date) throw fail('Only all-day events can be stretched', 400);
  if (body.until <= ev.start.date) throw fail('The last day must be after the first day', 400);
  const t = new Date(body.until + 'T12:00:00Z');
  t.setUTCDate(t.getUTCDate() + 1);
  const res = await fetch(url, { method: 'PATCH', headers, body: JSON.stringify({ end: { date: t.toISOString().slice(0, 10) } }) });
  if (!res.ok) throw googleProblem(res.status);
  return { ok: true };
}

// Which of these events still exist, and what do they look like now?
async function checkEvents(request, env) {
  needSecrets(env);
  const body = await readJson(request);
  const ids = Array.isArray(body.ids) ? body.ids : [];
  if (!ids.length || ids.length > 50 || !ids.every((id) => EVENT_ID.test(id))) throw fail('Bad request', 400);
  const headers = { authorization: 'Bearer ' + (await accessToken(env)) };
  const base = calendarUrl(env);
  const gone = [];
  const found = {};
  for (const id of ids) {
    const res = await fetch(base + '/' + id, { headers });
    if (res.status === 404 || res.status === 410) { gone.push(id); continue; }
    if (!res.ok) throw googleProblem(res.status);
    const ev = await res.json();
    if (ev.status === 'cancelled') { gone.push(id); continue; }
    found[id] = { title: ev.summary || '', start: ev.start.date || ev.start.dateTime, allDay: Boolean(ev.start.date) };
  }
  return { gone, found };
}

async function accessToken(env) {
  const now = Math.floor(Date.now() / 1000);
  if (cached.token && cached.expires > now + 60) return cached.token;
  let key;
  try {
    key = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT);
  } catch {
    throw new AppError('g-secret', 'GOOGLE_SERVICE_ACCOUNT is not the complete JSON file');
  }
  if (!key || !key.client_email || typeof key.private_key !== 'string') throw new AppError('g-secret', 'GOOGLE_SERVICE_ACCOUNT is missing client_email or private_key');
  const encode = (bytes) =>
    btoa(String.fromCharCode(...new Uint8Array(bytes)))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const part = (obj) => encode(new TextEncoder().encode(JSON.stringify(obj)));
  const unsigned =
    part({ alg: 'RS256', typ: 'JWT' }) + '.' +
    part({ iss: key.client_email, scope: SCOPE, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 });
  let signature;
  try {
    const der = Uint8Array.from(atob(key.private_key.replace(/-----[^-]+-----|\s/g, '')), (c) => c.charCodeAt(0));
    const signingKey = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
    signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', signingKey, new TextEncoder().encode(unsigned));
  } catch {
    throw new AppError('g-secret', 'The private key inside GOOGLE_SERVICE_ACCOUNT could not be read');
  }
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: unsigned + '.' + encode(signature),
    }),
  });
  if (!res.ok) throw res.status === 429 || res.status >= 500 ? googleProblem(res.status) : new AppError('g-key', 'Google rejected the key (' + res.status + ')', { status: res.status });
  const body = await res.json();
  cached = { token: body.access_token, expires: now + body.expires_in };
  return cached.token;
}
