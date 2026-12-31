import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { ensureSyntaxTree, syntaxTreeAvailable } from '@codemirror/language';
import { baseExtensions, headings, markdownSupport, modeComp, prefs } from './editor.js';
import { diagramActions, diagramAt, diagramFile, env, imageUrl, refreshFx, revealFx, revealed, sourceMode } from './livepreview.js';
import { DOC_CSS, exportBody, exportDocument } from './export.js';
import { previewText } from './preview.js';
import {
  IMG_RE, articleTitle, baseName, dirName, findRenamed, groupArticles, imageMarkdown, normPath, openCaret,
  restoreTabs, sessionData, movedPath, holdTurns, addRecent, dropRecent, readRecent, moveRecent, slowNotes, quickItems, filterQuick, locate, MAX_IMAGE, toBase64, tabScrollStep, tabMouseDown, closeFromStrip, tabCloser, inTurn, tabSettler, openDoc, unsaved, diskAction, holdBehind, BEHIND_DIALOG, searchRunner, searchNote, matchRange,
  LINE_WIDTHS, readLineWidth, readZoom, stepZoom, wheelZoom, zoomKey, pngSize,
  MAX_EXPORT_IMAGES, exportTitle, isPrintKey, isQuickKey, isSearchKey, appCommand, HELP, FEATURES,
} from './logic.js';
import { call, onHost, send } from './host.js';
import { findDefinition, findFootnote, findHeading, linkTarget, onLinkClick } from './links.js';

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

/* ---------- global state ---------- */
const S = {
  tabs: [],
  unread: [], // saved entries whose recovery file could not be read; see restoreTabs
  active: null,
  source: false,
  autosave: true,
  folder: null,
  sidebar: false,
  sideMode: 'files',
  theme: 'system',
  diagrams: 'flat',
  zoom: 1,
  lineWidth: 'normal',
  sideWidth: 260,
  sort: 'name',
  articles: [],
  textFiles: [], // the folder's other files that emde opens
  listing: false, // the folder's files are not known yet
  recent: [],
  shownArticle: '',
  expanded: new Set(),
};
const SIDE_MODES = ['files', 'articles', 'outline'];
const THEMES = ['system', 'light', 'dark'];
const DIAGRAM_THEMES = ['flat', 'hand'];
const SIDE_MIN = 200;
const SIDE_MAX = 480;
let view;

/* ---------- modal ---------- */
let dismiss; // answers the open dialog as cancelled
// `field` adds a text box holding `field.value`, which is updated with what was typed. `field.select`
// is how much of it starts out selected.
function ask(text, buttons, field) {
  dismiss?.();
  $('diagram-menu')?.hidePopover();
  closeQuick(false);
  closeSearch(false);
  closeHelp(false);
  return new Promise((resolve) => {
    const m = $('modal');
    m.textContent = '';
    const box = el('div', 'box');
    box.append(el('p', null, text));
    let input;
    if (field) {
      input = el('input');
      input.type = 'text';
      input.value = field.value;
      input.spellcheck = false;
      input.setAttribute('aria-label', text);
      input.onkeydown = (e) => {
        if (e.key !== 'Enter' || e.isComposing) return;
        e.preventDefault();
        done(0);
      };
      box.append(input);
    }
    const row = el('div', 'row');
    const release = holdBehind(BEHIND_DIALOG.map($));
    const done = (i) => {
      if (input) field.value = input.value;
      dismiss = null;
      m.hidden = true;
      release(); // before the editor is focused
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
    if (input) {
      input.focus();
      input.setSelectionRange(0, field.select ?? input.value.length);
    } else row.firstChild.focus();
    dismiss = () => done(-1);
  });
}

/* ---------- tabs ---------- */
const activeTab = () => S.active;
const docOf = (t) => (t === S.active ? view.state.doc : t.state.doc);
const isDirty = (t) => unsaved(t, docOf(t));
const DISK_NOTE = { changed: 'Changed on disk', deleted: 'Deleted from disk' };

function makeState(text) {
  return EditorState.create({ doc: text, extensions: baseExtensions({ onChange, source: S.source, onImages: pasteImages }) });
}

// `fresh` marks a tab given a path where there was no file, until it is saved or takes a file that appears.
function makeTab({ id, path = null, text = '', eol = '\n', bom = false, mtime = 0, fresh = false }) {
  const state = makeState(text);
  return { id: id || uid(), path, eol, bom, mtime, fresh, state, savedDoc: state.doc, dirty: false, disk: null, scroll: 0, recTimer: 0, autoTimer: 0 };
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
  if (S.active === t) return revealActiveTab();
  snapshotActive();
  S.active = t;
  let st = t.state;
  if (st.facet(sourceMode) !== S.source) st = st.update({ effects: modeComp.reconfigure(sourceMode.of(S.source)) }).state;
  env.docDir = t.path ? dirName(t.path) : '';
  view.setState(st);
  // A background tab's diagrams may have been built under the other theme.
  view.dispatch({ effects: refreshFx.of(null) });
  checkTab(t);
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
  const left = bar.scrollLeft;
  const hadFocus = bar.contains(document.activeElement);
  bar.textContent = '';
  for (const t of S.tabs) {
    const d = el('div', 'tab' + (t === S.active ? ' on' : '') + (t.dirty ? ' dirty' : '') + (t.disk ? ` ${t.disk}` : ''));
    const note = DISK_NOTE[t.disk];
    d.title = (t.path || 'Untitled') + (note ? `\n${note}` : '');
    d.setAttribute('role', 'tab');
    d.setAttribute('aria-selected', String(t === S.active));
    d.setAttribute('aria-label', [tabTitle(t), t.dirty && 'unsaved', note?.toLowerCase()].filter(Boolean).join(', '));
    d.tabIndex = t === S.active ? 0 : -1;
    const x = el('span', 'x', t.dirty ? '●' : '×');
    x.title = t === S.active ? 'Close tab (Ctrl+W)' : 'Close tab (middle-click)';
    x.setAttribute('aria-hidden', 'true');
    if (note) {
      const warn = el('span', 'warn', '!');
      warn.setAttribute('aria-hidden', 'true');
      d.append(warn);
    }
    d.append(el('span', 't', tabTitle(t)), x);
    d.onmousedown = (e) =>
      tabMouseDown(e, {
        select: () => {
          activate(t);
          view.focus();
        },
        close: () => closeTab(t),
      });
    d.querySelector('.x').onclick = (e) => {
      e.stopPropagation();
      closeTab(t);
    };
    bar.append(d);
  }
  bar.scrollLeft = left;
  if (hadFocus) bar.querySelector('.tab.on')?.focus({ preventScroll: true });
  // Only follow the active tab when it changes, so typing or closing others doesn't undo a manual scroll.
  if (shownTab !== S.active) {
    shownTab = S.active;
    revealActiveTab();
  } else updateTabOverflow();
}

const TAB_FADE = 24; // matches the fade and scroll padding in styles.css

function revealActiveTab() {
  updateTabOverflow(); // first, since showing the arrows narrows the strip
  $('tabs').querySelector('.tab.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  updateTabOverflow();
}

// Arrows appear only when the tabs do not fit, and each is disabled at its end. aria-disabled, unlike
// `disabled`, leaves keyboard focus on the button when it gets there.
function updateTabOverflow() {
  const bar = $('tabs');
  const left = $('tabs-left');
  const right = $('tabs-right');
  // Would the tabs still overflow without the arrows taking up room?
  const spare = left.offsetWidth + right.offsetWidth;
  left.hidden = right.hidden = bar.scrollWidth - bar.clientWidth <= spare + 1;
  const moreLeft = bar.scrollLeft > 1;
  const moreRight = bar.scrollLeft < bar.scrollWidth - bar.clientWidth - 1;
  bar.classList.toggle('more-left', moreLeft);
  bar.classList.toggle('more-right', moreRight);
  left.setAttribute('aria-disabled', String(!moreLeft));
  right.setAttribute('aria-disabled', String(!moreRight));
}

function scrollTabs(dir) {
  const bar = $('tabs');
  const rects = [...bar.children].map((t) => t.getBoundingClientRect());
  bar.scrollLeft += tabScrollStep(rects, bar.getBoundingClientRect(), dir, TAB_FADE);
}

function initTabs() {
  const bar = $('tabs');
  bar.addEventListener('scroll', updateTabOverflow, { passive: true });
  for (const [id, dir] of [['tabs-left', -1], ['tabs-right', 1]]) {
    $(id).onmousedown = (e) => e.preventDefault(); // keep the editor focused
    $(id).onclick = () => scrollTabs(dir);
  }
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
  bar.addEventListener('keydown', (e) => {
    const n = S.tabs.length;
    const i = S.tabs.indexOf(S.active);
    const to = { ArrowLeft: (i + n - 1) % n, ArrowRight: (i + 1) % n, Home: 0, End: n - 1 }[e.key];
    if (e.ctrlKey || e.altKey) return;
    if (e.key === 'Delete') closeFromStrip(() => closeTab(S.active, false), () => bar.querySelector('.tab.on')?.focus());
    else if (to !== undefined) activate(S.tabs[to], false);
    else if (e.key === 'Enter' || e.key === ' ') view.focus();
    else return;
    e.preventDefault();
  });
}

/* ---------- title bar, keyboard reach ---------- */
// The native side puts its snap-layout zone over the maximize button, so it needs to know where that is.
function sendMaxRect() {
  const r = $('win-max').getBoundingClientRect();
  const k = devicePixelRatio;
  send('max_rect', { x: r.x * k, y: r.y * k, w: r.width * k, h: r.height * k });
}

function setMaximized(on) {
  document.body.classList.toggle('maximized', on);
  $('win-max').setAttribute('aria-label', on ? 'Restore' : 'Maximize');
  sendMaxRect();
}

function initWindowControls() {
  for (const [id, cmd] of [['win-min', 'minimize'], ['win-max', 'toggle_maximize'], ['win-close', 'close_window']]) {
    $(id).onmousedown = (e) => e.preventDefault(); // keep the editor focused
    $(id).onclick = () => send(cmd);
  }
  // Also fires for DPI and zoom changes.
  window.addEventListener('resize', sendMaxRect);
  sendMaxRect();
}

// A clickable element that is not a <button>: reachable by Tab, activated by Enter or Space.
function pressable(e, label) {
  e.tabIndex = 0;
  e.setAttribute('role', 'button');
  if (label) e.setAttribute('aria-label', label);
  return e;
}

// Lists are rebuilt while in use; put keyboard focus back on the same item.
function keepFocus(box, render) {
  const key = box.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  render();
  if (key) [...box.querySelectorAll('[data-key]')].find((e) => e.dataset.key === key)?.focus({ preventScroll: true });
}

// F6 and Shift+F6 move between the top bar, the sidebar and the editor.
function cycleRegion(back) {
  const regions = [
    { el: $('topbar'), focus: () => $('tabs').querySelector('.tab.on')?.focus() },
    { el: $('sidebar'), focus: () => S.sidebar && $('side-' + S.sideMode).focus() },
    { el: $('editor'), focus: () => view.focus() },
  ].filter((r) => S.sidebar || r.el.id !== 'sidebar');
  const i = regions.findIndex((r) => r.el.contains(document.activeElement));
  const n = regions.length;
  regions[i < 0 ? n - 1 : (i + (back ? n - 1 : 1)) % n].focus();
}

function updateTitle() {
  const t = S.active;
  if (!t) return;
  send('set_title', { title: `${t.dirty ? '● ' : ''}${tabTitle(t)} — emde` });
}

let wordTimer = 0;
function updateStatus() {
  const t = S.active;
  $('st-path').textContent = !t ? '' : !t.path ? 'Untitled (not saved)' : t.fresh ? `${t.path} (new, not saved)` : t.path;
  clearTimeout(wordTimer);
  wordTimer = setTimeout(() => {
    const txt = view.state.doc.toString();
    const words = (txt.match(/\S+/g) || []).length;
    const a = pressable(el('span', 'btn', `Autosave ${S.autosave ? 'on' : 'off'}`));
    a.dataset.key = 'autosave';
    a.onclick = () => {
      S.autosave = !S.autosave;
      updateStatus();
      scheduleSession();
    };
    const m = pressable(el('span', 'btn', S.source ? 'Source' : 'Live'));
    m.dataset.key = 'mode';
    m.title = 'Toggle source mode (Ctrl+/)';
    m.onclick = () => toggleSource();
    const right = [`${words} words`, a, m];
    const cur = S.active;
    if (cur?.disk) {
      const w = pressable(el('span', 'btn warn', `${DISK_NOTE[cur.disk]}: resolve`));
      w.dataset.key = 'disk';
      w.title = 'Choose what to do (Ctrl+S). Autosave is paused for this file.';
      w.onclick = () => saveTab(cur);
      right.unshift(w);
    }
    keepFocus($('st-right'), () => $('st-right').replaceChildren(...right));
  }, 150);
}

function newTab(opts = {}, focus = true) {
  const t = makeTab(opts);
  S.tabs.push(t);
  activate(t, focus);
  return t;
}

// Saves and disk checks for one tab run one after another, so a check never sees half of a save.
const inTab = inTurn((t, job, opts) => job(t, opts));
const saveTab = Object.assign((t, opts) => inTab(t, writeTab, opts), { idle: inTab.idle });
const checkTab = (t) => inTab(t, syncDisk);
const checkExternal = () => Promise.all(S.tabs.map(checkTab));

// False if the user cancels or the save fails.
const settleTab = tabSettler({
  save: saveTab,
  isDirty,
  autosaves: (t) => t.path && S.autosave && !t.disk && !t.fresh,
  ask: (t) => {
    const name = tabTitle(t);
    const text = t.disk === 'deleted' ? `${name} was deleted from disk. Save it again before closing?` : `Save changes to ${name}?`;
    return ask(text, ['Save', "Don't save", 'Cancel']);
  },
});

// The disk is looked at first: a file can go or change without the app hearing of it.
const settleClose = async (t) => {
  await checkTab(t);
  return settleTab(t);
};

const closeTab = tabCloser(S.tabs, settleClose, (t, i, focus) => {
  clearTimeout(t.recTimer);
  clearTimeout(t.autoTimer);
  if (S.active === t) {
    S.active = null;
    if (!S.tabs.length) newTab({}, focus);
    else activate(S.tabs[Math.min(i, S.tabs.length - 1)], focus);
  } else afterTabChange();
});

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
    autosaveSoon(t);
    scheduleSession();
  } else if (u.selectionSet) {
    scheduleOutline(250);
  }
}

function writeRecovery(t) {
  if (isDirty(t)) send('recovery_write', { rid: t.id, text: docOf(t).toString() });
}

function autosaveSoon(t) {
  clearTimeout(t.autoTimer);
  // Autosave never creates a file: a new one waits for the user's own save.
  if (t.dirty && t.path && S.autosave && !t.fresh) t.autoTimer = setTimeout(() => saveTab(t, { auto: true }), 1500);
}

/* ---------- save / open ---------- */
// `seen` is the disk state the user was told of before choosing to save.
async function writeTab(t, { as = false, auto = false, seen = null, tries = 0 } = {}) {
  if (!S.tabs.includes(t)) return true; // closed while this save waited: ask nothing
  if (auto && t.fresh) return false;
  let path = t.path;
  // The mtime the file must still have (0: there must be none). Null after the save dialog, which asks itself.
  let expect = null;
  if (!path || as) {
    if (auto) return false;
    const name = path ? baseName(path) : 'Untitled.md';
    path = await call('save_dialog', { name, dir: path ? dirName(path) : S.folder || '' });
    if (!path) return false;
  } else {
    await syncDisk(t);
    path = t.path;
    expect = t.mtime;
    if (t.disk === 'deleted') {
      if (auto) return false;
      if (seen !== 'deleted' && (await ask(`${baseName(path)} was deleted from disk.`, ['Save it again', 'Cancel'])) !== 0) return false;
      expect = 0;
    } else if (t.disk) {
      if (auto) return false;
      const { mtime } = await call('stat', { path });
      const what = t.fresh ? 'was created on disk after this tab was opened' : 'changed on disk since it was opened';
      const r = await ask(`${baseName(path)} ${what}.`, ['Overwrite', 'Reload from disk', 'Cancel']);
      if (r === 1) return reloadTab(t);
      if (r !== 0) return false;
      expect = mtime;
    }
  }
  const doc = openDoc(S.tabs, t, docOf);
  if (!doc) return true; // closed while this save waited
  const text = t.eol === '\r\n' ? doc.toString().replace(/\n/g, '\r\n') : doc.toString();
  const r = await call('write_file', { path, text, bom: t.bom, expect });
  if (!r.ok) {
    // The file changed after it was checked: look again, and ask again if that is still so.
    if (r.changed && tries < 2) return writeTab(t, { auto, tries: tries + 1 });
    if (!auto) await ask(`Could not save: ${r.error}`, ['OK']);
    return false;
  }
  if (t.fresh || t.path !== path) remember(path);
  t.path = path;
  t.mtime = r.mtime;
  t.disk = null;
  t.fresh = false;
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

// Marks a tab whose file was deleted or changed, or clears the mark.
function setDisk(t, disk) {
  if (t.disk === disk) return;
  t.disk = disk;
  t.dirty = isDirty(t);
  if (disk === 'deleted') {
    // The tab may now hold the only copy.
    writeRecovery(t);
    saveSession();
  } else scheduleSession();
  if (!disk) autosaveSoon(t);
  renderTabs();
  updateTitle();
  updateStatus();
}

// Compares a tab with its file. Unsaved edits are never replaced here.
async function syncDisk(t) {
  const path = t.path;
  if (!path) return;
  const current = () => S.tabs.includes(t) && t.path === path;
  const st = await call('stat', { path });
  if (!current()) return;
  // A file that was never there is not a deleted one.
  const gone = () => setDisk(t, t.fresh ? null : 'deleted');
  if (!st.exists) return gone();
  if (st.mtime === t.mtime && !t.disk) return;
  const r = await call('read_file', { path });
  if (!current()) return;
  if (!r.ok) {
    if (r.missing) return gone();
    // No longer text emde can read: say so once.
    if (r.refused && t.disk !== 'changed') openFailed(path, r.error);
    // The tab still holds the only copy of the deleted file's text.
    if (t.disk === 'deleted') t.savedDoc = makeState('').doc;
    return setDisk(t, 'changed');
  }
  const disk = r.text.replace(/\r\n?/g, '\n');
  const action = diskAction({ flag: t.disk, sameTime: r.mtime === t.mtime, disk, doc: docOf(t).toString(), saved: t.savedDoc.toString() });
  if (action === 'reload') return applyDisk(t, r);
  if (action === 'changed') {
    // The new file is what the tab's text now differs from, so that text stays unsaved.
    if (t.disk === 'deleted') t.savedDoc = makeState(disk).doc;
    return setDisk(t, 'changed');
  }
  t.savedDoc = action === 'same' ? docOf(t) : makeState(disk).doc;
  t.mtime = r.mtime;
  t.bom = r.bom;
  t.eol = r.text.includes('\r\n') ? '\r\n' : '\n';
  if (t.fresh) {
    t.fresh = false;
    updateStatus();
  }
  const dirty = t.dirty;
  if (t.disk) setDisk(t, null);
  else if ((t.dirty = isDirty(t)) !== dirty) {
    renderTabs();
    updateTitle();
  }
}

// Messages about files that could not be opened or restored. Not awaited, so that start-up carries on and
// the window is shown; those not yet dismissed are listed together.
const failures = [];
const openFailed = (path, error) => report(`Could not open ${baseName(path)}: ${error}`);
function report(message) {
  const shown = failures.push(message);
  ask(failures.join('\n\n'), ['OK']).then(() => {
    if (failures.length === shown) failures.length = 0;
  });
}

// Replaces the tab's text with what was read from its file.
function applyDisk(t, r) {
  const st = makeState(r.text.replace(/\r\n?/g, '\n'));
  t.eol = r.text.includes('\r\n') ? '\r\n' : '\n';
  t.bom = r.bom;
  t.mtime = r.mtime;
  t.fresh = false;
  t.savedDoc = st.doc;
  t.dirty = false;
  t.disk = null;
  if (S.active === t) {
    const head = Math.min(view.state.selection.main.head, st.doc.length);
    const effects = view.state.field(revealed) ? revealFx.of(null) : [];
    view.setState(st.update({ selection: { anchor: head }, effects }).state);
  } else t.state = st;
  renderTabs();
  updateTitle();
  updateStatus();
  scheduleOutline(0);
  scheduleSession();
}

// The user's choice to drop their edits for the file's text.
async function reloadTab(t) {
  const r = await call('read_file', { path: t.path });
  if (!r.ok) {
    if (r.missing) setDisk(t, 'deleted');
    else openFailed(t.path, r.error);
    return false;
  }
  applyDisk(t, r);
  return true;
}

// The tab already open on `path`, brought to the front.
function showOpen(path) {
  const key = normPath(path);
  const ex = S.tabs.find((t) => t.path && normPath(t.path) === key);
  if (!ex) return null;
  activate(ex);
  // Its file may have appeared since, with nothing else to say so.
  if (ex.fresh) checkTab(ex);
  return ex;
}

// Adds a tab for a path, in place of an untouched Untitled tab if that is all there is.
function addPathTab(t) {
  const only = S.tabs.length === 1 ? S.tabs[0] : null;
  const reuse = only && !only.path && !isDirty(only) ? only : null;
  S.tabs.push(t);
  if (reuse) {
    S.tabs.splice(S.tabs.indexOf(reuse), 1);
    if (S.active === reuse) S.active = null;
  }
  activate(t);
  return t;
}

async function openPath(path, { quiet = false } = {}) {
  const ex = showOpen(path);
  if (ex) {
    if (!ex.fresh) remember(ex.path);
    return ex;
  }
  const r = await call('read_file', { path });
  if (!r.ok) {
    if (!quiet) openFailed(path, r.error);
    return null;
  }
  const t = makeTab({ path, text: r.text, eol: r.text.includes('\r\n') ? '\r\n' : '\n', bom: r.bom, mtime: r.mtime });
  t.state = t.state.update({ selection: { anchor: openCaret(t.state.doc, 0) } }).state;
  remember(path);
  return addPathTab(t);
}

// A path from the command line with nothing there: a tab for it, and no file until it is saved.
async function openNew(path) {
  if (showOpen(path)) return;
  const error = IMG_RE.test(path) ? 'there is no such file' : (await call('new_file', { path })).error;
  if (error) openFailed(path.replace(/[\\/]+$/, ''), error);
  else if (!showOpen(path)) addPathTab(makeTab({ path, fresh: true }));
}

async function handlePaths(paths) {
  if (paths.length) {
    closeQuick();
    closeSearch();
  }
  for (const p of paths) {
    const st = await call('stat', { path: p });
    if (!st.exists) await openNew(p);
    else if (st.isDir) await setFolder(p);
    else if (IMG_RE.test(p)) insertImage(p);
    else await openPath(p);
  }
}

// Saves pasted images for the active document and inserts links to them.
async function pasteImages(images) {
  const t = S.active;
  if (!t.path || t.fresh || t.disk === 'deleted') {
    if ((await ask('Save this document first, so that the image can be saved beside it.', ['Save', 'Cancel'])) !== 0) return;
    if (!(await saveTab(t))) return;
  }
  const links = [];
  let error = '';
  for (const image of images) {
    if (image.size > MAX_IMAGE) error = `the image is larger than ${MAX_IMAGE >> 20} MB`;
    else {
      const data = toBase64(new Uint8Array(await image.arrayBuffer()));
      const r = await call('save_image', { doc: t.path, data });
      if (r.ok) links.push(imageMarkdown(r.link));
      else error = r.error;
    }
  }
  if (links.length && S.tabs.includes(t)) {
    activate(t);
    view.dispatch(view.state.update(view.state.replaceSelection(links.join('\n')), { userEvent: 'input.paste', scrollIntoView: true }));
  }
  if (error) await ask(`Could not paste the image: ${error}`, ['OK']);
}

function insertImage(p) {
  const t = S.active;
  const text = imageMarkdown(p, t?.path);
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
  for (const m of SIDE_MODES) $('side-' + m).setAttribute('aria-pressed', String(S.sideMode === m));
  $('side-toggle').setAttribute('aria-expanded', String(open));
  if (open && S.sideMode === 'articles') renderArticles();
  if (open && S.sideMode === 'outline') scheduleOutline(0);
  scheduleSession();
}

async function setFolder(path) {
  closeSearch(); // its matches are from the old folder
  S.folder = path;
  S.expanded = new Set([path]);
  S.articles = [];
  S.textFiles = [];
  S.listing = true;
  remember(path, true);
  setSidebar(true, S.sideMode === 'articles' ? 'articles' : 'files');
  send('watch_folder', { path });
  await refreshFolder();
}

const toggleSidebar = () => setSidebar(!S.sidebar);

function setSideWidth(w) {
  S.sideWidth = Math.round(Math.min(SIDE_MAX, Math.max(SIDE_MIN, w)));
  document.body.style.setProperty('--sw', S.sideWidth + 'px');
  $('side-resize').setAttribute('aria-valuenow', S.sideWidth);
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
  h.onkeydown = (e) => {
    const step = { ArrowLeft: -16, ArrowRight: 16 }[e.key];
    if (!step) return;
    e.preventDefault();
    setSideWidth(S.sideWidth + step);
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
  for (const b of $('theme').querySelectorAll('[data-theme]')) {
    const on = b.dataset.theme === theme;
    b.setAttribute('aria-checked', String(on));
    if (on) $('theme-btn').setAttribute('aria-label', `View settings. Theme: ${b.textContent}`);
  }
  send('set_theme', { theme });
}

function chooseTheme(theme) {
  setTheme(theme);
  scheduleSession();
}

function setDiagramTheme(diagrams) {
  S.diagrams = diagrams;
  env.hand = diagrams === 'hand';
  for (const b of $('theme').querySelectorAll('[data-diagrams]')) b.setAttribute('aria-checked', String(b.dataset.diagrams === diagrams));
  view.dispatch({ effects: refreshFx.of(null) });
}

/* ---------- reading settings ---------- */
// The native side zooms the whole page; WebView2's own zoom keys and gestures are off.
function setZoom(zoom) {
  S.zoom = zoom;
  send('set_zoom', { factor: zoom });
  const label = `Zoom: ${Math.round(zoom * 100)}%`;
  $('zoom-label').textContent = label;
  $('zoom-group').setAttribute('aria-label', label);
}

function zoomBy(dir) {
  const zoom = stepZoom(S.zoom, dir);
  if (zoom === S.zoom) return;
  setZoom(zoom);
  scheduleSession();
}

function initZoomWheel() {
  let carry = 0;
  window.addEventListener(
    'wheel',
    (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      e.stopPropagation();
      const r = wheelZoom(carry, e.deltaY * (e.deltaMode === 1 ? 40 : 1) * devicePixelRatio);
      carry = r.carry;
      if (r.step) zoomBy(r.step);
    },
    { passive: false, capture: true },
  );
}

function setLineWidth(width) {
  S.lineWidth = width;
  const px = LINE_WIDTHS[width];
  document.body.style.setProperty('--line-width', px ? px + 'px' : 'none');
  for (const b of $('theme').querySelectorAll('[data-width]')) b.setAttribute('aria-checked', String(b.dataset.width === width));
  view.requestMeasure();
}

function setSpellcheck(on) {
  prefs.spellcheck = on;
  $('spellcheck').setAttribute('aria-checked', String(on));
  view.dispatch({});
}

// Arrow keys, Home and End in a popover menu.
function menuKeys(menu) {
  menu.onkeydown = (e) => {
    const items = [...menu.querySelectorAll('button:not([hidden])')];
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

// The popover gives Esc, outside-click dismissal and focus return; this adds the menu behaviour.
function initThemeMenu() {
  const menu = $('theme');
  const items = [...menu.querySelectorAll('button')];
  $('theme-btn').onmousedown = (e) => e.preventDefault(); // keep the editor focused
  menu.addEventListener('toggle', (e) => {
    if (e.newState === 'open') items.find((b) => b.dataset.theme === S.theme).focus();
  });
  for (const b of items) {
    b.onclick = () => {
      // The menu stays open for another step.
      if (b.dataset.zoom) return zoomBy(Number(b.dataset.zoom));
      if (b.dataset.export) {
        menu.hidePopover();
        return runExport(b.dataset.export);
      }
      if (b.dataset.theme) chooseTheme(b.dataset.theme);
      else {
        if (b.dataset.diagrams) setDiagramTheme(b.dataset.diagrams);
        else if (b.dataset.width) setLineWidth(b.dataset.width);
        else setSpellcheck(!prefs.spellcheck);
        scheduleSession();
      }
      menu.hidePopover();
    };
  }
  menuKeys(menu);
}

/* ---------- diagram copy and save ---------- */
let diagramTarget = ''; // the source the open diagram menu acts on
let exporting = false;
let noteTimer = 0;

// `stay` leaves it there until the next note.
function note(text, stay = false) {
  clearTimeout(noteTimer);
  $('st-note').textContent = text;
  if (!stay) noteTimer = setTimeout(() => ($('st-note').textContent = ''), 4000);
}

async function pngBlob({ svg, width, height }) {
  const img = new Image();
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
  try {
    img.src = url;
    await img.decode();
    const size = pngSize(width, height);
    const canvas = document.createElement('canvas');
    Object.assign(canvas, size);
    canvas.getContext('2d').drawImage(img, 0, 0, size.width, size.height);
    return await new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('the image could not be made'))), 'image/png'));
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function runDiagram(src, kind) {
  if (exporting) return; // one save dialog at a time
  exporting = true;
  const doc = S.active.path || '';
  try {
    if (kind === 'png') {
      // The item takes the picture as a promise, so the click still counts when it is ready.
      const png = diagramFile(src).then(pngBlob);
      png.catch(() => {});
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]).catch((e) => png.then(() => Promise.reject(e)));
      note('Diagram copied');
    } else {
      const { svg } = await diagramFile(src);
      const r = await call('save_svg', { doc, svg });
      if (!r.ok) throw new Error(r.error);
      if (r.saved) note('Diagram saved');
    }
  } catch (e) {
    report(`Could not ${kind === 'png' ? 'copy' : 'save'} the diagram: ${e.message}.`);
  } finally {
    exporting = false;
  }
}

function showDiagramMenu(src, x, y) {
  const menu = $('diagram-menu');
  diagramTarget = src;
  menu.hidePopover();
  menu.showPopover();
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(x, innerWidth - r.width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, innerHeight - r.height - 4))}px`;
  menu.querySelector('button').focus();
}

function openDiagramMenu() {
  const d = diagramAt(view);
  if (d) showDiagramMenu(d.src, d.at.x, d.at.y);
  else note('No diagram here');
}

function initDiagramActions() {
  const status = el('span');
  status.id = 'st-note';
  status.setAttribute('role', 'status');
  $('st-right').before(status);
  const menu = el('div');
  menu.id = 'diagram-menu';
  menu.popover = 'auto';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', 'Diagram');
  for (const [kind, label] of [['png', 'Copy diagram as PNG'], ['svg', 'Save diagram as SVG…']]) {
    const b = el('button', null, label);
    b.type = 'button';
    b.tabIndex = -1;
    b.setAttribute('role', 'menuitem');
    b.onclick = () => {
      menu.hidePopover();
      runDiagram(diagramTarget, kind);
    };
    menu.append(b);
  }
  menu.oncontextmenu = (e) => e.preventDefault();
  menuKeys(menu);
  document.body.append(menu);
  diagramActions.run = runDiagram;
  diagramActions.menu = showDiagramMenu;
}

/* ---------- export and print ---------- */
const PRINT_ROOT = 'print-root';
// The window's title is the PDF's, and the name the print dialog suggests.
function removePrintRoot() {
  $(PRINT_ROOT)?.remove();
  document.title = 'emde';
}

// An SVG image drawn as a PNG, so that whatever else the file holds stays behind.
async function rasterized(url) {
  const img = new Image();
  img.src = url;
  await img.decode();
  const width = img.naturalWidth || 300;
  const height = img.naturalHeight || 150;
  const canvas = document.createElement('canvas');
  Object.assign(canvas, pngSize(width, height));
  canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
  return { url: canvas.toDataURL('image/png'), width };
}

// The pictures of the document in `docDir`, read through the same path checks as those on screen.
function imageLoader(docDir) {
  const seen = new Map();
  let total = 0;
  const load = async (src) => {
    let url = imageUrl(src, docDir);
    if (!url) return null;
    if (!url.startsWith('data:')) {
      const r = await call('export_image', { path: url.slice(url.indexOf('/file/') + 6) });
      if (!r.ok) return null;
      url = r.url;
    }
    try {
      return /^data:image\/svg\+xml/i.test(url) ? await rasterized(url) : { url };
    } catch {
      return null;
    }
  };
  return async (src) => {
    if (!seen.has(src)) seen.set(src, await load(src));
    const found = seen.get(src);
    // Each use is written out again, so each one counts.
    if (!found || total + found.url.length > MAX_EXPORT_IMAGES) return null;
    total += found.url.length;
    return found;
  };
}

async function drawnDiagram(src) {
  try {
    const { svg, width, height } = await diagramFile(src, { light: true });
    return { url: `data:image/svg+xml;base64,${toBase64(new TextEncoder().encode(svg))}`, width, height };
  } catch {
    return null; // its source is shown instead
  }
}

// Puts the document in the page, where only printing shows it, and waits until it can be drawn.
async function showPrintRoot(body) {
  removePrintRoot();
  const root = el('div', 'emde-doc');
  root.id = PRINT_ROOT;
  root.setAttribute('aria-hidden', 'true');
  root.inert = true;
  root.innerHTML = body; // from exportBody, which escapes everything the document says
  // Printed from the app's page, a relative link would point into the app. It stays as text.
  for (const a of root.querySelectorAll('a[href]')) if (!/^(https?:|mailto:|#)/i.test(a.getAttribute('href'))) a.removeAttribute('href');
  document.body.append(root);
  await Promise.all([...root.querySelectorAll('img')].map((i) => i.decode().catch(() => {})));
  root.getBoundingClientRect(); // lays it out, which asks for the fonts
  await document.fonts.ready;
}

// `kind` is 'html', 'pdf' or 'print'. The document is the active one as it is now, saved or not.
async function runExport(kind) {
  if (exporting) return; // one save dialog at a time
  exporting = true;
  const t = S.active;
  const state = view.state;
  const doc = t.path || '';
  const what = kind === 'print' ? 'print' : 'export';
  try {
    note(kind === 'print' ? 'Preparing to print…' : 'Preparing export…');
    const { html, math, missing } = await exportBody(state, { image: imageLoader(doc ? dirName(doc) : ''), diagram: drawnDiagram });
    const left = missing ? ` (${missing} image${missing === 1 ? '' : 's'} or diagram${missing === 1 ? '' : 's'} not included)` : '';
    let r;
    if (kind === 'html') {
      const file = exportDocument({ title: exportTitle(doc), body: html, mathCss: math ? await call('math_css') : '' });
      r = await call('export_html', { doc, html: file });
    } else {
      await showPrintRoot(html);
      document.title = exportTitle(doc);
      if (kind === 'print') {
        note(`Printing${left}`);
        window.print(); // the print root stays until the dialog is done with it
        return;
      }
      r = await call('export_pdf', { doc });
      removePrintRoot();
    }
    if (!r.ok) throw new Error(r.error);
    if (r.saved) note(`Exported${left}`);
    else note('');
  } catch (e) {
    removePrintRoot();
    report(`Could not ${what} the document: ${e.message}.`);
  } finally {
    exporting = false;
  }
}

function initExport() {
  const style = el('style', null, DOC_CSS);
  document.head.append(style);
  window.addEventListener('afterprint', removePrintRoot);
}

/* ---------- file actions ---------- */
let menuAt = null; // what the open file menu acts on

// The file or folder at `node` in the sidebar. Empty space, and the folder's own name, stand for the open folder.
function fileTarget(node) {
  if (!S.folder || !node.closest?.('#files, #articles')) return null;
  const row = node.closest('[data-path]');
  if (row) return { path: row.dataset.path, dir: row.classList.contains('dir'), root: false, from: row };
  return { path: S.folder, dir: true, root: true, from: node };
}

function showFileMenu(at, x, y) {
  const menu = $('file-menu');
  menuAt = at;
  for (const b of menu.querySelectorAll('[data-own]')) b.hidden = at.root;
  menu.hidePopover();
  menu.showPopover();
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(x, innerWidth - r.width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, innerHeight - r.height - 4))}px`;
  menu.querySelector('button:not([hidden])').focus();
}

function initFileActions() {
  const side = $('sidebar');
  const below = (at) => {
    const r = at.from.getBoundingClientRect();
    showFileMenu(at, r.left + 16, r.bottom);
  };
  side.addEventListener('contextmenu', (e) => {
    const at = fileTarget(e.target);
    if (!at) return;
    e.preventDefault();
    showFileMenu(at, e.clientX, e.clientY);
  });
  side.addEventListener('keydown', (e) => {
    const at = fileTarget(e.target);
    if (!at || e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) below(at);
    else if (e.key === 'F2' && !at.root) fileAction('rename', at);
    else if (e.key === 'Delete' && !at.root && !e.repeat) fileAction('delete', at);
    else return;
    e.preventDefault();
    e.stopPropagation();
  });
  const menu = $('file-menu');
  menuKeys(menu);
  menu.oncontextmenu = (e) => e.preventDefault();
  for (const b of menu.querySelectorAll('button')) {
    b.onclick = () => {
      menu.hidePopover();
      fileAction(b.dataset.act, menuAt);
    };
  }
}

// Asks for a name until `run` takes it or the user cancels. Returns what `run` did, or null.
async function askName(title, value, run, select) {
  let error = '';
  for (;;) {
    const field = { value, select };
    if ((await ask(error ? `${title}\n${error}` : title, ['OK', 'Cancel'], field)) !== 0) return null;
    value = field.value;
    select = undefined;
    const r = await run(value);
    if (r.ok) return r;
    error = `Not done: ${r.error}.`;
  }
}

const sideRows = () => [...$(S.sideMode).querySelectorAll('.row')];
const tabsUnder = (path) => S.tabs.filter((t) => t.path && movedPath(t.path, path, '') !== null);

// Puts the keyboard back in the sidebar, on `path` or else on the row now at `index`.
function focusRow(path, index = 0) {
  const rows = sideRows();
  (rows.find((r) => r.dataset.path === path) || rows[Math.min(index, rows.length - 1)])?.focus();
}

async function fileAction(act, at) {
  const { path } = at;
  const name = baseName(path);
  const index = Math.max(0, sideRows().indexOf(at.from));
  const back = () => focusRow(path, index);
  if (act === 'reveal') {
    const r = await call('fs_reveal', { path });
    if (!r.ok) report(`Could not show ${name}: ${r.error}.`);
  } else if (act === 'new-file' || act === 'new-folder') {
    const folder = act === 'new-folder';
    const dir = at.dir ? path : dirName(path);
    const title = `Name of the new ${folder ? 'folder' : 'file'} in ${baseName(dir) || dir}`;
    const r = await askName(title, '', (n) => call('fs_new', { dir, name: n, folder }));
    if (!r) return back();
    if (dir !== S.folder) S.expanded.add(dir);
    scheduleSession();
    await refreshFolder();
    if (folder) focusRow(r.path, index);
    else await openPath(r.path);
  } else if (act === 'rename') {
    const stem = at.dir ? name.length : name.replace(/(?!^)\.[^.]*$/, '').length;
    const rename = (to) =>
      holdTurns(inTab, tabsUnder(path), async () => {
        const r = await call('fs_rename', { path, name: to });
        if (r.ok) followMove(path, r.path);
        return r;
      });
    const r = await askName(`Rename ${name}`, name, rename, stem);
    if (!r) return back();
    await refreshFolder();
    focusRow(r.path, index);
  } else if (act === 'delete') {
    const what = at.dir ? `the folder ${name} and everything in it` : name;
    const kept = tabsUnder(path).some(isDirty) ? '\nUnsaved text stays open in its tab.' : '';
    if ((await ask(`Move ${what} to the Recycle Bin?${kept}`, ['Move to Recycle Bin', 'Cancel'])) !== 0) return back();
    const r = await holdTurns(inTab, tabsUnder(path), async () => {
      const r = await call('fs_delete', { path });
      // Marked before any save of theirs can run: each tab may now hold the only copy.
      if (r.ok) for (const t of tabsUnder(path)) if (!t.fresh) setDisk(t, 'deleted');
      return r;
    });
    if (!r.ok) {
      tabsUnder(path).forEach(checkTab);
      report(`Could not delete ${name}: ${r.error}.`);
    }
    await refreshFolder();
    if (r.ok) focusRow(null, index);
  }
}

// Points everything that named `from`, or something inside it, at `to`.
function followMove(from, to) {
  const moved = (p) => movedPath(p, from, to);
  for (const t of S.tabs) {
    const p = t.path && moved(t.path);
    if (!p) continue;
    t.path = p;
    call('read_file', { path: p }); // so that the host knows the new name, for pasting images
  }
  S.unread = S.unread.map((x) => ({ ...x, path: (x.path && moved(x.path)) || x.path }));
  S.recent = moveRecent(S.recent, from, to);
  S.expanded = new Set([...S.expanded].map((p) => moved(p) || p));
  if (S.active?.path) env.docDir = dirName(S.active.path);
  view.dispatch({ effects: refreshFx.of(null) });
  renderTabs();
  updateTitle();
  updateStatus();
  saveSession(); // at once: the saved paths are wrong until then
}

/* ---------- folder contents ---------- */
let folderSeq = 0;
async function refreshFolder() {
  const seq = ++folderSeq;
  const folder = S.folder;
  const list = folder ? await call('list_articles', { path: folder }) : [];
  if (seq !== folderSeq) return;
  S.listing = false;
  const articles = list.filter((f) => !f.plain);
  followRenames(S.articles, articles);
  S.articles = articles;
  S.textFiles = list.filter((f) => f.plain);
  updateQuick();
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
    const to = findRenamed(t, was, now, list, S.tabs.map((x) => x.path));
    if (!to) continue;
    S.recent = moveRecent(S.recent, t.path, to);
    t.path = to;
    call('read_file', { path: to }); // so that the host knows the new name, for pasting images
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
  keepFocus($('articles'), buildArticles);
}

function buildArticles() {
  const box = $('articles');
  const top = box.scrollTop;
  box.textContent = '';
  const activePath = S.active?.path ? normPath(S.active.path) : '';
  // Open tabs preview their buffer (unsaved edits included), everything else what's on disk.
  const open = new Map(S.tabs.filter((t) => t.path).map((t) => [normPath(t.path), t]));
  const headOf = (t) => docOf(t).sliceString(0, 2048);
  const card = (title, head, on, onclick, key = title) => {
    const r = pressable(el('div', 'row card' + (on ? ' on' : '')));
    r.dataset.key = key;
    const top = el('div', 'top');
    top.append(el('span', 't', title));
    r.append(top);
    const preview = previewText(head, 200, markdownSupport.language.parser);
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
      const b = pressable(el('span', 'opt' + (S.sort === key ? ' on' : ''), label));
      b.dataset.key = 'sort-' + key;
      b.setAttribute('aria-pressed', String(S.sort === key));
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

  for (const t of S.tabs) if (!t.path) card(articleTitle(null), headOf(t), t === S.active, () => activate(t), t.id);

  if (!S.folder) {
    // Without a folder the open files are the articles.
    for (const t of S.tabs) {
      if (!t.path) continue;
      const r = card(articleTitle(t.path), headOf(t), t === S.active, () => activate(t), t.path);
      r.title = t.path;
      if (t === S.active) current = r;
    }
    const hint = box.querySelector('.card') ? 'Open a folder to see all articles' : 'No folder open.';
    box.append(el('div', 'empty', hint), openFolderButton());
    return settle();
  }
  if (!S.articles.length) box.append(el('div', 'empty', 'No Markdown files.'));

  for (const [rel, files] of groupArticles(S.folder, S.articles, S.sort)) {
    if (rel) box.append(el('div', 'group', rel.replace(/\\/g, ' / ')));
    for (const f of files) {
      const on = normPath(f.path) === activePath;
      const t = open.get(normPath(f.path));
      const r = card(f.title, t ? headOf(t) : f.head, on, () => openPath(f.path), f.path);
      r.title = f.path;
      r.dataset.path = f.path;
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

function openFolderButton() {
  const b = el('button', 'primary', 'Open folder…');
  b.title = 'Open folder (Ctrl+Shift+O)';
  b.onclick = pickFolder;
  return b;
}

let treeSeq = 0;
async function renderTree() {
  const seq = ++treeSeq;
  const box = $('files');
  if (!S.folder) {
    box.replaceChildren(el('div', 'empty', 'No folder open.'), openFolderButton());
    return;
  }
  const head = el('div', 'root', baseName(S.folder));
  head.title = S.folder;
  const change = pressable(el('span', 'btn', 'change'), 'Change folder');
  change.dataset.key = 'change';
  change.title = 'Change folder (Ctrl+Shift+O)';
  change.onclick = pickFolder;
  head.append(change);
  const list = el('div', 'tree');
  await renderDir(list, S.folder, 0);
  if (seq !== treeSeq) return;
  // Swap in the finished tree so refreshes don't flicker.
  const top = box.scrollTop;
  keepFocus(box, () => box.replaceChildren(head, list));
  box.scrollTop = top;
  markActiveFile();
}

async function renderDir(container, dir, depth) {
  const r = await call('list_dir', { path: dir });
  for (const name of r.dirs) {
    const full = dir + '\\' + name;
    const row = pressable(el('div', 'row dir'));
    row.dataset.key = full;
    row.dataset.path = full;
    row.style.paddingLeft = 8 + depth * 14 + 'px';
    const open = S.expanded.has(full);
    row.append(el('span', 'chev', open ? '▾' : '▸'), el('span', null, name));
    row.setAttribute('aria-expanded', String(open));
    const sub = el('div', 'sub');
    container.append(row, sub);
    row.onclick = async () => {
      if (S.expanded.has(full)) {
        S.expanded.delete(full);
        sub.textContent = '';
        row.firstChild.textContent = '▸';
        row.setAttribute('aria-expanded', 'false');
      } else {
        S.expanded.add(full);
        row.firstChild.textContent = '▾';
        row.setAttribute('aria-expanded', 'true');
        await renderDir(sub, full, depth + 1);
      }
    };
    if (open) await renderDir(sub, full, depth + 1);
  }
  for (const name of r.files) {
    const full = dir + '\\' + name;
    const row = pressable(el('div', 'row file', name));
    row.dataset.key = full;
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
  keepFocus($('outline'), buildOutline);
  // A very long document takes several passes to parse.
  if (!syntaxTreeAvailable(view.state)) scheduleOutline(0);
}
function buildOutline() {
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
    const r = pressable(el('div', 'row' + (i === cur ? ' on' : ''), h.text || '(empty)'));
    r.dataset.key = i;
    r.style.paddingLeft = 10 + (h.level - min) * 14 + 'px';
    r.onclick = () => {
      view.dispatch({ selection: { anchor: h.pos }, effects: EditorView.scrollIntoView(h.pos, { y: 'start', yMargin: 8 }), userEvent: 'select' });
      view.focus();
    };
    box.append(r);
  });
}

/* ---------- quick open ---------- */
const QUICK_ROWS = 100; // the rest are reached by typing, which keeps a large folder quick
let quick = null; // the open list

function remember(path, dir = false) {
  S.recent = addRecent(S.recent, path, dir);
  scheduleSession();
}

function openQuick() {
  for (const id of ['theme', 'file-menu', 'diagram-menu']) $(id).hidePopover();
  quick = { items: [], shown: [], at: 0, back: document.activeElement, release: holdBehind(BEHIND_DIALOG.map($)) };
  $('quick-input').value = '';
  $('quick').hidden = false;
  $('quick-input').focus();
  updateQuick();
}

function closeQuick(refocus = true) {
  if (!quick) return;
  const { back, release } = quick;
  quick = null;
  $('quick').hidden = true;
  release(); // before anything behind is focused
  if (!refocus) return;
  if (back?.isConnected && back !== document.body) back.focus();
  else view.focus();
}

// Takes what is known now. The folder's listing is the one already in memory.
function updateQuick() {
  if (!quick) return;
  const selected = quick.shown[quick.at]?.path;
  quick.items = quickItems(S.recent, S.folder, [...S.articles, ...S.textFiles].map((f) => f.path));
  drawQuick(selected);
}

function drawQuick(selected) {
  const { shown, total } = filterQuick(quick.items, $('quick-input').value, QUICK_ROWS);
  quick.shown = shown;
  // File and folder names go in as text, never as markup.
  const rows = shown.map((x, i) => {
    const row = el('div', 'opt');
    row.id = `quick-${i}`;
    row.title = x.path;
    row.setAttribute('role', 'option');
    row.append(el('span', 't', x.name), el('span', 'where', x.where));
    if (x.recent) row.append(el('span', 'kind', x.dir ? 'recent folder' : 'recent'));
    row.onclick = () => chooseQuick(i);
    return row;
  });
  $('quick-list').replaceChildren(...rows);
  $('quick-note').textContent = S.listing
    ? 'Reading the folder…'
    : !quick.items.length
      ? 'Nothing opened yet. Open a folder to list its files.'
      : !total
        ? 'No matches.'
        : total > shown.length
          ? `Showing ${shown.length} of ${total}. Type to narrow the list.`
          : '';
  selectQuick(Math.max(0, shown.findIndex((x) => x.path === selected)));
}

function selectQuick(i) {
  const rows = $('quick-list').children;
  rows[quick.at]?.setAttribute('aria-selected', 'false');
  quick.at = i;
  const row = rows[i];
  if (!row) return $('quick-input').removeAttribute('aria-activedescendant');
  row.setAttribute('aria-selected', 'true');
  $('quick-input').setAttribute('aria-activedescendant', row.id);
  row.scrollIntoView({ block: 'nearest' });
}

let checkNote = '';
const whileChecking = slowNotes((text) => {
  // Cleared only if still there: a later note is left alone.
  if (text) note(text, true);
  else if ($('st-note').textContent === checkNote) note('');
  checkNote = text;
});

async function chooseQuick(i) {
  const x = quick.shown[i];
  if (!x) return;
  closeQuick();
  if (!x.dir && showOpen(x.path)) return openPath(x.path);
  // A drive or share that is slow to answer, or away, can take a long while.
  const found = await whileChecking(`Checking ${x.name}…`, () => locate(x.path, (path) => call('stat', { path }), (path) => call('gone', { path })));
  if (found === 'file') return openPath(x.path);
  if (found === 'folder') return setFolder(x.path);
  if (found === 'unavailable') return report(`${x.name} cannot be reached right now.${x.recent ? ' It stays in the recent list.' : ''}`);
  S.recent = dropRecent(S.recent, x.path);
  scheduleSession();
  refreshFolder();
  report(`${x.name} is no longer there.${x.recent ? ' It was removed from the recent list.' : ''}`);
}

// Every key while the list is open: nothing reaches the app's or WebView2's shortcuts.
function quickKey(e) {
  const k = e.key;
  if (e.isComposing) return;
  const n = quick.shown.length;
  const move = {
    ArrowDown: () => (quick.at + 1) % n,
    ArrowUp: () => (quick.at + n - 1) % n,
    PageDown: () => Math.min(n - 1, quick.at + 10),
    PageUp: () => Math.max(0, quick.at - 10),
  }[k];
  if (k === 'Escape' || (isQuickKey(e) && !e.repeat)) closeQuick();
  else if (k === 'Enter') chooseQuick(quick.at);
  else if (move && !e.ctrlKey) {
    if (n) selectQuick(move());
  } else if (!stopsAtTextBox(e)) return;
  e.preventDefault();
  e.stopPropagation();
}

// Whether a key that quick open or search has no use for must be stopped, as not one of the text box's.
// Its editing keys and zoom still work, and AltGr arrives as Ctrl+Alt.
function stopsAtTextBox(e) {
  const k = e.key;
  if (k === 'Tab' || (/^F\d+$/.test(k) && !e.altKey)) return true;
  return !(!(e.ctrlKey || e.metaKey) || e.altKey || /^([acvxyz0=+-]|Arrow\w+|Home|End|Backspace|Delete|Control|Shift)$/i.test(k));
}

function initQuick() {
  $('quick-input').oninput = () => drawQuick();
  $('quick').onmousedown = (e) => {
    if (e.target === $('quick')) closeQuick();
    if (e.target !== $('quick-input')) e.preventDefault(); // typing stays in the text box
  };
}

/* ---------- search in the folder ---------- */
let search = null; // the open panel
let lastQuery = '';

const searcher = searchRunner({
  delay: 200,
  cancel: () => send('search_cancel'),
  // Unsaved text goes along, to be searched instead of what is on disk.
  call: (query) => call('search', { query, open: S.tabs.filter((t) => t.path && isDirty(t)).map((t) => ({ path: t.path, text: docOf(t).toString() })) }),
  show: showMatches,
});

function openSearch() {
  for (const id of ['theme', 'file-menu', 'diagram-menu']) $(id).hidePopover();
  search = { rows: [], at: 0, back: document.activeElement, release: holdBehind(BEHIND_DIALOG.map($)) };
  $('search').hidden = false;
  const input = $('search-input');
  input.value = lastQuery;
  input.focus();
  input.select();
  runSearch();
}

function closeSearch(refocus = true) {
  if (!search) return;
  const { back, release } = search;
  search = null;
  searcher.stop();
  $('search').hidden = true;
  release(); // before anything behind is focused
  if (!refocus) return;
  if (back?.isConnected && back !== document.body) back.focus();
  else view.focus();
}

// The old matches go at once, so that Enter cannot open one for a query no longer typed.
function runSearch() {
  lastQuery = $('search-input').value;
  search.rows = [];
  search.at = 0;
  $('search-list').replaceChildren();
  $('search-input').removeAttribute('aria-activedescendant');
  if (!S.folder) $('search-note').textContent = 'Open a folder to search it.';
  else $('search-note').textContent = searcher.run(lastQuery) ? 'Searching…' : '';
}

// File names and lines go in as text, never as markup.
function showMatches(r) {
  const groups = (r.files || []).map((f) => {
    const group = el('div');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', f.name);
    const head = el('div', 'file', f.name + (f.more ? ' (first matches only)' : ''));
    head.title = f.path;
    head.setAttribute('aria-hidden', 'true');
    group.append(head);
    for (const match of f.lines) {
      const i = search.rows.push({ path: f.path, match }) - 1;
      const row = el('div', 'opt');
      row.id = `search-${i}`;
      row.setAttribute('role', 'option');
      const { text, start, len } = match;
      const snippet = el('span', 't');
      snippet.append(text.slice(0, start), el('mark', null, text.slice(start, start + len)), text.slice(start + len));
      row.append(el('span', 'num', match.line), snippet);
      row.onclick = () => chooseMatch(i);
      group.append(row);
    }
    return group;
  });
  $('search-list').replaceChildren(...groups);
  $('search-list').scrollTop = 0;
  $('search-note').textContent = searchNote(r);
  selectMatch(0);
}

function selectMatch(i) {
  $(`search-${search.at}`)?.setAttribute('aria-selected', 'false');
  search.at = i;
  const row = $(`search-${i}`);
  if (!row) return;
  row.setAttribute('aria-selected', 'true');
  $('search-input').setAttribute('aria-activedescendant', row.id);
  row.scrollIntoView({ block: 'nearest' });
  // The first match of a file takes the file's name into view with it.
  if (row.previousElementSibling?.className === 'file') row.previousElementSibling.scrollIntoView({ block: 'nearest' });
}

async function chooseMatch(i) {
  const x = search.rows[i];
  if (!x) return;
  closeSearch();
  const t = await openPath(x.path);
  if (!t) return;
  // After the frame in which a newly shown tab gets its scroll position back.
  requestAnimationFrame(() => {
    if (S.active !== t) return;
    const line = view.state.doc.line(Math.min(x.match.line, view.state.doc.lines));
    const [from, to] = matchRange(line.text, x.match).map((n) => line.from + n);
    view.dispatch({ selection: { anchor: from, head: to }, effects: EditorView.scrollIntoView(from, { y: 'center' }), userEvent: 'select' });
    view.focus();
  });
}

// Every key while the panel is open, as for quick open.
function searchKey(e) {
  const k = e.key;
  if (e.isComposing) return;
  const n = search.rows.length;
  const move = {
    ArrowDown: () => (search.at + 1) % n,
    ArrowUp: () => (search.at + n - 1) % n,
    PageDown: () => Math.min(n - 1, search.at + 10),
    PageUp: () => Math.max(0, search.at - 10),
  }[k];
  if (k === 'Escape' || (isSearchKey(e) && !e.repeat)) closeSearch();
  else if (k === 'Enter') chooseMatch(search.at);
  else if (move && !e.ctrlKey) {
    if (n) selectMatch(move());
  } else if (!stopsAtTextBox(e)) return;
  e.preventDefault();
  e.stopPropagation();
}

function initSearch() {
  $('search-input').oninput = runSearch;
  $('search').onmousedown = (e) => {
    if (e.target === $('search')) closeSearch();
    // Typing stays in the text box; the list's scrollbar still drags.
    if (e.target !== $('search-input')) e.preventDefault();
  };
}

/* ---------- help ---------- */
const REPO_URL = 'https://github.com/mooky/emde';
let help = null; // the open view

function initHelp(version) {
  const body = $('help-body');
  const section = (title, ...content) => {
    const s = el('section');
    s.append(el('h3', null, title), ...content);
    body.append(s);
  };
  for (const { title, rows } of HELP) {
    const list = el('dl');
    for (const [keys, what] of rows) {
      const dt = el('dt');
      for (const k of keys) dt.append(el('kbd', null, k), ' ');
      list.append(dt, el('dd', null, what));
    }
    section(title, list);
  }
  const features = el('ul');
  features.append(...FEATURES.map((f) => el('li', null, f)));
  section('Features', features);
  const link = el('a', null, REPO_URL);
  link.href = REPO_URL;
  // The page never navigates: the address goes to the default browser.
  link.onclick = (e) => {
    e.preventDefault();
    send('open_external', { url: REPO_URL });
  };
  section('About', el('p', null, `emde ${version}`), el('p', null, 'MIT License'), link);
  $('help-btn').onmousedown = (e) => e.preventDefault(); // keep the editor focused
  $('help-btn').onclick = openHelp;
  $('help-close').onclick = () => closeHelp();
  $('help').onmousedown = (e) => {
    if (e.target !== $('help')) return;
    e.preventDefault();
    closeHelp();
  };
  // CodeMirror's find panel has no tooltips of its own.
  const tips = { next: 'Find next (Enter, F3)', prev: 'Find previous (Shift+Enter, Shift+F3)', close: 'Close (Esc)' };
  $('editor').addEventListener('mouseover', (e) => {
    const b = e.target.closest?.('.cm-search button[name]');
    if (b && tips[b.name]) b.title = tips[b.name];
  });
}

function openHelp() {
  if (help || !$('modal').hidden) return;
  closeQuick(false);
  closeSearch(false);
  for (const id of ['theme', 'file-menu', 'diagram-menu']) $(id).hidePopover();
  help = { release: holdBehind(BEHIND_DIALOG.map($)) };
  $('help').hidden = false;
  $('help-body').scrollTop = 0;
  $('help-body').focus(); // the arrow and page keys scroll it
}

function closeHelp(refocus = true) {
  if (!help) return;
  help.release(); // before the editor is focused
  help = null;
  $('help').hidden = true;
  if (refocus) view.focus();
}

// Every key while help is open: nothing reaches the app's or WebView2's shortcuts.
function helpKey(e) {
  if (e.key === 'Escape') closeHelp();
  else if (!stopsAtTextBox(e) || e.key === 'Tab') return;
  e.preventDefault();
  e.stopPropagation();
}

/* ---------- session persistence ---------- */
let sessTimer = 0;
function scheduleSession() {
  clearTimeout(sessTimer);
  sessTimer = setTimeout(saveSession, 800);
}
function sessionJson() {
  snapshotActive();
  return JSON.stringify(
    sessionData(S.tabs, S.active, {
      folder: S.folder,
      sidebar: S.sidebar,
      sideMode: S.sideMode,
      theme: S.theme,
      diagrams: S.diagrams,
      zoom: S.zoom,
      lineWidth: S.lineWidth,
      spellcheck: prefs.spellcheck,
      sideWidth: S.sideWidth,
      sort: S.sort,
      source: S.source,
      autosave: S.autosave,
      expanded: [...S.expanded],
      recent: S.recent,
    }, S.unread),
  );
}
function saveSession() {
  send('session_save', { json: sessionJson() });
  send('recovery_gc', { keep: [...S.tabs.filter(isDirty), ...S.unread].map((t) => t.id) });
}

// Write everything now, before the window closes or Windows signs out. The native side handles these
// messages in order, so whatever it is told afterwards arrives once the files are on disk.
function flushState() {
  for (const t of S.tabs) writeRecovery(t);
  saveSession();
}

// Before the window closes. What is unsaved goes first, in case a file is slow to answer; then a
// deleted file's tab is marked, which saves its text too.
async function flushAll() {
  flushState();
  await Promise.all(
    S.tabs.map(async (t) => {
      const path = t.path;
      if (path && !(await call('stat', { path })).exists && t.path === path && !t.fresh) setDisk(t, 'deleted');
    }),
  );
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
  S.listing = !!S.folder;
  S.expanded = new Set(s.expanded || []);
  S.recent = readRecent(s.recent);
  S.sidebar = !!s.sidebar;
  S.sideMode = SIDE_MODES.includes(s.sideMode) ? s.sideMode : 'files';
  S.sort = s.sort === 'modified' ? 'modified' : 'name';
  S.theme = THEMES.includes(s.theme) ? s.theme : 'system';
  S.diagrams = DIAGRAM_THEMES.includes(s.diagrams) ? s.diagrams : 'flat';
  env.hand = S.diagrams === 'hand'; // before the tabs below build their diagrams
  S.zoom = readZoom(s.zoom);
  S.lineWidth = readLineWidth(s.lineWidth);
  prefs.spellcheck = s.spellcheck !== false;
  if (Number.isFinite(s.sideWidth)) S.sideWidth = s.sideWidth;
  const { tabs, active, unread, lost, refused } = await restoreTabs(
    s,
    (path) => call('read_file', { path }),
    (rid) => call('recovery_read', { rid }),
  );
  S.unread = unread;
  for (const x of tabs) {
    const t = makeTab(x);
    if (x.path) t.savedDoc = makeState(x.savedText).doc;
    t.disk = x.deleted ? 'deleted' : x.conflict ? 'changed' : null;
    t.state = t.state.update({ selection: { anchor: openCaret(t.state.doc, Math.min(x.sel, t.state.doc.length)) } }).state;
    t.dirty = isDirty(t);
    S.tabs.push(t);
  }
  if (S.tabs.length) {
    const t = S.tabs[active] || S.tabs[0];
    S.active = t;
    env.docDir = t.path ? dirName(t.path) : '';
    view.setState(t.state);
  }
  for (const message of lost) report(message);
  for (const x of refused) openFailed(x.path, x.kept ? `${x.error}\nThe unsaved text is now in an Untitled tab.` : x.error);
}

/* ---------- links ---------- */
// Runs `use` once the whole document is parsed, in passes so that a long one doesn't freeze the
// window. Dropped if the text or the tab changes meanwhile.
function whenParsed(use, doc = view.state.doc) {
  if (view.state.doc !== doc) return;
  const tree = ensureSyntaxTree(view.state, doc.length, 50);
  if (tree) use(tree, doc);
  else setTimeout(() => whenParsed(use, doc), 0);
}

// Puts the caret at `pos` and scrolls it into view; nothing for an anchor or footnote not found.
function jumpTo(pos, y = 'start') {
  if (pos == null) return;
  view.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y, yMargin: 8 }), userEvent: 'select' });
  view.focus();
}

const jumpToHeading = (anchor) => anchor && whenParsed((tree, doc) => jumpTo(findHeading(tree, doc, anchor)));

// `kind` says what `url` is: a target, the label of a reference link or of a footnote.
async function openLink(url, kind) {
  if (kind === 'ref') {
    whenParsed((tree, doc) => {
      const target = findDefinition(tree, doc, url);
      if (target) openLink(target);
    });
  } else if (kind === 'fn' || kind === 'back') {
    whenParsed((tree, doc) => {
      const { def, ref } = findFootnote(tree, doc, '^' + url);
      // To the end of the definition's first line, which leaves its label drawn.
      if (kind === 'back') jumpTo(ref, 'center');
      else if (def != null) jumpTo(doc.lineAt(def).to, 'center');
    });
  } else {
    const target = linkTarget(url, S.active?.path);
    if (target?.external) send('open_external', { url: target.external });
    else if (target?.path) {
      const t = await openPath(target.path);
      // After the frame in which a newly shown tab gets its scroll position back.
      if (t && target.anchor) requestAnimationFrame(() => S.active === t && jumpToHeading(target.anchor));
    } else if (target) jumpToHeading(target.anchor);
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
  $('editor').addEventListener('click', (e) => onLinkClick(e, openLink), true);

  for (const m of SIDE_MODES) $('side-' + m).onclick = () => setSidebar(true, m);
  $('side-toggle').onmousedown = (e) => e.preventDefault(); // keep the editor focused
  $('side-toggle').onclick = toggleSidebar;
  initResize();
  initTabs();
  initWindowControls();
  $('new-tab').onmousedown = (e) => e.preventDefault(); // keep the editor focused
  $('new-tab').onclick = () => newTab();
  initThemeMenu();
  initZoomWheel();
  initFileActions();
  initDiagramActions();
  initExport();
  initQuick();
  initSearch();

  const startup = await call('startup');
  initHelp(startup.version);
  await restoreSession();
  setTheme(S.theme); // before 'ready', so the window is first shown in the chosen theme
  setDiagramTheme(S.diagrams);
  setZoom(S.zoom); // also before 'ready'
  setLineWidth(S.lineWidth);
  setSpellcheck(prefs.spellcheck);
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
    // Renames are followed first, so that a renamed file is not marked as deleted.
    else if (m.type === 'fs_changed') refreshFolder().then(checkExternal);
    else if (m.type === 'flush_and_exit') {
      flushAll().then(() => send('exit_now'));
    } else if (m.type === 'maximized') setMaximized(m.on);
    else if (m.type === 'max_hover') $('win-max').classList.toggle('hover', m.on);
    else if (m.type === 'flush') {
      flushAll().then(() => send('flushed'));
    }
  });

  window.addEventListener('focus', () => {
    refreshFolder().then(checkExternal);
  });
  window.addEventListener('contextmenu', (e) => {
    if (!e.target.closest?.('.cm-content')) e.preventDefault();
  });
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('dragover', (e) => e.preventDefault());
}

function onKey(e) {
  const k = e.key;
  const mod = e.ctrlKey || e.metaKey;
  // Zoom works whatever is open.
  const zoom = zoomKey(e);
  if (zoom !== null) {
    e.preventDefault();
    e.stopPropagation();
    zoomBy(zoom);
    return;
  }
  // Before anything else looks at it: left alone, WebView2 would open the print dialog on the app.
  if (isPrintKey(e)) {
    e.preventDefault();
    e.stopPropagation();
    if ($('modal').hidden && !quick && !search && !help && !e.repeat) runExport('print');
    return;
  }
  if (k === 'F1' && !mod && !e.altKey) {
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat) return;
    if (help) closeHelp();
    else openHelp();
    return;
  }
  if (!$('modal').hidden) {
    if (isQuickKey(e) || isSearchKey(e)) e.preventDefault(); // WebView2 would print
    return;
  }
  if (help) return helpKey(e);
  if (quick) return quickKey(e);
  if (search) return searchKey(e);
  if (isSearchKey(e)) {
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat) openSearch();
    return;
  }
  if (isQuickKey(e)) {
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat) openQuick();
    return;
  }
  if (k === 'F6' && !mod) {
    e.preventDefault();
    cycleRegion(e.shiftKey);
    return;
  }
  if ((k === 'Enter' || k === ' ') && !mod && e.target.matches?.('[role="button"]')) {
    e.preventDefault();
    e.target.click();
    return;
  }
  if (k === 'F5' || k === 'F7' || (mod && ['r', 'p', 'u', 'g'].includes(k.toLowerCase()) && !e.shiftKey && k.toLowerCase() !== 'g')) {
    e.preventDefault();
    return;
  }
  const command = appCommand(e);
  if (!command) return;
  e.preventDefault();
  e.stopPropagation();
  COMMANDS[command]();
}

function stepTab(by) {
  const n = S.tabs.length;
  activate(S.tabs[(S.tabs.indexOf(S.active) + by + n) % n]);
}

// What each command in APP_KEYS does.
const COMMANDS = {
  openFolder: () => pickFolder(),
  openFile: () => doOpen(),
  saveAs: () => saveTab(S.active, { as: true }),
  save: () => saveTab(S.active),
  diagramMenu: () => openDiagramMenu(),
  newTab: () => newTab(),
  closeTab: () => closeTab(S.active),
  toggleSource: () => toggleSource(),
  toggleSidebar: () => toggleSidebar(),
  viewSettings: () => $('theme').togglePopover(),
  cycleTheme: () => chooseTheme(THEMES[(THEMES.indexOf(S.theme) + 1) % THEMES.length]),
  prevTab: () => stepTab(-1),
  nextTab: () => stepTab(1),
};

init();

// Test hook used by tools/ (CDP-driven verification); the page is local-only and CSP-locked.
window.__emde = { S, get view() { return view; }, openPath, newTab, saveTab, toggleSource, setFolder, setSidebar, sessionJson };
