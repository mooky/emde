import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { baseExtensions, headings, modeComp } from './editor.js';
import { env, refreshFx, revealFx, revealed, sourceMode } from './livepreview.js';
import { previewText } from './preview.js';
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
  theme: 'system',
  sideWidth: 260,
  sort: 'name',
  articles: [],
  shownArticle: '',
  expanded: new Set(),
};
const SIDE_MODES = ['files', 'articles', 'outline'];
const THEMES = ['system', 'light', 'dark'];
const SIDE_MIN = 200;
const SIDE_MAX = 480;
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

/* Articles view title: "my-notes.md" -> "My Notes". Display only. */
function articleTitle(path) {
  if (!path) return 'Untitled';
  const base = baseName(path).replace(/(?!^)\.[^.]*$/, '');
  const words = base.replace(/[-_\s]+/g, ' ').trim();
  return words ? words.replace(/(^| )(\p{Ll})/gu, (_, sp, c) => sp + c.toUpperCase()) : base;
}

// A hidden heading marker must not sit after the caret, or typing would land in front of it.
function openCaret(doc, pos) {
  const first = doc.line(1);
  return pos === 0 && /^#{1,6} /.test(first.text) ? first.to : pos;
}

function snapshotActive() {
  const t = S.active;
  if (!t) return;
  t.state = view.state;
  t.scroll = view.scrollDOM.scrollTop;
}

function activate(t, focus = true) {
  if (S.active === t) return revealActiveTab();
  snapshotActive();
  S.active = t;
  let st = t.state;
  if (st.facet(sourceMode) !== S.source) st = st.update({ effects: modeComp.reconfigure(sourceMode.of(S.source)) }).state;
  env.docDir = t.path ? dirName(t.path) : '';
  view.setState(st);
  // A background tab's diagrams may have been built under the other theme.
  view.dispatch({ effects: refreshFx.of(null) });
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
  renderArticles();
  scheduleSession();
}

let shownTab = null;
function renderTabs() {
  const bar = $('tabs');
  bar.hidden = S.tabs.length < 2;
  const left = bar.scrollLeft;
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
  }
  bar.scrollLeft = left;
  // Only follow the active tab when it changes, so typing or closing others doesn't undo a manual scroll.
  if (!bar.hidden && shownTab !== S.active) {
    shownTab = S.active;
    revealActiveTab();
  } else updateTabFades();
}

function revealActiveTab() {
  $('tabs').querySelector('.tab.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  updateTabFades();
}

function updateTabFades() {
  const bar = $('tabs');
  bar.classList.toggle('more-left', bar.scrollLeft > 1);
  bar.classList.toggle('more-right', bar.scrollLeft < bar.scrollWidth - bar.clientWidth - 1);
}

function initTabs() {
  const bar = $('tabs');
  bar.addEventListener('scroll', updateTabFades, { passive: true });
  // A vertical mouse wheel scrolls the strip sideways; horizontal and Ctrl (zoom) wheels are left alone.
  bar.addEventListener(
    'wheel',
    (e) => {
      if (e.ctrlKey || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
      e.preventDefault();
      bar.scrollLeft += e.deltaY * (e.deltaMode === 1 ? 40 : 1);
    },
    { passive: false },
  );
  new ResizeObserver(revealActiveTab).observe(bar);
}

function updateTitle() {
  const t = S.active;
  if (!t) return;
  send('set_title', { title: `${t.dirty ? '● ' : ''}${tabTitle(t)} — emde` });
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
    scheduleArticles(300);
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
  renderArticles();
  scheduleSession();
  refreshFolder();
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
    const effects = view.state.field(revealed) ? revealFx.of(null) : [];
    view.setState(st.update({ selection: { anchor: head }, effects }).state);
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
  t.state = t.state.update({ selection: { anchor: openCaret(t.state.doc, 0) } }).state;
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
  view.dispatch(view.state.update(view.state.replaceSelection(text), { userEvent: 'input.drop' }));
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

/* ---------- sidebar: files + articles + outline ---------- */
function setSidebar(open, mode) {
  if (mode) S.sideMode = mode;
  S.sidebar = open;
  document.body.classList.toggle('nosidebar', !open);
  $('files').hidden = S.sideMode !== 'files';
  $('outline').hidden = S.sideMode !== 'outline';
  $('articles').hidden = S.sideMode !== 'articles';
  for (const m of SIDE_MODES) $('side-' + m).classList.toggle('on', S.sideMode === m);
  $('side-toggle').setAttribute('aria-expanded', String(open));
  if (open && S.sideMode === 'articles') renderArticles();
  if (open && S.sideMode === 'outline') scheduleOutline(0);
  scheduleSession();
}

async function setFolder(path) {
  S.folder = path;
  S.expanded = new Set([path]);
  S.articles = [];
  setSidebar(true, S.sideMode === 'articles' ? 'articles' : 'files');
  send('watch_folder', { path });
  await refreshFolder();
}

const toggleSidebar = () => setSidebar(!S.sidebar);

function setSideWidth(w) {
  S.sideWidth = Math.round(Math.min(SIDE_MAX, Math.max(SIDE_MIN, w)));
  $('sidebar').style.width = S.sideWidth + 'px';
}

function initResize() {
  const h = $('side-resize');
  h.onpointerdown = (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    h.setPointerCapture(e.pointerId);
    h.classList.add('drag');
  };
  h.onpointermove = (e) => {
    if (h.hasPointerCapture(e.pointerId)) setSideWidth(e.clientX);
  };
  h.onlostpointercapture = () => {
    h.classList.remove('drag');
    view.requestMeasure();
    scheduleSession();
  };
  h.ondblclick = () => {
    setSideWidth(260);
    scheduleSession();
  };
}

/* ---------- theme ---------- */
// Native code sets the WebView2 color scheme and title bar; CSS and Mermaid follow prefers-color-scheme.
function setTheme(theme) {
  S.theme = theme;
  for (const b of $('theme').children) {
    const on = b.dataset.theme === theme;
    b.setAttribute('aria-checked', String(on));
    if (on) $('theme-btn').setAttribute('aria-label', `Theme: ${b.textContent}`);
  }
  send('set_theme', { theme });
}

function chooseTheme(theme) {
  setTheme(theme);
  scheduleSession();
}

// The popover gives Esc, outside-click dismissal and focus return; this adds the menu behaviour.
function initThemeMenu() {
  const menu = $('theme');
  const items = [...menu.children];
  $('theme-btn').onmousedown = (e) => e.preventDefault(); // keep the editor focused
  menu.addEventListener('toggle', (e) => {
    if (e.newState === 'open') items.find((b) => b.dataset.theme === S.theme).focus();
  });
  for (const b of items) {
    b.onclick = () => {
      chooseTheme(b.dataset.theme);
      menu.hidePopover();
    };
  }
  menu.onkeydown = (e) => {
    const i = items.indexOf(document.activeElement);
    const n = items.length;
    const to = { ArrowDown: (i + 1) % n, ArrowUp: (i + n - 1) % n, Home: 0, End: n - 1 }[e.key];
    if (e.key === 'Tab') menu.hidePopover();
    else if (to !== undefined) {
      e.preventDefault();
      items[to].focus();
    }
  };
}

/* ---------- folder contents ---------- */
let folderSeq = 0;
async function refreshFolder() {
  const seq = ++folderSeq;
  const folder = S.folder;
  const list = folder ? await call('list_articles', { path: folder }) : [];
  if (seq !== folderSeq) return;
  followRenames(S.articles, list);
  S.articles = list;
  renderArticles();
  await renderTree();
}

// An open file that vanished while exactly one new file with its mtime appeared was renamed.
function followRenames(prev, list) {
  const was = new Set(prev.map((f) => normPath(f.path)));
  const now = new Set(list.map((f) => normPath(f.path)));
  let moved = false;
  for (const t of S.tabs) {
    if (!t.path || !t.mtime) continue;
    const key = normPath(t.path);
    if (!was.has(key) || now.has(key)) continue;
    const open = new Set(S.tabs.map((x) => x.path && normPath(x.path)));
    const c = list.filter((f) => f.mtime === t.mtime && !was.has(normPath(f.path)) && !open.has(normPath(f.path)));
    if (c.length !== 1) continue;
    t.path = c[0].path;
    if (t === S.active) env.docDir = dirName(t.path);
    moved = true;
  }
  if (moved) {
    renderTabs();
    updateTitle();
    updateStatus();
    scheduleSession();
  }
}

/* ---------- articles ---------- */
let articleTimer = 0;
function scheduleArticles(ms) {
  if (!S.sidebar || S.sideMode !== 'articles') return;
  clearTimeout(articleTimer);
  articleTimer = setTimeout(renderArticles, ms);
}

function renderArticles() {
  const box = $('articles');
  const top = box.scrollTop;
  box.textContent = '';
  const activePath = S.active?.path ? normPath(S.active.path) : '';
  // Open tabs preview their buffer (unsaved edits included), everything else what's on disk.
  const open = new Map(S.tabs.filter((t) => t.path).map((t) => [normPath(t.path), t]));
  const headOf = (t) => docOf(t).sliceString(0, 2048);
  const card = (title, head, on, onclick) => {
    const r = el('div', 'row card' + (on ? ' on' : ''));
    const top = el('div', 'top');
    top.append(el('span', 't', title));
    r.append(top);
    const preview = previewText(head);
    if (preview) r.append(el('div', 'pv', preview));
    r.onclick = onclick;
    box.append(r);
    return r;
  };

  let current = null;
  // Restore the scroll position, then follow the active card only when it changes,
  // so re-renders while typing don't move the list.
  const settle = () => {
    box.scrollTop = top;
    if (current && S.shownArticle !== activePath && !box.hidden && S.sidebar) {
      current.scrollIntoView({ block: 'nearest' });
      S.shownArticle = activePath;
    }
  };

  if (S.folder) {
    const bar = el('div', 'sort');
    for (const [key, label] of [['name', 'Name'], ['modified', 'Modified']]) {
      const b = el('span', 'opt' + (S.sort === key ? ' on' : ''), label);
      b.title = 'Sort by ' + label.toLowerCase();
      b.onclick = () => {
        S.sort = key;
        renderArticles();
        scheduleSession();
      };
      bar.append(b);
    }
    box.append(bar);
  }

  for (const t of S.tabs) if (!t.path) card(articleTitle(null), headOf(t), t === S.active, () => activate(t));

  if (!S.folder) {
    // Without a folder the open files are the articles.
    for (const t of S.tabs) {
      if (!t.path) continue;
      const r = card(articleTitle(t.path), headOf(t), t === S.active, () => activate(t));
      r.title = t.path;
      if (t === S.active) current = r;
    }
    const hint = box.querySelector('.card') ? 'Open a folder to see all articles' : 'No folder open.';
    const b = el('button', 'primary', 'Open folder…');
    b.onclick = pickFolder;
    box.append(el('div', 'empty', hint), b);
    return settle();
  }
  if (!S.articles.length) box.append(el('div', 'empty', 'No Markdown files.'));

  const root = normPath(S.folder).replace(/\\$/, '');
  const groups = new Map();
  for (const f of S.articles) {
    const dir = dirName(f.path);
    const rel = normPath(dir).length > root.length ? dir.slice(root.length + 1) : '';
    if (!groups.has(rel)) groups.set(rel, []);
    groups.get(rel).push({ ...f, title: articleTitle(f.path) });
  }
  const text = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
  const byName = (a, b) => text(a.title, b.title) || text(a.path, b.path);
  const newest = (g) => Math.max(...groups.get(g).map((f) => f.mtime));
  const order = [...groups.keys()].sort((a, b) => (!a ? -1 : !b ? 1 : S.sort === 'modified' ? newest(b) - newest(a) : text(a, b)));
  for (const rel of order) {
    if (rel) box.append(el('div', 'group', rel.replace(/\\/g, ' / ')));
    const files = groups.get(rel).sort(S.sort === 'modified' ? (a, b) => b.mtime - a.mtime : byName);
    for (const f of files) {
      const on = normPath(f.path) === activePath;
      const t = open.get(normPath(f.path));
      const r = card(f.title, t ? headOf(t) : f.head, on, () => openPath(f.path));
      r.title = f.path;
      if (S.sort === 'modified') r.firstChild.append(el('span', 'date', shortDate(f.mtime)));
      if (on) current = r;
    }
  }
  settle();
}

function shortDate(ms) {
  const d = new Date(ms);
  const today = d.toDateString() === new Date().toDateString();
  return d.toLocaleString(undefined, today ? { hour: 'numeric', minute: '2-digit' } : { month: 'short', day: 'numeric' });
}

let treeSeq = 0;
async function renderTree() {
  const seq = ++treeSeq;
  const box = $('files');
  if (!S.folder) {
    const b = el('button', 'primary', 'Open folder…');
    b.onclick = pickFolder;
    box.replaceChildren(el('div', 'empty', 'No folder open.'), b);
    return;
  }
  const head = el('div', 'root', baseName(S.folder));
  head.title = S.folder;
  const change = el('span', 'btn', 'change');
  change.onclick = pickFolder;
  head.append(change);
  const list = el('div', 'tree');
  await renderDir(list, S.folder, 0);
  if (seq !== treeSeq) return;
  // Swap in the finished tree so refreshes don't flicker.
  const top = box.scrollTop;
  box.replaceChildren(head, list);
  box.scrollTop = top;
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
      view.dispatch({ selection: { anchor: h.pos }, effects: EditorView.scrollIntoView(h.pos, { y: 'start', yMargin: 8 }), userEvent: 'select' });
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
    theme: S.theme,
    sideWidth: S.sideWidth,
    sort: S.sort,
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
  S.sideMode = SIDE_MODES.includes(s.sideMode) ? s.sideMode : 'files';
  S.sort = s.sort === 'modified' ? 'modified' : 'name';
  S.theme = THEMES.includes(s.theme) ? s.theme : 'system';
  if (Number.isFinite(s.sideWidth)) S.sideWidth = s.sideWidth;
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
    t.state = t.state.update({ selection: { anchor: openCaret(t.state.doc, Math.min(x.sel || 0, t.state.doc.length)) } }).state;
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

  for (const m of SIDE_MODES) $('side-' + m).onclick = () => setSidebar(true, m);
  $('side-toggle').onmousedown = (e) => e.preventDefault(); // keep the editor focused
  $('side-toggle').onclick = toggleSidebar;
  initResize();
  initTabs();
  initThemeMenu();

  const startup = await call('startup');
  await restoreSession();
  setTheme(S.theme); // before 'ready', so the window is first shown in the chosen theme
  setSideWidth(S.sideWidth);
  setSidebar(S.sidebar);
  if (S.folder) send('watch_folder', { path: S.folder });
  refreshFolder();
  if (!S.tabs.length) newTab();
  else afterTabChange();
  if (startup.paths.length) await handlePaths(startup.paths);
  updateStatus();
  send('ready');

  onHost((m) => {
    if (m.type === 'open_paths') handlePaths(m.paths);
    else if (m.type === 'fs_changed') refreshFolder();
    else if (m.type === 'flush_and_exit') {
      for (const t of S.tabs) if (isDirty(t)) send('recovery_write', { rid: t.id, text: docOf(t).toString() });
      saveSession();
      setTimeout(() => send('exit_now'), 60);
    }
  });

  window.addEventListener('focus', () => {
    checkExternal();
    refreshFolder();
  });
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
  else if (lk === 'l' && e.shiftKey) toggleSidebar();
  else if (lk === 'd' && e.shiftKey) chooseTheme(THEMES[(THEMES.indexOf(S.theme) + 1) % THEMES.length]);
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
window.__emde = { S, get view() { return view; }, openPath, newTab, saveTab, toggleSource, setFolder, setSidebar, sessionJson };
