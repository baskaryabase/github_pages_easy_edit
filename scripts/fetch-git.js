'use strict';
// Downloads the portable git builds used by dugite (desktop/dugite-native) for each platform we ship,
// verifies their checksums and strips parts the editor never uses (credential manager, git-lfs).
// Result: vendor-git/<platform>-<arch>/, copied into the installer as resources/git.
//
//   node scripts/fetch-git.js                 -> darwin-arm64, darwin-x64, win32-x64
//   node scripts/fetch-git.js darwin-arm64    -> just one

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'vendor-git');
const manifest = require(path.join(ROOT, 'node_modules/dugite/script/embedded-git.json'));
const targets = process.argv.slice(2).length ? process.argv.slice(2) : ['darwin-arm64', 'darwin-x64', 'win32-x64'];

// Git Credential Manager (.NET) and git-lfs ship inside git-core; the editor authenticates with its own SSH key.
const UNUSED = /^(git-credential-manager|git-lfs|scalar|gcmcore|Atlassian\.|Avalonia|GitHub\.|GitLab\.|HarfBuzzSharp|MicroCom\.|Microsoft\.|SkiaSharp|System\.|Tmds\.|WindowsBase|netstandard|mscorlib|createdump|lib(Avalonia|HarfBuzz|Skia|System\.|clr|coreclr|hostfxr|hostpolicy|mscordaccore|mscordbi)|NOTICE|uninstall|(cs|de|es|fr|it|ja|ko|pl|pt-BR|ru|tr|zh-Hans|zh-Hant)$)/;

function prune(dir) {
  for (const sub of ['libexec/git-core', 'mingw64/libexec/git-core', 'clangarm64/libexec/git-core', 'ucrt64/libexec/git-core', 'mingw64/bin', 'ucrt64/bin', 'bin', 'cmd']) {
    const d = path.join(dir, sub);
    if (!fs.existsSync(d)) continue;
    for (const name of fs.readdirSync(d)) if (UNUSED.test(name)) fs.rmSync(path.join(d, name), { recursive: true, force: true });
  }
}

async function fetchOne(key) {
  const entry = manifest[key];
  if (!entry) throw new Error(`No git build for ${key}`);
  const dest = path.join(OUT, key);
  const stamp = path.join(dest, '.version');
  if (fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === entry.checksum) { console.log(`${key}: up to date`); return; }

  const cache = path.join(OUT, '.cache');
  fs.mkdirSync(cache, { recursive: true });
  const file = path.join(cache, entry.name);
  if (!fs.existsSync(file)) {
    console.log(`${key}: downloading ${entry.url}`);
    const res = await fetch(entry.url);
    if (!res.ok) throw new Error(`${entry.url}: HTTP ${res.status}`);
    fs.writeFileSync(file + '.part', Buffer.from(await res.arrayBuffer()));
    fs.renameSync(file + '.part', file);
  }
  const sum = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (sum !== entry.checksum) { fs.rmSync(file); throw new Error(`${key}: checksum mismatch`); }

  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  execFileSync('tar', ['-xzf', file, '-C', dest]);
  prune(dest);
  fs.writeFileSync(stamp, entry.checksum);
  console.log(`${key}: ready`);
}

(async () => {
  for (const t of targets) await fetchOne(t);
})().catch((e) => { console.error(e.message); process.exit(1); });
