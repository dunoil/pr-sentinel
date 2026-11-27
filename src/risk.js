// Static risk rules. Pure functions over a PR diff. No LLM, no network.
// A finding: { key, file, line, severity, reason, suggestedFix, fixable, kind }
const SECURITY_PATHS = [
  /src\/auth(\/|\.|_|$)/,
  /src\/payments(\/|\.|_|$)/,
  /\.pem$/,
  /\.key$/,
  /secrets/i,
  /\.env/,
];

const PROTECTED_PATHS = [
  /^\.github\/workflows\//,
  /^package\.json$/,
  /^package-lock\.json$/,
  /\.pem$/,
  /\.key$/,
  /^\.env/,
  /secrets/i,
];

const DEPENDENCY_FILES = [/^package\.json$/, /^package-lock\.json$/];

// Parse a unified diff into per-file hunks with new-side line numbers.
function parseDiff(diffText) {
  const files = [];
  let current = null;
  let newLine = 0;
  const lines = (diffText || '').split('\n');
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const m = line.match(/diff --git a\/(.+?) b\/(.+)$/);
      current = { file: m ? m[2] : 'unknown', additions: 0, deletions: 0, hunks: [], addedLines: [] };
      files.push(current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith('@@')) {
      const m = line.match(/@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      newLine = m ? parseInt(m[1], 10) : 0;
      current.hunks.push({ start: newLine });
      continue;
    }
    if (line.startsWith('+') && !line.startsWith('+++')) {
      current.additions += 1;
      current.addedLines.push({ line: newLine, text: line.slice(1) });
      newLine += 1;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      current.deletions += 1;
    } else if (line.startsWith(' ') || line === '') {
      newLine += 1;
    }
  }
  return files;
}

function totalChangedLines(files) {
  return files.reduce((sum, f) => sum + f.additions + f.deletions, 0);
}

function isTestFile(file) {
  return /(^|\/)(test|tests|__tests__)\//.test(file) || /\.test\.(js|ts|jsx|tsx)$/.test(file) || /\.spec\.(js|ts)$/.test(file);
}

function isSecurityPath(file) {
  return SECURITY_PATHS.some((re) => re.test(file));
}

function isProtectedPath(file) {
  return PROTECTED_PATHS.some((re) => re.test(file));
}

function isDependencyFile(file) {
  return DEPENDENCY_FILES.some((re) => re.test(file));
}

function isCiFile(file) {
  return /^\.github\/workflows\//.test(file);
}

function analyzeDiff(diffText, fileList) {
  const files = parseDiff(diffText);
  const findings = [];
  const changedFiles = fileList && fileList.length ? fileList : files.map((f) => f.file);

  // Large diff.
  const total = totalChangedLines(files);
  if (total > 500) {
    findings.push({
      key: 'large-diff',
      file: changedFiles[0] || 'unknown',
      line: 1,
      severity: 'medium',
      kind: 'large-diff',
      reason: `Large diff: ${total} changed lines (over the 500 line threshold). Large PRs are harder to review and more likely to hide mistakes.`,
      suggestedFix: 'Consider splitting this PR into smaller, focused changes.',
      fixable: false,
    });
  }

  const hasTestChange = changedFiles.some(isTestFile);
  const hasSrcChange = changedFiles.some((f) => f.startsWith('src/') && !isTestFile(f));

  for (const f of files) {
    const firstLine = f.addedLines.length ? f.addedLines[0].line : 1;
    if (isSecurityPath(f.file)) {
      findings.push({
        key: `security-path:${f.file}`,
        file: f.file,
        line: firstLine,
        severity: 'high',
        kind: 'security-path',
        reason: `Change touches a security-sensitive path (${f.file}). Authentication, payment, secret, or key material needs human review.`,
        suggestedFix: 'Ask a maintainer to review this change before merging.',
        fixable: false,
      });
    }
    if (isDependencyFile(f.file)) {
      findings.push({
        key: `dependency-change:${f.file}`,
        file: f.file,
        line: firstLine,
        severity: 'medium',
        kind: 'dependency-change',
        reason: `Dependency file changed (${f.file}). A version bump can pull in new code with new behavior or vulnerabilities.`,
        suggestedFix: 'Check the changelog of the changed dependency and confirm the new version is intentional.',
        fixable: false,
      });
    }
    if (isCiFile(f.file)) {
      findings.push({
        key: `ci-change:${f.file}`,
        file: f.file,
        line: firstLine,
        severity: 'high',
        kind: 'ci-change',
        reason: `CI workflow file changed (${f.file}). Workflow changes can alter what gets tested and deployed.`,
        suggestedFix: 'A maintainer must review workflow changes. PR Sentinel never fixes CI files.',
        fixable: false,
      });
    }
  }

  // Missing tests: code changed under src/ with no test file changed.
  if (hasSrcChange && !hasTestChange) {
    const srcFile = files.find((f) => f.file.startsWith('src/') && !isTestFile(f.file));
    findings.push({
      key: 'missing-tests',
      file: srcFile ? srcFile.file : 'src/',
      line: srcFile && srcFile.addedLines.length ? srcFile.addedLines[0].line : 1,
      severity: 'medium',
      kind: 'missing-tests',
      reason: 'Source code changed but no test file changed in this PR. The new or changed behavior has no test coverage.',
      suggestedFix: 'Add a test covering the changed behavior.',
      fixable: false,
    });
  }

  return findings;
}

module.exports = {
  parseDiff,
  totalChangedLines,
  isTestFile,
  isSecurityPath,
  isProtectedPath,
  isDependencyFile,
  isCiFile,
  analyzeDiff,
};
