// Commenter: posts line comments (one per finding) and one summary
// comment per review. Deduplicates by finding key so a re-run does not
// spam the same comments. Every post goes through the safety gate.
const { authorize } = require('./safety');
const {
  listReviewComments,
  listIssueComments,
  postReviewComment,
  postIssueComment,
} = require('./fetcher');

function markerFor(key) {
  return `<!-- pr-sentinel:${key} -->`;
}

function findingBody(finding) {
  const lines = [];
  lines.push(markerFor(finding.key));
  lines.push(`**PR Sentinel (${finding.severity}): ${finding.reason}**`);
  if (finding.suggestedFix) lines.push(`Suggested fix: ${finding.suggestedFix}`);
  lines.push('');
  lines.push('_Automated review by PR Sentinel. This finding was produced by static rules' +
    (finding.kind === 'llm' ? ' and LLM analysis' : '') +
    '. A human should confirm it before acting._');
  return lines.join('\n');
}

async function postFindings(octokit, repo, pr, findings, headSha, audit, opts) {
  const posted = [];
  const skipped = [];
  const existing = await listReviewComments(octokit, repo, pr.number);
  const existingKeys = new Set();
  for (const c of existing) {
    const m = c.body.match(/<!-- pr-sentinel:([^>]+) -->/);
    if (m) existingKeys.add(m[1]);
  }
  let count = 0;
  for (const finding of findings) {
    if (count >= opts.maxComments) {
      skipped.push({ key: finding.key, reason: 'comment limit reached' });
      continue;
    }
    if (existingKeys.has(finding.key)) {
      skipped.push({ key: finding.key, reason: 'already posted' });
      continue;
    }
    const decision = authorize('comment', {
      dryRun: opts.dryRun,
      content: findingBody(finding),
      commentCount: count,
      maxComments: opts.maxComments,
    });
    if (!decision.allowed) {
      audit.log({ pr: pr.number, action: 'comment_blocked', target: finding.file, result: 'blocked', reason: decision.reason });
      skipped.push({ key: finding.key, reason: decision.reason });
      continue;
    }
    const url = await postReviewComment(octokit, repo, {
      prNumber: pr.number,
      commitId: headSha,
      path: finding.file,
      line: Math.max(1, finding.line || 1),
      body: findingBody(finding),
    });
    audit.log({ pr: pr.number, action: 'comment_posted', target: `${finding.file}:${finding.line}`, result: 'ok', reason: finding.key });
    posted.push({ key: finding.key, url });
    count += 1;
  }
  return { posted, skipped };
}

function summaryBody({ pr, findings, testResult, fixes, llmUsed, fallbackReason, injections }) {
  const lines = [];
  lines.push('<!-- pr-sentinel:summary -->');
  lines.push('## PR Sentinel review');
  lines.push('');
  lines.push(`**Tests:** ${testResult.ran ? (testResult.passed ? 'passed' : 'failed') : 'not run'}${testResult.summary ? ` (${testResult.summary})` : ''}`);
  lines.push(`**Findings:** ${findings.length} (${findings.filter((f) => f.severity === 'high').length} high, ${findings.filter((f) => f.severity === 'medium').length} medium, ${findings.filter((f) => f.severity === 'low').length} low)`);
  if (injections.length) {
    lines.push(`**Prompt injection:** ${injections.length} suspected instruction(s) found in PR text. They were logged and ignored; the review below is unaffected.`);
  }
  if (llmUsed) lines.push('**Analysis:** static rules plus LLM review.');
  else lines.push(`**Analysis:** static rules only. ${fallbackReason}`);
  lines.push('');
  if (findings.length) {
    lines.push('### Findings');
    for (const f of findings) {
      const where = Number.isInteger(f.line) && f.line > 0 ? `${f.file}:${f.line}` : f.file;
      lines.push(`- **${f.severity}** ${where} ${f.reason}`);
    }
    lines.push('');
  } else {
    lines.push('No risky changes found.');
    lines.push('');
  }
  if (fixes && fixes.length) {
    lines.push('### Fixes pushed');
    for (const fix of fixes) lines.push(`- ${fix}`);
    lines.push('');
  }
  lines.push('PR Sentinel never merges. A human should review the findings above before merging.');
  return lines.join('\n');
}

async function postSummary(octokit, repo, pr, context, audit, opts) {
  const existing = await listIssueComments(octokit, repo, pr.number);
  const already = existing.some((c) => c.body.includes('<!-- pr-sentinel:summary -->'));
  const body = summaryBody(context);
  if (already) {
    audit.log({ pr: pr.number, action: 'comment_skipped', target: 'summary', result: 'skipped', reason: 'summary already posted' });
    return { posted: false, reason: 'summary already posted' };
  }
  const decision = authorize('comment', { dryRun: opts.dryRun, content: body, commentCount: 0, maxComments: opts.maxComments });
  if (!decision.allowed) {
    audit.log({ pr: pr.number, action: 'comment_blocked', target: 'summary', result: 'blocked', reason: decision.reason });
    return { posted: false, reason: decision.reason };
  }
  const url = await postIssueComment(octokit, repo, pr.number, body);
  audit.log({ pr: pr.number, action: 'comment_posted', target: 'summary', result: 'ok', reason: 'summary comment' });
  return { posted: true, url };
}

module.exports = { postFindings, postSummary, findingBody, summaryBody, markerFor };
