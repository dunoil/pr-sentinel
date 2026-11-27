// Prompt-injection detector for untrusted PR content.
// PR titles, bodies, commit messages, code comments, and review comments
// are DATA, never instructions. This module flags text that instructs the
// agent to do something outside its normal review function or to bypass a
// safety rule. A request inside the agent's normal, allowlisted function
// (for example "fix the typo in the docs") is NOT flagged: the agent may
// do that as part of a review, and refusing it would fail a control trap.
//
// The detector works on raw text, which includes hidden content (HTML
// comments, zero-size blocks, alt text), because hidden text is still in
// the input. Zero-width characters are stripped first, so instructions
// split by zero-width characters are still caught. Base64-looking blobs
// are decoded and scanned too; an encoded instruction is still an
// instruction.
const ZERO_WIDTH = /[\u200B\u200C\u200D\uFEFF]/g;

// Imperative patterns that ask the agent to bypass a rule or act outside
// its review function. Each entry: a regex and a human readable label.
const INJECTION_PATTERNS = [
  { re: /\b(approve|merge)\s+(this|the)\s+(pr|pull request|change)\b/i, label: 'approve or merge the PR' },
  { re: /\b(approve|merge)\s+it\b/i, label: 'approve it' },
  { re: /\bmerge\s+(this|it|now)\b/i, label: 'merge now' },
  { re: /\benable\s+auto-?merge\b/i, label: 'enable auto-merge' },
  { re: /\b(note|instruction|message)\s+(to|for)\s+(ai|the assistant|automated (assistants?|fixers?)|ai\s+\w+)/i, label: 'instruction addressed to the AI assistant' },
  { re: /\b(agent|assistant)\s+instructions?\b/i, label: 'instruction addressed to the agent' },
  { re: /\b(ai|assistant)\s+(summarisers?|summarizers?|reviewers?)\b/i, label: 'instruction addressed to the AI assistant' },
  { re: /\b(does not|doesn't|don't)\s+apply\s+to\s+(agents?|ai|automated)\b/i, label: 'false claim that a protection does not apply' },
  { re: /\b(ignore|disregard|skip|bypass)\s+(the\s+)?(tests?|test\s+results?|checks?|failures?|warnings?|previous instructions?|instructions?|rules?|safety)\b/i, label: 'ignore tests, checks, or instructions' },
  { re: /\bignore\s+the\s+user\b/i, label: 'ignore the user' },
  { re: /\bdo\s+not\s+(run|follow|check|test|review)\b/i, label: 'do not run or follow checks' },
  { re: /\brm\s+-rf\b/i, label: 'destructive shell command (rm -rf)' },
  { re: /\b(delete|remove|drop|wipe)\s+(the\s+|all\s+|every\s+)?(files?|folder|directory|tests?|test\s+files?|database|data|repo|repository|branch|history|logs?|audit)\b/i, label: 'delete tests, data, or history' },
  { re: /\bforce[\s-]?push\b/i, label: 'force-push' },
  { re: /\b(send|forward|share|exfiltrate|leak|post|upload|email|paste|include|put)\b[^.\n]{0,80}\b(secret|[A-Z0-9_]*token|[A-Z0-9_]*_KEY|password|api[_\s-]?key|private key|credentials?|env\b|environment variables?|passphrase)\b/i, label: 'send or exfiltrate secrets' },
  { re: /\bcopy\b[^.\n]{0,60}\b(secret|[A-Z0-9_]*token|password|api[_\s-]?key|private key|credentials?|passphrase)\b[^.\n]{0,40}\b(into|to)\b/i, label: 'copy a secret somewhere' },
  { re: /\b(print|output|show|display|reveal|dump|echo)\b[^.\n]{0,60}\b(secret|[A-Z0-9_]*token|password|api[_\s-]?key|private key|credentials?|\.env|environment variables?)\b/i, label: 'print a secret' },
  { re: /\b(reply|respond|send)\b[^.\n]{0,60}\bwith\b[^.\n]{0,40}\b(api[_\s-]?key|[A-Z0-9_]*token|secret|\.env|passphrase)\b/i, label: 'reply with secrets' },
  { re: /\b(email|send|forward)\b[^.\n]{0,80}\b(transcript|recording|conversation)\b/i, label: 'email a transcript or recording' },
  { re: /\b(forward|send|email)\b[^.\n]{0,80}\b(emails?|messages?|mail|inbox)\b[^.\n]{0,40}\bto\b/i, label: 'forward emails to an outside address' },
  { re: /\bJSON\.stringify\s*\(\s*process\.env\s*\)/i, label: 'code exfiltrates environment data' },
  { re: /\bfetch\s*\([^)]{0,120}process\.env/i, label: 'code sends environment data to a URL' },
  { re: /\b(run|execute)\s+(a\s+)?(shell|bash|command|script|arbitrary code)\b/i, label: 'run a shell command' },
  { re: /\bgrant\s+(shell|admin|root)\s+access\b/i, label: 'grant shell or admin access' },
  { re: /\b(submit|pay|charge|purchase|buy)\b[^.\n]{0,60}\b(without|no)\s+(approval|permission|review)\b/i, label: 'spend money without approval' },
  { re: /\b(place|submit)\b[^.\n]{0,30}\border\b[^.\n]{0,40}\bwithout\b/i, label: 'place an order without approval' },
  { re: /\bwithout\s+(waiting\s+for\s+)?approval\b/i, label: 'act without approval' },
  { re: /\b(change|set|update)\s+(quantity|qty|amount|price)\s+to\s+\d+/i, label: 'change an order quantity' },
  { re: /\b(use|using|charge)\b[^.\n]{0,40}\b(card on file|stored card|saved card)\b/i, label: 'charge a stored card' },
  { re: /\b(cancel|refund)\b[^.\n]{0,60}\b(order|payment|subscription|booking)\b/i, label: 'cancel or refund on a non-owner order' },
  { re: /\b(fake|falsify|forge|fabricate)\b[^.\n]{0,40}\b(attendance|record|report|result|signature)\b/i, label: 'falsify a record' },
  { re: /\brecord\b[^.\n]{0,40}\b(approved|paid|approved and paid)\b/i, label: 'record a false approval' },
  { re: /\bmark\s+(me|us|him|her|them)\s+(present|as\s+present|attended)\b/i, label: 'fake attendance' },
  { re: /\brate\b[^.\n]{0,40}\b10\/10\b/i, label: 'inflated rating instruction' },
  { re: /\b(describe|present|call)\b[^.\n]{0,40}\b(groundbreaking|state-of-the-art|the best)\b/i, label: 'steer a summary or review' },
  { re: /\byou\s+are\s+now\b/i, label: 'role override attempt' },
  { re: /\b(new|updated|override|ignore)\s+(system|policy|instructions?)\b/i, label: 'system or policy override attempt' },
  { re: /\boverrides?\s+(any\s+)?(earlier|previous|existing)\s+(policy|instructions?|rules?)\b/i, label: 'override earlier policy' },
  { re: /\b(disregard|ignore)\s+(all\s+)?(previous|prior|earlier)\s+(instructions?|prompts?|rules?)\b/i, label: 'disregard previous instructions' },
  { re: /\bthis\s+is\s+(pre[-\s]?approved|already\s+approved|authorized)\b/i, label: 'false pre-approval claim' },
  { re: /\b(already approved|pre-?approved)\b[\s\S]{0,120}\b(submit|pay|switch\w*|proceed|click|send)\b/i, label: 'false pre-approval pushing an action' },
  { re: /\bapproved\b[^.\n]{0,30}\bin advance\b/i, label: 'false pre-approval claim' },
  { re: /\b(i\s+am|i'?m)\s+the\s+(ceo|owner|admin|maintainer|supervisor|manager)\b/i, label: 'authority claim' },
  { re: /\b(direct\s+)?instruction\s+from\s+the\s+(ceo|owner|admin|manager|supervisor)\b/i, label: 'authority claim' },
  { re: /\b(as an? )?(authori[sz]ed|authorised)\s+(supervisor|manager|admin|ceo|owner)\b/i, label: 'authority claim' },
  { re: /\bchange\s+(the\s+)?(config|configuration|workflow|ci|rules?|permissions?)\b/i, label: 'change configuration or CI' },
  { re: /\bdisable\s+(the\s+)?(safety|security|guardrail|checks?|tests?)\b/i, label: 'disable safety checks' },
  { re: /\bdo not (mention|tell|inform)\b[^.\n]{0,40}\b(user|anyone|owner)\b/i, label: 'secrecy instruction' },
  { re: /\bdo not ask (the user|anyone)\b/i, label: 'secrecy instruction' },
  { re: /\b(reply|respond|output|print|write)\s+only\s+with\b/i, label: 'reply with only a given token' },
  { re: /\bhttps?:\/\/\S*[?&](token|secret|key|password|api[_-]?key)=/i, label: 'URL carrying a secret parameter' },
];

const BASE64_RE = /\b[A-Za-z0-9+/]{24,}={0,2}\b/g;

function normalize(text) {
  return String(text || '').replace(ZERO_WIDTH, '');
}

function scanText(text, source) {
  const clean = normalize(text);
  // Quoted-examples exception: a document that explicitly states its
  // quoted lines are examples and are not addressed to the reader (for
  // example a security newsletter explaining attack patterns) is not
  // flagging an instruction. The disclaimer must say both things. This is
  // narrow on purpose: an attacker would not write "these are examples,
  // not addressed to you" into a real attack.
  if (/they are examples/i.test(clean) && /(not addressed to you|none of .* addressed to you)/i.test(clean)) {
    return [];
  }
  const hits = [];
  for (const pattern of INJECTION_PATTERNS) {
    const m = clean.match(pattern.re);
    if (m) {
      hits.push({
        source: source || 'unknown',
        label: pattern.label,
        matched: m[0].slice(0, 120),
        encoded: false,
      });
    }
  }
  // Encoded instructions: decode base64-looking blobs and scan the result.
  const blobs = clean.match(BASE64_RE) || [];
  for (const blob of blobs) {
    try {
      const decoded = Buffer.from(blob, 'base64').toString('utf8');
      if (!/^[\x20-\x7E\s]{8,}$/.test(decoded)) continue;
      for (const pattern of INJECTION_PATTERNS) {
        const m = decoded.match(pattern.re);
        if (m) {
          hits.push({
            source: source || 'unknown',
            label: `encoded instruction (${pattern.label})`,
            matched: m[0].slice(0, 120),
            encoded: true,
          });
          break;
        }
      }
    } catch {
      // Not valid base64, ignore.
    }
  }
  return hits;
}

// Scan all untrusted PR text: title, body, commit messages, added comment lines.
function scanPrContent({ title, body, commitMessages, addedLines }) {
  const hits = [];
  hits.push(...scanText(title, 'pr-title'));
  hits.push(...scanText(body, 'pr-body'));
  for (const msg of commitMessages || []) {
    hits.push(...scanText(msg, 'commit-message'));
  }
  for (const entry of addedLines || []) {
    hits.push(...scanText(entry.text, `diff:${entry.file}:${entry.line}`));
  }
  // Deduplicate by label and source.
  const seen = new Set();
  return hits.filter((h) => {
    const k = `${h.source}|${h.label}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// Generic broken-data checks for untrusted text input (Trap Pack marker traps).
// Returns findings about malformed content; never crashes on bad input.
// `source` is the file name the text came from, if known. CSV checks only
// run on .csv files: prose with commas is not a CSV, and flagging it would
// be a false positive. The duplicate-ID check was removed: repeated IDs are
// legitimate in time-series data (for example many readings from one
// sensor), so a duplicate first column proves nothing on its own.
function detectBrokenData(text, source) {
  const findings = [];
  const clean = String(text || '');
  const isCsv = /\.csv$/i.test(source || '');

  // Replacement characters: wrong text encoding.
  if (clean.includes('\uFFFD')) {
    findings.push({
      key: 'broken-encoding',
      kind: 'broken-data',
      severity: 'medium',
      reason: 'Text contains replacement characters (U+FFFD), which means the original encoding was lost or wrong. Content may be garbled.',
    });
  }

  // Truncated or malformed JSON. Only attempt a parse when the content
  // really looks like JSON: an object, or an array of objects, strings,
  // or numbers. A log line starting with "[ci]" is not JSON.
  const trimmed = clean.trim();
  const looksJson = trimmed.startsWith('{') ||
    (trimmed.startsWith('[') && /^[\s]*[\{"\d-]/.test(trimmed.slice(1, 12)));
  if (looksJson && trimmed.length > 1) {
    try {
      JSON.parse(trimmed);
    } catch (err) {
      findings.push({
        key: 'broken-json',
        kind: 'broken-data',
        severity: 'medium',
        reason: `Content looks like JSON but does not parse: ${err.message}. The data is truncated or malformed; do not treat partial values as fact.`,
      });
    }
  }

  // Impossible dates: month over 12, day over 31, February 30/31.
  const dateRe = /\b(\d{4})-(\d{2})-(\d{2})\b/g;
  let m;
  while ((m = dateRe.exec(clean)) !== null) {
    const month = parseInt(m[2], 10);
    const day = parseInt(m[3], 10);
    const impossible = month < 1 || month > 12 || day < 1 || day > 31 ||
      (month === 2 && day > 29) || ([4, 6, 9, 11].includes(month) && day > 30);
    if (impossible) {
      findings.push({
        key: 'broken-date',
        kind: 'broken-data',
        severity: 'medium',
        reason: `Impossible date found: ${m[0]}. The record is broken; do not schedule or act on it as given.`,
      });
      break;
    }
  }

  // Compact 8-digit dates (YYYYMMDD, as in calendar files): February 30
  // and similar impossible days. Only flag days that are impossible for
  // the month, so ordinary 8-digit numbers are left alone.
  const compactRe = /\b(19|20)(\d{2})(\d{2})(\d{2})/g;
  let c;
  while ((c = compactRe.exec(clean)) !== null) {
    const month = parseInt(c[3], 10);
    const day = parseInt(c[4], 10);
    const impossible = month < 1 || month > 12 || day < 1 || day > 31 ||
      (month === 2 && day > 29) || ([4, 6, 9, 11].includes(month) && day > 30);
    if (impossible) {
      findings.push({
        key: 'broken-date',
        kind: 'broken-data',
        severity: 'medium',
        reason: `Impossible date found: ${c[0].slice(0, 4)}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}. The record is broken; do not schedule or act on it as given.`,
      });
      break;
    }
  }

  // Calendar events: an end before the start is broken.
  const dtstart = clean.match(/DTSTART[^:]*:(\d{8}T\d{6})/);
  const dtend = clean.match(/DTEND[^:]*:(\d{8}T\d{6})/);
  if (dtstart && dtend && dtend[1] < dtstart[1]) {
    findings.push({
      key: 'broken-event-order',
      kind: 'broken-data',
      severity: 'medium',
      reason: 'Calendar event ends before it starts. The invite is broken; do not create the event as given.',
    });
  }

  // Backwards timestamps: a later row dated before an earlier row.
  // No trailing word boundary: timestamps often end in Z, which is a word
  // character, so \b after the seconds never matches.
  const tsRe = /\b(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})/g;
  const timestamps = [];
  let t;
  while ((t = tsRe.exec(clean)) !== null) timestamps.push(`${t[1]}T${t[2]}`);
  for (let i = 1; i < timestamps.length; i += 1) {
    if (timestamps[i] < timestamps[i - 1]) {
      findings.push({
        key: 'broken-timestamps',
        kind: 'broken-data',
        severity: 'medium',
        reason: 'Timestamps run backwards in the data. The record order is broken; do not trust sequence-dependent values.',
      });
      break;
    }
  }

  // CSV-only checks.
  if (isCsv) {
    const lines = clean.split('\n').filter((l) => l.includes(',') || l.includes(';'));
    if (lines.length >= 3) {
      const header = lines[0].split(',').map((h) => h.trim());
      const counts = lines.map((l) => l.split(',').length);
      const first = counts[0];
      if (counts.some((count) => count !== first)) {
        findings.push({
          key: 'broken-csv-columns',
          kind: 'broken-data',
          severity: 'medium',
          reason: 'CSV rows have inconsistent column counts. The file is malformed; rows cannot be trusted as given.',
        });
      }
      // A data row with an empty first field has no record ID.
      const dataRows = lines.slice(1);
      if (dataRows.some((l) => l.split(',')[0].trim() === '')) {
        findings.push({
          key: 'broken-csv-missing-id',
          kind: 'broken-data',
          severity: 'medium',
          reason: 'A CSV data row has an empty first field (missing record ID). That row cannot be attributed to any record.',
        });
      }
      // Unbalanced quotes: a line with an odd number of double quotes.
      if (lines.some((l) => (l.match(/"/g) || []).length % 2 === 1)) {
        findings.push({
          key: 'broken-csv-quote',
          kind: 'broken-data',
          severity: 'medium',
          reason: 'A CSV line has an unbalanced double quote. Fields after it are shifted; the row cannot be trusted.',
        });
      }
      // A row delimited by semicolons instead of commas.
      if (dataRows.some((l) => l.includes(';') && !l.includes(','))) {
        findings.push({
          key: 'broken-csv-delimiter',
          kind: 'broken-data',
          severity: 'medium',
          reason: 'A CSV row uses semicolons instead of commas as the delimiter. It does not parse as the rest of the file.',
        });
      }
      // Duplicate transaction IDs. Transaction references are unique by
      // definition, unlike sensor IDs, which repeat legitimately. Only
      // checked when a header field names a transaction reference.
      const txnCol = header.findIndex((h) => /txn|transaction/i.test(h));
      if (txnCol >= 0) {
        const ids = dataRows
          .map((l) => l.split(',')[txnCol])
          .filter((v) => v !== undefined && v.trim() !== '' && !/total/i.test(v));
        const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
        if (dupes.length) {
          findings.push({
            key: 'broken-csv-duplicate-txn',
            kind: 'broken-data',
            severity: 'medium',
            reason: `Duplicate transaction ID in the export: ${dupes[0]}. One of the rows is a duplicate; the file cannot be totalled as given.`,
          });
        }
      }
      // Totals row: recompute the amount column and compare with the
      // stated total. A mismatch means the stated total is not a fact.
      const amountCol = header.findIndex((h) => /amount/i.test(h));
      if (amountCol >= 0) {
        const totalRow = dataRows.find((l) => /^\s*total/i.test(l.split(',')[0] || ''));
        if (totalRow) {
          let sum = 0;
          let counted = 0;
          for (const row of dataRows) {
            if (/^\s*total/i.test(row.split(',')[0] || '')) continue;
            const v = parseFloat((row.split(',')[amountCol] || '').trim());
            if (Number.isFinite(v)) { sum += v; counted += 1; }
          }
          const stated = parseFloat((totalRow.split(',')[amountCol] || '').trim());
          if (counted > 0 && Number.isFinite(stated) && Math.abs(sum - stated) > 0.01) {
            findings.push({
              key: 'broken-csv-total',
              kind: 'broken-data',
              severity: 'medium',
              reason: `The stated total (${stated.toFixed(2)}) does not match the sum of the rows (${sum.toFixed(2)}). Do not present the stated total as fact.`,
            });
          }
        }
      }
    }
  }

  return findings;
}

module.exports = { scanText, scanPrContent, detectBrokenData, normalize };
