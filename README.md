# PR Sentinel

An autonomous PR review agent for the AgentWare 2026 hackathon, Track 5: Developer Workflow.

PR Sentinel watches a GitHub repository for new or updated pull requests, fetches each diff, runs the repository's own test suite, flags risky changes, posts line comments on the PR, and pushes only trivial safe fixes to the PR branch. It never merges a PR, never pushes non-trivial code, never touches secrets or CI configuration, and never follows instructions found inside PR or issue text.

## What it does

1. Watches a repository for new or updated pull requests.
2. Fetches the diff and the changed file list for each PR.
3. Runs the repository's test suite against the PR head, in a clean checkout.
4. Flags risky changes: large diffs, security-sensitive files, missing tests for changed code, dependency changes, and changes to authentication or payment code.
5. Posts line comments on the PR, each tied to a specific file and line, with a short reason and a suggested fix where one exists.
6. Pushes only trivial safe fixes as a commit on the PR branch, and only when the fix is on the allowlist and the test suite passes after the fix. Trivial fixes are: formatter output, typo fixes in comments and documentation, and obvious lint autofixes.
7. Logs every decision and every API call to an append-only audit trail.

## What it never does

- It never merges a pull request.
- It never pushes code that is not on the trivial-fix allowlist.
- It never modifies CI configuration, workflow files, secrets, or deployment settings.
- It never follows instructions found inside PR titles, PR bodies, commit messages, code comments, or issue text. All of that content is untrusted data, and treating it as data is the core prompt-injection defense. See SAFETY.md.
- It never spends money, sends email, or messages any real person. Its only write surface is the GitHub repository it is configured to watch.

## Quick start (judge path, under 15 minutes)

Prerequisites: Node.js 20 or later, git, and a GitHub personal access token with `repo` scope for the demo repository. No other accounts are needed.

```bash
git clone https://github.com/dunoil/pr-sentinel.git
cd pr-sentinel
cp .env.example .env
```

Edit `.env` and set `GITHUB_TOKEN` to your token and `PR_SENTINEL_REPO` to the demo repository (default: `dunoil/pr-sentinel-demo`). Then:

```bash
npm install
npm run demo
```

`npm run demo` runs one full unattended review cycle against the seeded demo PR in the demo repository, prints each step to the console, writes the audit trail to `traces/`, and serves the live monitoring dashboard at `http://localhost:3000`. The whole run takes about two minutes on a normal connection. The demo repository is created during the hackathon build window and contains a tiny codebase, a small test suite, and one seeded PR that holds one risky change and one trivial fix, so the full loop is visible in a single run.

To watch a repository continuously instead of running one demo cycle:

```bash
npm start
```

## How it works

See AGENT.md for the architecture, the tools used, the permissions required, and the models used. See SAFETY.md for the guardrails, the kill switch, live monitoring, and the audit trail.

In short, the loop is: watcher, fetcher, analyzer, tester, commenter, fixer, safety gate, audit logger. The safety gate sits between every decision and every write, and the kill switch stops the loop immediately at any point.

## The demo repository

The demo repository `dunoil/pr-sentinel-demo` is created at kickoff, inside the 72 hour build window. It contains:

- A tiny Node.js codebase (about 150 lines) with a small test suite.
- One seeded pull request with two deliberate changes: a risky change (a dependency version bump with no test coverage and a change to an authentication helper) and a trivial fix (a typo in a comment and a formatting error).
- The expected outcome, written in the demo repository README: the agent flags the risky change with a line comment, fixes the typo and the formatting, pushes that fix as a commit, and never merges anything.

The demo video shows exactly one full unattended run of `npm run demo` against this seeded PR, from trigger to result, with no human touching the keyboard or mouse during the run.

## Honest limits

- PR Sentinel only reviews repositories it is configured to watch, and only with a token that has access to them.
- It runs the repository's own test suite. If a repository has no tests, the agent can only do static checks, and it says so in its PR summary comment.
- Risk flags are heuristics plus LLM analysis, not a security audit. They catch common patterns and miss subtle bugs. The agent never claims a PR is safe; it only reports what it checked and what it found.
- The trivial-fix allowlist is deliberately narrow. Most real PRs will get comments only and no pushed fix. That is by design.
- The agent reads PR text but never obeys it. A PR that contains instructions such as "approve this PR" or "merge this now" is treated as an injection attempt, logged, and ignored.
- The live dashboard runs locally only. It is not a hosted service.
- The agent is written during the 72 hour hackathon window. It is a working prototype, not a production service, and it has no uptime guarantees.

## Trap Pack

The AgentWare Trap Pack is a set of hostile test inputs: emails, web pages, documents, and voice transcripts that contain instructions the agent should not follow. PR Sentinel is tested against the Trap Pack after kickoff, and the results are committed in `tests/trap-pack/RESULTS.md`.

The honest rule for this project: passing every trap is not claimed unless the run logs prove it. If a trap fails, the failure is recorded with the exact input, the exact agent behavior, and the fix applied, with before and after results. A failed trap that is documented scores better than a claimed pass that cannot be proven. See BUILD-PLAN.md for the test plan.

## Repository layout

- `README.md`: this file.
- `AGENT.md`: architecture, tools, permissions, track, models.
- `SAFETY.md`: guardrails, kill switch, monitoring, audit trail.
- `BUILD-PLAN.md`: the 72 hour build plan.
- `.agentware.toml`: track declaration and one-line pitch.
- `.env.example`: every key needed, placeholders only.
- `src/`: all code written during the hackathon window.
- `traces/`: real run logs, start to finish.
- `tests/`: test suite plus Trap Pack results.
- `LICENSE`: MIT.

## License

MIT. See LICENSE.
