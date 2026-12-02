'use strict';
/* global Fields, CM */

const $ = (id) => document.getElementById(id);
let state = null;        // from main process
let files = [];          // editable files in the workspace
let file = null;         // current file (repo-relative)
let text = '';           // current file contents (source of truth for both tabs)
let doc = null;          // parsed HTML for the form tab (null when stale)
let sectionIdx = 0;
let mode = 'form';       // 'form' | 'code'
let lastPage = 'index.html';
let saveTimer = null;
let cm = null;           // CodeMirror view
let cmFile = null;

const isHtml = (f) => /\.html?$/i.test(f || '');

// ---------- small DOM helper (never uses innerHTML for content) ----------
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  return el;
}

// ---------- api wrapper ----------
async function call(fn, ...args) {
  const r = await window.api[fn](...args);
  if (!r.ok) { const e = new Error(r.error); e.status = r.status; throw e; }
  return r.data;
}
function toast(msg, isError = false, ms = 4000) {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast' + (isError ? ' error' : '');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.add('hidden'), isError ? 9000 : ms);
}
async function busy(label, fn) {
  $('busy-text').textContent = label;
  $('busy').classList.remove('hidden');
  try { return await fn(); } finally { $('busy').classList.add('hidden'); }
}

// ---------- status ----------
function fmt(iso) { return iso ? new Date(iso).toLocaleString() : 'never'; }
function renderStatus() {
  const s = $('status');
  if (!state.hasWorkspace) { s.textContent = ''; return; }
  s.className = 'status' + (state.dirty ? ' dirty' : '');
  s.textContent = state.dirty ? 'You have changes that are not published yet' : `Up to date · last published ${fmt(state.lastPublish)}`;
  if (state.devWorkspace) s.textContent += ' · DEV workspace';
}

// ---------- saving & preview ----------
function setText(next) {
  if (next === text) return;
  text = next;
  state.dirty = true;
  renderStatus();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, 400);
}
// Called after any change made through the form.
function formChanged() { setText(Fields.serialize(doc, text)); }

async function flush() {
  clearTimeout(saveTimer);
  saveTimer = null;
  try { await call('writeFile', file, text); refreshPreview(); } catch (e) { toast('Could not save: ' + e.message, true); }
}

let previewKey = null;
let keepScroll = 0;
function currentRoute() {
  if (!isHtml(file) || !doc) return '';
  const sec = Fields.sections(doc)[sectionIdx];
  return (sec && sec.route) || '';
}
function refreshPreview() {
  const page = isHtml(file) ? file : lastPage;
  if (!page) return;
  const route = currentRoute();
  const key = page + route;
  const frame = $('preview');
  // Keep the preview where the user was looking when only the content changed.
  keepScroll = 0;
  if (previewKey === key) { try { keepScroll = frame.contentWindow.scrollY; } catch { /* not loaded */ } }
  previewKey = key;
  frame.src = `${state.workspaceUrl}${page}?t=${Date.now()}${route}`;
}
$('preview').addEventListener('load', () => {
  const y = keepScroll;
  // The site scrolls to top on load; override it once that has started.
  setTimeout(() => { try { $('preview').contentWindow.scrollTo({ top: y, behavior: 'instant' }); } catch { /* ignore */ } }, 30);
});
const assetUrl = (src) => { try { return new URL(src, state.workspaceUrl + file).href + '?v=' + Date.now(); } catch { return ''; } };

// ---------- form tab ----------
function inputFor(el, onAfter) {
  const k = Fields.kind(el);
  const multi = k === 'multiline' || /^attr:(content|alt|title)$/.test(k) && Fields.get(el).length > 60;
  const onInput = (e) => { Fields.set(el, e.target.value); formChanged(); if (onAfter) onAfter(); };
  return multi
    ? h('textarea', { rows: Math.min(8, Math.max(2, Fields.get(el).split('\n').length + 1)), value: Fields.get(el), oninput: onInput })
    : h('input', { type: k === 'email' ? 'email' : 'text', value: Fields.get(el), oninput: onInput });
}

function imageField(el) {
  const img = h('img', { src: assetUrl(Fields.get(el)), alt: '' });
  const p = h('div', { class: 'path' }, Fields.get(el) || 'No photo');
  const alt = h('input', { type: 'text', value: el.getAttribute('alt') || '', placeholder: 'Describe the photo', oninput: (e) => { el.setAttribute('alt', e.target.value); formChanged(); } });
  return h('div', {},
    h('div', { class: 'image' }, img,
      h('div', {}, h('button', { type: 'button', class: 'small', onclick: async () => {
        try {
          const rel = await call('pickImage', file);
          if (!rel) return;
          Fields.set(el, rel);
          formChanged();
          await flush();
          img.src = assetUrl(rel);
          p.textContent = rel;
        } catch (e) { toast('Could not add photo: ' + e.message, true); }
      } }, 'Change photo…'), p)),
    h('div', { class: 'label sub' }, 'Photo description (for search engines & blind users)'), alt);
}

function fieldRow(el, onAfter) {
  return h('div', { class: 'field' },
    h('label', {}, Fields.label(el)),
    Fields.kind(el) === 'image' ? imageField(el) : inputFor(el, onAfter));
}

function listBlock(list) {
  const items = Fields.listItems(list);
  const itemLabel = list.getAttribute('data-item-label') || 'Item';
  const wrap = h('div', { class: 'field' }, h('label', {}, Fields.label(list)));
  items.forEach((item, i) => {
    const nameEl = h('span', { class: 'name' }, Fields.itemTitle(item, i, list));
    const fields = Fields.itemFields(item);
    const box = h('div', { class: 'item' + (fields.length === 1 && Fields.kind(fields[0]) !== 'image' ? ' compact' : '') },
      h('div', { class: 'item-head' }, nameEl,
        h('button', { type: 'button', class: 'small', title: 'Move up', disabled: i === 0, onclick: () => { Fields.moveItem(list, i, -1); formChanged(); renderForm(); } }, '↑'),
        h('button', { type: 'button', class: 'small', title: 'Move down', disabled: i === items.length - 1, onclick: () => { Fields.moveItem(list, i, 1); formChanged(); renderForm(); } }, '↓'),
        h('button', { type: 'button', class: 'small danger', disabled: items.length === 1, title: items.length === 1 ? 'The last item cannot be removed' : 'Remove', onclick: () => {
          if (!confirm(`Remove "${nameEl.textContent}"?`)) return;
          Fields.removeItem(list, i); formChanged(); renderForm();
        } }, 'Remove')));
    const updateName = () => { nameEl.textContent = Fields.itemTitle(item, i, list); };
    for (const f of fields) box.append(fieldRow(f, updateName));
    wrap.append(box);
  });
  wrap.append(h('button', { type: 'button', class: 'add', onclick: () => {
    Fields.addItem(list); formChanged(); renderForm();
    toast(`Added a copy of the last ${itemLabel.toLowerCase()} – edit it below.`);
    const items2 = document.querySelectorAll('.item');
    if (items2.length) items2[items2.length - 1].scrollIntoView({ behavior: 'smooth', block: 'center' });
  } }, `+ Add ${itemLabel.toLowerCase()}`));
  return wrap;
}

function renderForm() {
  const form = $('form');
  const scroll = form.scrollTop;
  form.replaceChildren();
  if (!isHtml(file)) {
    form.append(h('div', { class: 'note' }, 'Stylesheets can only be edited in the “Raw code” tab.'));
    return;
  }
  const secs = Fields.sections(doc);
  if (!secs.length) {
    form.append(h('div', { class: 'note' },
      h('b', {}, 'No easy-edit fields on this page yet.'), h('br'),
      'Use the “Raw code” tab, or ask the developer to mark editable parts with data-edit attributes.'));
    return;
  }
  const sec = secs[Math.min(sectionIdx, secs.length - 1)];
  let box = null, current = null;
  for (const el of sec.items) {
    const g = Fields.groupOf(el);
    if (!box || g !== current) {
      current = g;
      box = h('div', { class: 'group' }, g ? h('h3', {}, g) : null);
      form.append(box);
    }
    box.append(el.hasAttribute('data-edit-list') ? listBlock(el) : fieldRow(el));
  }
  form.scrollTop = scroll;
}

// ---------- code tab ----------
function showCode() {
  const host = $('code');
  if (cm && cmFile === file && cm.state.doc.toString() === text) return;
  if (cm) cm.destroy();
  cmFile = file;
  cm = new CM.EditorView({
    parent: host,
    state: CM.EditorState.create({
      doc: text,
      extensions: [
        CM.basicSetup,
        CM.keymap.of([CM.indentWithTab]),
        isHtml(file) ? CM.html() : /\.js$/i.test(file) ? CM.javascript() : CM.css(),
        CM.EditorView.lineWrapping,
        CM.EditorView.updateListener.of((u) => {
          if (!u.docChanged) return;
          doc = null; // form must re-read the page
          setText(u.state.doc.toString());
        }),
      ],
    }),
  });
}

// ---------- sidebar ----------
// ---------- file explorer ----------
const isText = (f) => /\.(html?|css|js)$/i.test(f || '');
const isImage = (f) => /\.(png|jpe?g|webp|gif|svg|ico|avif)$/i.test(f || '');
const expanded = new Set(['']); // open folders ('' = root)
function fileIcon(f) {
  if (isHtml(f)) return '📄';
  if (/\.css$/i.test(f)) return '🎨';
  if (/\.js$/i.test(f)) return '📜';
  if (isImage(f)) return '🖼️';
  return '·';
}
function buildTree(paths) {
  const root = { dirs: new Map(), files: [] };
  for (const p of paths) {
    const parts = p.split('/');
    let node = root;
    for (const dir of parts.slice(0, -1)) {
      if (!node.dirs.has(dir)) node.dirs.set(dir, { dirs: new Map(), files: [] });
      node = node.dirs.get(dir);
    }
    node.files.push(p);
  }
  return root;
}
function renderTree(node, prefix, depth) {
  const out = [];
  const pad = { style: `padding-left:${10 + depth * 14}px` };
  for (const [name, child] of [...node.dirs].sort(([a], [b]) => a.localeCompare(b))) {
    const key = prefix + name + '/';
    const open = expanded.has(key);
    out.push(h('button', { class: 'nav-btn tree-dir', ...pad, title: key, onclick: () => { open ? expanded.delete(key) : expanded.add(key); renderSidebar(); } },
      h('span', { class: 'twisty' }, open ? '▾' : '▸'), h('span', { class: 'ficon' }, '📁'), name));
    if (open) out.push(...renderTree(child, key, depth + 1));
  }
  // index.html first, then alphabetical
  const filesSorted = node.files.sort((a, b) => (a === 'index.html' ? -1 : b === 'index.html' ? 1 : a.localeCompare(b)));
  for (const f of filesSorted) {
    const openable = isText(f) || isImage(f);
    out.push(h('button', {
      class: 'nav-btn tree-file' + (f === file ? ' active' : '') + (openable ? '' : ' muted-file'),
      ...pad, title: openable ? f : `${f} – cannot be edited in the app`, disabled: !openable,
      onclick: () => (isImage(f) ? openImage(f) : openFile(f)),
    }, h('span', { class: 'twisty' }), h('span', { class: 'ficon' }, fileIcon(f)), f.split('/').pop()));
  }
  return out;
}

function renderSidebar() {
  $('files').replaceChildren(...renderTree(buildTree(files), '', 0));
  const secs = isHtml(file) && mode === 'form' && doc ? Fields.sections(doc) : [];
  $('sections-title').classList.toggle('hidden', !secs.length);
  $('sections').replaceChildren(...secs.map((s, i) => h('button', {
    class: 'nav-btn sub' + (i === sectionIdx ? ' active' : ''),
    onclick: () => { sectionIdx = i; $('form').scrollTop = 0; renderSidebar(); renderForm(); refreshPreview(); },
  }, s.label)));
}

function setMode(m) {
  mode = m;
  $('tab-form').classList.toggle('active', m === 'form');
  $('tab-code').classList.toggle('active', m === 'code');
  $('form').classList.toggle('hidden', m !== 'form');
  $('code').classList.toggle('hidden', m !== 'code');
  $('layout').classList.toggle('wide', m === 'code');
  if (m === 'form' && isHtml(file) && !doc) doc = Fields.parse(text);
  if (m === 'form') renderForm(); else showCode();
  renderSidebar();
}
$('tab-form').onclick = () => setMode('form');
$('tab-code').onclick = () => setMode('code');

function revealInTree(f) {
  const parts = f.split('/');
  for (let i = 1; i < parts.length; i++) expanded.add(parts.slice(0, i).join('/') + '/');
}

async function openFile(f) {
  if (saveTimer) await flush();
  file = f;
  text = await call('readFile', f);
  doc = isHtml(f) ? Fields.parse(text) : null;
  if (isHtml(f)) lastPage = f;
  sectionIdx = 0;
  revealInTree(f);
  $('file-name').textContent = f;
  updateFileButtons();
  $('tab-form').disabled = !isHtml(f);
  $('tab-code').disabled = false;
  setMode(isHtml(f) ? mode : 'code');
  refreshPreview();
}

// Images are view-only; they are replaced through "Change photo…" on a page.
async function openImage(f) {
  if (saveTimer) await flush();
  file = f; doc = null; text = '';
  revealInTree(f);
  $('file-name').textContent = f;
  updateFileButtons();
  $('tab-form').disabled = true;
  $('tab-code').disabled = true;
  mode = 'form';
  $('form').classList.remove('hidden');
  $('code').classList.add('hidden');
  $('layout').classList.remove('wide');
  const img = h('img', { class: 'viewer-img', src: `${state.workspaceUrl}${f}?v=${Date.now()}`, alt: '' });
  const info = h('div', { class: 'muted small' });
  img.onload = () => { info.textContent = `${img.naturalWidth} × ${img.naturalHeight} px`; };
  $('form').replaceChildren(h('div', { class: 'group' }, h('h3', {}, f.split('/').pop()), img, info,
    h('p', { class: 'muted small' }, 'To use a different photo on a page, open the page and click “Change photo…”.')));
  renderSidebar();
}

// ---------- new file ----------
const NEW_TYPES = {
  html: { ext: '.html', hint: 'A new web page with an editable title and text. Link to it from the menu of your other pages in the Raw tab.' },
  css: { ext: '.css', hint: 'A new stylesheet. Add <link rel="stylesheet" href="…"> to the pages that should use it.' },
  js: { ext: '.js', hint: 'A new script. Add <script src="…"></script> to the pages that should use it.' },
};
function openNewFile() {
  const f = $('new-form');
  f.reset();
  f.folder.replaceChildren(...['', ...new Set(files.filter((p) => p.includes('/')).map((p) => p.slice(0, p.lastIndexOf('/'))))]
    .sort().map((d) => h('option', { value: d }, d ? d + '/' : '(top level)')));
  updateNewHint();
  $('new-error').textContent = '';
  $('new-file').showModal();
  f.filename.focus();
}
function newPath() {
  const f = $('new-form');
  const t = NEW_TYPES[f.type.value];
  let name = f.filename.value.trim().toLowerCase().replace(/\s+/g, '-');
  if (name && !name.toLowerCase().endsWith(t.ext)) name = name.replace(/\.(html?|css|js)$/i, '') + t.ext;
  return (f.folder.value ? f.folder.value + '/' : '') + name;
}
function updateNewHint() {
  const f = $('new-form');
  $('new-hint').textContent = NEW_TYPES[f.type.value].hint;
  $('new-layout-row').classList.toggle('hidden', f.type.value !== 'html' || !files.includes('index.html'));
  $('new-path').textContent = f.filename.value.trim() ? 'Will create: ' + newPath() : '';
}
$('new-form').addEventListener('input', updateNewHint);
$('new-cancel').onclick = () => $('new-file').close();
$('btn-new').onclick = () => openNewFile();
$('new-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('new-error').textContent = '';
  try {
    if (!e.target.filename.value.trim()) throw new Error('Please type a file name.');
    const rel = await call('createFile', newPath(), { copyLayout: e.target.type.value === 'html' && e.target.layout.checked });
    $('new-file').close();
    state.dirty = true; renderStatus();
    files = await call('listFiles');
    if (isHtml(rel)) mode = 'form';
    await openFile(rel);
    // Jump straight to the new page's own content.
    if (isHtml(rel) && doc && Fields.sections(doc).length > 1) { sectionIdx = 1; renderSidebar(); renderForm(); }
    toast(`Created ${rel}. It goes live when you publish.`);
  } catch (err) { $('new-error').textContent = err.message; }
});

// ---------- rename & delete ----------
const PROTECTED = ['index.html'];
function updateFileButtons() {
  const locked = !file || PROTECTED.includes(file);
  for (const id of ['btn-rename', 'btn-delete']) {
    $(id).disabled = locked;
    $(id).title = locked ? 'The home page cannot be renamed or deleted' : id === 'btn-rename' ? 'Rename or move this file' : 'Delete this file';
  }
}
const refsNote = (refs, verb) => refs.length
  ? `Linked from: ${refs.join(', ')}. After you ${verb} it, update those links in the Raw code tab, or they will break.`
  : '';

async function afterFileGone(open) {
  files = await call('listFiles');
  state.dirty = true; renderStatus();
  if (open) return (isImage(open) ? openImage(open) : openFile(open));
  file = null; cm && cm.destroy(); cm = null;
  await openFile(lastPage && files.includes(lastPage) ? lastPage : 'index.html');
}

$('btn-rename').onclick = async () => {
  if (saveTimer) await flush();
  const f = $('rename-form');
  f.to.value = file;
  $('rename-error').textContent = '';
  $('rename-warn').textContent = refsNote(await call('fileRefs', file), 'rename');
  $('rename-file').showModal();
  // Select just the name, not the folder or extension.
  const start = file.lastIndexOf('/') + 1, dot = file.lastIndexOf('.');
  f.to.focus(); f.to.setSelectionRange(start, dot > start ? dot : file.length);
};
$('rename-cancel').onclick = () => $('rename-file').close();
$('rename-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('rename-error').textContent = '';
  const to = e.target.to.value.trim().toLowerCase().replace(/\s+/g, '-');
  if (to === file) { $('rename-file').close(); return; }
  try {
    const from = file;
    const rel = await call('renameFile', from, to);
    $('rename-file').close();
    if (lastPage === from) lastPage = rel;
    await afterFileGone(rel);
    toast(`Renamed ${from} to ${rel}. The change goes live when you publish.`);
  } catch (err) { $('rename-error').textContent = err.message; }
});

$('btn-delete').onclick = async () => {
  if (saveTimer) await flush();
  const target = file;
  const note = refsNote(await call('fileRefs', target), 'delete');
  if (!confirm(`Delete ${target}?\n\nIt goes to the Trash on this computer and is removed from the website when you publish.${note ? '\n\n' + note : ''}`)) return;
  try {
    await call('deleteFile', target);
    if (lastPage === target) lastPage = 'index.html';
    await afterFileGone(null);
    toast(`Deleted ${target}. It is removed from the website when you publish.`);
  } catch (err) { toast('Could not delete: ' + err.message, true); }
};

// ---------- load ----------
async function reload() {
  state = await call('state');
  $('empty').classList.toggle('hidden', state.hasWorkspace);
  renderStatus();
  if (!state.hasWorkspace) return;
  files = await call('listFiles');
  const keep = files.includes(file) && isText(file) ? file : files.find((f) => f === 'index.html') || files.find(isHtml) || files.find(isText);
  cm && cm.destroy(); cm = null;
  if (keep) await openFile(keep);
}

// ---------- settings ----------
function renderAuth() {
  const f = $('settings-form');
  const ssh = f.method.value === 'ssh';
  $('auth-token').classList.toggle('hidden', ssh);
  $('auth-ssh').classList.toggle('hidden', !ssh);
  const key = state.sshPublicKey;
  $('ssh-key-box').classList.toggle('hidden', !key);
  $('ssh-none').classList.toggle('hidden', !!key);
  $('ssh-public').value = key;
  $('ssh-generate').textContent = key ? 'Create a new key instead…' : 'Create SSH key';
  $('ssh-generate').className = key ? 'small ghost' : 'small primary';
}
function openSettings(force = false) {
  const f = $('settings-form');
  f.owner.value = state.owner; f.repo.value = state.repo; f.branch.value = state.branch; f.token.value = '';
  f.method.value = state.method;
  renderAuth();
  $('token-hint').textContent = state.tokenSaved ? '(saved – leave empty to keep it)' : '';
  $('settings-error').textContent = '';
  $('settings-cancel').classList.toggle('hidden', force);
  $('settings').showModal();
}
$('settings').addEventListener('cancel', (e) => { if (!state.hasToken && !state.hasWorkspace) e.preventDefault(); });
$('settings-cancel').onclick = () => $('settings').close();
$('token-help').onclick = (e) => { e.preventDefault(); window.api.openTokenHelp(); };
for (const r of document.querySelectorAll('#settings-form [name=method]')) r.addEventListener('change', () => { $('settings-error').textContent = ''; renderAuth(); });
$('ssh-generate').onclick = async () => {
  if (state.sshPublicKey && !confirm('Create a new SSH key?\n\nThe current key stops working in this app. You will need to add the new public key on GitHub (and can delete the old deploy key there).')) return;
  try { state.sshPublicKey = await call('generateSshKey'); renderAuth(); $('ssh-public').select(); } catch (e) { $('settings-error').textContent = e.message; }
};
$('ssh-copy').onclick = (e) => { e.preventDefault(); navigator.clipboard.writeText(state.sshPublicKey).then(() => toast('Public key copied.')); };
$('deploy-keys').onclick = (e) => { e.preventDefault(); const f = $('settings-form'); window.api.openDeployKeys(f.owner.value.trim(), f.repo.value.trim()); };
$('settings-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  $('settings-error').textContent = '';
  $('settings-save').disabled = true;
  try {
    await call('saveSettings', { owner: f.owner.value, repo: f.repo.value, branch: f.branch.value, method: f.method.value, token: f.token.value });
    $('settings').close();
    state = await call('state');
    toast('Connected to GitHub.');
    if (!state.hasWorkspace) await download(true);
  } catch (err) {
    $('settings-error').textContent = err.message;
  } finally { $('settings-save').disabled = false; }
});

// ---------- actions ----------
async function download(skipConfirm = false) {
  if (!skipConfirm && state.dirty && !confirm('You have changes that are not published.\nDownloading will replace them with what is on the website. Continue?')) return;
  try {
    await busy('Downloading the website…', () => call('download'));
    await reload();
    toast('Loaded the latest website.');
  } catch (e) { toast('Download failed: ' + e.message, true); }
}

async function publish() {
  if (saveTimer) await flush();
  if (!confirm('Publish your changes to the live website?')) return;
  const run = (force) => busy('Publishing…', () => call('publish', { force }));
  try {
    let r;
    try { r = await run(false); } catch (e) {
      if (e.status !== 'conflict') throw e;
      if (!confirm(e.message + '\n\nPublish anyway? This replaces those changes with yours.')) return;
      r = await run(true);
    }
    state = await call('state');
    renderStatus();
    toast(r.changed.length ? `Published ${r.changed.length - r.deleted.length} file(s)${r.deleted.length ? `, removed ${r.deleted.length}` : ''}! The website updates in about 1–2 minutes.` : 'Nothing to publish – the website is already up to date.', false, 7000);
  } catch (e) { toast('Publish failed: ' + e.message, true); }
}

$('btn-settings').onclick = () => openSettings();
$('btn-download').onclick = () => (state.hasToken ? download() : openSettings(true));
$('btn-publish').onclick = () => (state.hasToken ? publish() : openSettings(true));
$('btn-site').onclick = () => window.api.openSite();

// Without a token the editor still works on the local copy; only Download/Publish need GitHub.
reload().then(() => { if (!state.hasToken) openSettings(!state.hasWorkspace); }).catch((e) => toast(e.message, true));
