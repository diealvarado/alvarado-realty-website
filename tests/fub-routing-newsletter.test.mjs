import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handleFubSubmission } from '../netlify/functions/lib/fub-forms.mjs';
import { handleNewsletter, EMAILOCTOPUS_LIST_ID } from '../netlify/functions/lib/emailoctopus.mjs';

const lead = {
  form_name: 'home-value', id: 'route-1',
  data: { name: 'Zebulon Quarrington', email: 'zeb@privateexample.com', phone: '972-555-0188', address: '9876 Hidden Pine Lane', message: 'Confidential home message' },
};
const live = { FUB_DRY_RUN: 'false', FUB_API_KEY: 'test-key' };
const own = { id: 10, assignedUserId: 635 };
const own2 = { id: 11, assignedUserId: 635 };
const other = { id: 20, assignedUserId: 999 };

function logger() {
  const lines = [];
  const add = (...a) => lines.push(a.join(' '));
  return { lines, log: add, warn: add, error: add, text: () => lines.join('\n') };
}
function privateCheck(log) {
  for (const v of ['Zebulon', 'Quarrington', 'zeb@privateexample.com', 'privateexample', '972-555-0188', 'Hidden Pine', 'Confidential home']) {
    assert.ok(!log.text().includes(v), 'leaked ' + v);
  }
}
const reply = (status, data = {}) => ({ status, text: async () => JSON.stringify(data) });

function fake(opts = {}) {
  const calls = [];
  const queues = { email: [...(opts.emailErrors || [])], phone: [], create: [...(opts.createErrors || [])], event: [...(opts.eventErrors || [])] };
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const call = { method: init.method, path: u.pathname, query: Object.fromEntries(u.searchParams), body: init.body ? JSON.parse(init.body) : null };
    calls.push(call);
    if (init.method === 'GET') {
      const kind = u.searchParams.has('email') ? 'email' : 'phone';
      const err = queues[kind].shift();
      if (err) return reply(err, { errorMessage: lead.data.email });
      return reply(200, { people: opts[kind] || [] });
    }
    if (u.pathname === '/v1/people') {
      const err = queues.create.shift();
      if (err) return reply(err, { errorMessage: lead.data.email });
      return reply(201, opts.created || { id: 30, assignedUserId: 635 });
    }
    if (u.pathname === '/v1/events') {
      const err = queues.event.shift();
      if (err) return reply(err, { errorMessage: lead.data.email });
      return reply(200, opts.event || { id: call.body.person.id, assignedUserId: 635 });
    }
    throw new Error('unexpected request');
  };
  return { calls, fetchImpl };
}
async function run(opts = {}, submission = lead, env = live) {
  const f = fake(opts);
  const log = logger();
  const r = await handleFubSubmission(submission, { env, fetchImpl: f.fetchImpl, log, delays: [0, 0] });
  privateCheck(log);
  return { ...f, r, log, steps: f.calls.map((c) => c.method + ' ' + c.path) };
}
function assertNew(x, route) {
  assert.equal(x.r.result.ok, true);
  assert.equal(x.r.result.route, route);
  const creates = x.calls.filter((c) => c.method === 'POST' && c.path === '/v1/people');
  assert.ok(creates.length >= 1);
  const c = creates.at(-1);
  assert.equal(c.query.deduplicate, 'false');
  assert.equal(c.body.assignedUserId, 635);
  assert.equal(c.body.source, 'alvaradorealtygroup.com');
  assert.deepEqual(c.body.emails, [{ value: lead.data.email }]);
  const ev = x.calls.filter((c) => c.path === '/v1/events').at(-1);
  assert.deepEqual(ev.body.person, { id: 30 });
  assert.equal(ev.body.type, 'Seller Inquiry');
  assert.equal(ev.body.property.street, lead.data.address);
  assert.equal(ev.body.message, lead.data.message);
}

test('email match assigned to Diego receives the event; phone lookup is skipped', async () => {
  const x = await run({ email: [own] });
  assert.deepEqual(x.steps, ['GET /v1/people', 'POST /v1/events']);
  assert.equal(x.calls[0].query.email, lead.data.email);
  assert.equal(x.calls[1].body.person.id, 10);
  assert.equal(x.calls[1].body.person.assignedUserId, 635);
  assert.equal(x.r.result.route, 'existing-email');
});

test('phone is checked after email and a Diego phone match receives the event', async () => {
  const x = await run({ phone: [own2] });
  assert.deepEqual(x.steps, ['GET /v1/people', 'GET /v1/people', 'POST /v1/events']);
  assert.equal(x.calls[1].query.phone, lead.data.phone);
  assert.equal(x.calls[2].body.person.id, 11);
  assert.equal(x.r.result.route, 'existing-phone');
});

test('Diego match is preferred when another agent also has a matching contact', async () => {
  const x = await run({ email: [other], phone: [own2] });
  assert.equal(x.calls.at(-1).body.person.id, 11);
  const y = await run({ email: [other, own] });
  assert.equal(y.calls.at(-1).body.person.id, 10);
});

test('match assigned to another agent creates a separate Diego person and attaches the inquiry', async () => {
  const x = await run({ email: [other], phone: [{ id: 21, assignedUserId: 998 }] });
  assertNew(x, 'new-duplicate');
  assert.ok(!JSON.stringify(x.calls).includes('"id":20'));
});

test('no match creates a new Diego person, even with another FUB_ASSIGN_USER_ID configured', async () => {
  const x = await run({}, lead, { ...live, FUB_ASSIGN_USER_ID: '1' });
  assertNew(x, 'new');
  assert.match(x.log.text(), /ignoring it/);
});

test('pond or unassigned match creates a new Diego person', async () => {
  const x = await run({ email: [{ id: 40, assignedUserId: 0, assignedPondId: 11 }] });
  assertNew(x, 'new-duplicate');
});

test('lead without phone only looks up email', async () => {
  const x = await run({}, { ...lead, data: { ...lead.data, phone: '' } });
  assert.equal(x.calls.filter((c) => c.method === 'GET').length, 1);
  assertNew(x, 'new');
});

test('failed lookup retries three times and creates nothing', async () => {
  const x = await run({ emailErrors: [500, 429, 503] });
  assert.deepEqual(x.steps, ['GET /v1/people', 'GET /v1/people', 'GET /v1/people']);
  assert.equal(x.r.result.ok, false);
  assert.match(x.log.text(), /FAILED/);
});

test('creation and event retries do not create another person after one succeeded', async () => {
  const x = await run({ createErrors: [429], eventErrors: [404, 500] });
  assertNew(x, 'new');
  assert.equal(x.calls.filter((c) => c.method === 'POST' && c.path === '/v1/people').length, 2);
  assert.equal(x.calls.filter((c) => c.path === '/v1/events').length, 3);
});

test('if created person is assigned elsewhere, inquiry is not attached', async () => {
  const x = await run({ created: { id: 30, assignedUserId: 999 } });
  assert.equal(x.r.result.ok, false);
  assert.ok(!x.steps.includes('POST /v1/events'));
  assert.match(x.log.text(), /not assigned to Diego/);
});

test('event response for another person or assignee is logged as a failure', async () => {
  for (const event of [{ id: 99, assignedUserId: 635 }, { id: 10, assignedUserId: 999 }]) {
    const x = await run({ email: [own], event });
    assert.equal(x.r.result.ok, false);
    assert.match(x.log.text(), /FAILED/);
  }
});

test('failed event after creating a person logs the new person id for recovery', async () => {
  const x = await run({ eventErrors: [400] });
  assert.equal(x.r.result.ok, false);
  assert.match(x.log.text(), /personId=30/);
});

test('dry run reports default assignment to Diego without any request', async () => {
  const x = await run({}, lead, { FUB_API_KEY: 'k' });
  assert.equal(x.calls.length, 0);
  assert.equal(x.r.dryRun, true);
  assert.match(x.log.text(), /"assignedUserId":635/);
  assert.match(x.log.text(), /deduplicate=false/);
});

const nl = {
  form_name: 'newsletter', id: 'nl-1', created_at: '2027-01-02T05:10:00Z',
  data: { email: 'Zeb@PrivateExample.com', 'newsletter-consent': 'yes', 'bot-field': '' },
};
const eoLive = { EMAILOCTOPUS_DRY_RUN: 'false', EMAILOCTOPUS_API_KEY: 'eo-test' };
async function newsletter(submission = nl, env = eoLive, statuses = [201]) {
  const calls = [];
  const log = logger();
  const r = await handleNewsletter(submission, {
    env, log, delays: [0, 0],
    fetchImpl: async (url, init) => {
      calls.push({ url, init, body: JSON.parse(init.body) });
      const status = statuses.shift() ?? 500;
      if (status === 0) throw new Error('network zeb@privateexample.com');
      return reply(status, { detail: 'zeb@privateexample.com' });
    },
  });
  privateCheck(log);
  assert.ok(!log.text().toLowerCase().includes('zeb@privateexample.com'));
  return { r, calls, log };
}

test('both newsletter forms contain an unchecked required consent checkbox', () => {
  const component = readFileSync(new URL('../src/components/NewsletterConsent.astro', import.meta.url), 'utf8');
  const input = component.match(/<input[^>]*name="newsletter-consent"[^>]*>/)?.[0];
  assert.ok(input);
  assert.match(input, /type="checkbox"/);
  assert.match(input, /\brequired\b/);
  assert.doesNotMatch(input, /\bchecked\b/);
  assert.ok(component.includes("Yes, email me Alvarado Realty Group's monthly newsletter. I can unsubscribe anytime."));
  for (const p of ['src/components/Footer.astro', 'src/pages/insights/index.astro']) {
    const src = readFileSync(new URL('../' + p, import.meta.url), 'utf8');
    const form = src.match(/<form[^>]*name="newsletter"[\s\S]*?<\/form>/)?.[0];
    assert.equal((form.match(/<NewsletterConsent \/>/g) || []).length, 1, p);
  }
});

test('consented newsletter signup is posted to EmailOctopus ARG list as subscribed', async () => {
  const x = await newsletter();
  assert.equal(x.r.action, 'subscribed');
  assert.equal(x.calls.length, 1);
  assert.equal(EMAILOCTOPUS_LIST_ID, '7cb3f6fa-fa28-11f0-b28a-0fd58e56c043');
  assert.equal(x.calls[0].url, 'https://api.emailoctopus.com/lists/' + EMAILOCTOPUS_LIST_ID + '/contacts');
  assert.equal(x.calls[0].init.method, 'POST');
  assert.equal(x.calls[0].init.headers.Authorization, 'Bearer eo-test');
  assert.deepEqual(x.calls[0].body, {
    email_address: 'zeb@privateexample.com',
    status: 'subscribed',
    tags: ['website-newsletter', 'consent-source:alvaradorealtygroup.com', 'consent-date:2027-01-02'],
  });
});

test('newsletter without consent, spam, or invalid email is not sent', async () => {
  const cases = [
    { ...nl, data: { email: nl.data.email } },
    { ...nl, data: { ...nl.data, 'newsletter-consent': '' } },
    { ...nl, data: { ...nl.data, 'newsletter-consent': 'false' } },
    { ...nl, data: { email: nl.data.email, consent: 'yes' } },
    { ...nl, data: { ...nl.data, 'bot-field': 'bot' } },
    { ...nl, state: 'spam' },
    { ...nl, data: { ...nl.data, email: 'invalid' } },
    { ...nl, form_name: 'contact' },
  ];
  for (const c of cases) {
    const x = await newsletter(c);
    assert.equal(x.r.action, 'skip');
    assert.equal(x.calls.length, 0);
  }
});

test('EmailOctopus dry run is default and independent of FUB dry run', async () => {
  for (const flag of [undefined, '', 'true', '0']) {
    const env = { EMAILOCTOPUS_API_KEY: 'eo-test', FUB_DRY_RUN: 'false' };
    if (flag !== undefined) env.EMAILOCTOPUS_DRY_RUN = flag;
    const x = await newsletter(nl, env);
    assert.equal(x.r.action, 'dry-run');
    assert.equal(x.calls.length, 0);
    assert.match(x.log.text(), /z\*\*\*@p\*\*\*\.com/);
  }
});

test('existing EmailOctopus member is handled without changing the contact', async () => {
  const x = await newsletter(nl, eoLive, [409]);
  assert.equal(x.r.action, 'already-member');
  assert.equal(x.calls.length, 1);
  assert.match(x.log.text(), /already a member/);
});

test('EmailOctopus retries and failures use masked logs', async () => {
  const retry = await newsletter(nl, eoLive, [429, 0, 409]);
  assert.equal(retry.calls.length, 3);
  assert.equal(retry.r.action, 'already-member');
  const failed = await newsletter(nl, eoLive, [500, 500, 500]);
  assert.equal(failed.calls.length, 3);
  assert.equal(failed.r.action, 'failed');
  const bad = await newsletter(nl, eoLive, [422]);
  assert.equal(bad.calls.length, 1);
  assert.equal(bad.r.action, 'failed');
  const missing = await newsletter(nl, { EMAILOCTOPUS_DRY_RUN: 'false' });
  assert.equal(missing.calls.length, 0);
  assert.equal(missing.r.action, 'failed');
});

test('submission-created sends consented newsletter only to EmailOctopus', async (t) => {
  const { handler } = await import('../netlify/functions/submission-created.mjs');
  const keys = ['FUB_DRY_RUN', 'FUB_API_KEY', 'EMAILOCTOPUS_DRY_RUN', 'EMAILOCTOPUS_API_KEY'];
  const savedEnv = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const savedFetch = globalThis.fetch;
  const savedConsole = { log: console.log, warn: console.warn, error: console.error };
  const log = logger();
  const urls = [];
  try {
    Object.assign(process.env, { ...live, ...eoLive });
    globalThis.fetch = async (url) => { urls.push(String(url)); return reply(201); };
    Object.assign(console, { log: log.log, warn: log.warn, error: log.error });
    const result = await handler({ body: JSON.stringify({ payload: nl }) });
    assert.equal(result.statusCode, 200);
  } finally {
    globalThis.fetch = savedFetch;
    Object.assign(console, savedConsole);
    for (const k of keys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  }
  assert.deepEqual(urls, ['https://api.emailoctopus.com/lists/' + EMAILOCTOPUS_LIST_ID + '/contacts']);
  privateCheck(log);
});
