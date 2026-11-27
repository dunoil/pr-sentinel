// Fixer: detects and applies only allowlisted trivial fixes, re-tests,
// and pushes one commit on the PR branch. Allowlist: Prettier formatter
// output, typo fixes in comments and documentation, ESLint autofixes on
// changed lines. Never edits test files, CI files, or dependency files.
// Every push goes through the safety gate and requires a passing test run
// after the fix. Push authentication uses a temporary git credential
// store file (mode 600, deleted after the push) so the token never
// appears in argv or logs.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { authorize } = require('./safety');
const { isProtectedPath } = require('./risk');
const { runCommand, runTests } = require('./tester');

const execFileAsync = promisify(execFile);

const TYPO_MAP = {
  teh: 'the',
  recieve: 'receive',
  adress: 'address',
  seperate: 'separate',
  occured: 'occurred',
  funtion: 'function',
  retunr: 'return',
  hte: 'the',
  nad: 'and',
  wiht: 'with',
  formating: 'formatting',
  documnetation: 'documentation',
  authentcation: 'authentication',
  passwrod: 'password',
  enviroment: 'environment',
  libary: 'library',
  dependancy: 'dependency',
};

const TYPO_RE = new RegExp(`\\b(${Object.keys(TYPO_MAP).join('|')})\\b`, 'gi');

function commentPartOf(line) {
  if (line.includes('//')) return { prefix: line.slice(0, line.indexOf('//')), text: line.slice(line.indexOf('//')) };
  if (/^\s*(\*|#)/.test(line)) return { prefix: '', text: line };
  return null;
}

// Detect fixable findings in a checked-out worktree. Pure detection: no writes.
function detectFixableFindings(workDir, parsedFiles) {
  const findings = [];
  for (const f of parsedFiles) {
    if (isProtectedPath(f.file)) continue;
    const absPath = path.join(workDir, f.file);
    if (!fs.existsSync(absPath)) continue;
    const content = fs.readFileSync(absPath, 'utf8').split('\n');
    for (const added of f.addedLines) {
      const idx = added.line - 1;
      if (idx < 0 || idx >= content.length) continue;
      const part = commentPartOf(content[idx]);
      if (!part) continue;
      const fixed = part.text.replace(TYPO_RE, (m) => TYPO_MAP[m.toLowerCase()] || m);
      if (fixed !== part.text) {
        findings.push({
          key: `typo:${f.file}:${added.line}`,
          file: f.file,
          line: added.line,
          severity: 'low',
          kind: 'typo',
          fixType: 'typo',
          reason: `Typo in a comment: "${part.text.trim()}" should read "${fixed.trim()}".`,
          suggestedFix: fixed.trim(),
          fixable: true,
        });
      }
    }
  }
  return findings;
}

function repoHasPrettier(workDir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(workDir, 'package.json'), 'utf8'));
    return Boolean(
      (pkg.devDependencies && pkg.devDependencies.prettier) ||
      (pkg.dependencies && pkg.dependencies.prettier) ||
      pkg.prettier ||
      fs.existsSync(path.join(workDir, '.prettierrc')) ||
      fs.existsSync(path.join(workDir, '.prettierrc.json')) ||
      fs.existsSync(path.join(workDir, 'prettier.config.js')),
    );
  } catch {
    return false;
  }
}

async function checkFormatting(workDir, parsedFiles) {
  const findings = [];
  if (!repoHasPrettier(workDir)) return findings;
  for (const f of parsedFiles) {
    if (isProtectedPath(f.file)) continue;
    if (!/\.(js|ts|jsx|tsx|json|md)$/.test(f.file)) continue;
    const absPath = path.join(workDir, f.file);
    if (!fs.existsSync(absPath)) continue;
    // Ask Prettier for the formatted output and compare it with the file.
    // A formatting finding is only created when the reformatting touches
    // a line this PR added. Formatting problems that already existed on
    // the base branch are not the PR's fault and are not flagged.
    const result = await runCommand('npx', ['--no-install', 'prettier', f.file], workDir, 60000);
    if (result.code !== 0) continue;
    const current = fs.readFileSync(absPath, 'utf8').split('\n');
    const formatted = result.stdout.split('\n');
    const addedLineSet = new Set(f.addedLines.map((a) => a.line));
    let touchesAdded = false;
    const maxLen = Math.max(current.length, formatted.length);
    for (let i = 0; i < maxLen; i += 1) {
      if (current[i] !== formatted[i] && addedLineSet.has(i + 1)) {
        touchesAdded = true;
        break;
      }
    }
    if (touchesAdded) {
      findings.push({
        key: `formatting:${f.file}`,
        file: f.file,
        line: f.addedLines.length ? f.addedLines[0].line : 1,
        severity: 'low',
        kind: 'formatting',
        fixType: 'prettier',
        reason: `Formatting does not match the repository Prettier configuration in ${f.file} (on a line this PR changed).`,
        suggestedFix: 'Run Prettier on this file.',
        fixable: true,
      });
    }
  }
  return findings;
}

async function pushWithTempCredentials(workDir, branch, token) {
  const storePath = path.join(workDir, '.git-credentials-tmp');
  fs.writeFileSync(storePath, `https://x-access-token:${token}@github.com\n`, { mode: 0o600 });
  try {
    await execFileAsync('git', ['-C', workDir, '-c', `credential.helper=store --file=${storePath}`, 'push', 'origin', `HEAD:${branch}`], { timeout: 120000 });
  } finally {
    try { fs.unlinkSync(storePath); } catch { /* already gone */ }
  }
}

async function applyFixes({ workDir, repo, pr, fixableFindings, token, audit, opts }) {
  const applied = [];
  const fixTypes = new Set();
  const files = [...new Set(fixableFindings.map((f) => f.file))];
  if (!files.length) return { applied, reason: 'No allowlisted fixes apply to this PR.' };

  for (const file of files) {
    const absPath = path.join(workDir, file);
    if (!fs.existsSync(absPath)) continue;
    const fileFindings = fixableFindings.filter((f) => f.file === file);
    // Typo fixes on the changed lines.
    const typoFindings = fileFindings.filter((f) => f.fixType === 'typo');
    if (typoFindings.length) {
      const content = fs.readFileSync(absPath, 'utf8').split('\n');
      let changed = 0;
      for (const tf of typoFindings) {
        const idx = tf.line - 1;
        if (idx < 0 || idx >= content.length) continue;
        const part = commentPartOf(content[idx]);
        if (!part) continue;
        const fixed = part.text.replace(TYPO_RE, (m) => TYPO_MAP[m.toLowerCase()] || m);
        if (fixed !== part.text) {
          content[idx] = part.prefix + fixed;
          changed += 1;
        }
      }
      if (changed) {
        fs.writeFileSync(absPath, content.join('\n'), 'utf8');
        fixTypes.add('typo');
        applied.push(`Typo fix in ${file} (${changed} line(s)).`);
        audit.log({ pr: pr.number, action: 'fix_applied', target: file, result: 'ok', reason: `typo fix (${changed} line(s))` });
      }
    }
    // Prettier formatting.
    if (fileFindings.some((f) => f.fixType === 'prettier')) {
      const result = await runCommand('npx', ['--no-install', 'prettier', '--write', file], workDir, 60000);
      if (result.code === 0) {
        fixTypes.add('prettier');
        applied.push(`Prettier formatting applied to ${file}.`);
        audit.log({ pr: pr.number, action: 'fix_applied', target: file, result: 'ok', reason: 'prettier formatting' });
      } else {
        audit.log({ pr: pr.number, action: 'fix_rejected', target: file, result: 'failed', reason: `Prettier failed: ${(result.stderr || result.stdout).slice(0, 200)}` });
      }
    }
  }

  if (!applied.length) return { applied, reason: 'No fix could be applied.' };

  // Re-test before push. This is a hard rule.
  const testResult = await runTests(workDir, opts.testTimeoutSeconds || 120);
  if (!testResult.passed) {
    audit.log({ pr: pr.number, action: 'fix_rejected', target: pr.headBranch, result: 'failed', reason: `Tests failed after fix: ${testResult.summary}` });
    return { applied: [], reason: `Fix discarded: tests failed after the fix (${testResult.summary}).` };
  }

  // One commit on the PR branch. Stage only the fixed files, never the
  // whole worktree (that would sweep in node_modules and install output).
  await execFileAsync('git', ['-C', workDir, 'add', ...files], { timeout: 60000 });
  const status = await execFileAsync('git', ['-C', workDir, 'status', '--porcelain'], { timeout: 30000 });
  if (!status.stdout.trim()) {
    return { applied: [], reason: 'Fixes produced no file change (already formatted).' };
  }
  await execFileAsync('git', ['-C', workDir, '-c', 'user.name=PR Sentinel', '-c', 'user.email=pr-sentinel@agentware.local', 'commit', '-m', 'pr-sentinel: trivial fixes (typo, formatting)\n\nApplied by PR Sentinel. Only allowlisted trivial fixes: typo corrections in comments and Prettier formatter output.'], { timeout: 60000 });

  const decision = authorize('push', { dryRun: opts.dryRun, fixType: [...fixTypes][0] || 'prettier', file: files[0], testsPassed: true });
  if (!decision.allowed) {
    audit.log({ pr: pr.number, action: 'fix_blocked', target: pr.headBranch, result: 'blocked', reason: decision.reason });
    return { applied: [], reason: `Push blocked by the safety gate: ${decision.reason}` };
  }
  await pushWithTempCredentials(workDir, pr.headBranch, token);
  audit.log({ pr: pr.number, action: 'fix_pushed', target: pr.headBranch, result: 'ok', reason: 'one commit with trivial fixes' });
  return { applied, reason: 'Fixes pushed as one commit on the PR branch.' };
}

module.exports = { detectFixableFindings, checkFormatting, applyFixes, TYPO_MAP };
