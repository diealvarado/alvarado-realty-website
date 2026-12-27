// Buyer tour API (private client/agent tour pages at /tours/ and /tours/agent/).
// Routed from /api/buyer-tour via netlify.toml.
//
// GET  /api/buyer-tour?t=<slug>            -> Client View (no auth). ALWAYS asks the feed for view=client.
// POST /api/buyer-tour { slug, password }  -> Agent View. Password checked server-side against
//                                            BUYER_TOUR_AGENT_PASSWORD (or X-Agent-Password / Authorization: Bearer).
//                                            A password in the query string is never accepted.
//
// POST /api/buyer-tour { action: "rate", slug, mls|address, rating?, go_no_go?, client_notes? }
//                                          -> Client rating write. No agent password. Never returns Agent View data.
//
// Env: BUYER_TOUR_FEED_URL, BUYER_TOUR_FEED_TOKEN, BUYER_TOUR_AGENT_PASSWORD.
// Env values and the upstream feed URL are never included in any response.

import crypto from 'node:crypto';

const SLUG_RE = /^[a-z0-9-]{1,120}$/i;

// Client View whitelist (defense in depth: anything else the feed returns is dropped).
// Agent-only columns such as 'Zestimate' (AC), 'MLS AVM' (AD), 'Agent Notes', 'Last Closing Date',
// 'Last Loan Taken' (v7, seller loan position from Realist Tax), 'Comments' (internal origin/tracker notes),
// lockbox codes, and listing agent info are deliberately NOT listed here, so they are always stripped
// from Client View responses. 'Client Notes' (the client's own comments) stays in Client View.
// v5: 'Tour on' / 'tour_time' (stop times) and 'Disclosures / Highlights' (client-safe Seller's Disclosure
// notes and property highlights) are shown in Client View too.
export const CLIENT_HOME_FIELDS = [
  '#', 'MLS #', 'Address', 'Bd', 'Ba', 'Sqft', 'CDOM',
  'Original Price', 'Current Price', 'Rating', 'Go/No Go',
  'Price When Toured', 'Status', 'Contract Status', 'OneHome Link',
  'Year Built', 'Lot Size', 'HOA / MUD', 'Last Updated', 'Client Notes',
  'Tour on', 'tour_time', 'Disclosures / Highlights',
];
const CLIENT_TOUR_FIELDS = ['slug', 'client_name', 'tour_date', 'area', 'home_count'];

const BASE_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

function json(statusCode, body, extra = {}) {
  return { statusCode, headers: { ...BASE_HEADERS, ...extra }, body: JSON.stringify(body) };
}

function header(event, name) {
  const h = event.headers || {};
  const lower = name.toLowerCase();
  for (const k of Object.keys(h)) if (k.toLowerCase() === lower) return h[k];
  return undefined;
}

/** True when a URL's hostname contains "zillow" (or the raw string points at zillow and won't parse). */
export function isZillowUrl(value) {
  const s = String(value ?? '').trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    return u.hostname.toLowerCase().includes('zillow');
  } catch {
    return /zillow/i.test(s);
  }
}

function stripZillow(home) {
  if (home && typeof home === 'object' && 'OneHome Link' in home && isZillowUrl(home['OneHome Link'])) {
    home['OneHome Link'] = '';
  }
  return home;
}

export function toClientPayload(data, slug) {
  const tour = {};
  const srcTour = data && typeof data.tour === 'object' && data.tour ? data.tour : {};
  for (const k of CLIENT_TOUR_FIELDS) if (k in srcTour) tour[k] = srcTour[k];
  const homes = Array.isArray(data?.homes) ? data.homes : [];
  const safeHomes = homes.map((h) => {
    const out = {};
    if (h && typeof h === 'object') {
      for (const k of CLIENT_HOME_FIELDS) if (k in h) out[k] = h[k];
    }
    return stripZillow(out);
  });
  return {
    ok: true,
    view: 'client',
    slug: typeof data?.slug === 'string' ? data.slug : slug,
    tour,
    count: safeHomes.length,
    homes: safeHomes,
    generated_at: typeof data?.generated_at === 'string' ? data.generated_at : new Date().toISOString(),
  };
}

export function toAgentPayload(data, slug) {
  const out = { ...(data && typeof data === 'object' ? data : {}) };
  out.ok = true;
  out.view = 'agent';
  if (typeof out.slug !== 'string') out.slug = slug;
  out.homes = (Array.isArray(out.homes) ? out.homes : []).map((h) =>
    stripZillow(h && typeof h === 'object' ? { ...h } : {}),
  );
  out.count = out.homes.length;
  return out;
}

function digest(s) {
  return crypto.createHash('sha256').update(String(s), 'utf8').digest();
}

/** Constant-time comparison over SHA-256 digests (equal length, so input length does not leak). */
export function passwordMatches(given, expected) {
  if (typeof given !== 'string' || typeof expected !== 'string' || !expected) return false;
  return crypto.timingSafeEqual(digest(given), digest(expected));
}

async function fetchFeed(view, slug, feedUrl, feedToken) {
  const u = new URL(feedUrl);
  u.searchParams.set('t', slug);
  u.searchParams.set('view', view);
  u.searchParams.set('token', feedToken);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15000);
  try {
    // Apps Script answers with a redirect to script.googleusercontent.com; fetch follows it.
    const res = await fetch(u.toString(), { method: 'GET', redirect: 'follow', signal: ctl.signal });
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return { error: 'feed_error' };
    }
    if (!data || typeof data !== 'object') return { error: 'feed_error' };
    if (data.ok === false) {
      if (data.error === 'not_found') return { error: 'not_found' };
      return { error: 'feed_error' };
    }
    if (data.ok !== true) return { error: 'feed_error' };
    return { data };
  } catch {
    return { error: 'feed_error' };
  } finally {
    clearTimeout(timer);
  }
}

function feedFailure(kind) {
  if (kind === 'not_found') return json(404, { ok: false, error: 'not_found' });
  return json(502, { ok: false, error: 'feed_error' });
}


const GO_VALUES = ['Go', 'No Go', 'Maybe'];
const NOTES_MAX = 1000;

/** Client rating write. Validates input, forwards to the feed with the token attached server-side. */
async function handleRate(parsed, feedUrl, feedToken) {
  const slug = String(parsed.slug ?? '').trim();
  if (!SLUG_RE.test(slug)) return json(400, { ok: false, error: 'invalid_slug' });

  const mls = typeof parsed.mls === 'number' ? String(parsed.mls) : String(parsed.mls ?? '').trim();
  const address = String(parsed.address ?? '').trim().slice(0, 300);
  if (!mls.trim() && !address) return json(400, { ok: false, error: 'missing_mls' });
  if (mls.length > 40) return json(400, { ok: false, error: 'missing_mls' });

  const has = (k) => Object.prototype.hasOwnProperty.call(parsed, k) && parsed[k] !== undefined;
  const hasRating = has('rating');
  const hasGo = has('go_no_go');
  const hasNotes = has('client_notes');
  if (!hasRating && !hasGo && !hasNotes) return json(400, { ok: false, error: 'nothing_to_update' });

  const out = { token: feedToken, slug };
  if (mls.trim()) out.mls = mls.trim();
  else out.address = address;

  if (hasRating) {
    const v = parsed.rating;
    if (v === '' || v === null) out.rating = '';
    else {
      const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : NaN;
      if (!Number.isInteger(n) || n < 1 || n > 4) return json(400, { ok: false, error: 'bad_rating' });
      out.rating = n;
    }
  }
  if (hasGo) {
    const v = parsed.go_no_go;
    if (v === '' || v === null) out.go_no_go = '';
    else if (typeof v === 'string' && GO_VALUES.includes(v.trim())) out.go_no_go = v.trim();
    else return json(400, { ok: false, error: 'bad_go_no_go' });
  }
  if (hasNotes) {
    const v = parsed.client_notes;
    if (v === null) out.client_notes = '';
    else if (typeof v !== 'string') return json(400, { ok: false, error: 'bad_client_notes' });
    else {
      const t = v.replace(/\r\n?/g, '\n').trim();
      if (t.length > NOTES_MAX) return json(400, { ok: false, error: 'bad_client_notes' });
      out.client_notes = t;
    }
  }

  if (!feedUrl || !feedToken) return json(503, { ok: false, error: 'not_configured' });

  let data;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20000);
  try {
    const res = await fetch(feedUrl, {
      method: 'POST',
      redirect: 'follow',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(out),
      signal: ctl.signal,
    });
    data = JSON.parse(await res.text());
  } catch {
    return json(502, { ok: false, error: 'feed_error' });
  } finally {
    clearTimeout(timer);
  }
  if (!data || typeof data !== 'object') return json(502, { ok: false, error: 'feed_error' });
  if (data.ok !== true) {
    const e = String(data.error || '');
    if (e === 'not_found') return json(404, { ok: false, error: 'not_found' });
    if (e === 'home_not_found') return json(404, { ok: false, error: 'home_not_found' });
    if (['missing_or_bad_slug', 'missing_mls', 'nothing_to_update', 'bad_rating', 'bad_go_no_go'].includes(e)) {
      return json(400, { ok: false, error: e });
    }
    // unauthorized (our token), missing_columns, sheet_not_configured, server_error: generic.
    return json(502, { ok: false, error: 'feed_error' });
  }
  const ok = { ok: true, slug: typeof data.slug === 'string' ? data.slug : slug };
  ok.mls = data.mls != null ? String(data.mls) : mls.trim();
  if (hasRating) ok.rating = data.rating === undefined ? out.rating : data.rating;
  if (hasGo) ok.go_no_go = data.go_no_go === undefined ? out.go_no_go : data.go_no_go;
  if (hasNotes) ok.client_notes = typeof data.client_notes === 'string' ? data.client_notes : out.client_notes;
  if (typeof data.updated_at === 'string') ok.updated_at = data.updated_at;
  return json(200, ok);
}

const AGENT_NOTES_MAX = 2000;

function givenAgentPassword(event, parsed) {
  let given = typeof parsed.password === 'string' ? parsed.password : '';
  if (!given) {
    const x = header(event, 'x-agent-password');
    if (typeof x === 'string') given = x;
  }
  if (!given) {
    const auth = header(event, 'authorization');
    const m = typeof auth === 'string' ? auth.match(/^Bearer\s+(.+)$/i) : null;
    if (m) given = m[1];
  }
  return given;
}

/** Password-gated agent note write. Never returns Agent View data. */
async function handleAgentNote(event, parsed, feedUrl, feedToken) {
  const agentPassword = process.env.BUYER_TOUR_AGENT_PASSWORD;
  if (!agentPassword) return json(503, { ok: false, error: 'not_configured' });
  if (!passwordMatches(givenAgentPassword(event, parsed), agentPassword)) {
    return json(401, { ok: false, error: 'unauthorized' });
  }

  const slug = String(parsed.slug ?? '').trim();
  if (!SLUG_RE.test(slug)) return json(400, { ok: false, error: 'invalid_slug' });

  const mls = typeof parsed.mls === 'number' ? String(parsed.mls) : String(parsed.mls ?? '').trim();
  const address = String(parsed.address ?? '').trim().slice(0, 300);
  if (!mls.trim() && !address) return json(400, { ok: false, error: 'missing_mls' });
  if (mls.length > 40) return json(400, { ok: false, error: 'missing_mls' });

  if (!Object.prototype.hasOwnProperty.call(parsed, 'agent_notes') || typeof parsed.agent_notes !== 'string') {
    return json(400, { ok: false, error: 'bad_agent_notes' });
  }
  const notes = parsed.agent_notes.replace(/\r\n?/g, '\n').trim();
  if (notes.length > AGENT_NOTES_MAX) return json(400, { ok: false, error: 'bad_agent_notes' });

  if (!feedUrl || !feedToken) return json(503, { ok: false, error: 'not_configured' });

  const out = { token: feedToken, slug, agent_notes: notes };
  if (mls.trim()) out.mls = mls.trim();
  if (address) out.address = address;

  let data;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20000);
  try {
    const res = await fetch(feedUrl, {
      method: 'POST',
      redirect: 'follow',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(out),
      signal: ctl.signal,
    });
    data = JSON.parse(await res.text());
  } catch {
    return json(502, { ok: false, error: 'feed_error' });
  } finally {
    clearTimeout(timer);
  }
  if (!data || typeof data !== 'object') return json(502, { ok: false, error: 'feed_error' });
  if (data.ok !== true) {
    const e = String(data.error || '');
    if (e === 'not_found') return json(404, { ok: false, error: 'not_found' });
    if (e === 'home_not_found') return json(404, { ok: false, error: 'home_not_found' });
    if (['missing_or_bad_slug', 'missing_mls', 'nothing_to_update', 'bad_agent_notes'].includes(e)) {
      return json(400, { ok: false, error: e });
    }
    return json(502, { ok: false, error: 'feed_error' });
  }
  const ok = {
    ok: true,
    slug: typeof data.slug === 'string' ? data.slug : slug,
    mls: data.mls != null ? String(data.mls) : mls.trim(),
    agent_notes: typeof data.agent_notes === 'string' ? data.agent_notes : notes,
  };
  if (typeof data.updated_at === 'string') ok.updated_at = data.updated_at;
  return json(200, ok);
}

export const handler = async (event) => {
  try {
    const method = String(event.httpMethod || 'GET').toUpperCase();
    if (method === 'OPTIONS') return json(204, {}, { Allow: 'GET, POST, OPTIONS' });
    if (method !== 'GET' && method !== 'POST') {
      return json(405, { ok: false, error: 'method_not_allowed' }, { Allow: 'GET, POST, OPTIONS' });
    }

    const feedUrl = process.env.BUYER_TOUR_FEED_URL;
    const feedToken = process.env.BUYER_TOUR_FEED_TOKEN;

    if (method === 'GET') {
      const slug = String(event.queryStringParameters?.t ?? '').trim();
      if (!SLUG_RE.test(slug)) return json(400, { ok: false, error: 'invalid_slug' });
      if (!feedUrl || !feedToken) return json(503, { ok: false, error: 'not_configured' });
      const r = await fetchFeed('client', slug, feedUrl, feedToken);
      if (r.error) return feedFailure(r.error);
      return json(200, toClientPayload(r.data, slug));
    }

    // POST: Agent View
    let body = event.body || '';
    if (event.isBase64Encoded) body = Buffer.from(body, 'base64').toString('utf8');
    let parsed = {};
    if (body) {
      try {
        parsed = JSON.parse(body);
      } catch {
        return json(400, { ok: false, error: 'invalid_body' });
      }
    }
    if (!parsed || typeof parsed !== 'object') parsed = {};
    if (parsed.action === 'rate') return handleRate(parsed, feedUrl, feedToken);
    if (parsed.action === 'agent_note') return handleAgentNote(event, parsed, feedUrl, feedToken);

    const slug = String(parsed.slug ?? '').trim();
    if (!SLUG_RE.test(slug)) return json(400, { ok: false, error: 'invalid_slug' });

    const agentPassword = process.env.BUYER_TOUR_AGENT_PASSWORD;
    if (!agentPassword) return json(503, { ok: false, error: 'not_configured' });

    let given = typeof parsed.password === 'string' ? parsed.password : '';
    if (!given) {
      const x = header(event, 'x-agent-password');
      if (typeof x === 'string') given = x;
    }
    if (!given) {
      const auth = header(event, 'authorization');
      const m = typeof auth === 'string' ? auth.match(/^Bearer\s+(.+)$/i) : null;
      if (m) given = m[1];
    }
    if (!passwordMatches(given, agentPassword)) return json(401, { ok: false, error: 'unauthorized' });

    if (!feedUrl || !feedToken) return json(503, { ok: false, error: 'not_configured' });
    const r = await fetchFeed('agent', slug, feedUrl, feedToken);
    if (r.error) return feedFailure(r.error);
    return json(200, toAgentPayload(r.data, slug));
  } catch {
    return json(500, { ok: false, error: 'server_error' });
  }
};
