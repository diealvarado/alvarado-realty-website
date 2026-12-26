// Shared formatter for the "Disclosures / Highlights" column on Buyer Tour pages
// (Client View /tours/ and Agent View /tours/agent/).
// Builds DOM nodes with createElement + textContent only (never raw HTML injection).
// Omits Financing, price-reduction, and HOA / MUD / PID sentences or clauses.

const SELLER_HEAD = /seller['\u2019]?s?\s+disclosure(?:\s+notice)?\s*(?:\(([^)]*)\))?\s*:/i;
const HIGHLIGHTS_HEAD = /(?:^|[\s.;!?])highlights\s*:/i;

/** Split text into sentences / lines. Keeps decimals ($1.5, 0.294) and parenthetical dates intact. */
export function splitSentences(text) {
  const out = [];
  const lines = String(text || '').replace(/\r\n?/g, '\n').split(/\n+/);
  for (const line of lines) {
    const s = line.trim();
    if (!s) continue;
    // sentence end: . ! or ? followed by whitespace and the start of a new sentence
    const re = /([.!?])\s+(?=[A-Z0-9$"'\u201c(])/g;
    let last = 0;
    let m;
    while ((m = re.exec(s))) {
      const end = m.index + 1;
      const piece = s.slice(last, end).trim();
      if (piece) out.push(piece);
      last = re.lastIndex;
    }
    const tail = s.slice(last).trim();
    if (tail) out.push(tail);
  }
  return out;
}

/** Split a sentence into semicolon-separated clauses (keeps the trailing punctuation off). */
function splitClauses(sentence) {
  return sentence
    .split(/;+/)
    .map((c) => c.trim())
    .filter(Boolean);
}

function capFirst(s) {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

function stripEnd(s) {
  return s.replace(/[\s.;,]+$/, '').trim();
}

/** True for Financing / price-reduction / HOA-MUD-PID items that Diego asked to hide. */
export function isHiddenItem(item) {
  const t = String(item || '').trim();
  if (!t) return true;
  // Financing
  if (/^financing\b/i.test(t)) return true;
  if (/\bfinancing\s*(listed|available|options?)?\s*:/i.test(t)) return true;
  // Price reductions / drops
  if (/\bprice\s+(was\s+|has\s+been\s+|is\s+)?(reduced|reduction|reductions|dropped|drop|drops|cut|cuts|decrease[d]?|lowered)\b/i.test(t)) return true;
  if (/^(reduced|dropped|cut)\s+(by\s+)?\$/i.test(t)) return true;
  if (/\blast\s+(price\s+)?drop\b/i.test(t)) return true;
  if (/\bprice\s+(reduction|drop|cut)s?\b/i.test(t)) return true;
  // HOA / MUD / PID
  if (/\bHOA\b/i.test(t)) return true;
  if (/\bhome\s*owners?['\u2019]?s?\s+association\b/i.test(t)) return true;
  if (/\bMUD\b/.test(t) || /\bPID\b/.test(t)) return true;
  if (/\b(municipal utility district|public improvement district)\b/i.test(t)) return true;
  return false;
}

function itemsFrom(body) {
  const items = [];
  for (const sentence of splitSentences(body)) {
    const clauses = splitClauses(sentence);
    // An HOA sentence can continue after a semicolon ("...; unpaid fees/assessments marked yes, $350").
    const hoaSentence = /\bHOA\b|home\s*owners?['\u2019]?s?\s+association/i.test(sentence);
    for (const c of clauses) {
      if (isHiddenItem(c)) continue;
      if (hoaSentence && /\b(unpaid|fees?|assessments?|dues)\b/i.test(c)) continue;
      items.push(capFirst(stripEnd(c)));
    }
  }
  return items.filter(Boolean);
}

/**
 * Parse disclosure text into sections.
 * Returns [{ heading: string|null, items: string[] }]. Empty array when nothing displayable remains.
 */
export function parseDisclosures(text) {
  const raw = String(text || '').trim();
  if (!raw) return [];
  const sections = [];

  const sm = SELLER_HEAD.exec(raw);
  const hm = HIGHLIGHTS_HEAD.exec(raw);

  const push = (heading, body) => {
    const items = itemsFrom(body);
    if (items.length) sections.push({ heading, items });
  };

  if (!sm && !hm) {
    push(null, raw);
    return sections;
  }

  // Order sections by where their headings appear.
  const marks = [];
  if (sm) marks.push({ kind: 'seller', start: sm.index, end: sm.index + sm[0].length, paren: sm[1] });
  if (hm) marks.push({ kind: 'highlights', start: hm.index + (hm[0].length - hm[0].replace(/^[\s.;!?]+/, '').length), end: hm.index + hm[0].length });
  marks.sort((a, b) => a.start - b.start);

  const lead = raw.slice(0, marks[0].start).trim();
  if (lead) push(null, lead);

  marks.forEach((mk, i) => {
    const bodyEnd = i + 1 < marks.length ? marks[i + 1].start : raw.length;
    const body = raw.slice(mk.end, bodyEnd);
    let heading;
    if (mk.kind === 'seller') {
      const p = mk.paren ? mk.paren.trim() : '';
      heading = p ? "Seller's Disclosure (" + p + ")" : "Seller's Disclosure";
    } else {
      heading = 'Highlights';
    }
    push(heading, body);
  });
  return sections;
}

/** Build the formatted <section class="bt-highlights"> element, or null if nothing remains. */
export function buildDisclosures(text, doc) {
  const d = doc || document;
  const sections = parseDisclosures(text);
  if (!sections.length) return null;
  const sec = d.createElement('section');
  sec.className = 'bt-highlights';
  const h = d.createElement('h3');
  h.textContent = 'Disclosures & highlights';
  sec.append(h);
  for (const s of sections) {
    const block = d.createElement('div');
    block.className = 'bt-hl-block';
    if (s.heading) {
      const sh = d.createElement('h4');
      sh.className = 'bt-hl-sub';
      sh.textContent = s.heading;
      block.append(sh);
    }
    const ul = d.createElement('ul');
    ul.className = 'bt-hl-list';
    for (const item of s.items) {
      const li = d.createElement('li');
      li.textContent = item;
      ul.append(li);
    }
    block.append(ul);
    sec.append(block);
  }
  return sec;
}
