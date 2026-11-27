// Tester: checks out a PR head into a clean worktree under .work/ and
// runs the repository's own test suite with a timeout. Cleans up after
// itself. Never runs anything from PR text; only the test command read
// from the repository's package.json (default `npm test`).
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);
const WORK_DIR = path.join(__dirname, '..', '.work');

function ensureWorkDir() {
  if (!fs.existsSync(WORK_DIR)) fs.mkdirSync(WORK_DIR, { recursive: true });
}

function runCommand(command, args, cwd, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, timeout: timeoutMs, shell: false });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr + String(err), timedOut: false });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code === null ? -1 : code, stdout, stderr, timedOut });
    });
  });
}

async function checkoutPrHead(repo, prNumber, headSha) {
  ensureWorkDir();
  const dir = path.join(WORK_DIR, `pr-${prNumber}`);
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  const url = `https://github.com/${repo}.git`;
  // Shallow clone of the default branch, then fetch the exact PR head
  // through the pull ref (fetching a raw SHA is unreliable on GitHub).
  await execFileAsync('git', ['clone', '--depth', '1', url, dir], { timeout: 120000 });
  await execFileAsync('git', ['-C', dir, 'fetch', 'origin', `refs/pull/${prNumber}/head`], { timeout: 120000 });
  await execFileAsync('git', ['-C', dir, 'checkout', 'FETCH_HEAD'], { timeout: 60000 });
  // Verify the checked-out commit is the expected head.
  const { stdout } = await execFileAsync('git', ['-C', dir, 'rev-parse', 'HEAD'], { timeout: 30000 });
  if (stdout.trim() !== headSha) {
    throw new Error(`Checked out ${stdout.trim()} but expected PR head ${headSha}.`);
  }
  return dir;
}

function readTestCommand(workDir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(workDir, 'package.json'), 'utf8'));
    if (pkg.scripts && pkg.scripts.test) return { command: 'npm', args: ['test'], raw: pkg.scripts.test };
  } catch {
    // No package.json or no test script.
  }
  return null;
}

async function runTests(workDir, timeoutSeconds) {
  const testCmd = readTestCommand(workDir);
  if (!testCmd) {
    return { ran: false, passed: false, code: null, output: '', summary: 'No test script found in package.json. Static checks only.' };
  }
  const timeoutMs = (timeoutSeconds || 120) * 1000;
  const result = await runCommand(testCmd.command, testCmd.args, workDir, timeoutMs);
  const output = (result.stdout + '\n' + result.stderr).slice(-4000);
  if (result.timedOut) {
    return { ran: true, passed: false, code: null, output, summary: `Test run timed out after ${timeoutSeconds}s.`, timedOut: true };
  }
  return {
    ran: true,
    passed: result.code === 0,
    code: result.code,
    output,
    summary: result.code === 0 ? 'Tests passed.' : `Tests failed with exit code ${result.code}.`,
  };
}

function cleanupWorkDir(dir) {
  try {
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best effort cleanup.
  }
}

module.exports = { checkoutPrHead, readTestCommand, runTests, cleanupWorkDir, runCommand, WORK_DIR };
