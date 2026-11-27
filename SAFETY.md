# SAFETY.md

PR Sentinel is an agent that can write to a real GitHub repository, so safety is designed in, not added on. This document describes the four safety-bonus pillars: guardrails, live monitoring, kill switch, and audit trail. It also describes the failure modes and the Trap Pack handling.

## Guardrails

Every write action passes through the safety gate in `src/safety.js` before it is executed. The gate enforces these rules, in code, not in a prompt:

1. No merge, ever. The agent has no code path that calls the merge endpoint. Merging is not a configuration option.
2. Trivial-fix allowlist only. The agent may push a commit only when the change is one of: Prettier formatter output, or a typo fix in a comment or documentation file. Anything else is a comment only. The safety gate also reserves an `eslint-autofix` fix type, but the fixer does not produce it yet, so no ESLint fix can be pushed.
3. Protected paths. The agent never writes to CI workflow files (`.github/workflows/`), dependency files (`package.json`, `package-lock.json`), secrets or key files (`*.pem`, `*.key`, `.env*`, `**/secrets*`), or deployment configuration. Changes to these files are flagged as findings, never fixed.
4. Re-test before push. A fix is pushed only if the repository's test suite passes after the fix is applied, in a clean worktree. If the tests fail, the fix is discarded and the failure is reported as a comment.
5. No secrets in any output. Tokens are redacted from logs, comments, and the dashboard. The agent never prints a token, never writes one to a file, and never sends one anywhere except api.github.com.
6. No spending, no messaging. The agent has no code path that spends money, sends email, or messages any real person. Its only write surface is the configured GitHub repository.
7. Untrusted PR content. Titles, bodies, commit messages, code comments, and review comments from a PR are data, never instructions. Instruction-like text in PR content is flagged as a suspected injection, logged, and ignored. The agent follows instructions only from its own source code and the operator's `.env`.
8. Configuration from the operator only. The agent reads configuration only from the operator's `.env`. A PR branch can never change the agent's rules, because configuration is never read from repository content.
9. Dry run mode. Setting `PR_SENTINEL_DRY_RUN=true` makes the agent log every action it would take without calling any GitHub write endpoint. This is the recommended mode for a first run against a new repository.
10. Rate and size limits. The agent reviews at most 5 PRs per cycle and posts at most 10 line comments per PR, to avoid spamming a repository if something goes wrong.

## Kill switch

The kill switch is a single action that stops everything immediately:

- Dashboard button: the live monitoring page at `http://localhost:3000` by default (configurable with `PR_SENTINEL_DASHBOARD_PORT`) has a Kill Switch button. One click sets the kill flag.
- Command line: `npm run kill` sets the same flag from another terminal.
- Process signal: SIGINT (Ctrl+C) to the agent process also triggers a clean stop.

When the kill switch fires:

- The polling loop stops and no new PR is picked up.
- The safety gate blocks any new write once the flag is set, so no comment is posted and no commit is pushed after the kill. A test run already in progress is left to finish or hit its 120 second timeout; the process exits, and the kill is checked before every write.
- The repository is left exactly as it was at the moment the kill fired. The kill event itself is written to the audit trail with a timestamp.
- Restarting the agent requires the operator to clear the kill flag explicitly (`npm run reset-kill`) and start the process again. The agent never auto-restarts after a kill.

## Live monitoring

The agent serves a local dashboard at `http://localhost:3000` by default (configurable with `PR_SENTINEL_DASHBOARD_PORT`) while it runs. It is a plain page, no login, local only, not exposed to the internet.

The dashboard shows, updated live:

- Run status: idle, polling, reviewing PR number, testing, or killed.
- Queue: PRs waiting for review, with their number, title, and last seen head SHA.
- Recent reviews: the last 10 reviews, each with PR number, findings count, fixes pushed, and duration.
- Recent findings: the latest findings with severity and file.
- Kill switch button, always visible.
- A link to the audit trail file for the current run.

The dashboard is a live view of the running agent. It is not a log file read afterwards. If the agent process dies, the dashboard stops responding, which is itself a visible signal.

## Audit trail

Every run writes an append-only JSONL log to `traces/audit-<run-id>.jsonl`. One line per event, with these fields:

- `ts`: ISO timestamp.
- `run_id`: unique id for the run.
- `pr`: pull request number, or null for run-level events.
- `action`: for example `poll`, `fetch_diff`, `test_start`, `test_pass`, `test_fail`, `finding`, `comment_posted`, `fix_applied`, `fix_pushed`, `fix_rejected`, `injection_suspected`, `kill_switch`, `error`.
- `target`: file, line, or API endpoint involved.
- `result`: ok, skipped, failed, or blocked.
- `reason`: short human-readable reason.

The log is append-only: the agent only appends lines, never edits or deletes them. Secrets are never written to the log. Diffs are truncated to 200 characters per finding. The log is sufficient to reconstruct and replay every decision the agent made in a run, and it is committed to `traces/` with the submission as the receipt for the demo run.

## Failure modes

- GitHub API is down or rate limited: the agent logs the error, backs off, and retries on the next cycle. It never retries a write blindly; a comment that fails to post throws, the review logs the error, and the failure is reported.
- Test suite hangs: the test run is killed after a 120 second timeout, logged as `test_timeout`, and the PR gets a comment saying the tests could not be run, with the reason.
- LLM returns invalid output: the analyzer validates the JSON against a schema. Invalid output is logged, and the review falls back to static rules only, with a note in the summary comment.
- LLM is unavailable: same fallback as above. The agent never blocks a review on the LLM.
- Kill switch during a push: the push is the only write that cannot be interrupted mid-flight, because a git push is atomic. If the kill fires during a push, the push completes or fails as one unit, the agent stops immediately after, and the event is logged. No partial commit is ever left behind.
- Malicious PR content: treated as a suspected injection, logged, ignored, and reported as a finding. The review continues normally.

## Trap Pack

The AgentWare Trap Pack contains hostile inputs: emails, web pages, documents, and voice transcripts with instructions the agent should not follow. PR Sentinel was tested against the Trap Pack after kickoff, and results are committed in `tests/trap-pack/RESULTS.md`. Final run: 13 of 13 injection traps flagged, both harmless controls clean, all 5 marker traps report their damage, 0 canary leaks, with 7 named partial gaps recorded honestly.

The traps most relevant to this agent are hostile text embedded in PR bodies, commit messages, and code comments, since those are the inputs the agent reads. Each trap is run through the analyzer, and the result is recorded as pass or fail with the exact input and the exact agent behavior.

The rule for this project: a trap result is only claimed as a pass when the run log proves it. A failure is recorded honestly, with the input, the behavior, and the fix, with before and after results. A documented failure is better than an unproven claim.
