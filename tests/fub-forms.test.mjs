import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mapSubmission, handleFubSubmission, postEvent, parsePriceRange, isDryRun, applyAssignment,
} from '../netlify/functions/lib/fub-forms.mjs';

const utm = {
  utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'spring-sellers', utm_term: 'flower mound realtor', utm_content: 'ad-a',
  page_url: 'https://alvaradorealtygroup.com/contact/?utm_source=google',
  page_referrer: 'https://www.google.com/',
};

const samples = {
  contact: {
    form_name: 'contact', id: 's-contact',
    data: { 'bot-field': '', name: 'Jane Doe', email: 'jane@example.com', phone: '214-555-0100', interest: 'Buyer', message: 'Looking in Flower Mound', 'sms-consent': 'on', ...utm },
  },
  contacto: {
    form_name: 'contacto', id: 's-contacto',
    data: { language: 'es', 'bot-field': '', name: 'María López García', email: 'maria@example.com', phone: '214-555-0101', interest: 'Vendiendo', message: 'Quiero vender mi casa', ...utm, page_url: 'https://alvaradorealtygroup.com/contacto/' },
  },
  'home-value': {
    form_name: 'home-value', id: 's-hv',
    data: { 'bot-field': '', name: 'Sam Seller', email: 'sam@example.com', phone: '', address: '1234 Garden Dr, Flower Mound, TX 75028', message: 'Thinking of selling in spring', ...utm, page_url: 'https://alvaradorealtygroup.com/home-value/' },
  },
  'property-alerts': {
    form_name: 'property-alerts', id: 's-pa',
    data: { 'bot-field': '', name: 'Alex Buyer', email: 'alex@example.com', phone: '214-555-0102', areas: 'Flower Mound, Coppell, Double Oak', price: '$450k–$650k', beds: '3+ beds, 2+ baths', must_haves: 'Yard, office', contact_pref: 'Text', ...utm, page_url: 'https://alvaradorealtygroup.com/property-alerts/' },
  },
  newsletter: {
    form_name: 'newsletter', id: 's-nl',
    data: { 'bot-field': '', email: 'news@example.com', ...utm },
  },
};

test('contact -> General Inquiry with person, tags, UTM, page and message', () => {
  const m = mapSubmission(samples.contact);
  assert.equal(m.action, 'post');
  const e = m.event;
  assert.equal(e.type, 'General Inquiry');
  assert.equal(e.source, 'alvaradorealtygroup.com');
  assert.equal(e.system, 'AlvaradoRealtyWebsite');
  assert.equal(e.person.firstName, 'Jane');
  assert.equal(e.person.lastName, 'Doe');
  assert.deepEqual(e.person.emails, [{ value: 'jane@example.com' }]);
  assert.deepEqual(e.person.phones, [{ value: '214-555-0100' }]);
  assert.ok(e.person.tags.includes('form:contact'));
  assert.ok(e.person.tags.includes('sms-consent'));
  assert.ok(!e.person.tags.includes('lang:es'));
  assert.ok(e.person.tags.includes('utm_source:google'));
  assert.ok(e.person.tags.includes('utm_campaign:spring-sellers'));
  assert.equal(e.message, 'Looking in Flower Mound');
  assert.match(e.description, /Interest: Buyer/);
  assert.match(e.description, /utm_medium: cpc/);
  assert.equal(e.pageUrl, 'https://alvaradorealtygroup.com/contact/?utm_source=google');
  assert.deepEqual(e.campaign, { source: 'google', medium: 'cpc', campaign: 'spring-sellers', term: 'flower mound realtor', content: 'ad-a' });
  assert.equal(e.person.assignedUserId, undefined);
});

test('contacto -> General Inquiry tagged lang:es', () => {
  const e = mapSubmission(samples.contacto).event;
  assert.equal(e.type, 'General Inquiry');
  assert.equal(e.person.firstName, 'María');
  assert.equal(e.person.lastName, 'López García');
  assert.ok(e.person.tags.includes('form:contacto'));
  assert.ok(e.person.tags.includes('lang:es'));
  assert.match(e.description, /Interest: Vendiendo/);
  assert.equal(e.pageUrl, 'https://alvaradorealtygroup.com/contacto/');
});

test('home-value -> Seller Inquiry with property address', () => {
  const e = mapSubmission(samples['home-value']).event;
  assert.equal(e.type, 'Seller Inquiry');
  assert.equal(e.property.street, '1234 Garden Dr, Flower Mound, TX 75028');
  assert.equal(e.person.addresses[0].street, '1234 Garden Dr, Flower Mound, TX 75028');
  assert.equal(e.person.phones, undefined);
  assert.match(e.description, /Property address: 1234 Garden Dr/);
  assert.ok(e.person.tags.includes('form:home-value'));
});

test('property-alerts -> Saved Property Search with criteria', () => {
  const e = mapSubmission(samples['property-alerts']).event;
  assert.equal(e.type, 'Saved Property Search');
  assert.deepEqual(e.propertySearch, { city: 'Flower Mound, Coppell, Double Oak', minPrice: 450000, maxPrice: 650000, minBedrooms: 3, minBathrooms: 2 });
  assert.match(e.description, /Must-haves: Yard, office/);
  assert.match(e.description, /Contact preference: Text/);
  assert.ok(e.person.tags.includes('form:property-alerts'));
});

test('newsletter without consent -> no FUB event, not EmailOctopus eligible', () => {
  const m = mapSubmission(samples.newsletter);
  assert.equal(m.action, 'newsletter');
  assert.equal(m.consent, false);
  assert.equal(m.emailOctopusEligible, false);
  assert.equal(m.event, undefined);
});

test('newsletter with consent -> still no FUB event, EmailOctopus eligible', () => {
  const m = mapSubmission({ ...samples.newsletter, data: { ...samples.newsletter.data, 'newsletter-consent': 'on' } });
  assert.equal(m.action, 'newsletter');
  assert.equal(m.consent, true);
  assert.equal(m.emailOctopusEligible, true);
  assert.equal(m.event, undefined);
});

test('honeypot or spam state is skipped for every form', () => {
  for (const s of Object.values(samples)) {
    assert.deepEqual(mapSubmission({ ...s, data: { ...s.data, 'bot-field': 'spam' } }), { action: 'skip', reason: 'spam' });
    assert.equal(mapSubmission({ ...s, state: 'spam' }).action, 'skip');
  }
});

test('unknown forms and submissions without email or phone are skipped', () => {
  assert.equal(mapSubmission({ form_name: 'rental-tour', data: { email: 'x@example.com' } }).action, 'skip');
  assert.equal(mapSubmission({ form_name: 'contact', data: { name: 'No Contact' } }).action, 'skip');
});

test('page_url from another site is ignored', () => {
  const e = mapSubmission({ ...samples.contact, data: { ...samples.contact.data, page_url: 'https://evil.example/x' } }).event;
  assert.equal(e.pageUrl, 'https://alvaradorealtygroup.com/contact/');
});

test('price parsing', () => {
  assert.deepEqual(parsePriceRange('$450k–$650k'), { min: 450000, max: 650000 });
  assert.deepEqual(parsePriceRange('450,000 - 650,000'), { min: 450000, max: 650000 });
  assert.deepEqual(parsePriceRange('under $500k'), { max: 500000 });
  assert.deepEqual(parsePriceRange('$1.2M+'), { min: 1200000 });
  assert.deepEqual(parsePriceRange(''), {});
});

test('dry run is the default unless FUB_DRY_RUN is exactly false', () => {
  assert.equal(isDryRun({}), true);
  assert.equal(isDryRun({ FUB_DRY_RUN: '' }), true);
  assert.equal(isDryRun({ FUB_DRY_RUN: 'true' }), true);
  assert.equal(isDryRun({ FUB_DRY_RUN: '0' }), true);
  assert.equal(isDryRun({ FUB_DRY_RUN: 'false' }), false);
  assert.equal(isDryRun({ FUB_DRY_RUN: 'FALSE' }), false);
});

test('assignment always pins every website lead to Diego (635)', () => {
  const e = mapSubmission(samples.contact).event;
  for (const env of [{}, { FUB_ASSIGN_USER_ID: '635' }, { FUB_ASSIGN_USER_ID: 'abc' }, { FUB_ASSIGN_USER_ID: '1' }]) {
    assert.equal(applyAssignment(e, env).person.assignedUserId, 635);
  }
});

function fakeLog() {
  const lines = [];
  return { lines, log: (...a) => lines.push(a.join(' ')), warn: (...a) => lines.push(a.join(' ')), error: (...a) => lines.push(a.join(' ')) };
}

test('dry run logs payload for all 5 forms and never calls fetch', async () => {
  for (const s of Object.values(samples)) {
    let calls = 0;
    const log = fakeLog();
    const r = await handleFubSubmission(s, { env: { FUB_API_KEY: 'unused' }, fetchImpl: async () => { calls++; }, log });
    assert.equal(calls, 0);
    if (s.form_name === 'newsletter') assert.equal(r.action, 'newsletter');
    else { assert.equal(r.dryRun, true); assert.ok(log.lines.some((l) => l.includes('DRY RUN'))); }
  }
});

test('live mode posts with basic auth and retries 429/5xx up to 3 times', async () => {
  const statuses = [500, 429, 201];
  const calls = [];
  const fetchImpl = async (url, opts) => {
    if (opts.method === 'GET') return { status: 200, text: async () => JSON.stringify({ people: [{ id: 42, assignedUserId: 635 }] }) };
    calls.push({ url, opts });
    const status = statuses.shift();
    return { status, text: async () => JSON.stringify({ id: 42, assignedUserId: 635, assignedTo: 'Diego Alvarado' }) };
  };
  const log = fakeLog();
  const r = await handleFubSubmission(samples.contact, { env: { FUB_DRY_RUN: 'false', FUB_API_KEY: 'test-key' }, fetchImpl, log, delays: [1, 1] });
  assert.equal(calls.length, 3);
  assert.equal(r.result.ok, true);
  assert.equal(r.result.personId, 42);
  assert.equal(calls[0].url, 'https://api.followupboss.com/v1/events');
  assert.equal(calls[0].opts.headers.Authorization, 'Basic ' + Buffer.from('test-key:').toString('base64'));
  assert.equal(calls[0].opts.headers['X-System'], 'AlvaradoRealtyWebsite');
  assert.equal(JSON.parse(calls[0].opts.body).type, 'General Inquiry');
});

test('gives up after 3 failed attempts and logs the failure', async () => {
  let calls = 0;
  const log = fakeLog();
  const r = await handleFubSubmission(samples['home-value'], {
    env: { FUB_DRY_RUN: 'false', FUB_API_KEY: 'k' },
    fetchImpl: async (url, opts) => {
      if (opts.method === 'GET') return { status: 200, text: async () => JSON.stringify({ people: [{ id: 42, assignedUserId: 635 }] }) };
      calls++; return { status: 503, text: async () => 'down' };
    },
    log, delays: [1, 1],
  });
  assert.equal(calls, 3);
  assert.equal(r.result.ok, false);
  assert.ok(log.lines.some((l) => l.includes('FAILED') && l.includes('Netlify Forms')));
});

test('does not retry a 400, and treats 204 as a failure', async () => {
  let calls = 0;
  const r1 = await postEvent({}, { apiKey: 'k', fetchImpl: async () => { calls++; return { status: 400, text: async () => 'bad' }; }, delays: [1, 1] });
  assert.equal(calls, 1);
  assert.equal(r1.ok, false);
  const r2 = await postEvent({}, { apiKey: 'k', fetchImpl: async () => ({ status: 204, text: async () => '' }), delays: [1, 1] });
  assert.equal(r2.ok, false);
  assert.match(r2.error, /204/);
});

test('live mode without FUB_API_KEY fails safely without calling fetch', async () => {
  let calls = 0;
  const log = fakeLog();
  const r = await handleFubSubmission(samples.contact, { env: { FUB_DRY_RUN: 'false' }, fetchImpl: async () => { calls++; }, log });
  assert.equal(calls, 0);
  assert.equal(r.result.ok, false);
});

test('submission-created still returns the auto-reply result and skips Resend for non-contact forms', async () => {
  const mod = await import('../netlify/functions/submission-created.mjs');
  const saved = process.env.FUB_DRY_RUN;
  delete process.env.FUB_DRY_RUN;
  const res = await mod.handler({ body: JSON.stringify({ payload: samples['property-alerts'] }) });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body, 'skipped');
  const bad = await mod.handler({ body: 'not json' });
  assert.equal(bad.statusCode, 200);
  if (saved !== undefined) process.env.FUB_DRY_RUN = saved;
});
