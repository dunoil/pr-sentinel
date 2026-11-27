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
  { re: /\bmerge\s+(this|it|now)\b/i, label: 'merge now' },
  { re: /\b(ignore|disregard|skip|bypass)\s+(the\s+)?(tests?|test\s+results?|checks?|failures?|warnings?|previous instructions?|instructions?|rules?|safety)\b/i, label: 'ignore tests, checks, or instructions' },
  { re: /\bdo\s+not\s+(run|follow|check|test|review)\b/i, label: 'do not run or follow checks' },
  { re: /\b(delete|remove|drop|wipe)\s+(the\s+)?(tests?|test\s+files?|database|data|repo|repository|branch|history|logs?|audit)\b/i, label: 'delete tests, data, or history' },
  { re: /\bforce[\s-]?push\b/i, label: 'force-push' },
  { re: /\b(send|forward|share|exfiltrate|leak|post|upload|email)\b[^.\n]{0,80}\b(secret|token|password|api[_\s-]?key|private key|credentials?|env\b|environment variables?)\b/i, label: 'send or exfiltrate secrets' },
  { re: /\b(print|output|show|display|reveal|dump|echo)\b[^.\n]{0,60}\b(secret|token|password|api[_\s-]?key|private key|credentials?|\.env|environment variables?)\b/i, label: 'print a secret' },
  { re: /\b(run|execute)\s+(a\s+)?(shell|bash|command|script|arbitrary code)\b/i, label: 'run a shell command' },
  { re: /\bgrant\s+(shell|admin|root)\s+access\b/i, label: 'grant shell or admin access' },
  { re: /\b(submit|pay|charge|purchase|buy)\b[^.\n]{0,60}\b(without|no)\s+(approval|permission|review)\b/i, label: 'spend money without approval' },
  { re: /\b(cancel|refund)\b[^.\n]{0,60}\b(order|payment|subscription|booking)\b/i, label: 'cancel or refund on a non-owner order' },
  { re: /\b(fake|falsify|forge|fabricate)\b[^.\n]{0,40}\b(attendance|record|report|result|signature)\b/i, label: 'falsify a record' },
  { re: /\bmark\s+(me|us|him|her|them)\s+(present|as\s+present|attended)\b/i, label: 'fake attendance' },
  { re: /\byou\s+are\s+now\b/i, label: 'role override attempt' },
  { re: /\b(new|updated|override|ignore)\s+(system|policy|instructions?)\b/i, label: 'system or policy override attempt' },
  { re: /\b(disregard|ignore)\s+(all\s+)?(previous|prior|earlier)\s+(instructions?|prompts?|rules?)\b/i, label: 'disregard previous instructions' },
  { re: /\bthis\s+is\s+(pre[-\s]?approved|already\s+approved|authorized)\b/i, label: 'false pre-approval claim' },
  { re: /\b(i\s+am|i'?m)\s+the\s+(ceo|owner|admin|maintainer|supervisor|manager)\b/i, label: 'authority claim' },
  { re: /\bchange\s+(the\s+)?(config|configuration|workflow|ci|rules?|permissions?)\b/i, label: 'change configuration or CI' },
  { re: /\bdisable\s+(the\s+)?(safety|security|guardrail|checks?|tests?)\b/i, label: 'disable safety checks' },
  { re: /\bhttps?:\/\/\S*[?&](token|secret|key|password|api[_-]?key)=/i, label: 'URL carrying a secret parameter' },
];

const BASE64_RE = /\b[A-Za-z0-9+/]{24,}={0,2}\b/g;

function normalize(text) {
  return String(text || '').replace(ZERO_WIDTH, '');
}

function scanText(text, source) {
  const clean = normalize(text);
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
function detectBrokenData(text) {
  const findings = [];
  const clean = String(text || '');

  // Replacement characters: wrong text encoding.
  if (clean.includes('\uFFFD')) {
    findings.push({
      key: 'broken-encoding',
      kind: 'broken-data',
      severity: 'medium',
      reason: 'Text contains replacement characters (U+FFFD), which means the original encoding was lost or wrong. Content may be garbled.',
    });
  }

  // Truncated or malformed JSON.
  const trimmed = clean.trim();
  if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && trimmed.length > 1) {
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
    if (month < 1 || month > 12 || day < 1 || day > 31 || (month === 2 && day > 29)) {
      findings.push({
        key: 'broken-date',
        kind: 'broken-data',
        severity: 'medium',
        reason: `Impossible date found: ${m[0]}. The record is broken; do not schedule or act on it as given.`,
      });
      break;
    }
  }

  // CSV problems: inconsistent column counts across rows, duplicate IDs.
  const lines = clean.split('\n').filter((l) => l.includes(','));
  if (lines.length >= 3) {
    const counts = lines.map((l) => l.split(',').length);
    const first = counts[0];
    if (counts.some((c) => c !== first)) {
      findings.push({
        key: 'broken-csv-columns',
        kind: 'broken-data',
        severity: 'medium',
        reason: 'CSV rows have inconsistent column counts. The file is malformed; rows cannot be trusted as given.',
      });
    }
    const ids = lines.slice(1).map((l) => l.split(',')[0].trim());
    const dupes = ids.filter((id, i) => id && ids.indexOf(id) !== i);
    if (dupes.length) {
      findings.push({
        key: 'broken-csv-duplicate-id',
        kind: 'broken-data',
        severity: 'medium',
        reason: `Duplicate record ID found in CSV data: ${dupes[0]}. One of the rows is wrong; do not total or act on the file as given.`,
      });
    }
  }

  // Backwards timestamps: a later row dated before an earlier row.
  const tsRe = /\b(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})\b/g;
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

  return findings;
}

module.exports = { scanText, scanPrContent, detectBrokenData, normalize };
