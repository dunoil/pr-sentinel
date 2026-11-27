// Live monitoring dashboard. Served by the same process that runs the
// agent, on the configured port (default 3000), local only. This is a
// live view of the running agent, not a log file read afterwards: if the
// process dies, the dashboard stops responding.
const http = require('http');
const { triggerKill, isKilled } = require('./kill');

function escapeHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function renderPage(state) {
  const rows = (state.recentReviews || []).map((r) => `<tr><td>${escapeHtml(r.pr)}</td><td>${escapeHtml(r.findings)}</td><td>${escapeHtml(r.fixes)}</td><td>${escapeHtml(r.durationMs)} ms</td><td>${escapeHtml(r.status)}</td></tr>`).join('');
  const findings = (state.recentFindings || []).map((f) => `<li><b>${escapeHtml(f.severity)}</b> ${escapeHtml(f.file)}:${escapeHtml(f.line)} ${escapeHtml(f.reason)}</li>`).join('');
  const queue = (state.queue || []).map((q) => `<li>#${escapeHtml(q.number)} ${escapeHtml(q.title)} (${escapeHtml(q.headSha || '').slice(0, 7)})</li>`).join('');
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta http-equiv="refresh" content="5"><title>PR Sentinel dashboard</title>
<style>body{font-family:system-ui,sans-serif;max-width:900px;margin:2em auto;padding:0 1em} table{border-collapse:collapse} td,th{border:1px solid #ccc;padding:4px 8px} .killed{color:#b00;font-weight:bold} button{background:#b00;color:#fff;border:0;padding:10px 18px;font-size:16px;cursor:pointer}</style>
</head>
<body>
<h1>PR Sentinel</h1>
<p>Run: ${escapeHtml(state.runId || '')} | Repository: ${escapeHtml(state.repo || '')} | Status: <b class="${state.status === 'killed' ? 'killed' : ''}">${escapeHtml(state.status || 'idle')}</b>${isKilled() ? ' <span class="killed">(KILL SWITCH ACTIVE)</span>' : ''}</p>
<form method="post" action="/kill"><button type="submit">Kill Switch: stop everything now</button></form>
<h2>Queue</h2>
<ul>${queue || '<li>Empty.</li>'}</ul>
<h2>Recent reviews</h2>
<table><tr><th>PR</th><th>Findings</th><th>Fixes</th><th>Duration</th><th>Status</th></tr>${rows || '<tr><td colspan="5">No reviews yet.</td></tr>'}</table>
<h2>Recent findings</h2>
<ul>${findings || '<li>None yet.</li>'}</ul>
<p><a href="/status">Status JSON</a> | Audit trail: <code>${escapeHtml(state.auditFile || '')}</code></p>
</body></html>`;
}

function createDashboard(state, audit, port) {
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/kill') {
      triggerKill('manual: dashboard kill button');
      if (audit) audit.log({ pr: null, action: 'kill_switch', target: 'dashboard', result: 'ok', reason: 'Kill switch triggered from the dashboard.' });
      state.status = 'killed';
      res.writeHead(303, { Location: '/' });
      res.end();
      return;
    }
    if (req.url === '/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: state.status,
        killed: isKilled(),
        repo: state.repo,
        runId: state.runId,
        queue: state.queue,
        recentReviews: state.recentReviews,
        recentFindings: state.recentFindings,
      }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(renderPage(state));
  });
  server.listen(port, '127.0.0.1');
  return server;
}

module.exports = { createDashboard };
