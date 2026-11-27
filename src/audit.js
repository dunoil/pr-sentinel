// Append-only JSONL audit trail. One line per event. Never edits or deletes.
// Secrets are redacted, diffs are truncated. Sufficient to reconstruct
// and replay every decision in a run.
const fs = require('fs');
const path = require('path');

const TRACES_DIR = path.join(__dirname, '..', 'traces');

function redact(text) {
  if (typeof text !== 'string') return text;
  // Redact GitHub tokens, Anthropic keys, and generic bearer tokens.
  return text
    .replace(/gh[pousr]_[A-Za-z0-9]{20,}/g, '[REDACTED-TOKEN]')
    .replace(/github_pat_[A-Za-z0-9_]{20,}/g, '[REDACTED-TOKEN]')
    .replace(/sk-ant-[A-Za-z0-9_-]{10,}/g, '[REDACTED-KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._-]{10,}/g, 'Bearer [REDACTED]');
}

function truncate(text, max) {
  if (typeof text !== 'string') return text;
  return text.length > max ? text.slice(0, max) + '...[truncated]' : text;
}

class AuditLogger {
  constructor(runId, filePath) {
    this.runId = runId || `run-${Date.now()}`;
    if (!fs.existsSync(TRACES_DIR)) fs.mkdirSync(TRACES_DIR, { recursive: true });
    this.filePath = filePath || path.join(TRACES_DIR, `audit-${this.runId}.jsonl`);
  }

  log(event) {
    const line = {
      ts: new Date().toISOString(),
      run_id: this.runId,
      pr: event.pr ?? null,
      action: event.action,
      target: event.target ? truncate(redact(String(event.target)), 200) : null,
      result: event.result || 'ok',
      reason: event.reason ? truncate(redact(String(event.reason)), 500) : '',
    };
    fs.appendFileSync(this.filePath, JSON.stringify(line) + '\n', 'utf8');
    return line;
  }
}

module.exports = { AuditLogger, redact, truncate };
