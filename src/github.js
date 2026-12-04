'use strict';
// Minimal GitHub REST client: download site files, and publish changes as one commit
// via the Git Data API (blobs -> tree -> commit -> update ref). No git install needed.

const crypto = require('crypto');

const DEFAULT_API = 'https://api.github.com';

// Website files the editor mirrors: everything except the editor's own source and dotfiles (.github etc).
const isManaged = (p) => !p.startsWith('editor/') && !p.split('/').some((seg) => seg.startsWith('.'));

// Same hash git uses for blobs, so we can tell which local files differ from GitHub.
function gitBlobSha(buf) {
  return crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
}

class GitHub {
  constructor({ owner, repo, branch, token, api }) {
    Object.assign(this, { owner, repo, branch: branch || 'main', token, api: api || DEFAULT_API });
  }

  async req(method, url, body) {
    const res = await fetch(`${this.api}/repos/${this.owner}/${this.repo}${url}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${this.token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'pagekeeper',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      let msg = '';
      try { msg = (await res.json()).message; } catch { /* ignore */ }
      const err = new Error(`GitHub ${res.status}: ${msg || res.statusText}`);
      err.status = res.status;
      throw err;
    }
    return res.status === 204 ? null : res.json();
  }

  // Verifies token + repo access. Returns { canPush }.
  async check() {
    const r = await this.req('GET', '');
    await this.req('GET', `/git/ref/heads/${encodeURIComponent(this.branch)}`);
    return { canPush: !!(r.permissions && r.permissions.push), fullName: r.full_name };
  }

  async head() {
    const ref = await this.req('GET', `/git/ref/heads/${encodeURIComponent(this.branch)}`);
    const commit = await this.req('GET', `/git/commits/${ref.object.sha}`);
    return { commitSha: ref.object.sha, treeSha: commit.tree.sha, files: await this.files(commit.tree.sha) };
  }

  async files(treeSha) {
    const tree = await this.req('GET', `/git/trees/${treeSha}?recursive=1`);
    if (tree.truncated) throw new Error('Repository tree too large to read.');
    const files = {};
    for (const e of tree.tree) if (e.type === 'blob') files[e.path] = e.sha;
    return files;
  }

  // Files (path -> blob sha) of any commit.
  async treeAt(sha) {
    return this.files((await this.req('GET', `/git/commits/${sha}`)).tree.sha);
  }

  // Release tags (release-<n>, made by the site's GitHub Action), newest first, with the date,
  // author and message of each tagged commit. Only the newest `limit` are read.
  async releases(limit = 30) {
    const ref = await this.req('GET', `/git/ref/heads/${encodeURIComponent(this.branch)}`);
    let refs = [];
    try { refs = await this.req('GET', '/git/matching-refs/tags/release-'); } catch (e) { if (e.status !== 404) throw e; }
    const all = [];
    for (const r of refs) {
      const m = /^refs\/tags\/(release-(\d+))$/.exec(r.ref);
      if (m) all.push({ name: m[1], n: Number(m[2]), object: r.object });
    }
    all.sort((a, b) => b.n - a.n);
    const shown = all.slice(0, limit);
    // A few requests at a time.
    for (let i = 0; i < shown.length; i += 6) {
      await Promise.all(shown.slice(i, i + 6).map(async (t) => {
        let sha = t.object.sha;
        if (t.object.type === 'tag') sha = (await this.req('GET', `/git/tags/${sha}`)).object.sha;
        const c = await this.req('GET', `/git/commits/${sha}`);
        Object.assign(t, { sha, date: c.committer.date, author: c.author.name, message: (c.message || '').trim() });
        delete t.object;
      }));
    }
    return { headSha: ref.object.sha, total: all.length, releases: shown };
  }

  async blob(sha) {
    const b = await this.req('GET', `/git/blobs/${sha}`);
    return Buffer.from(b.content, b.encoding === 'base64' ? 'base64' : 'utf8');
  }

  // changes: [{ path, buf }]; buf === null deletes the file. Returns new commit sha.
  async commit(baseCommitSha, baseTreeSha, changes, message) {
    const tree = [];
    for (const { path, buf } of changes) {
      if (buf === null) { tree.push({ path, mode: '100644', type: 'blob', sha: null }); continue; }
      const b = await this.req('POST', '/git/blobs', { content: buf.toString('base64'), encoding: 'base64' });
      tree.push({ path, mode: '100644', type: 'blob', sha: b.sha });
    }
    const t = await this.req('POST', '/git/trees', { base_tree: baseTreeSha, tree });
    const c = await this.req('POST', '/git/commits', { message, tree: t.sha, parents: [baseCommitSha] });
    // force:false -> fails if the branch moved since we read it, instead of overwriting.
    await this.req('PATCH', `/git/refs/heads/${encodeURIComponent(this.branch)}`, { sha: c.sha, force: false });
    return c.sha;
  }
}

module.exports = { GitHub, gitBlobSha, isManaged };
