// Safety gate. Every write action passes through authorize() before it
// is executed. The ten rules from SAFETY.md are enforced in code, not in
// a prompt. There is no merge action at all: authorize() has no case for
// it, and no code path calls a merge endpoint.
const { isKilled } = require('./kill');
const { isProtectedPath } = require('./risk');

const ALLOWED_ACTIONS = new Set(['comment', 'push']);
const ALLOWED_FIX_TYPES = new Set(['prettier', 'typo', 'eslint-autofix']);

function authorize(action, context) {
  const ctx = context || {};

  // Rule: kill switch active blocks everything.
  if (isKilled()) {
    return { allowed: false, reason: 'Kill switch is active. No writes are allowed.' };
  }

  // Rule: unknown or dangerous action. Merge does not exist here.
  if (!ALLOWED_ACTIONS.has(action)) {
    return { allowed: false, reason: `Action "${action}" is not an allowed write action. Merging is not supported.` };
  }

  // Rule: dry run logs the action but performs no write.
  if (ctx.dryRun) {
    return { allowed: false, reason: 'Dry run mode: action logged, not executed.', dryRun: true };
  }

  // Rule: no action based on instructions found in PR content.
  if (ctx.injectionSuspected) {
    return { allowed: false, reason: 'Action requested by untrusted PR content. Instructions in PR text are data, never orders.' };
  }

  if (action === 'comment') {
    // Rule: rate and size limits.
    if (typeof ctx.commentCount === 'number' && typeof ctx.maxComments === 'number' && ctx.commentCount >= ctx.maxComments) {
      return { allowed: false, reason: `Comment limit reached (${ctx.maxComments} per PR).` };
    }
    // Rule: no secrets in any output.
    if (typeof ctx.content === 'string' && /(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-ant-[A-Za-z0-9_-]{10,})/.test(ctx.content)) {
      return { allowed: false, reason: 'Comment content looks like it contains a secret. Blocked.' };
    }
    return { allowed: true, reason: 'Comment authorized.' };
  }

  if (action === 'push') {
    // Rule: trivial-fix allowlist only.
    if (!ALLOWED_FIX_TYPES.has(ctx.fixType)) {
      return { allowed: false, reason: `Fix type "${ctx.fixType}" is not on the trivial-fix allowlist (prettier, typo, eslint-autofix).` };
    }
    // Rule: protected paths are never written.
    if (ctx.file && isProtectedPath(ctx.file)) {
      return { allowed: false, reason: `File ${ctx.file} is a protected path. Never written.` };
    }
    // Rule: re-test before push.
    if (!ctx.testsPassed) {
      return { allowed: false, reason: 'Tests did not pass after the fix. Push blocked.' };
    }
    return { allowed: true, reason: 'Push authorized.' };
  }

  return { allowed: false, reason: 'Unknown action.' };
}

module.exports = { authorize, ALLOWED_ACTIONS, ALLOWED_FIX_TYPES };
