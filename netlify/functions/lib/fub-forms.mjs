// Maps verified Netlify Forms submissions from alvaradorealtygroup.com to Follow Up Boss
// POST /v1/events payloads. Pure functions live here so they can be unit tested without Netlify.
// Nothing in this module sends email or writes to EmailOctopus or Resend.

export const FUB_EVENTS_URL = 'https://api.followupboss.com/v1/events';
export const SOURCE = 'alvaradorealtygroup.com';
export const SYSTEM = 'AlvaradoRealtyWebsite';
export const DIEGO_USER_ID = 635;

export const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'];

// form name -> FUB event type. newsletter is handled separately (consent gate, no event by default).
export const FORM_TYPES = {
  contact: 'General Inquiry',
  contacto: 'General Inquiry',
  'home-value': 'Seller Inquiry',
  'property-alerts': 'Saved Property Search',
};

const FORM_PAGES = {
  contact: '/contact/',
  contacto: '/contacto/',
  'home-value': '/home-value/',
  'property-alerts': '/property-alerts/',
  newsletter: '/insights/',
};

const SITE = 'https://alvaradorealtygroup.com';

const clean = (v, max = 2000) => String(v ?? '').replace(/\r/g, '').trim().slice(0, max);

export function splitName(name) {
  const parts = clean(name, 200).split(/\s+/).filter(Boolean);
  if (!parts.length) return { firstName: '', lastName: '' };
  return { firstName: parts[0], lastName: parts.slice(1).join(' ') };
}

export function isSpam(payload) {
  const data = payload?.data || {};
  if (clean(data['bot-field'])) return true;
  const state = clean(payload?.state).toLowerCase();
  if (state === 'spam') return true;
  return false;
}

export function isTruthy(v) {
  const s = clean(v).toLowerCase();
  return s === 'on' || s === 'true' || s === 'yes' || s === '1' || s === 'checked';
}

/** Consent for newsletter email, from the required newsletter-consent checkbox. */
export function newsletterConsent(data) {
  const v = clean(data?.['newsletter-consent']).toLowerCase();
  return v === 'yes' || v === 'on';
}

export function collectUtm(data) {
  const out = {};
  for (const k of UTM_KEYS) {
    const v = clean(data?.[k], 200);
    if (v) out[k] = v;
  }
  return out;
}

function pageUrlFor(formName, data) {
  const p = clean(data?.page_url, 500);
  if (/^https:\/\/([a-z0-9-]+\.)*alvaradorealtygroup\.com\//i.test(p) || /^https:\/\/[a-z0-9-]+\.netlify\.app\//i.test(p)) return p;
  return SITE + (FORM_PAGES[formName] || '/');
}

function lines(pairs) {
  return pairs.filter(([, v]) => clean(v)).map(([k, v]) => `${k}: ${clean(v)}`).join('\n');
}

/**
 * Decide what to do with a submission.
 * Returns { action: 'skip', reason } or { action: 'post', formName, event } or
 * { action: 'newsletter', reason, consent, emailOctopusEligible }.
 */
export function mapSubmission(payload) {
  const formName = clean(payload?.form_name, 100);
  const data = payload?.data || {};
  if (isSpam(payload)) return { action: 'skip', reason: 'spam' };

  if (formName === 'newsletter') {
    const consent = newsletterConsent(data);
    return {
      action: 'newsletter',
      consent,
      emailOctopusEligible: consent,
      reason: consent ? 'newsletter with consent: EmailOctopus only, no FUB event' : 'newsletter without consent: no FUB event',
    };
  }
  const type = FORM_TYPES[formName];
  if (!type) return { action: 'skip', reason: `ignored form: ${formName || '(none)'}` };

  const email = clean(data.email || payload?.email, 254);
  const phone = clean(data.phone, 40);
  if (!email && !phone) return { action: 'skip', reason: 'no email or phone' };

  const { firstName, lastName } = splitName(data.name || payload?.name);
  const tags = [`form:${formName}`, 'website-lead'];
  if (formName === 'contacto' || clean(data.language).toLowerCase() === 'es') tags.push('lang:es');
  if (formName === 'contact' || formName === 'contacto') {
    if (isTruthy(data['sms-consent'])) tags.push('sms-consent');
  }
  const utm = collectUtm(data);
  for (const [k, v] of Object.entries(utm)) tags.push(`${k}:${v}`);

  const person = { firstName, lastName, tags };
  if (!firstName) delete person.firstName;
  if (!lastName) delete person.lastName;
  if (email) person.emails = [{ value: email }];
  if (phone) person.phones = [{ value: phone }];

  const detail = [];
  if (formName === 'contact' || formName === 'contacto') {
    detail.push(['Interest', data.interest]);
    detail.push(['SMS consent', data['sms-consent'] === undefined ? '' : isTruthy(data['sms-consent']) ? 'yes' : 'no']);
  }
  if (formName === 'home-value') detail.push(['Property address', data.address]);
  if (formName === 'property-alerts') {
    detail.push(['Cities / areas', data.areas]);
    detail.push(['Price range', data.price]);
    detail.push(['Beds / baths', data.beds]);
    detail.push(['Must-haves', data.must_haves]);
    detail.push(['Contact preference', data.contact_pref]);
  }
  detail.push(['Form', formName]);
  const pageUrl = pageUrlFor(formName, data);
  detail.push(['Page', pageUrl]);
  if (clean(data.page_referrer)) detail.push(['Referrer', data.page_referrer]);
  for (const k of UTM_KEYS) if (utm[k]) detail.push([k, utm[k]]);

  const message = clean(data.message, 5000);
  const description = lines(detail);

  const event = {
    source: SOURCE,
    system: SYSTEM,
    type,
    person,
    pageUrl,
    description,
  };
  if (message) event.message = message;
  if (clean(data.page_referrer)) event.pageReferrer = clean(data.page_referrer, 500);

  if (formName === 'home-value' && clean(data.address)) {
    event.property = { street: clean(data.address, 300) };
    person.addresses = [{ type: 'property', street: clean(data.address, 300) }];
  }
  if (formName === 'property-alerts') {
    const ps = {};
    if (clean(data.areas)) ps.city = clean(data.areas, 300);
    const price = parsePriceRange(data.price);
    if (price.min != null) ps.minPrice = price.min;
    if (price.max != null) ps.maxPrice = price.max;
    const beds = parseLeadingNumber(data.beds);
    if (beds != null) ps.minBedrooms = beds;
    const baths = parseBaths(data.beds);
    if (baths != null) ps.minBathrooms = baths;
    if (Object.keys(ps).length) event.propertySearch = ps;
  }
  if (utm.utm_source || utm.utm_medium || utm.utm_campaign) {
    event.campaign = {
      source: utm.utm_source || '',
      medium: utm.utm_medium || '',
      campaign: utm.utm_campaign || '',
      term: utm.utm_term || '',
      content: utm.utm_content || '',
    };
  }
  return { action: 'post', formName, event };
}

function toNumber(num, suffix) {
  let n = parseFloat(String(num).replace(/,/g, ''));
  if (!Number.isFinite(n)) return null;
  const s = String(suffix || '').toLowerCase();
  if (s === 'k') n *= 1000;
  if (s === 'm') n *= 1000000;
  return Math.round(n);
}

/** Parses free text like "$450k–$650k", "450,000 - 650,000", "under $500k", "$1.2M+". */
export function parsePriceRange(text) {
  const s = clean(text, 200).toLowerCase();
  if (!s) return {};
  const nums = [...s.matchAll(/\$?\s*(\d[\d,]*(?:\.\d+)?)\s*([km])?/g)].map((m) => ({ n: toNumber(m[1], m[2]), raw: m }));
  const vals = nums.map((x) => x.n).filter((n) => n != null && n >= 1000);
  if (!vals.length) return {};
  if (vals.length === 1) {
    if (/under|below|less than|up to|max|<|hasta|menos/.test(s)) return { max: vals[0] };
    if (/over|above|more than|\+|min|desde|más/.test(s)) return { min: vals[0] };
    return { min: vals[0], max: vals[0] };
  }
  return { min: Math.min(vals[0], vals[1]), max: Math.max(vals[0], vals[1]) };
}

export function parseLeadingNumber(text) {
  const m = clean(text, 100).match(/(\d+(?:\.\d+)?)\s*\+?\s*(?:bed|bd|br|rec|$|\b)/i) || clean(text, 100).match(/^\s*(\d+)/);
  return m ? Number(m[1]) : null;
}

export function parseBaths(text) {
  const m = clean(text, 100).match(/(\d+(?:\.\d+)?)\s*\+?\s*(?:bath|ba\b)/i);
  return m ? Number(m[1]) : null;
}

/** Every website lead is pinned to Diego. The environment cannot redirect leads to another user. */
export function applyAssignment(event, env = {}) {
  return { ...event, person: { ...event.person, assignedUserId: DIEGO_USER_ID } };
}

export function isDryRun(env = {}) {
  return String(env.FUB_DRY_RUN ?? '').trim().toLowerCase() !== 'false';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * POST the event with up to 3 attempts on 429, 5xx or network errors.
 * Returns { ok, status, attempts, personId, assignedUserId, dryRun }.
 */
export async function postEvent(event, { apiKey, fetchImpl = fetch, delays = [1000, 3000], log = console, retryNotFound = false } = {}) {
  if (!apiKey) return { ok: false, status: 0, attempts: 0, error: 'FUB_API_KEY not set' };
  const auth = 'Basic ' + Buffer.from(`${apiKey}:`).toString('base64');
  let last = { ok: false, status: 0, attempts: 0 };
  for (let attempt = 1; attempt <= 3; attempt++) {
    let status = 0;
    let bodyText = '';
    try {
      const res = await fetchImpl(FUB_EVENTS_URL, {
        method: 'POST',
        headers: {
          Authorization: auth,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-System': SYSTEM,
        },
        body: JSON.stringify(event),
        signal: AbortSignal.timeout(8000),
      });
      status = res.status;
      bodyText = await res.text().catch(() => '');
    } catch (err) {
      status = 0;
      bodyText = String(err?.message || err);
    }
    if (status === 200 || status === 201) {
      let person = {};
      try { person = JSON.parse(bodyText || '{}'); } catch {}
      return { ok: true, status, attempts: attempt, personId: person?.id ?? null, assignedUserId: person?.assignedUserId ?? null, assignedPondId: person?.assignedPondId ?? null, assignedTo: person?.assignedTo ?? null };
    }
    if (status === 204) {
      // Lead flow for this source is archived: FUB ignored the lead.
      return { ok: false, status, attempts: attempt, error: 'FUB 204: lead flow for this source is archived/ignored' };
    }
    // FUB responses and network errors can echo submitted values, so keep only the status.
    const failure = status === 0 ? 'FUB 0: network error or timeout' : 'FUB ' + status + ': request failed';
    last = { ok: false, status, attempts: attempt, error: failure };
    // A newly created person may briefly return 404 before becoming accessible.
    const retryable = status === 0 || status === 429 || status >= 500 || (retryNotFound && status === 404);
    if (!retryable || attempt === 3) break;
    log.warn?.(`fub-forms: attempt ${attempt} failed (${status}), retrying`);
    await sleep(delays[attempt - 1] ?? 3000);
  }
  return last;
}

const FUB_PEOPLE_URL = 'https://api.followupboss.com/v1/people';

/** Retrying request for people lookups and creation. Never logs request queries or response bodies. */
async function fubPeopleRequest(url, method, body, { apiKey, fetchImpl = fetch, delays = [1000, 3000], log = console }) {
  const headers = {
    Authorization: 'Basic ' + Buffer.from(apiKey + ':').toString('base64'),
    Accept: 'application/json',
    'X-System': SYSTEM,
  };
  if (body) headers['Content-Type'] = 'application/json';
  let last = { ok: false, status: 0, attempts: 0 };
  for (let attempt = 1; attempt <= 3; attempt++) {
    let status = 0;
    let text = '';
    try {
      const res = await fetchImpl(url, {
        method, headers,
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(8000),
      });
      status = res.status;
      text = await res.text().catch(() => '');
    } catch {
      status = 0;
    }
    if (status === 200 || status === 201) {
      try {
        const data = JSON.parse(text);
        if (data && typeof data === 'object') return { ok: true, status, attempts: attempt, data };
      } catch {}
      return { ok: false, status, attempts: attempt, error: 'FUB ' + status + ': invalid people response' };
    }
    const error = status === 0 ? 'FUB 0: network error or timeout' : 'FUB ' + status + ': request failed';
    last = { ok: false, status, attempts: attempt, error };
    const retryable = status === 0 || status === 429 || status >= 500;
    if (!retryable || attempt === 3) break;
    log.warn?.('fub-forms: people ' + method + ' attempt ' + attempt + ' failed (' + status + '), retrying');
    await sleep(delays[attempt - 1] ?? 3000);
  }
  return last;
}

function mismatch(person, personId, expectedId) {
  if (expectedId != null && personId != null && String(personId) !== String(expectedId)) {
    return 'FUB returned a different person than requested';
  }
  if (person.assignedUserId != null && Number(person.assignedUserId) !== 0 && Number(person.assignedUserId) !== DIEGO_USER_ID) {
    return 'FUB returned a person not assigned to Diego';
  }
  if (person.assignedPondId) return 'FUB returned a person assigned to a pond';
  return null;
}

/** Deliver a lead only to a person assigned to Diego. Never falls back to an unpinned /events POST. */
export async function deliverToDiego(event, options) {
  const { apiKey } = options;
  if (!apiKey) return { ok: false, status: 0, attempts: 0, error: 'FUB_API_KEY not set' };
  const p = event.person || {};
  const lookups = [];
  if (p.emails?.[0]?.value) lookups.push(['email', p.emails[0].value]);
  if (p.phones?.[0]?.value) lookups.push(['phone', p.phones[0].value]);

  let personId = null;
  let route = null;
  let sawOther = false;
  for (const [kind, value] of lookups) {
    const qs = new URLSearchParams({
      [kind]: value,
      fields: 'assignedUserId,assignedPondId',
      limit: '100',
    });
    const found = await fubPeopleRequest(FUB_PEOPLE_URL + '?' + qs.toString(), 'GET', null, options);
    if (!found.ok) return { ...found, route: 'lookup', error: 'lookup by ' + kind + ': ' + found.error };
    if (!Array.isArray(found.data.people)) {
      return { ok: false, status: found.status, attempts: found.attempts, route: 'lookup', error: 'lookup by ' + kind + ': invalid people response' };
    }
    const own = found.data.people.find((x) => x && x.id && Number(x.assignedUserId) === DIEGO_USER_ID && !x.assignedPondId);
    if (own) {
      personId = own.id;
      route = 'existing-' + kind;
      break;
    }
    if (found.data.people.length) sawOther = true;
  }

  if (personId == null) {
    const person = { assignedUserId: DIEGO_USER_ID, source: SOURCE, sourceUrl: event.pageUrl, tags: p.tags || [] };
    for (const k of ['firstName', 'lastName', 'emails', 'phones']) if (p[k]) person[k] = p[k];
    const created = await fubPeopleRequest(FUB_PEOPLE_URL + '?deduplicate=false', 'POST', person, options);
    if (!created.ok) return { ...created, route: 'create' };
    if (!created.data.id) {
      return { ok: false, status: created.status, attempts: created.attempts, route: 'create', error: 'FUB did not return a new person id' };
    }
    personId = created.data.id;
    route = sawOther ? 'new-duplicate' : 'new';
    const bad = mismatch(created.data, personId, personId);
    if (bad) {
      return { ok: false, status: created.status, attempts: created.attempts, route, personId, assignedUserId: created.data.assignedUserId ?? null, error: bad + '; inquiry not attached' };
    }
  }

  const isNew = !route.startsWith('existing-');
  const targeted = {
    ...event,
    person: isNew ? { id: personId } : { ...p, id: personId, assignedUserId: DIEGO_USER_ID },
  };
  const r = await postEvent(targeted, { ...options, retryNotFound: isNew });
  if (r.ok) {
    const bad = mismatch(r, r.personId, personId);
    if (bad) return { ...r, ok: false, route, error: bad };
  }
  return { ...r, route, personId: r.personId ?? personId };
}

function maskName(v) {
  const s = clean(v);
  if (!s) return undefined;
  return Array.from(s)[0] + '***';
}

function maskEmail(v) {
  const s = clean(v);
  if (!s) return undefined;
  const m = s.match(/^([^@\s]+)@([^@\s.]+)(?:\.[^@\s]+)*\.([a-z]{2,})$/i);
  if (!m) return '***';
  return maskName(m[1]) + '@' + maskName(m[2]) + '.' + m[3];
}

function maskPhone(v) {
  const digits = clean(v).replace(/\D/g, '');
  if (!digits) return clean(v) ? '***' : undefined;
  return digits.length > 2 ? '***' + digits.slice(-2) : '***';
}

// Attribution is allowed in logs, but mask any email or phone-like value accidentally placed in it.
function safeAttribution(v) {
  return clean(v)
    .replace(/[^\s@]+@[^\s@]+/g, (m) => maskEmail(m))
    .replace(/\+?\d[\d\s().-]{6,}\d/g, (m) => (m.replace(/\D/g, '').length >= 7 ? maskPhone(m) : m));
}

/** Log-only summary built from allowed fields. Never changes the event sent to FUB. */
export function redactEvent(event, payload = {}) {
  const p = event?.person || {};
  const omit = '[omitted]';
  const person = {};
  for (const k of ['firstName', 'lastName']) if (p[k]) person[k] = maskName(p[k]);
  if (p.emails) person.emails = p.emails.map((e) => maskEmail(e.value));
  if (p.phones) person.phones = p.phones.map((e) => maskPhone(e.value));
  if (p.addresses) person.addresses = omit;
  person.tags = (p.tags || []).map(safeAttribution);
  if (p.assignedUserId != null) person.assignedUserId = p.assignedUserId;

  const summary = {
    form: payload?.form_name ?? null,
    type: event?.type,
    source: event?.source,
    system: event?.system,
    payloadKeys: Object.keys(event || {}),
    personKeys: Object.keys(p),
    person,
  };
  const utm = collectUtm(payload?.data || {});
  summary.utm = Object.fromEntries(Object.entries(utm).map(([k, v]) => [k, safeAttribution(v)]));
  for (const k of ['message', 'description', 'property', 'propertySearch', 'pageUrl', 'pageReferrer']) {
    if (event?.[k]) summary[k] = omit;
  }
  if (event?.propertySearch) summary.propertySearchKeys = Object.keys(event.propertySearch);
  return summary;
}

/** Entry point used by submission-created. Never throws. */
export async function handleFubSubmission(payload, { env = process.env, fetchImpl = fetch, log = console, delays } = {}) {
  try {
    const m = mapSubmission(payload);
    const id = clean(payload?.id, 80) || 'unknown';
    if (m.action === 'skip') {
      if (m.reason.startsWith('ignored form:')) {
        log.log('fub-forms: skipped (ignored form) submission=' + id);
        return m;
      }
      log.log(`fub-forms: skipped (${m.reason}) submission=${id}`);
      return m;
    }
    if (m.action === 'newsletter') {
      log.log(`fub-forms: ${m.reason} submission=${id}`);
      return m;
    }
    const event = applyAssignment(m.event, env);
    const configured = clean(env.FUB_ASSIGN_USER_ID);
    if (configured && configured !== String(DIEGO_USER_ID)) {
      log.warn?.('fub-forms: FUB_ASSIGN_USER_ID is not 635; ignoring it and pinning to Diego (635)');
    }
    if (isDryRun(env)) {
      log.log('fub-forms: DRY RUN (FUB_DRY_RUN is not "false"), would look up by email then phone; if assigned to 635 post the event to that person, otherwise create a person with assignedUserId=635 and deduplicate=false, then POST /v1/events by person id submission=' + id + ' payload=' + JSON.stringify(redactEvent(event, payload)));
      return { ...m, dryRun: true };
    }
    const r = await deliverToDiego(event, { apiKey: env.FUB_API_KEY, fetchImpl, log, delays });
    if (r.ok) {
      log.log('fub-forms: posted ' + m.formName + ' submission=' + id + ' route=' + r.route + ' status=' + r.status + ' attempts=' + r.attempts + ' personId=' + r.personId + ' assignedUserId=' + r.assignedUserId);
      if (Number(r.assignedUserId) !== DIEGO_USER_ID) {
        log.warn?.('fub-forms: assignment not yet confirmed as 635 submission=' + id + ' personId=' + r.personId);
      }
    } else {
      // Fallback: the submission stays stored in Netlify Forms and the email notification still goes to Diego.
      log.error('fub-forms: FAILED ' + m.formName + ' submission=' + id + ' route=' + (r.route ?? 'none') + ' status=' + r.status + ' attempts=' + r.attempts + ' personId=' + (r.personId ?? 'none') + ' error=' + r.error + '. Lead is still in Netlify Forms. payload=' + JSON.stringify(redactEvent(event, payload)));
    }
    return { ...m, result: r };
  } catch (err) {
    log.error('fub-forms: unexpected error (' + (err?.name || 'Error') + '); details omitted');
    return { action: 'error', reason: 'unexpected error' };
  }
}
