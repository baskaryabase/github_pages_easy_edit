'use strict';
// GitHub access over SSH with a deploy key, using the git bundled with the app (dugite).
// Same interface as GitHub in github.js: check(), head(), blob(sha), commit(...), releases(), treeAt(sha).
// Objects are kept in a small bare cache repo; the website files themselves stay in the workspace.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { exec } = require('dugite');

// GitHub's published SSH host keys (fingerprints checked against
// https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints).
const GITHUB_HOST_KEYS = `github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl
github.com ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBEmKSENjQEezOmxkZMy7opKgwFB9nkt5YRrYMjNuG5N87uRgg6CLrbo5wAdT/y6v0mKV0U2w0WZ2YB/++Tpockg=
github.com ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQCj7ndNxQowgcQnjshcLrqPEiiphnt+VTTvDP6mHBL9j1aNUkY4Ue1gvwnGLVlOhGeYrnZaMgRK6+PKCUXaDbC7qtbW8gIkhL7aGCsOr/C56SJMy/BCZfxd1nWzAOxSDPgVsmerOBYfNqltV9/hWCqBywINIR+5dIg6JTJ72pcEpEjcYgXkE2YEFXV1JHnsKgbLWNlhScqb2UmyRkQyytRLtL+38TGxkxCflmO+5Z8CSSNY7GidjMIZ7Q4zMjA2n1nGrlTDkzwDCsw+wqFPGQA179cnfGWOWRVruj16z6XyvxvjJwbz0wQZ75XK5tKSb7FNyeIEs4TT4jk+S4dhPeAUC5y+bDYirYgM4GC7uEnztnZyaVWQ7B381AK4Qdrwt51ZqExKbQpTUNn+EjqoTwvqNj4kqx5QUCI0ThS/YkOxJCXmPUWZbhjpCg56i+2aB6CmK2JGhn57K5mj0MNdBXA4/WnwH6XoPWJzK5Nyu2zB3nAZp+S5hpQs+p1vN1/wsjk=
`;

const AUTHOR = { name: 'PageKeeper', email: 'pagekeeper@localhost' };

// ---------- key generation (ed25519, OpenSSH format) ----------
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
const sshStr = (b) => Buffer.concat([u32(b.length), Buffer.isBuffer(b) ? b : Buffer.from(b)]);

function generateKey(comment = 'pagekeeper') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  const seed = Buffer.from(privateKey.export({ format: 'jwk' }).d, 'base64url');
  const pubBlob = Buffer.concat([sshStr('ssh-ed25519'), sshStr(pub)]);
  const check = crypto.randomBytes(4);
  let priv = Buffer.concat([check, check, sshStr('ssh-ed25519'), sshStr(pub), sshStr(Buffer.concat([seed, pub])), sshStr(comment)]);
  const pad = [];
  for (let i = 1; (priv.length + pad.length) % 8; i++) pad.push(i);
  priv = Buffer.concat([priv, Buffer.from(pad)]);
  const body = Buffer.concat([Buffer.from('openssh-key-v1\0'), sshStr('none'), sshStr('none'), sshStr(''), u32(1), sshStr(pubBlob), sshStr(priv)]);
  const lines = body.toString('base64').match(/.{1,70}/g).join('\n');
  return {
    privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${lines}\n-----END OPENSSH PRIVATE KEY-----\n`,
    publicKey: `ssh-ed25519 ${pubBlob.toString('base64')} ${comment}`,
  };
}

// Reads an existing OpenSSH private key file. Returns the key text and its public key line.
// Keys with a passphrase are refused: git runs without a terminal, so nobody could type it.
function readPrivateKey(text) {
  const m = /-----BEGIN OPENSSH PRIVATE KEY-----([\s\S]+?)-----END OPENSSH PRIVATE KEY-----/.exec(text);
  if (!m) {
    if (/^\s*(ssh-|ecdsa-|sk-)\S+ [A-Za-z0-9+/=]+/.test(text)) throw new Error('That is a public key. Choose the private key file next to it (the name without ".pub").');
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) throw new Error('This key is in an older format. Convert a copy of it with: ssh-keygen -p -f <copy of the key file>, then choose the copy.');
    throw new Error('That file is not an SSH private key.');
  }
  const buf = Buffer.from(m[1].replace(/\s+/g, ''), 'base64');
  let o = 0;
  const str = () => {
    if (o + 4 > buf.length) throw new Error('The SSH key file is damaged.');
    const n = buf.readUInt32BE(o); o += 4;
    if (o + n > buf.length) throw new Error('The SSH key file is damaged.');
    const v = buf.subarray(o, o + n); o += n; return v;
  };
  const magic = 'openssh-key-v1\0';
  if (buf.subarray(0, magic.length).toString('latin1') !== magic) throw new Error('That file is not an SSH private key.');
  o = magic.length;
  const cipher = str().toString();
  str(); str(); // kdf name, kdf options
  if (buf.readUInt32BE(o) !== 1) throw new Error('Key files with more than one key are not supported.');
  o += 4;
  const pubBlob = str();
  if (cipher !== 'none') throw new Error('This key is protected with a passphrase, which the editor cannot type in. Create a new key in the editor instead, or use a copy of the key without a passphrase.');
  const priv = str();
  if (priv.length < 8 || priv.readUInt32BE(0) !== priv.readUInt32BE(4)) throw new Error('The SSH key file is damaged.');
  const type = pubBlob.subarray(4, 4 + pubBlob.readUInt32BE(0)).toString();
  return {
    privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${buf.toString('base64').match(/.{1,70}/g).join('\n')}\n-----END OPENSSH PRIVATE KEY-----\n`,
    publicKey: `${type} ${pubBlob.toString('base64')} pagekeeper`,
  };
}

// ---------- git over ssh ----------
const slash = (p) => p.replace(/\\/g, '/');

class GitSsh {
  // dir: folder for the cache repo and temporary key files. remote: override for tests.
  constructor({ owner, repo, branch, privateKey, dir, remote }) {
    Object.assign(this, { owner, repo, branch: branch || 'main', privateKey, dir });
    this.remote = remote || `git@github.com:${owner}/${repo}.git`;
    this.gitDir = path.join(dir, `${owner}__${repo}.git`);
  }

  sshCommand(keyFile, knownHosts) {
    // The bundled Git for Windows has its own ssh; macOS always ships /usr/bin/ssh.
    const ssh = process.platform === 'win32'
      ? path.join(process.env.LOCAL_GIT_DIRECTORY || '', 'usr', 'bin', 'ssh.exe')
      : '/usr/bin/ssh';
    // git runs this through sh. Paths may contain spaces ("Application Support"); ssh options split on
    // whitespace too, so the known_hosts path is quoted once for sh and once more for ssh itself.
    const q = (v) => `"${slash(v).replace(/["\\$`]/g, '\\$&')}"`;
    return [q(ssh), '-F', '/dev/null', '-i', q(keyFile), '-o', 'IdentitiesOnly=yes',
      '-o', q(`UserKnownHostsFile="${slash(knownHosts)}"`), '-o', 'StrictHostKeyChecking=yes',
      '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20'].join(' ');
  }

  async git(args, { stdin, buffer = false, env = {} } = {}) {
    const r = await exec(['--git-dir', this.gitDir, ...args], this.dir, {
      stdin, encoding: buffer ? 'buffer' : 'utf8', maxBuffer: 200 * 1024 * 1024,
      env: { ...this.env, ...env },
    });
    if (r.exitCode !== 0) {
      const msg = String(r.stderr).trim();
      const e = new Error(friendly(msg) || `git ${args[0]} failed`);
      e.detail = msg;
      throw e;
    }
    return r.stdout;
  }

  // Runs fn with the private key written to a user-only file, removed again afterwards.
  async session(fn) {
    fs.mkdirSync(this.dir, { recursive: true });
    const keyFile = path.join(this.dir, `key-${process.pid}-${Date.now()}`);
    const knownHosts = path.join(this.dir, 'known_hosts');
    const emptyConfig = path.join(this.dir, 'empty.gitconfig');
    fs.writeFileSync(knownHosts, GITHUB_HOST_KEYS);
    fs.writeFileSync(emptyConfig, '');
    fs.writeFileSync(keyFile, this.privateKey, { mode: 0o600 });
    this.env = {
      GIT_SSH_COMMAND: this.sshCommand(keyFile, knownHosts),
      // Ignore the computer's own git settings (signing, url rewrites, hooks…).
      GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: AUTHOR.name, GIT_AUTHOR_EMAIL: AUTHOR.email,
      GIT_COMMITTER_NAME: AUTHOR.name, GIT_COMMITTER_EMAIL: AUTHOR.email,
    };
    try {
      if (!fs.existsSync(path.join(this.gitDir, 'HEAD'))) {
        await exec(['init', '--bare', '--quiet', this.gitDir], this.dir, { env: this.env });
      }
      return await fn();
    } finally {
      fs.rmSync(keyFile, { force: true });
    }
  }

  async fetch() {
    await this.git(['fetch', '--quiet', '--depth=1', '--no-tags', this.remote, `+refs/heads/${this.branch}:refs/remotes/origin/${this.branch}`]);
    return (await this.git(['rev-parse', `refs/remotes/origin/${this.branch}`])).trim();
  }

  // Read access via fetch; write access via a no-op dry-run push (GitHub refuses read-only deploy keys here).
  check() {
    return this.session(async () => {
      const sha = await this.fetch();
      let canPush = true;
      try { await this.git(['push', '--dry-run', '--quiet', this.remote, `${sha}:refs/heads/${this.branch}`]); } catch (e) {
        if (!/read only|read-only|denied|403/i.test(e.detail || e.message)) throw e;
        canPush = false;
      }
      return { canPush, fullName: `${this.owner}/${this.repo}` };
    });
  }

  head() {
    return this.session(async () => {
      const commitSha = await this.fetch();
      const treeSha = (await this.git(['rev-parse', `${commitSha}^{tree}`])).trim();
      return { commitSha, treeSha, files: await this.lsTree(commitSha) };
    });
  }

  async lsTree(commitSha) {
    const files = {};
    for (const entry of (await this.git(['ls-tree', '-r', '-z', commitSha])).split('\0')) {
      const m = /^\d+ blob ([0-9a-f]+)\t(.+)$/s.exec(entry);
      if (m) files[m[2]] = m[1];
    }
    return files;
  }

  // Release tags (release-<n>, made by the site's GitHub Action), newest first, with the date,
  // author and message of each tagged commit. Only the newest `limit` are fetched.
  releases(limit = 30) {
    return this.session(async () => {
      const out = await this.git(['ls-remote', this.remote, `refs/heads/${this.branch}`, 'refs/tags/release-*']);
      const tags = new Map();
      let headSha = null;
      for (const line of out.split('\n')) {
        const [sha, ref] = line.split('\t');
        if (!ref) continue;
        if (ref === `refs/heads/${this.branch}`) { headSha = sha; continue; }
        const m = /^refs\/tags\/(release-(\d+))(\^\{\})?$/.exec(ref);
        // Annotated tags are listed twice; the "^{}" line has the commit.
        if (m && (m[3] || !tags.has(m[1]))) tags.set(m[1], { name: m[1], n: Number(m[2]), sha });
      }
      const all = [...tags.values()].sort((a, b) => b.n - a.n);
      const shown = all.slice(0, limit);
      if (shown.length) {
        await this.git(['fetch', '--quiet', '--depth=1', '--no-tags', this.remote, ...shown.map((t) => `+refs/tags/${t.name}:refs/tags/${t.name}`)]);
        const log = await this.git(['show', '-s', '--format=%H%x00%cI%x00%an%x00%B%x1e', ...new Set(shown.map((t) => t.sha))]);
        const info = {};
        for (const rec of log.split('\x1e')) {
          const [h, date, author, message] = rec.replace(/^\s+/, '').split('\0');
          if (h) info[h] = { date, author, message: (message || '').trim() };
        }
        for (const t of shown) Object.assign(t, info[t.sha]);
      }
      return { headSha, total: all.length, releases: shown };
    });
  }

  // Files (path -> blob sha) of any commit, fetching it into the cache first if needed.
  treeAt(sha) {
    return this.session(async () => {
      try { await this.git(['cat-file', '-e', `${sha}^{tree}`]); } catch {
        await this.git(['fetch', '--quiet', '--depth=1', '--no-tags', this.remote, sha]);
      }
      return this.lsTree(sha);
    });
  }

  blob(sha) {
    return this.git(['cat-file', 'blob', sha], { buffer: true });
  }

  // changes: [{ path, buf }]; buf === null deletes. Pushes without force, so it fails if the branch moved.
  commit(baseCommitSha, baseTreeSha, changes, message) {
    return this.session(async () => {
      const index = { GIT_INDEX_FILE: path.join(this.dir, `index-${process.pid}`) };
      try {
        await this.git(['read-tree', baseTreeSha], { env: index });
        // One index update for all changes; mode 0 removes an entry (works in a bare repo).
        let info = '';
        for (const { path: p, buf } of changes) {
          if (buf === null) { info += `0 ${'0'.repeat(40)}\t${p}\0`; continue; }
          const sha = (await this.git(['hash-object', '-w', '--stdin'], { stdin: buf })).trim();
          info += `100644 ${sha}\t${p}\0`;
        }
        await this.git(['update-index', '-z', '--index-info'], { env: index, stdin: info });
        const tree = (await this.git(['write-tree'], { env: index })).trim();
        const commit = (await this.git(['commit-tree', tree, '-p', baseCommitSha, '-m', message])).trim();
        await this.git(['push', '--quiet', this.remote, `${commit}:refs/heads/${this.branch}`]);
        return commit;
      } finally {
        fs.rmSync(index.GIT_INDEX_FILE, { force: true });
      }
    });
  }
}

// Turn common ssh/git errors into something the site owner can act on.
function friendly(msg) {
  if (/Permission denied \(publickey\)/i.test(msg)) return 'GitHub did not accept the SSH key. Add the public key as a deploy key on the repository (Settings → Deploy keys) and tick "Allow write access".';
  if (/read only|read-only/i.test(msg)) return 'The deploy key is read-only. On GitHub, edit the deploy key and tick "Allow write access".';
  if (/Repository not found|does not appear to be a git repository/i.test(msg)) return 'Repository not found, or the SSH key has no access to it.';
  if (/couldn't find remote ref/i.test(msg)) return 'That branch does not exist on GitHub.';
  if (/non-fast-forward|fetch first|rejected/i.test(msg)) return 'The website was changed on GitHub while publishing. Download latest, then publish again.';
  if (/Could not resolve hostname|Connection timed out|Network is unreachable|Operation timed out/i.test(msg)) return 'Cannot reach GitHub. Check the internet connection.';
  if (/Host key verification failed/i.test(msg)) return 'GitHub\'s identity could not be verified (host key mismatch). Check the network before trying again.';
  return msg.split('\n').filter((l) => l && !/^hint:/.test(l)).slice(-2).join(' ');
}

module.exports = { GitSsh, generateKey, readPrivateKey };
