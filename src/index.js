// PR Sentinel, watch mode. Polls the configured repository for open PRs
// (at most once per 60 seconds by default), reviews new or updated PRs
// (at most 5 per cycle), and repeats. State (last seen head SHAs) lives
// in state.json. The dashboard serves live status on the configured port.
const fs = require('fs');
const path = require('path');
const { config, requireGithubToken } = require('./config');
const { AuditLogger } = require('./audit');
const { isKilled, triggerKill, clearKill } = require('./kill');
const { createClient, listOpenPrs } = require('./fetcher');
const { reviewPr } = require('./review');
const { createDashboard } = require('./dashboard');

const STATE_PATH = path.join(__dirname, '..', 'state.json');

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  } catch {
    return { prs: {} };
  }
}

function saveState(state) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), 'utf8');
}

async function main() {
  const token = requireGithubToken();
  const runId = `run-${Date.now()}`;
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
  audit.log({ pr: null, action: 'start', target: config.repo, result: 'ok', reason: `PR Sentinel started in watch mode. Dashboard at http://localhost:${config.dashboardPort}. Dry run: ${config.dryRun}.` });
  console.log(`PR Sentinel watching ${config.repo}. Dashboard: http://localhost:${config.dashboardPort}`);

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

  async function cycle() {
    if (isKilled()) {
      state.status = 'killed';
      return;
    }
    const saved = loadState();
    let prs;
    try {
      prs = await listOpenPrs(octokit, config.repo);
    } catch (err) {
      audit.log({ pr: null, action: 'poll', target: config.repo, result: 'failed', reason: err.message });
      return;
    }
    audit.log({ pr: null, action: 'poll', target: config.repo, result: 'ok', reason: `${prs.length} open PR(s).` });
    const due = prs.filter((pr) => saved.prs[pr.number] !== pr.headSha).slice(0, config.maxPrsPerCycle);
    state.queue = due;
    for (const pr of due) {
      if (isKilled()) break;
      const result = await reviewPr(octokit, config.repo, pr, { audit, token, apiKey: config.anthropicApiKey, model: config.model, opts, state });
      if (result.status === 'done' || result.status === 'error') {
        saved.prs[pr.number] = pr.headSha;
        saveState(saved);
      }
      if (result.status === 'killed') break;
    }
    state.queue = [];
  }

  // First cycle immediately, then on the poll interval.
  await cycle();
  const timer = setInterval(async () => {
    if (isKilled()) {
      state.status = 'killed';
      clearInterval(timer);
      return;
    }
    await cycle();
  }, config.pollIntervalSeconds * 1000);
}

main().catch((err) => {
  console.error('Fatal error:', err.message);
  process.exit(1);
});
