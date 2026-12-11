// Backend: reads the Campden Google Calendar with a service account.
// Secrets (set in the Cloudflare dashboard, never in this file):
//   GOOGLE_SERVICE_ACCOUNT  the whole JSON key file
//   CALENDAR_ID             the Campden calendar ID
const SCOPE = 'https://www.googleapis.com/auth/calendar.events.readonly';
const TIMEZONE = 'America/Toronto';
let cached = { token: null, expires: 0 };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/api/events') return env.ASSETS.fetch(request);
    try {
      return json(await listEvents(url, env));
    } catch (err) {
      return json({ error: err.message }, 500);
    }
  },
};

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
      timeMin: from + 'T00:00:00-12:00',
      timeMax: to + 'T23:59:59+12:00',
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
    })),
  };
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
