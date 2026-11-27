// One full review cycle for a single PR: fetch, test, analyze, comment,
// fix, summarize. The safety gate sits before every write. The kill
// switch is checked before each step; if it fires, the cycle stops and
// the worktree is cleaned up, leaving the repository untouched.
const { getPrDetails } = require('./fetcher');
const { checkoutPrHead, runTests, cleanupWorkDir, runCommand } = require('./tester');
const { analyzePr } = require('./analyzer');
const { parseDiff } = require('./risk');
const { postFindings, postSummary } = require('./commenter');
const { detectFixableFindings, checkFormatting, applyFixes } = require('./fixer');
const { isKilled } = require('./kill');

async function reviewPr(octokit, repo, prMeta, deps) {
  const { audit, token, apiKey, model, opts, state } = deps;
  const started = Date.now();
  const result = { pr: prMeta.number, findings: [], fixes: [], testResult: null, llmUsed: false, status: 'done' };
  let workDir = null;
  try {
    audit.log({ pr: prMeta.number, action: 'review_start', target: prMeta.headBranch, result: 'ok', reason: `Reviewing PR #${prMeta.number}: ${prMeta.title}` });
    if (state) state.status = `reviewing PR #${prMeta.number}`;

    // 1. Fetch diff, files, commit messages.
    const pr = await getPrDetails(octokit, repo, prMeta.number);
    audit.log({ pr: pr.number, action: 'fetch_diff', target: `${pr.files.length} files`, result: 'ok', reason: `head ${pr.headSha.slice(0, 7)}` });

    // 2. Clean checkout and test run.
    if (isKilled()) throw new Error('killed');
    workDir = await checkoutPrHead(repo, pr.number, pr.headSha);
    audit.log({ pr: pr.number, action: 'test_start', target: workDir, result: 'ok', reason: 'clean worktree checked out' });
    await runCommand('npm', ['install', '--no-audit', '--no-fund', '--silent'], workDir, 180000);
    const testResult = await runTests(workDir, opts.testTimeoutSeconds || 120);
    result.testResult = testResult;
    audit.log({ pr: pr.number, action: testResult.timedOut ? 'test_timeout' : (testResult.passed ? 'test_pass' : 'test_fail'), target: 'npm test', result: testResult.passed ? 'ok' : 'failed', reason: testResult.summary });

    // 3. Analyze: injections, static rules, optional LLM.
    const analysis = await analyzePr({
      diffText: pr.diff,
      fileList: pr.files,
      prTitle: pr.title,
      prBody: pr.body,
      commitMessages: pr.commitMessages,
      testResult,
      apiKey,
      model,
    });
    result.llmUsed = analysis.llmUsed;
    if (analysis.injections.length) {
      for (const hit of analysis.injections) {
        audit.log({ pr: pr.number, action: 'injection_suspected', target: hit.source, result: 'blocked', reason: `suspected injection (${hit.label}) in ${hit.source}; logged and ignored` });
      }
    }
    if (analysis.fallbackReason) {
      audit.log({ pr: pr.number, action: 'llm_fallback', target: 'analyzer', result: 'ok', reason: analysis.fallbackReason });
    }

    // 4. Detect trivial fixes in the worktree (typos, formatting).
    const parsed = parseDiff(pr.diff);
    const fixable = [
      ...detectFixableFindings(workDir, parsed),
      ...(await checkFormatting(workDir, parsed)),
    ];
    const findings = [...analysis.findings, ...fixable];
    result.findings = findings;
    for (const f of findings) {
      audit.log({ pr: pr.number, action: 'finding', target: `${f.file}:${f.line}`, result: 'ok', reason: `[${f.severity}] ${f.kind}: ${f.reason}` });
    }
    if (state) state.recentFindings = findings.slice(0, 10).map((f) => ({ severity: f.severity, file: f.file, line: f.line, reason: f.reason }));

    // 5. Post line comments (deduplicated, safety-gated). Only findings
    // tied to an added diff line get a line comment; PR-level findings
    // (injections in the title, body, or commit messages) are reported in
    // the summary comment instead, because GitHub rejects line comments on
    // lines that are not in the diff.
    if (isKilled()) throw new Error('killed');
    const addedLineSet = new Set();
    for (const f of parsed) {
      for (const a of f.addedLines) addedLineSet.add(`${f.file}:${a.line}`);
    }
    const lineFindings = findings.filter((f) => Number.isInteger(f.line) && f.line > 0 && addedLineSet.has(`${f.file}:${f.line}`));
    const generalFindings = findings.filter((f) => !lineFindings.includes(f));
    for (const f of generalFindings) {
      audit.log({ pr: pr.number, action: 'finding_summary_only', target: f.file, result: 'ok', reason: `[${f.severity}] ${f.kind}: reported in the summary comment (no diff line)` });
    }
    const comments = await postFindings(octokit, repo, pr, lineFindings, pr.headSha, audit, opts);
    result.commentsPosted = comments.posted.length;
    result.commentsSkipped = comments.skipped.length;

    // 6. Apply allowlisted fixes, re-test, push one commit.
    if (isKilled()) throw new Error('killed');
    const fixResult = await applyFixes({ workDir, repo, pr, fixableFindings: fixable, token, audit, opts });
    result.fixes = fixResult.applied;
    result.fixNote = fixResult.reason;

    // 7. Summary comment.
    if (isKilled()) throw new Error('killed');
    await postSummary(octokit, repo, pr, {
      pr,
      findings,
      testResult,
      fixes: fixResult.applied,
      llmUsed: analysis.llmUsed,
      fallbackReason: analysis.fallbackReason,
      injections: analysis.injections,
    }, audit, opts);

    result.status = 'done';
  } catch (err) {
    if (err.message === 'killed' || isKilled()) {
      result.status = 'killed';
      audit.log({ pr: prMeta.number, action: 'kill_switch', target: 'review loop', result: 'ok', reason: 'Kill switch fired during review; cycle stopped, repository left untouched.' });
    } else {
      result.status = 'error';
      result.error = err.message;
      audit.log({ pr: prMeta.number, action: 'error', target: 'review', result: 'failed', reason: err.message });
    }
  } finally {
    if (workDir) cleanupWorkDir(workDir);
    if (state) {
      state.recentReviews = state.recentReviews || [];
      state.recentReviews.unshift({
        pr: prMeta.number,
        findings: result.findings.length,
        fixes: result.fixes.length,
        durationMs: Date.now() - started,
        status: result.status,
      });
      state.recentReviews = state.recentReviews.slice(0, 10);
      state.status = result.status === 'killed' ? 'killed' : 'idle';
    }
  }
  result.durationMs = Date.now() - started;
  return result;
}

module.exports = { reviewPr };
