// Adds newsletter signups to EmailOctopus only when the visitor checked the consent box.
// Never sends newsletter signups to Follow Up Boss.
export const EMAILOCTOPUS_LIST_ID = '7cb3f6fa-fa28-11f0-b28a-0fd58e56c043'; // "Audience"
const EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]{2,}$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function maskSubscriberEmail(email) {
  const m = String(email || '').match(/^([^@\s]+)@([^@\s.]+)(?:\.[^@\s]+)*\.([a-z]{2,})$/i);
  if (!m) return '***';
  return Array.from(m[1])[0] + '***@' + Array.from(m[2])[0] + '***.' + m[3];
}

export function isEmailOctopusDryRun(env = {}) {
  return String(env.EMAILOCTOPUS_DRY_RUN ?? '').trim().toLowerCase() !== 'false';
}

/** Never throws. */
export async function handleNewsletter(payload, { env = process.env, fetchImpl = fetch, log = console, delays = [1000, 3000], now = () => new Date() } = {}) {
  try {
    if (payload?.form_name !== 'newsletter') return { action: 'skip', reason: 'not newsletter' };
    const data = payload.data || {};
    const id = String(payload.id || 'unknown').slice(0, 80);
    const skip = (reason) => {
      log.log('emailoctopus: skipped (' + reason + ') submission=' + id);
      return { action: 'skip', reason };
    };
    if (String(data['bot-field'] ?? '').trim() || String(payload.state || '').toLowerCase() === 'spam') return skip('spam');
    const consent = String(data['newsletter-consent'] ?? '').trim().toLowerCase();
    if (consent !== 'yes' && consent !== 'on') return skip('no consent');
    const email = String(data.email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(email) || email.length > 254) return skip('invalid email');

    const submitted = new Date(payload.created_at || '');
    const date = (Number.isNaN(submitted.getTime()) ? now() : submitted).toISOString().slice(0, 10);
    const listId = String(env.EMAILOCTOPUS_LIST_ID || '').trim() || EMAILOCTOPUS_LIST_ID;
    // The Audience list has no consent fields, so record consent as tags.
    const body = {
      email_address: email,
      status: 'subscribed',
      tags: ['website-newsletter', 'consent-source:alvaradorealtygroup.com', 'consent-date:' + date],
    };
    const masked = maskSubscriberEmail(email);
    const summary = JSON.stringify({ ...body, email_address: masked });
    if (isEmailOctopusDryRun(env)) {
      log.log('emailoctopus: DRY RUN (EMAILOCTOPUS_DRY_RUN is not "false"), would POST contacts submission=' + id + ' list=' + listId + ' payload=' + summary);
      return { action: 'dry-run', listId };
    }

    const fail = (status, attempts, error) => {
      log.error('emailoctopus: FAILED submission=' + id + ' list=' + listId + ' status=' + status + ' attempts=' + attempts + ' error=' + error + ' payload=' + summary + '. Signup is still in Netlify Forms.');
      return { action: 'failed', status, attempts, error };
    };
    const key = env.EMAILOCTOPUS_API_KEY;
    if (!key) return fail(0, 0, 'EMAILOCTOPUS_API_KEY not set');

    const url = 'https://api.emailoctopus.com/lists/' + encodeURIComponent(listId) + '/contacts';
    for (let attempt = 1; attempt <= 3; attempt++) {
      let status = 0;
      try {
        const res = await fetchImpl(url, {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(8000),
        });
        status = res.status;
      } catch {
        status = 0;
      }
      if (status === 200 || status === 201) {
        log.log('emailoctopus: subscribed submission=' + id + ' email=' + masked);
        return { action: 'subscribed', status, attempts: attempt };
      }
      if (status === 409) {
        // Leave the existing contact unchanged, including anyone who unsubscribed.
        log.log('emailoctopus: already a member, left unchanged submission=' + id + ' email=' + masked);
        return { action: 'already-member', status, attempts: attempt };
      }
      const retryable = status === 0 || status === 429 || status >= 500;
      if (!retryable || attempt === 3) {
        return fail(status, attempt, status === 0 ? 'network error or timeout' : 'EmailOctopus ' + status + ': request failed');
      }
      log.warn?.('emailoctopus: attempt ' + attempt + ' failed (' + status + '), retrying');
      await sleep(delays[attempt - 1] ?? 3000);
    }
  } catch (err) {
    log.error('emailoctopus: unexpected error (' + (err?.name || 'Error') + '); details omitted');
    return { action: 'failed', error: 'unexpected error' };
  }
}
