// Configuration. Reads only from process.env and .env. Never logs secrets.
require('dotenv').config();

function required(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}. Copy .env.example to .env and fill it in.`);
  }
  return value;
}

function optionalInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function optionalBool(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return raw.toLowerCase() === 'true';
}

const config = {
  githubToken: process.env.GITHUB_TOKEN || '',
  anthropicApiKey: process.env.ANTHROPIC_API_KEY || '',
  repo: process.env.PR_SENTINEL_REPO || 'dunoil/pr-sentinel-demo',
  model: process.env.PR_SENTINEL_MODEL || 'claude-sonnet-4-5',
  pollIntervalSeconds: optionalInt('PR_SENTINEL_POLL_INTERVAL_SECONDS', 60),
  dashboardPort: optionalInt('PR_SENTINEL_DASHBOARD_PORT', 3000),
  dryRun: optionalBool('PR_SENTINEL_DRY_RUN', false),
  maxPrsPerCycle: optionalInt('PR_SENTINEL_MAX_PRS_PER_CYCLE', 5),
  maxCommentsPerPr: optionalInt('PR_SENTINEL_MAX_COMMENTS_PER_PR', 10),
  testTimeoutSeconds: optionalInt('PR_SENTINEL_TEST_TIMEOUT_SECONDS', 120),
};

function requireGithubToken() {
  return required('GITHUB_TOKEN');
}

module.exports = { config, required, requireGithubToken };
