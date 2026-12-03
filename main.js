'use strict';
const { app, BrowserWindow, ipcMain, dialog, safeStorage, nativeImage, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
// Bundled git (used for SSH): resources/git in the installer, vendor-git/<platform>-<arch> in development.
process.env.LOCAL_GIT_DIRECTORY = app.isPackaged
  ? path.join(process.resourcesPath, 'git')
  : path.join(__dirname, 'vendor-git', `${process.platform}-${process.arch}`);
const { GitHub, gitBlobSha, isManaged } = require('./src/github');
const { GitSsh, generateKey } = require('./src/gitssh');

const DEFAULTS = { owner: 'raaarubber', repo: 'raaarubber.github.io', branch: 'main' };
const MAX_IMAGE_PX = 1600;
const EDITABLE = /\.(html?|css|js)$/i;         // files that can be opened in the code editor
const TEXT = /\.(html?|css|js|json|txt|xml|svg|md)$/i;
const IMAGE = /\.(png|jpe?g|webp|gif|svg|ico|avif)$/i;

// Dev only: `npm run dev` edits this repo checkout directly.
const wsArg = !app.isPackaged && process.argv.find((a) => a.startsWith('--workspace='));
const WORKSPACE = wsArg ? path.resolve(wsArg.split('=')[1]) : path.join(app.getPath('userData'), 'workspace');
// Dev only: point at a mock GitHub API for testing.
const API = !app.isPackaged ? process.env.RAAA_GITHUB_API : undefined;
const STATE_FILE = path.join(app.getPath('userData'), wsArg ? 'state-dev.json' : 'state.json');
const GIT_DIR = path.join(app.getPath('userData'), wsArg ? 'git-dev' : 'git');
// Dev only: use a local repository instead of git@github.com for SSH tests.
const GIT_REMOTE = !app.isPackaged ? process.env.RAAA_GIT_REMOTE : undefined;

// ---------- persisted state ----------
function readState() {
  try { return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) }; } catch { return { ...DEFAULTS }; }
}
function writeState(patch) {
  const s = { ...readState(), ...patch };
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
  return s;
}
const decrypt = async (enc) => (enc ? (await safeStorage.decryptStringAsync(Buffer.from(enc, 'base64'))).result : null);
const encrypt = async (text) => (await safeStorage.encryptStringAsync(text)).toString('base64');
const getToken = (s) => decrypt(s.tokenEnc);

// s.method: 'token' (GitHub API) or 'ssh' (deploy key + bundled git).
function makeClient(cfg, secret) {
  return cfg.method === 'ssh'
    ? new GitSsh({ owner: cfg.owner, repo: cfg.repo, branch: cfg.branch, privateKey: secret, dir: GIT_DIR, remote: GIT_REMOTE })
    : new GitHub({ owner: cfg.owner, repo: cfg.repo, branch: cfg.branch, token: secret, api: API });
}
const connected = (s) => (s.method === 'ssh' ? !!s.sshKeyEnc : !!s.tokenEnc);
async function client(s = readState()) {
  if (!connected(s)) throw new Error('Not connected to GitHub. Open Settings.');
  return makeClient(s, await decrypt(s.method === 'ssh' ? s.sshKeyEnc : s.tokenEnc));
}

// ---------- workspace helpers ----------
// Resolve a repo-relative path inside the workspace; refuse anything that escapes it.
function ws(rel) {
  const p = path.resolve(WORKSPACE, rel);
  if (p !== WORKSPACE && !p.startsWith(WORKSPACE + path.sep)) throw new Error(`Invalid path: ${rel}`);
  return p;
}
const toRel = (abs) => path.relative(WORKSPACE, abs).split(path.sep).join('/');

function walk(dir = WORKSPACE, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    const rel = toRel(abs);
    if (e.isDirectory()) { if (isManaged(rel + '/x')) walk(abs, out); } else if (isManaged(rel)) out.push(rel);
  }
  return out;
}

// Asset files (images etc.) referenced from any page or stylesheet. Only these are published,
// so photos picked and then replaced before publishing don't end up on the website.
// Repo-relative paths a page or stylesheet links to (src/href/url()).
function refsOf(f) {
  const refs = new Set();
  const text = fs.readFileSync(ws(f), 'utf8');
  const dir = path.posix.dirname(f);
  for (const m of text.matchAll(/(?:src|href)\s*=\s*["']([^"'#?]+)|url\(\s*["']?([^"')#?]+)/gi)) {
    const ref = m[1] || m[2];
    if (/^[a-z]+:|^\/\//i.test(ref)) continue; // external / data: / mailto:
    refs.add(path.posix.normalize(ref.startsWith('/') ? ref.slice(1) : path.posix.join(dir, ref)));
  }
  return refs;
}
const linkingFiles = (files) => files.filter((p) => /\.(html?|css)$/i.test(p));
function referencedAssets(files) {
  const refs = new Set();
  for (const f of linkingFiles(files)) for (const r of refsOf(f)) refs.add(r);
  return refs;
}

function slug(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'image';
}

// ---------- IPC ----------
function handle(name, fn) {
  ipcMain.handle(name, async (_e, ...args) => {
    try { return { ok: true, data: await fn(...args) }; } catch (err) { return { ok: false, error: err.message || String(err), status: err.status }; }
  });
}

handle('state', () => {
  const s = readState();
  return {
    owner: s.owner, repo: s.repo, branch: s.branch,
    hasToken: connected(s),
    method: s.method || 'token',
    tokenSaved: !!s.tokenEnc,
    sshPublicKey: s.sshPublicKey || '',
    hasWorkspace: walk().some((f) => /\.html?$/i.test(f)),
    dirty: !!s.dirty,
    lastSync: s.lastSync || null,
    lastPublish: s.lastPublish || null,
    workspaceUrl: pathToFileURL(WORKSPACE + path.sep).href,
    devWorkspace: !!wsArg,
  };
});

handle('settings:save', async ({ owner, repo, branch, method = 'token', token }) => {
  if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new Error('Secure storage is not available on this computer.');
  const cur = readState();
  const next = { owner: owner.trim(), repo: repo.trim(), branch: (branch || 'main').trim(), method: method === 'ssh' ? 'ssh' : 'token' };
  let secret, patch = {};
  if (next.method === 'ssh') {
    secret = await decrypt(cur.sshKeyEnc);
    if (!secret) throw new Error('Create an SSH key first.');
  } else {
    secret = token ? token.trim() : await getToken(cur);
    if (!secret) throw new Error('Please paste a GitHub token.');
    patch = { tokenEnc: await encrypt(secret) };
  }
  const info = await makeClient(next, secret).check();
  if (!info.canPush) {
    throw new Error(next.method === 'ssh'
      ? `This SSH key can read ${info.fullName} but cannot write to it. On GitHub, edit the deploy key and tick "Allow write access".`
      : `This token can read ${info.fullName} but cannot write to it. Give it "Contents: Read and write" permission.`);
  }
  const repoChanged = next.owner !== cur.owner || next.repo !== cur.repo || next.branch !== cur.branch;
  writeState({ ...next, ...patch, ...(repoChanged ? { baseCommitSha: null, baseFiles: null } : {}) });
  return info;
});

// Creates a new SSH key pair. The private key is stored encrypted; the public key is shown to paste into GitHub.
handle('ssh:generate', async () => {
  if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new Error('Secure storage is not available on this computer.');
  const { privateKey, publicKey } = generateKey('raaa-site-editor');
  writeState({ sshKeyEnc: await encrypt(privateKey), sshPublicKey: publicKey });
  return publicKey;
});

// The owner's own key: shown or saved only when they ask for it in Settings.
handle('ssh:private', async () => {
  const key = await decrypt(readState().sshKeyEnc);
  if (!key) throw new Error('No SSH key yet. Create one first.');
  return key;
});

// Saves the key pair as OpenSSH files: <name> (private, owner-only) and <name>.pub.
handle('ssh:export', async () => {
  const s = readState();
  const key = await decrypt(s.sshKeyEnc);
  if (!key || !s.sshPublicKey) throw new Error('No SSH key yet. Create one first.');
  // Dev only: skip the native dialog so automated tests can export.
  const r = !app.isPackaged && process.env.RAAA_TEST_SAVE ? { filePath: process.env.RAAA_TEST_SAVE } : await dialog.showSaveDialog(win, {
    title: 'Export SSH key',
    buttonLabel: 'Export',
    defaultPath: path.join(app.getPath('documents'), 'raaa-site-editor'),
    message: 'Saves the private key with this name, and the public key next to it with ".pub" added.',
  });
  if (r.canceled || !r.filePath) return null;
  const priv = r.filePath.replace(/\.pub$/i, '');
  fs.writeFileSync(priv, key, { mode: 0o600 });
  fs.chmodSync(priv, 0o600); // also when overwriting an existing file
  fs.writeFileSync(priv + '.pub', s.sshPublicKey + '\n');
  return { privatePath: priv, publicPath: priv + '.pub' };
});

handle('open:deployKeys', (owner, repo) => shell.openExternal(`https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/settings/keys/new`));

handle('download', async () => {
  const s = readState();
  const gh = await client(s);
  const head = await gh.head();
  const remote = managedOf(head.files);
  for (const [p, sha] of Object.entries(remote)) {
    const dest = ws(p);
    if (fs.existsSync(dest) && gitBlobSha(fs.readFileSync(dest)) === sha) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, await gh.blob(sha));
  }
  // Drop files a developer deleted on GitHub (only ones we previously downloaded).
  for (const p of Object.keys(s.baseFiles || {})) {
    if (!remote[p] && fs.existsSync(ws(p))) fs.unlinkSync(ws(p));
  }
  writeState({ baseCommitSha: head.commitSha, baseFiles: remote, dirty: false, lastSync: new Date().toISOString() });
  return true;
});

handle('files:list', () => walk().sort());

// Starter content for files created in the app.
function template(rel, { copyLayout = false } = {}) {
  const name = path.posix.basename(rel).replace(/\.[^.]+$/, '');
  const title = name.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  if (/\.css$/i.test(rel)) return `/* ${rel} */\n`;
  if (/\.js$/i.test(rel)) return `// ${rel}\n`;
  const css = fs.existsSync(ws('style.css')) ? `\n<link rel="stylesheet" href="${path.posix.relative(path.posix.dirname(rel), 'style.css')}">` : '';
  const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const { header, footer } = copyLayout ? layoutFromIndex(rel) : { header: '', footer: '' };
  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title data-edit="text" data-label="Browser tab title">${esc(title)}</title>${css}
</head>
<body>${header}
<main data-edit-section="Page content">
<section data-edit-group="Content"><div class="wrap">
<h1 data-edit="text" data-label="Title">${esc(title)}</h1>
<div data-edit-list="Paragraphs" data-item-label="Paragraph"><p data-edit="multiline" data-label="Paragraph">Write your text here.</p></div>
</div></section>
</main>${footer}
</body></html>
`;
}

// Copies <header> and <footer> from index.html so a new page matches the site,
// fixing relative links (e.g. "#/about" -> "index.html#/about", assets in subfolders).
function layoutFromIndex(rel) {
  let src = '';
  try { src = fs.readFileSync(ws('index.html'), 'utf8'); } catch { return { header: '', footer: '' }; }
  const dir = path.posix.dirname(rel);
  const fix = (html) => html.replace(/\b(href|src)="([^"]*)"/g, (m, attr, url) => {
    if (/^([a-z]+:|\/\/|\/|mailto:|tel:)/i.test(url) || (url.startsWith('#') && !url.startsWith('#/'))) return m;
    const target = url.startsWith('#/') ? 'index.html' + url : url;
    const [p, hash = ''] = target.split(/(?=#)/);
    return `${attr}="${path.posix.relative(dir, p) || p}${hash}"`;
  });
  const pick = (tag) => { const m = new RegExp(`<${tag}[\\s>][\\s\\S]*?</${tag}>`, 'i').exec(src); return m ? '\n' + fix(m[0]) : ''; };
  let footer = pick('footer');
  // The site footer fills in the year with a script; keep that working.
  if (/id="year"/.test(footer)) footer += '\n<script>document.getElementById("year").textContent=new Date().getFullYear();</script>';
  return { header: pick('header'), footer };
}

// Validates a repo-relative path typed by the user for a new or renamed file.
function cleanNewPath(rel) {
  rel = String(rel || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._\/-]*$/.test(rel) || rel.includes('..') || rel.includes('//') || rel.endsWith('/')) {
    throw new Error('Use letters, numbers, - _ . and / only, e.g. careers.html or css/careers.css');
  }
  if (!isManaged(rel)) throw new Error('That folder is reserved for the editor.');
  if (fs.existsSync(ws(rel))) throw new Error(`${rel} already exists.`);
  return rel;
}
// Files the owner may rename/delete: pages, styles, scripts and images – never the home page.
const PROTECTED = new Set(['index.html']);
function existingUserFile(rel) {
  if (!isManaged(rel) || !(EDITABLE.test(rel) || IMAGE.test(rel)) || !fs.existsSync(ws(rel))) throw new Error(`Cannot change ${rel}`);
  if (PROTECTED.has(rel)) throw new Error(`${rel} is the home page and cannot be renamed or deleted.`);
  return rel;
}

handle('file:create', (rel, opts = {}) => {
  rel = cleanNewPath(rel);
  if (!EDITABLE.test(rel)) throw new Error('The name must end in .html, .css or .js');
  const p = ws(rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, template(rel, opts));
  writeState({ dirty: true });
  return rel;
});

// Which pages/stylesheets link to `rel` (so the user knows what a rename/delete breaks).
handle('file:refs', (rel) => linkingFiles(walk()).filter((f) => f !== rel && refsOf(f).has(rel)));

handle('file:rename', (from, to) => {
  existingUserFile(from);
  to = cleanNewPath(to);
  if (path.posix.extname(to).toLowerCase() !== path.posix.extname(from).toLowerCase()) {
    throw new Error(`Keep the same ending (${path.posix.extname(from)}).`);
  }
  fs.mkdirSync(path.dirname(ws(to)), { recursive: true });
  fs.renameSync(ws(from), ws(to));
  // Moved to another folder: keep the file's own relative links pointing at the same files.
  const oldDir = path.posix.dirname(from), newDir = path.posix.dirname(to);
  if (oldDir !== newDir && /\.(html?|css)$/i.test(to)) {
    const fix = (url) => {
      if (!url || /^([a-z]+:|\/\/|\/|#|data:)/i.test(url)) return url;
      const [p, rest = ''] = url.split(/(?=[?#])/);
      return (path.posix.relative(newDir, path.posix.join(oldDir, p)) || path.posix.basename(p)) + rest;
    };
    const text = fs.readFileSync(ws(to), 'utf8')
      .replace(/\b(href|src)=(["'])([^"']*)\2/gi, (m, a, q, u) => `${a}=${q}${fix(u)}${q}`)
      .replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/gi, (m, q, u) => `url(${q}${fix(u)}${q})`);
    fs.writeFileSync(ws(to), text);
  }
  writeState({ dirty: true });
  return to;
});

// Moves the file to the computer's Trash/Recycle Bin; it is removed from the website on publish.
handle('file:delete', async (rel) => {
  existingUserFile(rel);
  await shell.trashItem(ws(rel));
  writeState({ dirty: true });
  return true;
});

handle('file:read', (rel) => fs.readFileSync(ws(rel), 'utf8'));

handle('file:write', (rel, text) => {
  if (!EDITABLE.test(rel) || !isManaged(rel)) throw new Error(`Not an editable file: ${rel}`);
  const p = ws(rel);
  if (fs.existsSync(p) && fs.readFileSync(p, 'utf8') === text) return false;
  fs.writeFileSync(p, text);
  writeState({ dirty: true });
  return true;
});

// Returns the chosen image's path relative to the page `fromFile` (e.g. "assets/photo.jpg").
handle('image:pick', async (fromFile = 'index.html') => {
  // Dev only: skip the native dialog so automated tests can add a photo.
  const r = !app.isPackaged && process.env.RAAA_TEST_PICK ? { filePaths: [process.env.RAAA_TEST_PICK] } : await dialog.showOpenDialog(win, {
    title: 'Choose a photo',
    properties: ['openFile'],
    filters: [{ name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'svg'] }],
  });
  if (r.canceled || !r.filePaths[0]) return null;
  const src = r.filePaths[0];
  let ext = path.extname(src).toLowerCase();
  let buf = fs.readFileSync(src);

  // Shrink large camera photos so the website stays fast.
  const img = ext === '.svg' ? null : nativeImage.createFromBuffer(buf);
  if (img && !img.isEmpty()) {
    const { width, height } = img.getSize();
    if (Math.max(width, height) > MAX_IMAGE_PX) {
      const resized = width >= height ? img.resize({ width: MAX_IMAGE_PX, quality: 'best' }) : img.resize({ height: MAX_IMAGE_PX, quality: 'best' });
      if (ext === '.png') buf = resized.toPNG();
      else { buf = resized.toJPEG(85); ext = '.jpg'; }
    }
  }

  fs.mkdirSync(ws('assets'), { recursive: true });
  const base = slug(path.basename(src, path.extname(src)));
  const sha = gitBlobSha(buf);
  let rel;
  for (let i = 1; ; i++) {
    rel = `assets/${base}${i > 1 ? '-' + i : ''}${ext}`;
    if (!fs.existsSync(ws(rel))) { fs.writeFileSync(ws(rel), buf); break; }
    if (gitBlobSha(fs.readFileSync(ws(rel))) === sha) break; // same photo already there
  }
  return path.posix.relative(path.posix.dirname(fromFile), rel);
});

// Local edits since the last download/publish, compared with the file versions recorded then (no network).
// Only files Publish would send: pages/code, plus assets some page or stylesheet links to.
function localChanges(s = readState()) {
  const base = s.baseFiles || {};
  const files = walk();
  const assets = referencedAssets(files);
  const out = [];
  for (const p of files) {
    const isPageOrCode = TEXT.test(p) && !p.startsWith('assets/');
    if (!isPageOrCode && !assets.has(p)) continue;
    const buf = fs.readFileSync(ws(p));
    if (gitBlobSha(buf) !== base[p]) out.push({ path: p, status: base[p] ? 'modified' : 'added', buf });
  }
  // Files downloaded earlier that were renamed or deleted here are removed from the website.
  const local = new Set(files);
  for (const p of Object.keys(base)) if (!local.has(p)) out.push({ path: p, status: 'deleted', buf: null });
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

handle('changes:list', () => {
  const s = readState();
  if (!s.baseCommitSha) return { synced: false, changes: [] };
  return { synced: true, baseCommitSha: s.baseCommitSha, changes: localChanges(s).map(({ path: p, status }) => ({ path: p, status, image: IMAGE.test(p) })) };
});

// Before/after content of one changed file. Text as strings; images as data: URLs.
handle('changes:diff', async (p) => {
  const s = readState();
  const baseSha = (s.baseFiles || {})[p];
  const before = baseSha ? await (await client(s)).blob(baseSha) : null;
  const after = fs.existsSync(ws(p)) ? fs.readFileSync(ws(p)) : null;
  if (IMAGE.test(p) && !/\.svg$/i.test(p)) return { image: true, before: dataUrl(p, before), after: dataUrl(p, after) };
  return { image: false, before: before ? Buffer.from(before).toString('utf8') : null, after: after ? after.toString('utf8') : null };
});

function dataUrl(p, buf) {
  if (!buf) return null;
  const mime = `image/${path.extname(p).slice(1).toLowerCase().replace('jpg', 'jpeg').replace('ico', 'x-icon')}`;
  return `data:${mime};base64,${Buffer.from(buf).toString('base64')}`;
}

// ---------- all files on GitHub (view only) ----------
// Every file in the branch, including editor/ and dotfiles that the app never downloads.
handle('remote:tree', async () => {
  const head = await (await client()).head();
  return {
    commitSha: head.commitSha,
    files: Object.entries(head.files).map(([p, sha]) => ({ path: p, sha, site: isManaged(p) })).sort((a, b) => a.path.localeCompare(b.path)),
  };
});

const VIEW_LIMIT = 2 * 1024 * 1024;
handle('remote:read', async (p, sha) => {
  const buf = await (await client()).blob(sha);
  if (IMAGE.test(p) && !/\.svg$/i.test(p)) return { kind: 'image', url: dataUrl(p, buf), size: buf.length };
  // Treat as text unless it has NUL bytes in the first 8 KB (same heuristic git uses).
  if (buf.length > VIEW_LIMIT || buf.subarray(0, 8192).includes(0)) return { kind: 'binary', size: buf.length };
  return { kind: 'text', text: buf.toString('utf8'), size: buf.length };
});

// Commits local changes on top of the current GitHub branch. paths: only these files (default: all changes).
// Files changed on GitHub but not here are left as they are on GitHub.
handle('publish', async ({ force = false, message, paths } = {}) => {
  const s = readState();
  if (!s.baseCommitSha) throw new Error('Download the website first.');
  const gh = await client(s);
  const head = await gh.head();
  const base = s.baseFiles || {};

  const pick = paths ? new Set(paths) : null;
  const changes = localChanges(s)
    .filter((c) => !pick || pick.has(c.path))
    // Already identical on GitHub (e.g. someone made the same change there): nothing to send.
    .filter((c) => (c.buf ? gitBlobSha(c.buf) !== head.files[c.path] : !!head.files[c.path]));

  if (!force) {
    const changedRemotely = changes.map((c) => c.path).filter((p) => head.files[p] !== base[p]);
    if (changedRemotely.length) {
      const e = new Error(`These files were changed on GitHub since you last downloaded: ${changedRemotely.join(', ')}.`);
      e.status = 'conflict';
      throw e;
    }
  }

  // Record the published versions; anything not published keeps its old base, so it stays in Changes.
  const nextBase = { ...base };
  for (const c of localChanges(s).filter((c) => !pick || pick.has(c.path))) {
    if (c.buf) nextBase[c.path] = gitBlobSha(c.buf); else delete nextBase[c.path];
  }

  if (!changes.length) {
    writeState({ baseFiles: nextBase, dirty: localChanges({ ...s, baseFiles: nextBase }).length > 0 });
    return { commitSha: null, changed: [] };
  }

  const summary = changes.map((c) => (c.buf ? c.path : `delete ${c.path}`)).join(', ');
  const commitSha = await gh.commit(head.commitSha, head.treeSha, changes, (message && message.trim()) || `Update website (${summary})`.slice(0, 200));
  writeState({
    baseCommitSha: commitSha, baseFiles: nextBase, lastPublish: new Date().toISOString(),
    dirty: localChanges({ ...s, baseFiles: nextBase }).length > 0,
  });
  return { commitSha, changed: changes.map((c) => c.path), deleted: changes.filter((c) => !c.buf).map((c) => c.path) };
});

function managedOf(files) { return Object.fromEntries(Object.entries(files).filter(([p]) => isManaged(p))); }

handle('open:site', () => {
  const s = readState();
  let host = '';
  try { host = fs.readFileSync(ws('CNAME'), 'utf8').trim(); } catch { /* no custom domain */ }
  return shell.openExternal(`https://${host || `${s.owner}.github.io`}`);
});

handle('open:tokenHelp', () => shell.openExternal('https://github.com/settings/personal-access-tokens/new'));

// ---------- window ----------
let win;
function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1000,
    minHeight: 640,
    title: 'RAAA Site Editor',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.loadFile(path.join(__dirname, 'ui', 'index.html'));
  // Links clicked inside the preview open in the real browser, not in the app.
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
}

app.whenReady().then(() => {
  fs.mkdirSync(WORKSPACE, { recursive: true });
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
