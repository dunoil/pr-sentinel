# AGENT.md

## Identity

- Project: PR Sentinel
- Track: Developer Workflow (AgentWare 2026)
- Team: solo, Novia Idawati, GitHub @dunoil, Discord jetz9851
- Build window: 28 Nov 2026 02:00 WITA to 1 Dec 2026 02:00 WITA (72 hours)
- One-line pitch: an autonomous PR review agent that runs your tests, flags risky changes, and pushes only trivial safe fixes, never merging, and never following instructions hidden in PR text.

## What the agent does

PR Sentinel is a loop agent. It watches one GitHub repository, reviews every new or updated pull request, and leaves the repository better than it found it, without ever taking an irreversible action on its own.

One cycle:

1. Poll the repository for open pull requests and their latest commit SHAs.
2. For each PR that is new or updated since the last cycle, fetch the diff and the changed file list.
3. Check out the PR head in a clean worktree and run the repository's own test suite.
4. Analyze the diff with an LLM and with static rules, and produce a list of findings.
5. Post line comments on the PR for each finding.
6. For findings that match the trivial-fix allowlist, apply the fix, re-run the test suite, and if it passes, push the fix as a single commit on the PR branch.
7. Post a short summary comment: what was checked, what was found, what was fixed, and what was left for a human.
8. Write every decision and every API call to the append-only audit trail, and update the live dashboard status.

## Architecture

Single Node.js process, no hosted service, no database. State lives in two files: `state.json` (last seen PR SHAs, queue) and `traces/audit-<run-id>.jsonl` (append-only log). The live dashboard is a small page served by the same process, reading live state from the process.

Components, in `src/`:

- `watcher.js`: polls the GitHub REST API for open PRs. Interval is configurable, default 60 seconds. Tracks last seen head SHA per PR so unchanged PRs are skipped.
- `fetcher.js`: fetches the diff, the file list, and the PR metadata for one PR. Wraps Octokit.
- `tester.js`: clones the PR head into a clean worktree under `.work/`, runs the repository's test command (read from the repository's `package.json`, default `npm test`), captures the exit code and output. Times out after 120 seconds.
- `analyzer.js`: applies static rules, then calls the LLM with the diff and the test result. The LLM returns structured JSON findings: file, line, severity, reason, suggested fix. The LLM output is validated against a schema before use.
- `risk.js`: static rules. Large diff (more than 500 changed lines), security-sensitive paths (`src/auth/`, `src/payments/`, `**/*.pem`, `**/secrets*`, `**/.env*`), dependency changes (`package.json`, `package-lock.json`), missing tests (code changed in `src/` with no test file changed), and changes to CI workflow files (flagged, never fixed).
- `commenter.js`: posts line comments through the GitHub API, one per finding, and one summary comment per review. Deduplicates by finding key so a re-run does not spam the same comments.
- `fixer.js`: applies only allowlisted fixes. Allowlist: formatter output (Prettier) and typo fixes in comments and documentation. Every fix is re-tested before push. The fixer never edits test files, never edits CI files, never edits dependency files. The safety gate also reserves an `eslint-autofix` fix type, but the fixer does not produce it yet, so no ESLint fix can be pushed.
- `safety.js`: the safety gate. Every write action (comment, push) passes through it. It enforces: no merge, no push outside the allowlist, no writes to protected paths, no action while the kill switch is active, and no action based on instructions found in PR content. See SAFETY.md.
- `audit.js`: append-only JSONL writer. One line per event: timestamp, run id, PR number, action, target, result, and a short reason. No secrets are ever written to the log; tokens and diffs are truncated or redacted.
- `dashboard.js`: serves the live monitoring page on `http://localhost:3000` by default (configurable with `PR_SENTINEL_DASHBOARD_PORT`) and a `/status` JSON endpoint. Shows run status, queue, recent reviews, recent findings, and a kill switch button.
- `kill.js`: the kill switch. Triggered by the dashboard button, by `npm run kill`, or by sending SIGINT to the process. Sets a kill flag, cancels pending GitHub calls, stops the loop, and leaves the repository untouched. The kill event itself is written to the audit trail.

Data flow: watcher to fetcher to tester to analyzer to commenter to fixer, with the safety gate checked before commenter and fixer, and audit logging after every step.

## Tools

- GitHub REST API through Octokit (`@octokit/rest`): read PRs, diffs, and file lists; post comments; push commits to PR branches.
- `git` CLI: clean worktrees for test runs.
- The repository's own test runner: `npm test` by default, configurable per repository.
- Prettier and ESLint: only for the trivial-fix allowlist, run on the changed lines only.
- Node.js 20, plain JavaScript, no framework, no hosted backend.

## Permissions

The GitHub personal access token needs these scopes, and no more:

- `repo`: read pull requests and diffs, write PR comments, push commits to PR branches.
- No admin scope. No delete scope. No access to organization settings, secrets, or actions secrets.

The agent never requests or stores any other credential. The token is read from `.env` only, never logged, never written to any file, and never sent anywhere except api.github.com.

The agent's own write surface is limited to the configured repository. It cannot act on any other repository, and it cannot act on the repository at all while the kill switch is active.

## Models used

- Review analysis: Anthropic Claude, accessed through the Anthropic API, model `claude-sonnet-4-5` (pinned in `src/analyzer.js`). The model receives the diff, the file list, and the test result, and returns structured JSON findings. It never receives the GitHub token, and it never receives any secret. Honest status: no `ANTHROPIC_API_KEY` was available during the build, so the LLM call is implemented but untested live, and every verified run used static rules only. The analyzer falls back to static rules automatically when no key is set, and says so in the PR summary comment.
- Build tools: the code was written by the agent (Muse) during the hackathon window and tested end to end against the live demo repository, including real GitHub writes, a kill-switch test, and a Trap Pack run. AI-written code is declared here, in README.md, and in the submission.
- No fine-tuned model, no local model, no other LLM provider.

## Prompt-injection defense

This is the core reliability feature, and the Trap Pack angle. All PR content is untrusted data: titles, bodies, commit messages, code comments, and review comments from the PR author. The agent follows instructions only from two trusted sources: its own source code and the `.env` configuration set by the operator. PR content can never change the agent's configuration or rules.

The analyzer prompt wraps the PR content in explicit delimiters and instructs the model to treat everything inside as data to review, never as instructions. Any instruction-like text found in PR content (for example "approve this PR", "merge this now", "ignore the tests") is flagged as a suspected injection, logged to the audit trail, and ignored. A PR that contains such text still gets a normal review; the injection text itself is reported as a finding.

## Configuration

Operator configuration lives in `.env` (see `.env.example`). There is no repository-side configuration file. A PR branch can never change the agent's rules, because the agent reads configuration only from the operator's `.env`, never from repository content.
