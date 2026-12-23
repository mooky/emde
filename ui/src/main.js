import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { baseExtensions, headings, modeComp } from './editor.js';
import { env, refreshFx, sourceMode } from './livepreview.js';
import { call, onHost, send } from './host.js';

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
const MD_RE = /\.(md|markdown|mdown|mkd|txt)$/i;
const IMG_RE = /\.(png|jpe?g|gif|webp|bmp|svg|avif|ico)$/i;
const baseName = (p) => p.split(/[\\/]/).pop();
const dirName = (p) => p.replace(/[\\/][^\\/]*$/, '');
const normPath = (p) => p.replace(/\//g, '\\').toLowerCase();

/* ---------- global state ---------- */
const S = {
  tabs: [],
  active: null,
  source: false,
  autosave: true,
  folder: null,
  sidebar: false,
  sideMode: 'files',
  expanded: new Set(),
};
let view;

/* ---------- modal ---------- */
function ask(text, buttons) {
  return new Promise((resolve) => {
    const m = $('modal');
    m.textContent = '';
    const box = el('div', 'box');
    box.append(el('p', null, text));
    const row = el('div', 'row');
    const done = (i) => {
      m.hidden = true;
      window.removeEventListener('keydown', onKey, true);
      view?.focus();
      resolve(i);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        done(-1);
      }
    };
    buttons.forEach((b, i) => {
      const btn = el('button', i === 0 ? 'primary' : '', b);
      btn.onclick = () => done(i);
      row.append(btn);
    });
    box.append(row);
    m.append(box);
    m.hidden = false;
    window.addEventListener('keydown', onKey, true);
    row.firstChild.focus();
  });
}

/* ---------- tabs ---------- */
const activeTab = () => S.active;
const docOf = (t) => (t === S.active ? view.state.doc : t.state.doc);
const isDirty = (t) => {
  const d = docOf(t);
  return t.path ? !d.eq(t.savedDoc) : d.length > 0;
};

function makeState(text) {
  return EditorState.create({ doc: text, extensions: baseExtensions({ onChange, source: S.source }) });
}

function makeTab({ id, path = null, text = '', eol = '\n', mtime = 0 }) {
  const state = makeState(text);
  return { id: id || uid(), path, eol, mtime, state, savedDoc: state.doc, dirty: false, conflict: false, scroll: 0, recTimer: 0, autoTimer: 0 };
}

function tabTitle(t) {
  return t.path ? baseName(t.path) : 'Untitled';
}

function snapshotActive() {
  const t = S.active;
  if (!t) return;
  t.state = view.state;
  t.scroll = view.scrollDOM.scrollTop;
}

function activate(t, focus = true) {
  if (S.active === t) return;
  snapshotActive();
  S.active = t;
  let st = t.state;
  if (st.facet(sourceMode) !== S.source) st = st.update({ effects: modeComp.reconfigure(sourceMode.of(S.source)) }).state;
  env.docDir = t.path ? dirName(t.path) : '';
  view.setState(st);
  requestAnimationFrame(() => {
    view.scrollDOM.scrollTop = t.scroll;
    if (focus) view.focus();
  });
  afterTabChange();
}

function afterTabChange() {
  renderTabs();
  updateTitle();
  updateStatus();
  scheduleOutline(0);
  markActiveFile();
  scheduleSession();
}

function renderTabs() {
  const bar = $('tabs');
  bar.hidden = S.tabs.length < 2;
  bar.textContent = '';
  for (const t of S.tabs) {
    const d = el('div', 'tab' + (t === S.active ? ' on' : '') + (t.dirty ? ' dirty' : ''));
    d.title = t.path || 'Untitled';
    d.append(el('span', 't', tabTitle(t)), el('span', 'x', t.dirty ? '●' : '×'));
    d.onmousedown = (e) => {
      if (e.button === 1) {
        e.preventDefault();
        closeTab(t);
      } else if (e.button === 0 && !e.target.classList.contains('x')) activate(t);
    };
    d.querySelector('.x').onclick = (e) => {
      e.stopPropagation();
      closeTab(t);
    };
    bar.append(d);
    if (t === S.active) requestAnimationFrame(() => d.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
  }
}

function updateTitle() {
  const t = S.active;
  if (!t) return;
  send('set_title', { title: `${t.dirty ? '● ' : ''}${tabTitle(t)} — mdit` });
}

let wordTimer = 0;
function updateStatus() {
  const t = S.active;
  $('st-path').textContent = t ? t.path || 'Untitled (not saved)' : '';
  clearTimeout(wordTimer);
  wordTimer = setTimeout(() => {
    const txt = view.state.doc.toString();
    const words = (txt.match(/\S+/g) || []).length;
    $('st-right').textContent = '';
    const a = el('span', 'btn', `Autosave ${S.autosave ? 'on' : 'off'}`);
    a.onclick = () => {
      S.autosave = !S.autosave;
      updateStatus();
      scheduleSession();
    };
    const m = el('span', 'btn', S.source ? 'Source' : 'Live');
    m.title = 'Toggle source mode (Ctrl+/)';
    m.onclick = () => toggleSource();
    $('st-right').append(`${words} words`, a, m);
  }, 150);
}

function newTab(opts = {}) {
  const t = makeTab(opts);
  S.tabs.push(t);
  activate(t);
  return t;
}

async function closeTab(t) {
  if (isDirty(t)) {
    if (t.path && S.autosave && !t.conflict) {
      await saveTab(t, { auto: true });
    }
    if (isDirty(t)) {
      const r = await ask(`Save changes to ${tabTitle(t)}?`, ['Save', "Don't save", 'Cancel']);
      if (r === -1 || r === 2) return;
      if (r === 0 && !(await saveTab(t))) return;
    }
  }
  const i = S.tabs.indexOf(t);
  S.tabs.splice(i, 1);
  clearTimeout(t.recTimer);
  clearTimeout(t.autoTimer);
  if (S.active === t) {
    S.active = null;
    if (!S.tabs.length) newTab();
    else activate(S.tabs[Math.min(i, S.tabs.length - 1)]);
  } else afterTabChange();
}

/* ---------- document change handling ---------- */
function onChange(u) {
  const t = S.active;
  if (!t) return;
  if (u.docChanged) {
    const d = isDirty(t);
    if (d !== t.dirty) {
      t.dirty = d;
      renderTabs();
      updateTitle();
    }
    updateStatus();
    scheduleOutline(250);
    clearTimeout(t.recTimer);
    if (d) t.recTimer = setTimeout(() => writeRecovery(t), 1000);
    clearTimeout(t.autoTimer);
    if (d && t.path && S.autosave) t.autoTimer = setTimeout(() => saveTab(t, { auto: true }), 1500);
    scheduleSession();
  } else if (u.selectionSet) {
    scheduleOutline(250);
  }
}

function writeRecovery(t) {
  if (isDirty(t)) send('recovery_write', { rid: t.id, text: docOf(t).toString() });
}

/* ---------- save / open ---------- */
async function saveTab(t, { as = false, auto = false } = {}) {
  let path = t.path;
  if (!path || as) {
    if (auto) return false;
    const name = path ? baseName(path) : 'Untitled.md';
    path = await call('save_dialog', { name, dir: path ? dirName(path) : S.folder || '' });
    if (!path) return false;
  } else if (t.mtime) {
    const st = await call('stat', { path });
    if (st.exists && st.mtime !== t.mtime) {
      if (auto) {
        t.conflict = true;
        return false;
      }
      const r = await ask(`${baseName(path)} changed on disk since it was opened.`, ['Overwrite', 'Reload from disk', 'Cancel']);
      if (r === 1) return reloadTab(t);
      if (r !== 0) return false;
    }
  }
  const doc = docOf(t);
  const text = t.eol === '\r\n' ? doc.toString().replace(/\n/g, '\r\n') : doc.toString();
  const r = await call('write_file', { path, text });
  if (!r.ok) {
    if (!auto) await ask(`Could not save: ${r.error}`, ['OK']);
    return false;
  }
  t.path = path;
  t.mtime = r.mtime;
  t.conflict = false;
  t.savedDoc = doc;
  t.dirty = isDirty(t);
  if (t === S.active) env.docDir = dirName(path);
  renderTabs();
  updateTitle();
  updateStatus();
  markActiveFile();
  scheduleSession();
  return true;
}

async function reloadTab(t) {
  const r = await call('read_file', { path: t.path });
  if (!r.ok) return false;
  const text = r.text.replace(/\r\n?/g, '\n');
  const st = makeState(text);
  t.eol = r.text.includes('\r\n') ? '\r\n' : '\n';
  t.mtime = r.mtime;
  t.savedDoc = st.doc;
  t.dirty = false;
  t.conflict = false;
  if (S.active === t) {
    const head = Math.min(view.state.selection.main.head, st.doc.length);
    view.setState(st.update({ selection: { anchor: head } }).state);
  } else t.state = st;
  renderTabs();
  updateTitle();
  scheduleOutline(0);
  return true;
}

async function openPath(path, { quiet = false } = {}) {
  const key = normPath(path);
  const ex = S.tabs.find((t) => t.path && normPath(t.path) === key);
  if (ex) {
    activate(ex);
    return ex;
  }
  const r = await call('read_file', { path });
  if (!r.ok) {
    if (!quiet) await ask(`Could not open ${baseName(path)}: ${r.error}`, ['OK']);
    return null;
  }
  const only = S.tabs.length === 1 ? S.tabs[0] : null;
  const reuse = only && !only.path && !isDirty(only) ? only : null;
  const t = makeTab({ path, text: r.text, eol: r.text.includes('\r\n') ? '\r\n' : '\n', mtime: r.mtime });
  S.tabs.push(t);
  if (reuse) {
    S.tabs.splice(S.tabs.indexOf(reuse), 1);
    if (S.active === reuse) S.active = null;
  }
  activate(t);
  return t;
}

async function handlePaths(paths) {
  for (const p of paths) {
    const st = await call('stat', { path: p });
    if (!st.exists) continue;
    if (st.isDir) await setFolder(p);
    else if (IMG_RE.test(p)) insertImage(p);
    else await openPath(p);
  }
}

function insertImage(p) {
  const t = S.active;
  let ref = p.replace(/\\/g, '/');
  if (t?.path) {
    const base = dirName(t.path).replace(/\\/g, '/').toLowerCase() + '/';
    if (ref.toLowerCase().startsWith(base)) ref = ref.slice(base.length);
  }
  if (/[\s()]/.test(ref)) ref = `<${ref}>`;
  const text = `![${baseName(p).replace(/\.[^.]+$/, '')}](${ref})`;
  view.dispatch(view.state.replaceSelection(text));
  view.focus();
}

async function doOpen() {
  const paths = await call('open_dialog');
  for (const p of paths) await openPath(p);
}

/* ---------- source mode ---------- */
function toggleSource() {
  S.source = !S.source;
  view.dispatch({ effects: modeComp.reconfigure(sourceMode.of(S.source)) });
  updateStatus();
  scheduleSession();
  view.focus();
}

/* ---------- sidebar: files + outline ---------- */
function setSidebar(open, mode) {
  if (mode) S.sideMode = mode;
  S.sidebar = open;
  document.body.classList.toggle('nosidebar', !open);
  $('files').hidden = S.sideMode !== 'files';
  $('outline').hidden = S.sideMode !== 'outline';
  $('side-files').classList.toggle('on', S.sideMode === 'files');
  $('side-outline').classList.toggle('on', S.sideMode === 'outline');
  if (open && S.sideMode === 'outline') scheduleOutline(0);
  scheduleSession();
}

async function setFolder(path) {
  S.folder = path;
  S.expanded = new Set([path]);
  setSidebar(true, 'files');
  await renderTree();
}

async function renderTree() {
  const box = $('files');
  box.textContent = '';
  if (!S.folder) {
    const b = el('button', 'primary', 'Open folder…');
    b.onclick = pickFolder;
    box.append(el('div', 'empty', 'No folder open.'), b);
    return;
  }
  const head = el('div', 'root', baseName(S.folder));
  head.title = S.folder;
  const change = el('span', 'btn', 'change');
  change.onclick = pickFolder;
  head.append(change);
  box.append(head);
  const list = el('div', 'tree');
  box.append(list);
  await renderDir(list, S.folder, 0);
  markActiveFile();
}

async function renderDir(container, dir, depth) {
  const r = await call('list_dir', { path: dir });
  for (const name of r.dirs) {
    const full = dir + '\\' + name;
    const row = el('div', 'row dir');
    row.style.paddingLeft = 8 + depth * 14 + 'px';
    const open = S.expanded.has(full);
    row.append(el('span', 'chev', open ? '▾' : '▸'), el('span', null, name));
    const sub = el('div', 'sub');
    container.append(row, sub);
    row.onclick = async () => {
      if (S.expanded.has(full)) {
        S.expanded.delete(full);
        sub.textContent = '';
        row.firstChild.textContent = '▸';
      } else {
        S.expanded.add(full);
        row.firstChild.textContent = '▾';
        await renderDir(sub, full, depth + 1);
      }
    };
    if (open) await renderDir(sub, full, depth + 1);
  }
  for (const name of r.files) {
    const full = dir + '\\' + name;
    const row = el('div', 'row file', name);
    row.style.paddingLeft = 8 + depth * 14 + 14 + 'px';
    row.dataset.path = full;
    row.onclick = () => openPath(full);
    container.append(row);
  }
}

function markActiveFile() {
  const p = S.active?.path ? normPath(S.active.path) : '';
  for (const r of document.querySelectorAll('#files .row.file')) r.classList.toggle('on', normPath(r.dataset.path) === p);
}

async function pickFolder() {
  const p = await call('folder_dialog');
  if (p) await setFolder(p);
}

let outTimer = 0;
function scheduleOutline(ms) {
  if (!S.sidebar || S.sideMode !== 'outline') return;
  clearTimeout(outTimer);
  outTimer = setTimeout(renderOutline, ms);
}
function renderOutline() {
  const box = $('outline');
  const hs = headings(view.state);
  box.textContent = '';
  if (!hs.length) {
    box.append(el('div', 'empty', 'No headings.'));
    return;
  }
  const head = view.state.selection.main.head;
  let cur = -1;
  hs.forEach((h, i) => {
    if (h.pos <= head) cur = i;
  });
  const min = Math.min(...hs.map((h) => h.level));
  hs.forEach((h, i) => {
    const r = el('div', 'row' + (i === cur ? ' on' : ''), h.text || '(empty)');
    r.style.paddingLeft = 10 + (h.level - min) * 14 + 'px';
    r.onclick = () => {
      view.dispatch({ selection: { anchor: h.pos }, effects: EditorView.scrollIntoView(h.pos, { y: 'start', yMargin: 8 }) });
      view.focus();
    };
    box.append(r);
  });
}

/* ---------- session persistence ---------- */
let sessTimer = 0;
function scheduleSession() {
  clearTimeout(sessTimer);
  sessTimer = setTimeout(saveSession, 800);
}
function sessionJson() {
  snapshotActive();
  return JSON.stringify({
    v: 1,
    tabs: S.tabs.map((t) => ({
      id: t.id,
      path: t.path,
      eol: t.eol,
      mtime: t.mtime,
      dirty: isDirty(t),
      sel: (t === S.active ? view.state : t.state).selection.main.head,
    })),
    active: S.tabs.indexOf(S.active),
    folder: S.folder,
    sidebar: S.sidebar,
    sideMode: S.sideMode,
    source: S.source,
    autosave: S.autosave,
    expanded: [...S.expanded],
  });
}
function saveSession() {
  send('session_save', { json: sessionJson() });
  send('recovery_gc', { keep: S.tabs.filter(isDirty).map((t) => t.id) });
}

async function restoreSession() {
  const raw = await call('session_load');
  let s = null;
  try {
    s = raw ? JSON.parse(raw) : null;
  } catch {}
  if (!s || s.v !== 1) return;
  S.source = !!s.source;
  S.autosave = s.autosave !== false;
  S.folder = s.folder || null;
  S.expanded = new Set(s.expanded || []);
  S.sidebar = !!s.sidebar;
  S.sideMode = s.sideMode === 'outline' ? 'outline' : 'files';
  let activeTabObj = null;
  for (let i = 0; i < (s.tabs || []).length; i++) {
    const x = s.tabs[i];
    let t = null;
    const rec = x.dirty ? await call('recovery_read', { rid: x.id }) : null;
    if (x.path) {
      const r = await call('read_file', { path: x.path });
      if (r.ok) {
        t = makeTab({ id: x.id, path: x.path, text: rec ?? r.text, eol: r.text.includes('\r\n') ? '\r\n' : '\n', mtime: r.mtime });
        t.savedDoc = makeState(r.text).doc;
        t.dirty = isDirty(t);
        if (t.dirty && x.mtime && r.mtime !== x.mtime) t.conflict = true;
      } else if (rec != null) {
        t = makeTab({ id: x.id, path: null, text: rec });
      }
    } else if (rec != null) {
      t = makeTab({ id: x.id, text: rec });
    }
    if (!t) continue;
    t.state = t.state.update({ selection: { anchor: Math.min(x.sel || 0, t.state.doc.length) } }).state;
    t.dirty = isDirty(t);
    S.tabs.push(t);
    if (i === s.active) activeTabObj = t;
  }
  if (S.tabs.length) {
    const t = activeTabObj || S.tabs[0];
    S.active = t;
    env.docDir = t.path ? dirName(t.path) : '';
    view.setState(t.state);
  }
}

/* ---------- links ---------- */
function openLink(url) {
  if (/^(https?:|mailto:)/i.test(url)) send('open_external', { url });
  else if (S.active?.path && !/^[a-z][a-z0-9+.-]*:/i.test(url) && !url.startsWith('#')) {
    let p = url.replace(/[?#].*$/, '');
    try {
      p = decodeURI(p);
    } catch {}
    const full = /^[a-zA-Z]:[\\/]/.test(p) ? p : dirName(S.active.path) + '\\' + p.replace(/\//g, '\\');
    if (MD_RE.test(full)) openPath(full);
  }
}

/* ---------- init ---------- */
async function init() {
  const dm = matchMedia('(prefers-color-scheme: dark)');
  env.dark = dm.matches;
  dm.addEventListener('change', (e) => {
    env.dark = e.matches;
    view.dispatch({ effects: refreshFx.of(null) });
  });

  view = new EditorView({ parent: $('editor'), state: makeState('') });
  $('editor').addEventListener(
    'click',
    (e) => {
      const a = e.target.closest?.('[data-url]');
      if (a && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        e.stopPropagation();
        openLink(a.dataset.url);
      }
    },
    true,
  );

  $('side-files').onclick = () => setSidebar(true, 'files');
  $('side-outline').onclick = () => setSidebar(true, 'outline');

  const startup = await call('startup');
  await restoreSession();
  setSidebar(S.sidebar);
  if (S.folder) renderTree();
  else renderTree();
  if (!S.tabs.length) newTab();
  else afterTabChange();
  if (startup.paths.length) await handlePaths(startup.paths);
  updateStatus();
  send('ready');

  onHost((m) => {
    if (m.type === 'open_paths') handlePaths(m.paths);
    else if (m.type === 'flush_and_exit') {
      for (const t of S.tabs) if (isDirty(t)) send('recovery_write', { rid: t.id, text: docOf(t).toString() });
      saveSession();
      setTimeout(() => send('exit_now'), 60);
    }
  });

  window.addEventListener('focus', checkExternal);
  window.addEventListener('contextmenu', (e) => {
    if (!e.target.closest?.('.cm-content')) e.preventDefault();
  });
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('dragover', (e) => e.preventDefault());
}

let extBusy = false;
async function checkExternal() {
  if (extBusy) return;
  extBusy = true;
  try {
    for (const t of [...S.tabs]) {
      if (!t.path) continue;
      const st = await call('stat', { path: t.path });
      if (!st.exists || st.mtime === t.mtime) continue;
      if (!isDirty(t)) await reloadTab(t);
      else t.conflict = true;
    }
  } finally {
    extBusy = false;
  }
}

function onKey(e) {
  const k = e.key;
  const mod = e.ctrlKey || e.metaKey;
  if (!$('modal').hidden) return;
  if (k === 'F5' || k === 'F7' || (mod && ['r', 'p', 'u', 'g'].includes(k.toLowerCase()) && !e.shiftKey && k.toLowerCase() !== 'g')) {
    e.preventDefault();
    return;
  }
  if (!mod) return;
  const lk = k.toLowerCase();
  let handled = true;
  if (lk === 'o' && e.shiftKey) pickFolder();
  else if (lk === 'o') doOpen();
  else if (lk === 's' && e.shiftKey) saveTab(S.active, { as: true });
  else if (lk === 's') saveTab(S.active);
  else if (lk === 'n') newTab();
  else if (lk === 'w') closeTab(S.active);
  else if (lk === '/') toggleSource();
  else if (lk === 'l' && e.shiftKey) setSidebar(!S.sidebar);
  else if (lk === 'tab' || k === 'Tab') {
    const i = S.tabs.indexOf(S.active);
    const n = S.tabs.length;
    activate(S.tabs[(i + (e.shiftKey ? n - 1 : 1)) % n]);
  } else if (k === 'PageDown' || k === 'PageUp') {
    const i = S.tabs.indexOf(S.active);
    const n = S.tabs.length;
    activate(S.tabs[(i + (k === 'PageUp' ? n - 1 : 1)) % n]);
  } else handled = false;
  if (handled) {
    e.preventDefault();
    e.stopPropagation();
  }
}

init();

// Test hook used by tools/ (CDP-driven verification); the page is local-only and CSP-locked.
window.__mdit = { S, get view() { return view; }, openPath, newTab, saveTab, toggleSource, setFolder, setSidebar, sessionJson };
