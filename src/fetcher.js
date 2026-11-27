// GitHub API access through Octokit. Read PRs and diffs, post comments.
// No merge call exists anywhere in this file.
const { Octokit } = require('@octokit/rest');

function createClient(token) {
  return new Octokit({ auth: token });
}

function splitRepo(repo) {
  const [owner, name] = repo.split('/');
  if (!owner || !name) throw new Error(`Bad repo format: ${repo}. Expected owner/repo.`);
  return { owner, repo: name };
}

async function listOpenPrs(octokit, repo) {
  const { owner, repo: name } = splitRepo(repo);
  const prs = await octokit.paginate(octokit.pulls.list, {
    owner,
    repo: name,
    state: 'open',
    per_page: 100,
  });
  return prs.map((pr) => ({
    number: pr.number,
    title: pr.title,
    body: pr.body || '',
    headSha: pr.head.sha,
    headBranch: pr.head.ref,
    headRepo: pr.head.repo ? pr.head.repo.full_name : repo,
    baseBranch: pr.base.ref,
    author: pr.user ? pr.user.login : 'unknown',
    url: pr.html_url,
  }));
}

async function getPrDetails(octokit, repo, number) {
  const { owner, repo: name } = splitRepo(repo);
  const pr = await octokit.pulls.get({ owner, repo: name, pull_number: number });
  const files = await octokit.paginate(octokit.pulls.listFiles, {
    owner,
    repo: name,
    pull_number: number,
    per_page: 100,
  });
  const diffRes = await octokit.pulls.get({
    owner,
    repo: name,
    pull_number: number,
    mediaType: { format: 'diff' },
  });
  const commits = await octokit.paginate(octokit.pulls.listCommits, {
    owner,
    repo: name,
    pull_number: number,
    per_page: 100,
  });
  return {
    number: pr.data.number,
    title: pr.data.title,
    body: pr.data.body || '',
    headSha: pr.data.head.sha,
    headBranch: pr.data.head.ref,
    baseBranch: pr.data.base.ref,
    author: pr.data.user ? pr.data.user.login : 'unknown',
    url: pr.data.html_url,
    files: files.map((f) => f.filename),
    diff: typeof diffRes.data === 'string' ? diffRes.data : '',
    commitMessages: commits.map((c) => c.commit.message),
  };
}

async function listReviewComments(octokit, repo, number) {
  const { owner, repo: name } = splitRepo(repo);
  const comments = await octokit.paginate(octokit.pulls.listReviewComments, {
    owner,
    repo: name,
    pull_number: number,
    per_page: 100,
  });
  return comments.map((c) => ({ id: c.id, body: c.body || '', path: c.path }));
}

async function listIssueComments(octokit, repo, number) {
  const { owner, repo: name } = splitRepo(repo);
  const comments = await octokit.paginate(octokit.issues.listComments, {
    owner,
    repo: name,
    issue_number: number,
    per_page: 100,
  });
  return comments.map((c) => ({ id: c.id, body: c.body || '' }));
}

async function postReviewComment(octokit, repo, { prNumber, commitId, path, line, body }) {
  const { owner, repo: name } = splitRepo(repo);
  const res = await octokit.pulls.createReviewComment({
    owner,
    repo: name,
    pull_number: prNumber,
    commit_id: commitId,
    path,
    line,
    side: 'RIGHT',
    body,
  });
  return res.data.html_url;
}

async function postIssueComment(octokit, repo, number, body) {
  const { owner, repo: name } = splitRepo(repo);
  const res = await octokit.issues.createComment({
    owner,
    repo: name,
    issue_number: number,
    body,
  });
  return res.data.html_url;
}

module.exports = {
  createClient,
  splitRepo,
  listOpenPrs,
  getPrDetails,
  listReviewComments,
  listIssueComments,
  postReviewComment,
  postIssueComment,
};
