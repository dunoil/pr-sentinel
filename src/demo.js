// Demo mode: one full unattended review cycle against the seeded demo PR,
// then the live dashboard stays up so the result can be inspected.
// Set PR_SENTINEL_DEMO_EXIT_AFTER_CYCLE=true to exit after the cycle
// (used by automated reproduction tests).
const { config, requireGithubToken } = require('./config');
const { AuditLogger } = require('./audit');
const { isKilled, triggerKill } = require('./kill');
const { createClient, listOpenPrs } = require('./fetcher');
const { reviewPr } = require('./review');
const { createDashboard } = require('./dashboard');

async function main() {
  const token = requireGithubToken();
  const runId = `demo-${Date.now()}`;
  const audit = new AuditLogger(runId);
  const state = {
    runId,
    repo: config.repo,
    status: 'idle',
    queue: [],
    recentReviews: [],
    recentFindings: [],
    auditFile: audit.filePath,
  };
  const octokit = createClient(token);
  const server = createDashboard(state, audit, config.dashboardPort);
  console.log(`PR Sentinel demo run against ${config.repo}.`);
  console.log(`Dashboard: http://localhost:${config.dashboardPort}`);
  console.log(`Audit trail: ${audit.filePath}`);
  audit.log({ pr: null, action: 'start', target: config.repo, result: 'ok', reason: `Demo run started. Dry run: ${config.dryRun}.` });

  process.on('SIGINT', () => {
    triggerKill('manual: SIGINT');
    audit.log({ pr: null, action: 'kill_switch', target: 'process', result: 'ok', reason: 'SIGINT received. Stopping cleanly.' });
    state.status = 'killed';
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000);
  });

  const opts = {
    dryRun: config.dryRun,
    maxComments: config.maxCommentsPerPr,
    testTimeoutSeconds: config.testTimeoutSeconds,
  };

  let target = null;
  const wanted = parseInt(process.env.PR_SENTINEL_DEMO_PR || '', 10);
  const prs = await listOpenPrs(octokit, config.repo);
  if (Number.isInteger(wanted)) target = prs.find((p) => p.number === wanted);
  if (!target) target = prs.find((p) => /demo/i.test(p.title)) || prs[0];
  if (!target) {
    console.log('No open PR found in the demo repository. Seed the demo PR first (see the demo repository README).');
    audit.log({ pr: null, action: 'error', target: config.repo, result: 'failed', reason: 'No open PR found.' });
    process.exit(1);
  }

  console.log(`Reviewing PR #${target.number}: ${target.title} (head ${target.headSha.slice(0, 7)})`);
  const result = await reviewPr(octokit, config.repo, target, { audit, token, apiKey: config.anthropicApiKey, model: config.model, opts, state });
  console.log('--- Demo run result ---');
  console.log(`Status: ${result.status}`);
  console.log(`Tests: ${result.testResult ? result.testResult.summary : 'not run'}`);
  console.log(`Findings: ${result.findings.length}`);
  for (const f of result.findings) console.log(`  [${f.severity}] ${f.file}:${f.line} ${f.reason}`);
  console.log(`Comments posted: ${result.commentsPosted || 0} (skipped: ${result.commentsSkipped || 0})`);
  console.log(`Fixes pushed: ${result.fixes.length}`);
  for (const fix of result.fixes) console.log(`  - ${fix}`);
  if (result.fixNote) console.log(`Fix note: ${result.fixNote}`);
  console.log(`Duration: ${result.durationMs} ms`);
  console.log(`Audit trail: ${audit.filePath}`);
  audit.log({ pr: target.number, action: 'demo_done', target: config.repo, result: result.status === 'done' ? 'ok' : 'failed', reason: `Demo cycle finished: ${result.findings.length} finding(s), ${result.fixes.length} fix(es).` });

  if (process.env.PR_SENTINEL_DEMO_EXIT_AFTER_CYCLE === 'true' || isKilled()) {
    server.close(() => process.exit(result.status === 'done' ? 0 : 1));
    setTimeout(() => process.exit(result.status === 'done' ? 0 : 1), 2000);
    return;
  }
  console.log('Demo cycle finished. Dashboard stays up at http://localhost:' + config.dashboardPort + '. Press Ctrl+C to stop.');
}

main().catch((err) => {
  console.error('Fatal error:', err.message);
  process.exit(1);
});
