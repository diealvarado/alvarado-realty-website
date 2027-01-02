import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import vm from 'node:vm';
import { handleFubSubmission, redactEvent, mapSubmission } from '../netlify/functions/lib/fub-forms.mjs';

const privateData = {
  name: 'Zebulon Quarrington',
  email: 'zebulon.private@secretdomain.com',
  phone: '972-555-0188',
  address: '9876 Hidden Pine Lane',
  message: 'My confidential relocation message',
};
const base = {
  ...privateData,
  interest: 'Seller',
  utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'winter', utm_term: 'homes', utm_content: 'banner',
  page_url: 'https://alvaradorealtygroup.com/contact/?note=urlprivatevalue',
  page_referrer: 'https://example.org/?note=referrerprivatevalue',
};
const leads = ['contact', 'contacto', 'home-value', 'property-alerts'].map((form_name) => ({
  form_name,
  id: 'private-' + form_name,
  data: {
    ...base,
    ...(form_name === 'property-alerts' ? { areas: 'Privateareaville', price: '$450k-$650k', beds: '3 beds', must_haves: 'Private must have pool', contact_pref: 'Email' } : {}),
  },
}));

function capture() {
  const lines = [];
  const add = (...args) => lines.push(args.map((a) => typeof a === 'string' ? a : JSON.stringify(a)).join(' '));
  return { lines, log: add, warn: add, error: add, text: () => lines.join('\n') };
}

function assertPrivate(text) {
  for (const v of ['Zebulon', 'Quarrington', 'zebulon.private', 'secretdomain', '972-555-0188', '9725550188',
    '9876 Hidden Pine', 'confidential relocation', 'urlprivatevalue', 'referrerprivatevalue',
    'Privateareaville', 'Private must have']) {
    assert.ok(!text.includes(v), 'log leaked: ' + v + '\n' + text);
  }
}

test('dry-run logs mask or omit personal information for every lead form', async () => {
  for (const s of leads) {
    const log = capture();
    const r = await handleFubSubmission(s, { env: {}, log, fetchImpl: async () => { throw new Error('must not post'); } });
    const text = log.text();
    assertPrivate(text);
    assert.match(text, /DRY RUN/);
    const summary = JSON.parse(text.slice(text.indexOf('payload=') + 8));
    assert.equal(summary.form, s.form_name);
    assert.equal(summary.type, r.event.type);
    assert.equal(summary.person.firstName, 'Z***');
    assert.equal(summary.person.lastName, 'Q***');
    assert.deepEqual(summary.person.emails, ['z***@s***.com']);
    assert.deepEqual(summary.person.phones, ['***88']);
    assert.ok(summary.person.tags.includes('form:' + s.form_name));
    assert.equal(summary.utm.utm_campaign, 'winter');
    assert.ok(summary.payloadKeys.includes('description'));
    // The returned event and live request keep the real values; only the log is redacted.
    assert.equal(r.event.person.emails[0].value, privateData.email);
  }
});

test('failure logs and returned errors omit personal information echoed by FUB', async () => {
  const echo = JSON.stringify({ errorMessage: Object.values(privateData).join(' | ') });
  for (const s of leads) {
    for (const status of [400, 429, 500, 503, 204, 0]) {
      const log = capture();
      const r = await handleFubSubmission(s, {
        env: { FUB_DRY_RUN: 'false', FUB_API_KEY: 'k' },
        log, delays: [0, 0],
        fetchImpl: async (url, opts) => {
          if (opts.method === 'GET') return { status: 200, text: async () => JSON.stringify({ people: [{ id: 7, assignedUserId: 635 }] }) };
          if (status === 0) throw new Error(echo);
          return { status, text: async () => echo };
        },
      });
      assert.equal(r.result.ok, false);
      assert.match(log.text(), /FAILED/);
      assertPrivate(log.text());
      assertPrivate(JSON.stringify(r.result));
    }
  }
});

test('missing key and unexpected errors do not log personal information', async () => {
  const log = capture();
  await handleFubSubmission(leads[0], { env: { FUB_DRY_RUN: 'false' }, log });
  assert.match(log.text(), /FUB_API_KEY not set/);
  await handleFubSubmission({
    form_name: 'contact', id: 'x',
    get data() { throw new Error(JSON.stringify(privateData)); },
  }, { env: {}, log });
  assertPrivate(log.text());
});

test('newsletter and spam logs contain no personal information', async () => {
  const log = capture();
  await handleFubSubmission({ form_name: 'newsletter', id: 'n', data: base }, { env: {}, log });
  await handleFubSubmission({ form_name: 'contact', id: 's', data: { ...base, 'bot-field': 'x' } }, { env: {}, log });
  assertPrivate(log.text());
});

test('redaction handles malformed values and personal data placed in UTM tags', () => {
  const s = {
    form_name: 'contact',
    data: { name: 'Zebulon', email: 'not-an-email', phone: '12', utm_source: privateData.email, utm_content: privateData.phone },
  };
  const red = redactEvent(mapSubmission(s).event, s);
  assertPrivate(JSON.stringify(red));
  assert.deepEqual(red.person.emails, ['***']);
  assert.deepEqual(red.person.phones, ['***']);
});

test('live requests still send full values while success logging stays free of lead data', async () => {
  let sent;
  const log = capture();
  await handleFubSubmission(leads[2], {
    env: { FUB_DRY_RUN: 'false', FUB_API_KEY: 'k' }, log,
    fetchImpl: async (url, opts) => {
      if (opts.method === 'GET') return { status: 200, text: async () => JSON.stringify({ people: [{ id: 1, assignedUserId: 635 }] }) };
      sent = JSON.parse(opts.body);
      return { status: 201, text: async () => JSON.stringify({ id: 1, assignedUserId: 635, assignedTo: 'Diego Alvarado' }) };
    },
  });
  assert.equal(sent.person.firstName, 'Zebulon');
  assert.equal(sent.property.street, privateData.address);
  assert.equal(sent.message, privateData.message);
  assertPrivate(log.text());
});

test('submission wrapper does not log malformed submission contents in FUB errors', async () => {
  const { handler } = await import('../netlify/functions/submission-created.mjs');
  const saved = { log: console.log, warn: console.warn, error: console.error };
  const log = capture();
  Object.assign(console, { log: log.log, warn: log.warn, error: log.error });
  try {
    await handler({ body: 'Zebulon' });
  } finally {
    Object.assign(console, saved);
  }
  const fub = log.lines.filter((l) => l.startsWith('fub-forms:'));
  assert.equal(fub.length, 1);
  assertPrivate(fub.join('\n'));
});

// Minimal DOM to run the capture script and the existing GA4 submit handler together.
const FIELDS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'page_url', 'page_referrer'];

function readSource(p) { return readFileSync(new URL('../' + p, import.meta.url), 'utf8'); }
function inlineScript(src) {
  const m = src.match(/<script is:inline[^>]*>([\s\S]*?)<\/script>/);
  assert.ok(m);
  return m[1];
}

function makeForm(name, withFields = true) {
  const attrs = { name, action: '/thank-you/' };
  const inputs = [{ type: 'hidden', name: 'form-name', value: name }, { type: 'email', name: 'email', value: 'person@example.com' }, { type: 'text', name: 'bot-field', value: '' }];
  if (withFields) for (const f of FIELDS) inputs.push({ type: 'hidden', name: f, value: '' });
  return {
    inputs,
    style: {},
    getAttribute: (k) => attrs[k] ?? null,
    setAttribute: (k, v) => { attrs[k] = v; },
    matches(sel) {
      const h = sel.match(/^input\[type="hidden"\]\[name="([^"]+)"\]$/);
      if (h) return this.inputs.filter((i) => i.type === 'hidden' && i.name === h[1]);
      const n = sel.match(/^input\[name="([^"]+)"\]$/);
      if (n) return this.inputs.filter((i) => i.name === n[1]);
      return [];
    },
    querySelectorAll(sel) { return this.matches(sel); },
    querySelector(sel) { return this.matches(sel)[0] || null; },
    appendChild() { throw new Error('attribution capture must not create inputs'); },
  };
}

test('capture fills every existing attribution input once and GA4 submission includes them', async () => {
  const forms = ['contact', 'contacto', 'home-value', 'property-alerts', 'newsletter', 'newsletter'].map((n) => makeForm(n));
  const legacy = makeForm('contact', false);
  const all = [...forms, legacy];
  const listeners = [];
  const query = '?utm_source=google&utm_medium=cpc&utm_campaign=winter&utm_term=homes&utm_content=banner';
  const href = 'https://alvaradorealtygroup.com/contact/' + query;
  const store = new Map();
  const requests = [];
  const document = {
    readyState: 'complete',
    referrer: 'https://www.google.com/',
    head: { appendChild() {} },
    createElement(tag) { if (tag === 'input') throw new Error('must not create input'); return {}; },
    querySelectorAll(sel) { return sel === 'form[name]' ? all : []; },
    addEventListener(type, fn, capturePhase) { listeners.push({ type, fn, capturePhase: Boolean(capturePhase) }); },
  };
  const window = {
    location: { hostname: 'alvaradorealtygroup.com', origin: 'https://alvaradorealtygroup.com', search: query, href, assign() {} },
    fetch: () => {}, FormData: true, URLSearchParams,
    setTimeout() {},
  };
  const ctx = {
    window, document, URLSearchParams, JSON, String, Object,
    sessionStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) },
    FormData: class {
      constructor(form) { this.pairs = form.inputs.map((i) => [i.name, i.value]); }
      [Symbol.iterator]() { return this.pairs[Symbol.iterator](); }
    },
    fetch: async (url, opts) => { requests.push({ url, body: new URLSearchParams(opts.body) }); return { ok: true }; },
    setTimeout() {},
  };
  // Astro replaces define:vars placeholders when building; supply them here.
  ctx.gaId = 'G-TEST';
  ctx.phone = '214';
  vm.createContext(ctx);
  // Analytics is in <head>; UtmCapture is rendered at the end of <body>.
  vm.runInContext(inlineScript(readSource('src/components/Analytics.astro')), ctx);
  vm.runInContext(inlineScript(readSource('src/components/UtmCapture.astro')), ctx);
  vm.runInContext(inlineScript(readSource('src/components/UtmCapture.astro')), ctx);

  for (const form of forms) {
    const ev = { type: 'submit', target: form, preventDefault() {} };
    for (const l of listeners.filter((x) => x.type === 'submit' && x.capturePhase)) l.fn(ev);
    for (const l of listeners.filter((x) => x.type === 'submit' && !x.capturePhase)) l.fn(ev);
  }
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.equal(requests.length, forms.length);
  for (let i = 0; i < forms.length; i++) {
    for (const f of FIELDS) {
      assert.equal(forms[i].inputs.filter((x) => x.name === f).length, 1);
      assert.equal(requests[i].body.getAll(f).length, 1);
      assert.ok(requests[i].body.get(f), f + ' should be filled');
    }
    assert.equal(requests[i].body.get('form-name'), forms[i].getAttribute('name'));
    assert.equal(requests[i].body.get('page_referrer'), 'https://www.google.com/');
  }
  assert.equal(legacy.inputs.length, 3);
  const events = (window.dataLayer || []).map((a) => Array.from(a)).filter((a) => a[0] === 'event');
  assert.equal(events.filter((a) => a[1] === 'generate_lead').length, 4);
  assert.equal(events.filter((a) => a[1] === 'sign_up').length, 2);
});

test('every lead form template includes the shared static attribution fields', () => {
  const partial = readSource('src/components/UtmFields.astro');
  for (const f of FIELDS) assert.ok(partial.includes("'" + f + "'"), f);
  for (const p of ['src/pages/contact.astro', 'src/pages/contacto.astro', 'src/pages/home-value.astro',
    'src/pages/property-alerts.astro', 'src/pages/insights/index.astro', 'src/components/Footer.astro']) {
    const src = readSource(p);
    const forms = [...src.matchAll(/<form\b[^>]*data-netlify="true"[^>]*>([\s\S]*?)<\/form>/g)];
    assert.equal(forms.length, 1, p);
    assert.equal((forms[0][1].match(/<UtmFields\s*\/>/g) || []).length, 1, p);
  }
  assert.ok(existsSync(new URL('../src/components/UtmFields.astro', import.meta.url)));
});
