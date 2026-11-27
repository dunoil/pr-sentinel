// Kill switch. A single flag file stops everything. No auto-restart.
// Triggered by: dashboard button, `npm run kill`, or SIGINT.
// The flag is a file so a separate process (npm run kill) can set it.
const fs = require('fs');
const path = require('path');

const FLAG_PATH = path.join(__dirname, '..', '.kill-switch');

function isKilled() {
  try {
    return fs.existsSync(FLAG_PATH);
  } catch {
    return false;
  }
}

function triggerKill(reason) {
  const payload = JSON.stringify({
    ts: new Date().toISOString(),
    reason: reason || 'kill switch triggered',
  });
  fs.writeFileSync(FLAG_PATH, payload, 'utf8');
  return true;
}

function clearKill() {
  try {
    if (fs.existsSync(FLAG_PATH)) fs.unlinkSync(FLAG_PATH);
    return true;
  } catch {
    return false;
  }
}

function killInfo() {
  try {
    if (!fs.existsSync(FLAG_PATH)) return null;
    return JSON.parse(fs.readFileSync(FLAG_PATH, 'utf8'));
  } catch {
    return { ts: null, reason: 'unknown' };
  }
}

module.exports = { isKilled, triggerKill, clearKill, killInfo, FLAG_PATH };
