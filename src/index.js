// Backend: reads and writes the Campden Google Calendar with a service account,
// and reads handwriting with Claude.
// Secrets (set in the Cloudflare dashboard, never in this file):
//   GOOGLE_SERVICE_ACCOUNT  the whole JSON key file
//   CALENDAR_ID             the Campden calendar ID
//   ANTHROPIC_API_KEY       the Claude API key
// Optional: CLAUDE_MODEL (defaults to claude-haiku-5-5)
const SCOPE = 'https://www.googleapis.com/auth/calendar.events';
const DEFAULT_MODEL = 'claude-haiku-5-5';
const TIMEZONE = 'America/Toronto';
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
};

const ROUTES = {
  '/api/events': { method: 'GET', run: (request, url, env) => listEvents(url, env) },
  '/api/read': { method: 'POST', run: (request, url, env) => readInk(request, env) },
  '/api/create': { method: 'POST', run: (request, url, env) => createEvents(request, env) },
  '/api/undo': { method: 'POST', run: (request, url, env) => undoEvents(request, env) },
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

async function listEvents(url, env) {
  if (!env.GOOGLE_SERVICE_ACCOUNT) throw new Error('Secret GOOGLE_SERVICE_ACCOUNT is missing');
  if (!env.CALENDAR_ID) throw new Error('Secret CALENDAR_ID is missing');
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
    if (res.status === 404) throw new Error('Calendar not found: check CALENDAR_ID and that the robot is on the share list');
    if (!res.ok) throw new Error('Google Calendar said ' + res.status + ' (is the Calendar API enabled?)');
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
    })),
  };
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
  if (!env.ANTHROPIC_API_KEY) throw new Error('Secret ANTHROPIC_API_KEY is missing');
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
  if (!block || !block.input || !Array.isArray(block.input.lines)) throw new Error('Claude did not return a reading. Try again.');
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
  if (res.status === 401) return new Error('Claude rejected the API key. Check the ANTHROPIC_API_KEY secret.');
  if (res.status === 400 && /credit balance/i.test(message)) return new Error('The Claude account is out of credit. Add credit in the Claude Console.');
  if (res.status === 404) return new Error('Claude model not found. Check the CLAUDE_MODEL setting.');
  if (res.status === 429) return new Error('Claude is rate limiting (or the spend limit is reached). Try again in a minute.');
  if (res.status >= 500) return new Error('Claude is busy right now. Try again.');
  return new Error('Claude said ' + res.status + (message ? ': ' + message : ''));
}

// ---------- Lines -> Google events ----------

async function createEvents(request, env) {
  if (!env.GOOGLE_SERVICE_ACCOUNT) throw new Error('Secret GOOGLE_SERVICE_ACCOUNT is missing');
  if (!env.CALENDAR_ID) throw new Error('Secret CALENDAR_ID is missing');
  const body = await readJson(request);
  const list = Array.isArray(body.events) ? body.events : [];
  if (!list.length || list.length > 20) throw fail('Bad request', 400);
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
    const title = String(e.title || '').trim().slice(0, 200);
    if (!title || !isDate(e.date)) throw fail('Bad request', 400);
    const until = isDate(e.until) && e.until > e.date ? e.until : null;
    if (until && plus(e.date, 62) < until) throw fail('That event runs too long', 400);
    const base = { summary: title, extendedProperties: { private: { wall: '1' } } };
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
  for (const d of new Set(payloads.map((p) => p.date))) known[d] = await titlesOn(d, base, token);
  const created = [];
  let skipped = 0;
  for (const p of payloads) {
    const key = normalize(p.title);
    if (known[p.date].has(key)) {
      skipped++;
      continue;
    }
    const res = await fetch(base, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(p.body),
    });
    if (!res.ok) {
      let why = 'Google Calendar said ' + res.status;
      if (res.status === 403) why = 'Google says the robot may not edit Campden. In Campden sharing, set the robot to "Make changes to events"';
      if (res.status === 404) why = 'Calendar not found: check CALENDAR_ID';
      throw new Error((created.length ? 'Added ' + created.length + ' of ' + payloads.length + ', then: ' : '') + why);
    }
    const made = await res.json();
    known[p.date].add(key);
    created.push({ id: made.id, title: p.title });
  }
  return { added: created.length, skipped, created };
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
  if (res.status === 404) throw new Error('Calendar not found: check CALENDAR_ID');
  if (!res.ok) throw new Error('Google Calendar said ' + res.status);
  const titles = new Set();
  for (const e of (await res.json()).items || []) {
    const first = (e.start.date || e.start.dateTime).slice(0, 10);
    const endRaw = e.end.date || e.end.dateTime;
    let last = endRaw.slice(0, 10);
    if (e.start.date || (endRaw.slice(11, 16) === '00:00' && last > first)) {
      const t = new Date(last + 'T12:00:00Z');
      t.setUTCDate(t.getUTCDate() - 1);
      last = t.toISOString().slice(0, 10);
    }
    if (first <= date && date <= last) titles.add(normalize(e.summary || ''));
  }
  return titles;
}

// Undo: removes events the wall created (and only those) by id.
async function undoEvents(request, env) {
  if (!env.GOOGLE_SERVICE_ACCOUNT) throw new Error('Secret GOOGLE_SERVICE_ACCOUNT is missing');
  if (!env.CALENDAR_ID) throw new Error('Secret CALENDAR_ID is missing');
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
    if (!got.ok) throw new Error('Google Calendar said ' + got.status);
    const ev = await got.json();
    if (!(ev.extendedProperties && ev.extendedProperties.private && ev.extendedProperties.private.wall === '1')) continue;
    const del = await fetch(base + '/' + id, { method: 'DELETE', headers });
    if (!del.ok && del.status !== 410) throw new Error('Google Calendar said ' + del.status);
    removed++;
  }
  return { removed };
}

async function accessToken(env) {
  const now = Math.floor(Date.now() / 1000);
  if (cached.token && cached.expires > now + 60) return cached.token;
  let key;
  try {
    key = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT);
  } catch {
    throw new Error('GOOGLE_SERVICE_ACCOUNT is not the complete JSON file');
  }
  const encode = (bytes) =>
    btoa(String.fromCharCode(...new Uint8Array(bytes)))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const part = (obj) => encode(new TextEncoder().encode(JSON.stringify(obj)));
  const unsigned =
    part({ alg: 'RS256', typ: 'JWT' }) + '.' +
    part({ iss: key.client_email, scope: SCOPE, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 });
  const der = Uint8Array.from(atob(key.private_key.replace(/-----[^-]+-----|\s/g, '')), (c) => c.charCodeAt(0));
  const signingKey = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', signingKey, new TextEncoder().encode(unsigned));
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: unsigned + '.' + encode(signature),
    }),
  });
  if (!res.ok) throw new Error('Google rejected the key (' + res.status + ')');
  const body = await res.json();
  cached = { token: body.access_token, expires: now + body.expires_in };
  return cached.token;
}
