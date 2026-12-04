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
  try { await call('writeFile', file, text); refreshPreview(); scheduleChanges(); } catch (e) { toast('Could not save: ' + e.message, true); }
}

let previewKey = null;
let keepScroll = 0;
function currentRoute() {
  if (!isHtml(file) || !doc) return '';
  const sec = Fields.sections(doc)[sectionIdx];
  return (sec && sec.route) || '';
}
function refreshPreview() {
  if (relSel) return; // showing a release; the local copy comes back with "Back to your version"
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
// opts.open: Set of expanded folder keys; opts.rerender(); opts.fileButton(f, pad) -> element.
function renderTree(node, prefix, depth, opts = explorerTree) {
  const out = [];
  const pad = { style: `padding-left:${10 + depth * 14}px` };
  for (const [name, child] of [...node.dirs].sort(([a], [b]) => a.localeCompare(b))) {
    const key = prefix + name + '/';
    const open = opts.open.has(key);
    out.push(h('button', { class: 'nav-btn tree-dir' + (opts.dirClass ? opts.dirClass(key) : ''), ...pad, title: key, onclick: () => { open ? opts.open.delete(key) : opts.open.add(key); opts.rerender(); } },
      h('span', { class: 'twisty' }, open ? '▾' : '▸'), h('span', { class: 'ficon' }, '📁'), name));
    if (open) out.push(...renderTree(child, key, depth + 1, opts));
  }
  // index.html first, then alphabetical
  const filesSorted = node.files.sort((a, b) => (a === 'index.html' ? -1 : b === 'index.html' ? 1 : a.localeCompare(b)));
  for (const f of filesSorted) out.push(opts.fileButton(f, pad));
  return out;
}
const explorerTree = {
  open: expanded,
  rerender: () => renderSidebar(),
  fileButton: (f, pad) => {
    const openable = isText(f) || isImage(f);
    return h('button', {
      class: 'nav-btn tree-file' + (f === file ? ' active' : '') + (openable ? '' : ' muted-file'),
      ...pad, title: openable ? f : `${f} – cannot be edited in the app`, disabled: !openable,
      onclick: () => (isImage(f) ? openImage(f) : openFile(f)),
    }, h('span', { class: 'twisty' }), h('span', { class: 'ficon' }, fileIcon(f)), f.split('/').pop());
  },
};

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
  hideDiff();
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
  hideDiff();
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
    scheduleChanges();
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
  scheduleChanges();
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
  remote = null; $('all-files').replaceChildren(); $('all-note').textContent = '';
  endReleasePreview(); releases = null; $('rel-list').replaceChildren(); $('rel-note').textContent = '';
  state = await call('state');
  renderSites();
  if (side === 'all') loadRemote();
  if (side === 'releases') loadReleases();
  $('empty').classList.toggle('hidden', state.hasWorkspace);
  renderStatus();
  if (!state.hasWorkspace) { files = []; file = null; cm && cm.destroy(); cm = null; changes = []; renderChanges(); return; }
  files = await call('listFiles');
  const keep = files.includes(file) && isText(file) ? file : files.find((f) => f === 'index.html') || files.find(isHtml) || files.find(isText);
  cm && cm.destroy(); cm = null;
  if (keep) await openFile(keep);
  await refreshChanges();
}

// ---------- sites (one per repository + branch) ----------
function renderSites() {
  const sel = $('site-select');
  const opts = state.sites.map((x) => h('option', { value: x.id }, x.name + (x.dirty ? ' •' : '')));
  if (!state.siteSaved) opts.push(h('option', { value: state.siteId || '' }, 'New site'));
  opts.push(h('option', { value: '__new' }, '+ Add site…'));
  sel.replaceChildren(...opts);
  sel.value = state.siteId || '';
  sel.title = 'Website being edited. Sites with unpublished changes are marked •';
}
// Leaves the current site: saves pending edits and forgets what was open, since paths belong to that site.
async function leaveSite() {
  if (saveTimer) await flush();
  hideDiff();
  file = null; unticked.clear(); $('commit-msg').value = '';
}
async function switchSite(id) {
  await leaveSite();
  try { await call('switchSite', id); } catch (e) { toast(e.message, true); }
  await reload();
}
async function addSite() {
  await leaveSite();
  await call('newSite');
  await reload();
  openSettings(!state.sites.length);
}
$('site-select').onchange = (e) => {
  const v = e.target.value;
  if (v === '__new') addSite(); else if (v !== state.siteId) switchSite(v);
};
// Cancel while adding a site: forget the half-made site and go back to the previous one.
async function cancelSettings() {
  hidePrivateKey();
  $('settings').close();
  if (!state.siteSaved) { await call('discardSite'); await reload(); }
}
$('site-remove').onclick = async () => {
  const name = `${state.owner}/${state.repo}`;
  if (!confirm(`Remove ${name} from this app?\n\nIts settings, its ${state.method === 'ssh' ? 'SSH key' : 'access token'} and the local copy of the website are removed from this computer (the copy goes to the Trash)${state.dirty ? ', including changes that are not published yet' : ''}. If you need the SSH key elsewhere, export it first.\n\nNothing changes on GitHub.`)) return;
  hidePrivateKey();
  $('settings').close();
  await leaveSite();
  try { await call('removeSite'); } catch (e) { toast(e.message, true); }
  await reload();
  toast(`Removed ${name}.`);
  if (!state.siteId) addSite();
};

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
  $('ssh-imported').classList.toggle('hidden', state.sshKeySource !== 'imported');
  $('ssh-generate').textContent = key ? 'Create a new key instead…' : 'Create SSH key';
  $('ssh-generate').className = key ? 'small ghost' : 'small primary';
}
function openSettings(force = false) {
  const f = $('settings-form');
  f.owner.value = state.owner; f.repo.value = state.repo; f.branch.value = state.branch; f.token.value = '';
  for (const n of ['owner', 'repo', 'branch']) f[n].readOnly = state.siteSaved;
  $('settings-title').textContent = state.siteSaved ? `${state.owner}/${state.repo}` : 'Add a site';
  $('site-locked').classList.toggle('hidden', !state.siteSaved);
  $('site-remove').classList.toggle('hidden', !state.siteSaved);
  f.method.value = state.method;
  renderAuth();
  $('token-hint').textContent = state.tokenSaved ? '(saved – leave empty to keep it)' : '';
  $('settings-error').textContent = '';
  $('settings-cancel').classList.toggle('hidden', force);
  $('settings').showModal();
}
// Esc does what Cancel does, and nothing when Cancel is hidden (first setup).
$('settings').addEventListener('cancel', (e) => { e.preventDefault(); if (!$('settings-cancel').classList.contains('hidden')) cancelSettings(); });
$('settings-cancel').onclick = () => cancelSettings();
$('token-help').onclick = (e) => { e.preventDefault(); window.api.openTokenHelp(); };
for (const r of document.querySelectorAll('#settings-form [name=method]')) r.addEventListener('change', () => { $('settings-error').textContent = ''; renderAuth(); });
$('ssh-generate').onclick = async () => {
  if (state.sshPublicKey && !confirm('Create a new SSH key?\n\nThe current key stops working in this app. You will need to add the new public key on GitHub (and can delete the old deploy key there).')) return;
  try { state.sshPublicKey = await call('generateSshKey'); state.sshKeySource = 'created'; hidePrivateKey(); renderAuth(); $('ssh-public').select(); } catch (e) { $('settings-error').textContent = e.message; }
};
$('ssh-import').onclick = async () => {
  if (state.sshPublicKey && !confirm('Use a key file instead of the current key?\n\nThe current key is replaced for this site. Export it first if you still need it.')) return;
  try {
    const pub = await call('importSshKey');
    if (!pub) return;
    state.sshPublicKey = pub; state.sshKeySource = 'imported';
    $('settings-error').textContent = '';
    hidePrivateKey(); renderAuth();
  } catch (e) { $('settings-error').textContent = e.message; }
};
function hidePrivateKey() {
  $('ssh-key-note').textContent = '';
  $('ssh-private').value = '';
  $('ssh-private-box').classList.add('hidden');
  $('ssh-show').textContent = 'Show private key';
}
$('ssh-show').onclick = async () => {
  if (!$('ssh-private-box').classList.contains('hidden')) return hidePrivateKey();
  if (!confirm('Show the private key?\n\nAnyone who sees or copies it can change the website. Only show it on a screen nobody else can see.')) return;
  try {
    $('ssh-private').value = await call('sshPrivateKey');
    $('ssh-private-box').classList.remove('hidden');
    $('ssh-show').textContent = 'Hide private key';
  } catch (e) { $('settings-error').textContent = e.message; }
};
$('ssh-private-copy').onclick = () => navigator.clipboard.writeText($('ssh-private').value).then(() => { $('ssh-key-note').textContent = 'Private key copied. Paste it only somewhere safe.'; });
$('ssh-export').onclick = async () => {
  try {
    const r = await call('exportSshKey');
    if (r) $('ssh-key-note').textContent = `Saved ${r.privatePath} (private key) and ${r.publicPath.split(/[\\/]/).pop()} (public key).`;
  } catch (e) { $('settings-error').textContent = e.message; }
};
$('settings').addEventListener('close', hidePrivateKey); // Esc; buttons also hide it directly
$('ssh-copy').onclick = (e) => { e.preventDefault(); navigator.clipboard.writeText(state.sshPublicKey).then(() => toast('Public key copied.')); };
$('deploy-keys').onclick = (e) => { e.preventDefault(); const f = $('settings-form'); window.api.openDeployKeys(f.owner.value.trim(), f.repo.value.trim()); };
$('settings-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  $('settings-error').textContent = '';
  $('settings-save').disabled = true;
  try {
    await call('saveSettings', { owner: f.owner.value, repo: f.repo.value, branch: f.branch.value, method: f.method.value, token: f.token.value });
    hidePrivateKey();
    $('settings').close();
    state = await call('state');
    renderSites();
    toast('Connected to GitHub.');
    if (!state.hasWorkspace) await download(true);
  } catch (err) {
    $('settings-error').textContent = err.message;
  } finally { $('settings-save').disabled = false; }
});

// ---------- all files on GitHub (view only) ----------
let remote = null;            // { commitSha, files: [{ path, sha, site }] }
let remotePath = null;        // file shown in the viewer
const remoteOpen = new Set();
const remoteTree = {
  open: remoteOpen,
  rerender: () => renderRemote(),
  dirClass: (key) => (remote.files.some((f) => f.path.startsWith(key) && f.site) ? '' : ' offsite'),
  fileButton: (f, pad) => {
    const info = remote.files.find((x) => x.path === f);
    return h('button', {
      class: 'nav-btn tree-file' + (f === remotePath ? ' active' : '') + (info.site ? '' : ' offsite'),
      ...pad, title: info.site ? f : `${f} – not part of the website; the editor never downloads or publishes it`,
      onclick: () => showRemote(f),
    }, h('span', { class: 'twisty' }), h('span', { class: 'ficon' }, fileIcon(f)), f.split('/').pop());
  },
};

async function loadRemote() {
  if (!state.hasToken) { $('all-note').textContent = 'Connect to GitHub in Settings to see the files there.'; return; }
  $('all-note').textContent = 'Reading the file list from GitHub…';
  const site = state.siteId;
  let r;
  try { r = await call('remoteTree'); } catch (e) { if (site === state.siteId) $('all-note').textContent = 'Could not read GitHub: ' + e.message; return; }
  if (site !== state.siteId) return; // switched site meanwhile
  remote = r;
  renderRemote();
}
function renderRemote() {
  if (!remote) return;
  const n = remote.files.length, other = remote.files.filter((f) => !f.site).length;
  $('all-note').textContent = `${n} files at ${remote.commitSha.slice(0, 7)}. ${other ? `${other} in grey are not part of the website (editor, settings). ` : ''}View only.`;
  $('all-files').replaceChildren(...renderTree(buildTree(remote.files.map((f) => f.path)), '', 0, remoteTree));
}
$('all-refresh').onclick = () => loadRemote();

async function showRemote(p) {
  const info = remote.files.find((x) => x.path === p);
  if (saveTimer) await flush();
  diffPath = null;
  remotePath = p;
  renderRemote();
  document.querySelector('.tabs').classList.add('hidden');
  $('form').classList.add('hidden');
  $('code').classList.add('hidden');
  $('diff').classList.remove('hidden');
  $('layout').classList.add('wide');
  $('diff-title').textContent = `${p} · on GitHub (view only)`;
  const editable = info.site && files.includes(p) && (isText(p) || isImage(p));
  $('diff-open').classList.toggle('hidden', !editable);
  $('diff-open').disabled = false;
  $('diff-open').textContent = 'Edit in Explorer';
  $('diff-open').onclick = () => { setSide('explorer'); isImage(p) ? openImage(p) : openFile(p); };
  const body = $('diff-body');
  body.replaceChildren(h('p', { class: 'muted small viewer-info' }, 'Loading…'));
  if (diffView) { diffView.destroy(); diffView = null; }
  let r;
  try { r = await call('remoteRead', p, info.sha); } catch (e) { body.replaceChildren(h('p', { class: 'error viewer-info' }, 'Could not read the file: ' + e.message)); return; }
  if (remotePath !== p) return;
  const size = r.size > 1024 ? `${Math.round(r.size / 1024)} KB` : `${r.size} bytes`;
  if (r.kind === 'image') { body.replaceChildren(h('img', { class: 'viewer-img', src: r.url, alt: '' }), h('p', { class: 'muted small viewer-info' }, size)); return; }
  if (r.kind === 'binary') { body.replaceChildren(h('p', { class: 'muted viewer-info' }, `Binary or very large file (${size}). It can't be shown here.`)); return; }
  body.replaceChildren();
  const lang = isHtml(p) ? CM.html() : /\.(js|json|mjs|cjs)$/i.test(p) ? CM.javascript() : /\.css$/i.test(p) ? CM.css() : [];
  diffView = new CM.EditorView({
    parent: body,
    state: CM.EditorState.create({ doc: r.text, extensions: [CM.basicSetup, CM.EditorState.readOnly.of(true), CM.EditorView.editable.of(false), CM.EditorView.lineWrapping, lang] }),
  });
}

// ---------- releases (release-<n> tags made by the site's GitHub Action) ----------
let releases = null;   // { headSha, total, releases: [{ name, n, sha, date, author, message }] }
let relSel = null;     // sha of the release shown in the preview (null: the preview shows the local copy)
const PREVIEW_LABEL = $('preview-label').cloneNode(true);

async function loadReleases() {
  if (!state.hasToken) { $('rel-note').textContent = 'Connect to GitHub in Settings to see the releases.'; return; }
  $('rel-note').textContent = 'Reading releases from GitHub…';
  const site = state.siteId;
  let r;
  try { r = await call('listReleases'); } catch (e) { if (site === state.siteId) $('rel-note').textContent = 'Could not read GitHub: ' + e.message; return; }
  if (site !== state.siteId) return;
  releases = r;
  renderReleases();
}
function renderReleases() {
  if (!releases) return;
  const list = releases.releases;
  $('rel-note').textContent = !list.length
    ? 'No releases yet. Each push to the website creates one, once the release workflow is added to the repository (see the PageKeeper README).'
    : `Click a release to preview it.${releases.total > list.length ? ` Showing the newest ${list.length} of ${releases.total}.` : ''}`;
  $('rel-list').replaceChildren(...list.map((r) => {
    const current = r.sha === releases.headSha;
    const sel = r.sha === relSel;
    return h('div', { class: 'release' + (sel ? ' active' : '') },
      h('button', { class: 'rel-main', title: r.message || '', onclick: () => (sel ? endReleasePreview() : previewRelease(r)) },
        h('div', { class: 'rel-head' }, h('b', {}, `Release ${r.n}`), current ? h('span', { class: 'tag-current', title: 'The version on GitHub now' }, 'current') : null),
        h('div', { class: 'rel-meta' }, `${fmt(r.date)}${r.author ? ' · ' + r.author : ''}`),
        r.message ? h('div', { class: 'rel-msg' }, r.message.split('\n')[0]) : null),
      sel && !current ? h('button', { class: 'small primary restore', onclick: () => restoreRelease(r) }, 'Restore this version…') : null);
  }));
}
$('rel-refresh').onclick = () => loadReleases();

async function previewRelease(r) {
  relSel = r.sha;
  renderReleases();
  const bar = $('preview-bar');
  bar.classList.add('release-mode');
  $('preview-label').textContent = `Loading release ${r.n}…`;
  $('preview-back').classList.remove('hidden');
  let p;
  try { p = await call('previewRelease', r.sha); } catch (e) {
    if (relSel === r.sha) { $('preview-label').textContent = 'Could not load the release: ' + e.message; }
    return;
  }
  if (relSel !== r.sha) return; // another release was clicked meanwhile
  const want = isHtml(file) ? file : lastPage;
  const page = p.files.includes(want) ? want : p.files.includes('index.html') ? 'index.html' : p.files.find(isHtml);
  $('preview-label').textContent = `Release ${r.n} (${fmt(r.date)}) – an earlier version, not your copy`;
  previewKey = null;
  $('preview').src = page ? `${p.url}${page}?t=${Date.now()}` : 'about:blank';
}
function endReleasePreview() {
  if (!relSel) return;
  relSel = null;
  $('preview-bar').classList.remove('release-mode');
  $('preview-label').replaceWith(PREVIEW_LABEL.cloneNode(true));
  $('preview-back').classList.add('hidden');
  renderReleases();
  refreshPreview();
}
$('preview-back').onclick = () => endReleasePreview();

async function restoreRelease(r) {
  if (saveTimer) await flush();
  if (!confirm(`Restore release ${r.n} from ${fmt(r.date)}?\n\nYour copy of the website is replaced with that version. The live website does not change until you publish, and you can review every changed file under Changes first.`)) return;
  try {
    const res = await busy(`Restoring release ${r.n}…`, () => call('restoreRelease', r.sha));
    endReleasePreview();
    await reload();
    setSide('changes');
    $('commit-msg').value = `Restore release ${r.n}`;
    toast(res.changed
      ? `Release ${r.n} is restored on this computer (${res.changed} file${res.changed > 1 ? 's' : ''} changed). Review ${res.changed > 1 ? 'them' : 'it'} under Changes, then click Commit & push to make it live.`
      : `Your copy already matches release ${r.n}.`, false, 9000);
  } catch (e) { toast('Could not restore: ' + e.message, true); }
}

// ---------- actions ----------
async function download(skipConfirm = false) {
  if (!skipConfirm && state.dirty && !confirm('You have changes that are not published.\nDownloading will replace them with what is on the website. Continue?')) return;
  try {
    await busy('Downloading the website…', () => call('download'));
    await reload();
    toast('Loaded the latest website.');
  } catch (e) { toast('Download failed: ' + e.message, true); }
}

// paths: only these files (default: all changes). Returns true when something was pushed or nothing was left.
async function publish({ paths, message } = {}) {
  if (saveTimer) await flush();
  const what = paths ? `${paths.length} file(s)` : 'your changes';
  if (!confirm(`Publish ${what} to the live website?`)) return false;
  const run = (force) => busy('Publishing…', () => call('publish', { force, paths, message }));
  try {
    let r;
    try { r = await run(false); } catch (e) {
      if (e.status !== 'conflict') throw e;
      if (!confirm(e.message + '\n\nPublish anyway? This replaces those changes with yours.')) return false;
      r = await run(true);
    }
    state = await call('state');
    renderStatus();
    await refreshChanges();
    if (r.changed.length) { remote = null; if (side === 'all') loadRemote(); releases = null; }
    toast(r.changed.length ? `Published ${r.changed.length - r.deleted.length} file(s)${r.deleted.length ? `, removed ${r.deleted.length}` : ''}! The website updates in about 1–2 minutes.` : 'Nothing to publish – the website is already up to date.', false, 7000);
    return true;
  } catch (e) { toast('Publish failed: ' + e.message, true); return false; }
}

// ---------- changes (since the last download / publish) ----------
let side = 'explorer';
let changes = [];
let synced = false;
const unticked = new Set();   // changed files left out of the next commit (new changes start ticked)
let diffPath = null;
let diffView = null;
let changesTimer = null;
const BADGE = { modified: 'M', added: 'A', deleted: 'D' };
const STATUS_TEXT = { modified: 'changed', added: 'new file', deleted: 'deleted' };
const ticked = () => changes.filter((c) => !unticked.has(c.path));

function scheduleChanges() { clearTimeout(changesTimer); changesTimer = setTimeout(refreshChanges, 300); }
async function refreshChanges() {
  clearTimeout(changesTimer);
  try { ({ changes, synced } = await call('listChanges')); } catch (e) { changes = []; synced = false; }
  for (const p of [...unticked]) if (!changes.some((c) => c.path === p)) unticked.delete(p);
  renderChanges();
  if (diffPath) {
    if (!changes.some((c) => c.path === diffPath)) closeDiff();
    else if (side === 'changes') showDiff(diffPath); // file may have changed again
  }
}

function renderChanges() {
  const n = changes.length;
  $('changes-count').textContent = n;
  $('changes-count').classList.toggle('hidden', !n);
  $('changes-title').textContent = n ? `Changes (${n})` : 'Changes';
  const k = ticked().length;
  const all = $('changes-all');
  all.checked = n > 0 && k === n;
  all.indeterminate = k > 0 && k < n;
  all.disabled = !n;
  $('btn-commit').textContent = k ? `Commit & push ${k} file${k > 1 ? 's' : ''}` : 'Commit & push';
  $('btn-commit').disabled = !k || !synced;
  $('changes-note').textContent = !synced ? 'Download the website first. Changes are tracked from the last download.'
    : !n ? 'No changes. Everything matches the website.' : 'Click a file to see what changed. Untick files to leave them for later.';
  $('changes-list').replaceChildren(...changes.map((c) => {
    const slash = c.path.lastIndexOf('/');
    return h('div', { class: `change ${c.status}${c.path === diffPath ? ' active' : ''}`, title: `${c.path} – ${STATUS_TEXT[c.status]}` },
      h('input', { type: 'checkbox', checked: !unticked.has(c.path), onchange: (e) => { e.target.checked ? unticked.delete(c.path) : unticked.add(c.path); renderChanges(); } }),
      h('button', { class: 'cname', onclick: () => showDiff(c.path) },
        h('bdi', {}, slash >= 0 ? h('span', { class: 'dir' }, c.path.slice(0, slash + 1)) : '', c.path.slice(slash + 1))),
      h('span', { class: `badge ${c.status}` }, BADGE[c.status]));
  }));
}

function setSide(which) {
  const leaving = side;
  side = which;
  for (const k of ['explorer', 'changes', 'all', 'releases']) {
    $('side-' + k).classList.toggle('active', which === k);
    $('pane-' + k).classList.toggle('hidden', which !== k);
  }
  if ((leaving === 'changes' && diffPath) || (leaving === 'all' && remotePath)) closeDiff();
  if (which === 'changes') refreshChanges();
  if (which === 'all' && !remote) loadRemote();
  if (leaving === 'releases' && which !== 'releases') endReleasePreview();
  if (which === 'releases' && !releases) loadReleases();
}
$('side-explorer').onclick = () => setSide('explorer');
$('side-all').onclick = () => setSide('all');
$('side-releases').onclick = () => setSide('releases');
$('side-changes').onclick = async () => { if (saveTimer) await flush(); setSide('changes'); };
$('changes-refresh').onclick = () => refreshChanges();
$('changes-all').onchange = (e) => { unticked.clear(); if (!e.target.checked) for (const c of changes) unticked.add(c.path); renderChanges(); };
$('btn-commit').onclick = async () => {
  const paths = ticked().map((c) => c.path);
  if (!paths.length) return;
  if (!state.hasToken) return openSettings(true);
  if (await publish({ paths, message: $('commit-msg').value })) $('commit-msg').value = '';
};

// Diff view replaces the editor; the preview keeps showing the current page.
function hideDiff() {
  diffPath = null;
  remotePath = null;
  if (diffView) { diffView.destroy(); diffView = null; }
  $('diff').classList.add('hidden');
  document.querySelector('.tabs').classList.remove('hidden');
  if (side === 'changes') renderChanges();
  if (side === 'all') renderRemote();
}
// Back to editing whatever was open before.
function closeDiff() {
  hideDiff();
  if (!file) return;
  if (isImage(file)) openImage(file); else setMode(isHtml(file) ? mode : 'code');
}

async function showDiff(p) {
  const c = changes.find((x) => x.path === p);
  if (!c) return;
  if (saveTimer) await flush();
  const first = diffPath !== p;
  diffPath = p;
  renderChanges();
  document.querySelector('.tabs').classList.add('hidden');
  $('form').classList.add('hidden');
  $('code').classList.add('hidden');
  $('diff').classList.remove('hidden');
  $('layout').classList.add('wide');
  $('diff-title').textContent = `${p} · ${STATUS_TEXT[c.status]}`;
  $('diff-open').classList.remove('hidden');
  $('diff-open').textContent = 'Open file';
  $('diff-open').disabled = c.status === 'deleted' || !(isText(p) || isImage(p));
  $('diff-open').onclick = () => { setSide('explorer'); isImage(p) ? openImage(p) : openFile(p); };
  const body = $('diff-body');
  if (first) body.replaceChildren(h('p', { class: 'muted small changes-note' }, 'Loading…'));
  let d;
  try { d = await call('diffChange', p); } catch (e) {
    body.replaceChildren(h('p', { class: 'error changes-note' }, `Could not load the previous version: ${e.message}`));
    return;
  }
  if (diffPath !== p) return; // another file was clicked meanwhile
  if (diffView) { diffView.destroy(); diffView = null; }
  if (d.image) {
    const fig = (label, src) => h('figure', {}, h('figcaption', {}, label), src ? h('img', { src, alt: '' }) : h('div', { class: 'none' }, 'none'));
    body.replaceChildren(h('div', { class: 'diff-images' }, fig('On the website', d.before), fig('Your version', d.after)));
    return;
  }
  body.replaceChildren();
  diffView = new CM.EditorView({
    parent: body,
    state: CM.EditorState.create({
      doc: d.after ?? '',
      extensions: [
        CM.basicSetup,
        CM.EditorState.readOnly.of(true),
        CM.EditorView.editable.of(false),
        CM.EditorView.lineWrapping,
        isHtml(p) ? CM.html() : /\.js$/i.test(p) ? CM.javascript() : CM.css(),
        CM.unifiedMergeView({ original: d.before ?? '', mergeControls: false, gutter: true, collapseUnchanged: { margin: 3, minSize: 6 } }),
      ],
    }),
  });
}

$('btn-settings').onclick = () => openSettings();
$('btn-download').onclick = () => (state.hasToken ? download() : openSettings(true));
$('btn-publish').onclick = () => (state.hasToken ? publish() : openSettings(true));
$('btn-site').onclick = () => window.api.openSite();

// Without a token the editor still works on the local copy; only Download/Publish need GitHub.
reload().then(() => {
  if (!state.siteId) return addSite();
  if (!state.hasToken) openSettings(!state.hasWorkspace);
}).catch((e) => toast(e.message, true));
