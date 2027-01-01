// Pure logic used by main.js: no DOM, editor or native calls, so it can be unit tested.
import katex from 'katex';

export const MD_RE = /\.(md|markdown|mdown|mkd|txt)$/i;
export const IMG_RE = /\.(png|jpe?g|gif|webp|bmp|svg|avif|ico)$/i;
export const baseName = (p) => p.split(/[\\/]/).pop();
export const dirName = (p) => p.replace(/[\\/][^\\/]*$/, '');
export const normPath = (p) => p.replace(/\//g, '\\').toLowerCase();

// `path` after `from`, or a folder above it, was renamed to `to`; null if it is not `from` or inside it.
// Windows paths: neither case nor the kind of separator tells two apart.
export function movedPath(path, from, to) {
  const names = (p) => p.split(/[\\/]/).filter(Boolean);
  const p = names(path);
  const f = names(from);
  if (p.length < f.length || f.some((x, i) => x.toLowerCase() !== p[i].toLowerCase())) return null;
  return [to, ...p.slice(f.length)].join('\\');
}

/* Articles view title: "my-notes.md" -> "My Notes". Display only. */
export function articleTitle(path) {
  if (!path) return 'Untitled';
  const base = baseName(path).replace(/(?!^)\.[^.]*$/, '');
  const words = base.replace(/[-_\s]+/g, ' ').trim();
  return words ? words.replace(/(^| )(\p{Ll})/gu, (_, sp, c) => sp + c.toUpperCase()) : base;
}

// A hidden heading marker must not sit after the caret, or typing would land in front of it.
export function openCaret(doc, pos) {
  const first = doc.line(1);
  return pos === 0 && /^#{1,6} /.test(first.text) ? first.to : pos;
}

// The new path of an open file that vanished while exactly one new file with its mtime appeared, or null.
// `was` and `now` hold the normalized paths of the previous and current listings.
export function findRenamed(tab, was, now, list, openPaths) {
  if (!tab.path || !tab.mtime) return null;
  const key = normPath(tab.path);
  if (!was.has(key) || now.has(key)) return null;
  const open = new Set(openPaths.map((p) => p && normPath(p)));
  const c = list.filter((f) => f.mtime === tab.mtime && !was.has(normPath(f.path)) && !open.has(normPath(f.path)));
  return c.length === 1 ? c[0].path : null;
}

// Markdown for a dropped image, relative to the document when the image is beneath its folder.
export function imageMarkdown(p, docPath) {
  let ref = p.replace(/\\/g, '/');
  if (docPath) {
    const base = dirName(docPath).replace(/\\/g, '/').toLowerCase() + '/';
    if (ref.toLowerCase().startsWith(base)) ref = ref.slice(base.length);
  }
  if (/[\s()]/.test(ref)) ref = `<${ref}>`;
  return `![${baseName(p).replace(/\.[^.]+$/, '')}](${ref})`;
}

// The image types a paste saves. The host checks the content again.
const PASTED_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp']);
export const MAX_IMAGE = 32 * 1024 * 1024;

// What the view menu can draw all diagrams in, and the one a saved choice stands for.
export const DIAGRAM_THEMES = ['flat', 'hand', 'default'];
export const diagramTheme = (saved) => (DIAGRAM_THEMES.includes(saved) ? saved : 'flat');

// The images to save for a paste. None when there is text to paste, as copying from a spreadsheet or a
// word processor offers a picture of the text too.
export function pastedImages(data) {
  if (!data || data.getData('text/plain')) return [];
  return [...data.files].filter((f) => PASTED_TYPES.has(f.type));
}

export function toBase64(bytes) {
  let s = '';
  // In pieces: each byte is an argument, and there is a limit to those.
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// The link target for `text` if all of it is one web or mail address, else null.
export function linkUrl(text) {
  const t = text.trim();
  if (!/^(https?:\/\/|mailto:|www\.)[^\s<>]+$/i.test(t)) return null;
  const url = /^www\./i.test(t) ? 'https://' + t : t;
  // Unpaired parentheses would end the target early.
  let depth = 0;
  for (const c of url) if ((depth += c === '(' ? 1 : c === ')' ? -1 : 0) < 0) break;
  return depth ? `<${url}>` : url;
}

// `text` as the label of a link: a bracket without a partner is escaped.
export function escapeLabel(text) {
  const open = [];
  const lone = new Set();
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '[') open.push(i);
    else if (text[i] === ']' && open.pop() === undefined) lone.add(i);
  }
  for (const i of open) lone.add(i);
  const out = text.split('').map((c, i) => (lone.has(i) ? '\\' + c : c)).join('');
  // A last backslash would escape the closing bracket.
  return /(?<!\\)(\\\\)*\\$/.test(out) ? out + '\\' : out;
}

// The Markdown file that a link in the document at `docPath` points to, or null.
export function linkedFile(url, docPath) {
  let p = url.replace(/[?#].*$/, '');
  try {
    // decodeURI leaves "%23" as it is; in a path it is the "#" of a file name.
    p = p.split(/%23/).map(decodeURI).join('#');
  } catch {}
  const full = /^[a-zA-Z]:[\\/]/.test(p) ? p : dirName(docPath) + '\\' + p.replace(/\//g, '\\');
  return MD_RE.test(full) ? full : null;
}

// Articles view order: [relative folder, files] pairs, the folder's own files first.
export function groupArticles(folder, articles, sort) {
  const root = normPath(folder).replace(/\\$/, '');
  const groups = new Map();
  for (const f of articles) {
    const dir = dirName(f.path);
    const rel = normPath(dir).length > root.length ? dir.slice(root.length + 1) : '';
    if (!groups.has(rel)) groups.set(rel, []);
    groups.get(rel).push({ ...f, title: articleTitle(f.path) });
  }
  const text = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
  const byName = (a, b) => text(a.title, b.title) || text(a.path, b.path);
  const newest = (g) => Math.max(...groups.get(g).map((f) => f.mtime));
  const order = [...groups.keys()].sort((a, b) => (!a ? -1 : !b ? 1 : sort === 'modified' ? newest(b) - newest(a) : text(a, b)));
  return order.map((rel) => [rel, groups.get(rel).sort(sort === 'modified' ? (a, b) => b.mtime - a.mtime : byName)]);
}

// How far to scroll the tab strip to bring the next clipped tab on one side into view; 0 if there is none.
// `tabs` and `strip` have `left` and `right` edges; `pad` keeps the tab clear of the strip's edge fade.
export function tabScrollStep(tabs, strip, dir, pad) {
  if (dir > 0) {
    const t = tabs.find((t) => t.right > strip.right - pad + 1);
    return t ? t.right - (strip.right - pad) : 0;
  }
  const t = tabs.findLast((t) => t.left < strip.left + pad - 1);
  return t ? t.left - (strip.left + pad) : 0;
}

// A mouse press on a tab. It must not move focus to the tab strip, where Delete closes the file.
export function tabMouseDown(e, { select, close }) {
  if (e.button !== 0 && e.button !== 1) return;
  e.preventDefault();
  if (e.button === 1) close();
  // The close button acts on click.
  else if (!e.target.classList.contains('x')) select();
}

// Runs `run` for one tab at a time, so that an older save can never land after a newer one.
// `idle` waits for the runs already requested.
export function inTurn(run) {
  const last = new WeakMap();
  const turn = (t, ...args) => {
    const p = Promise.resolve(last.get(t)).then(() => run(t, ...args));
    last.set(t, p.catch(() => {}));
    return p;
  };
  turn.idle = (t) => last.get(t);
  return turn;
}

// Runs `job` while none of the `tabs` is saving or being checked against the disk, and keeps those waiting
// until it is done, so that no save can write to a path while it is being renamed or deleted. `turn` is an
// `inTurn` whose jobs are functions.
export async function holdTurns(turn, tabs, job) {
  let release;
  const done = new Promise((resolve) => (release = resolve));
  await Promise.all(tabs.map((t) => new Promise((entered) => turn(t, () => (entered(), done)))));
  try {
    return await job();
  } finally {
    release();
  }
}

// What an open dialog makes inert, so that nothing there can take keyboard focus and typing cannot reach
// the document. The window buttons stay usable, so they must not be inside any of these.
export const BEHIND_DIALOG = ['brand', 'tabbar', 'body'];

// Returns what undoes it.
export function holdBehind(parts) {
  for (const p of parts) p.inert = true;
  return () => {
    for (const p of parts) p.inert = false;
  };
}

// The text a save should write, or null if the tab was closed while the save waited: a closed tab's
// stored state is stale.
export const openDoc = (tabs, t, docOf) => (tabs.includes(t) ? docOf(t) : null);

// The `settle` of `tabCloser`. Text typed while a save is writing leaves the tab dirty, so it saves again
// until there is nothing left. `ask` answers 0 to save, 1 to discard, anything else to cancel.
export function tabSettler({ save, isDirty, autosaves, ask }) {
  return async (t) => {
    await save.idle(t);
    while (isDirty(t) && autosaves(t)) if (!(await save(t, { auto: true }))) break;
    if (!isDirty(t)) return true;
    const seen = t.disk; // what the question was about
    const r = await ask(t);
    if (r !== 0) return r === 1;
    do {
      if (!(await save(t, { seen }))) return false;
    } while (isDirty(t));
    return true;
  };
}

// Closes tabs. `settle` saves or asks about unsaved text and returns false to keep the tab open;
// `removed` is told where the tab was. A request for a tab that is already closing joins that close.
export function tabCloser(tabs, settle, removed) {
  const closing = new Map();
  const close = async (t, focus) => {
    if (!(await settle(t))) return;
    const i = tabs.indexOf(t);
    tabs.splice(i, 1);
    removed(t, i, focus);
  };
  return (t, focus = true) => {
    if (!closing.has(t)) closing.set(t, close(t, focus).finally(() => closing.delete(t)));
    return closing.get(t);
  };
}

// Delete on a tab: closing (or cancelling) leaves focus on the strip, so another Delete cannot edit text.
export async function closeFromStrip(close, focusTab) {
  await close();
  focusTab();
}

export const tabIsDirty = (path, doc, savedDoc) => (path ? !doc.eq(savedDoc) : doc.length > 0);

// Whether closing the tab would lose text. A deleted file's tab holds the only copy.
export const unsaved = (t, doc) => t.disk === 'deleted' || tabIsDirty(t.path, doc, t.savedDoc);

// What to do about a tab whose file is not, or may not be, the version the tab is based on. `flag` is
// the tab's current mark, `sameTime` that the file has the modification time the tab last saw.
//   'same'    the file holds the tab's text: nothing is unsaved
//   'rebase'  the file is the one the tab started from: edits stay unsaved and can be saved
//   'reload'  there are no edits, so take the file's text
//   'changed' the user has to choose: both sides changed, or another file took a deleted one's name
export function diskAction({ flag, sameTime, disk, doc, saved }) {
  if (disk === doc) return 'same';
  // An empty `saved` may only mean that the file was missing when the session was restored.
  if (sameTime || (flag !== 'changed' && saved !== '' && disk === saved)) return 'rebase';
  return doc === saved && flag !== 'deleted' ? 'reload' : 'changed';
}

// The session as saved to disk. Each tab's `state` must be current; unsaved text goes to recovery files.
// `unread` holds saved entries whose recovery file could not be read. They are written back as they were,
// so that a later launch can try again.
export function sessionData(tabs, active, settings, unread = []) {
  return {
    v: 1,
    tabs: [
      ...tabs.map((t) => ({
        id: t.id,
        path: t.path,
        eol: t.eol,
        bom: t.bom,
        mtime: t.mtime,
        ...(t.fresh && { fresh: true }),
        dirty: unsaved(t, t.state.doc),
        sel: t.state.selection.main.head,
      })),
      ...unread,
    ],
    active: tabs.indexOf(active),
    ...settings,
  };
}

// The tabs to reopen from a saved session, in order, the index of the active one (-1 if it is gone), and
// the `unread` entries for `sessionData`, a message in `lost` for each of those, and the files that were `refused` as
// not UTF-8. `readFile` and `readRecovery` are the native calls.
export async function restoreTabs(session, readFile, readRecovery) {
  const entries = session.tabs || [];
  const recs = [];
  for (const x of entries) recs.push(x.dirty ? await readRecovery(x.id) : null);
  // An entry carried over from a failed read can share its path with the tab that stood in for it.
  const samePath = (x, test) => entries.some((y, j) => y !== x && y.path === x.path && test(y, j));
  const tabs = [];
  const unread = [];
  const lost = [];
  const refused = [];
  let active = -1;
  let activeEntry = entries[session.active];
  for (const [i, x] of entries.entries()) {
    const failed = recs[i]?.ok === false;
    const rec = recs[i]?.text ?? null;
    let { id, path } = x;
    if (failed) {
      unread.push({ ...x, unread: true });
      const name = path ? baseName(path) : 'an untitled document';
      lost.push(`Could not restore unsaved text for ${name}: ${recs[i].error}\nThe recovery file is kept.`);
      // Show the file as it is on disk, once, under a new id so that edits cannot replace the unread text.
      if (!path || samePath(x, (y, j) => !y.unread || (j < i && recs[j]?.ok === false))) continue;
      id = null;
    } else if (path && rec == null && samePath(x, (y, j) => y.unread && recs[j]?.text != null)) {
      // The recovered text takes this tab's place.
      if (x === activeEntry) activeEntry = entries.find((y, j) => y.unread && y.path === path && recs[j]?.text != null);
      continue;
    } else if (x.unread && path && samePath(x, (y, j) => recs[j]?.text != null && (!y.unread || j < i))) {
      // Two unsaved versions of one file: this recovered one opens as an untitled tab.
      path = null;
    }
    const r = path ? await readFile(path) : null;
    // `kept`: the unsaved text opens as an untitled tab instead.
    if (r?.refused) refused.push({ path, error: r.error, kept: rec != null });
    const tab = { id, path: null, text: rec, savedText: '', eol: x.eol || '\n', bom: !!x.bom, mtime: 0, conflict: false, deleted: false, fresh: false, sel: x.sel || 0 };
    if (r?.ok) {
      const disk = r.text.replace(/\r\n?/g, '\n');
      // Changed on disk under unsaved text: keep the old mtime, so that saving asks before overwriting.
      const conflict = rec != null && r.mtime !== x.mtime && rec !== disk;
      Object.assign(tab, {
        path: x.path,
        text: rec ?? r.text,
        savedText: r.text,
        eol: r.text.includes('\r\n') ? '\r\n' : '\n',
        bom: !!r.bom,
        mtime: conflict ? x.mtime : r.mtime,
        conflict,
      });
    } else if (r?.missing && x.fresh) {
      // Never saved, and still nothing there.
      Object.assign(tab, { path, text: rec ?? '', fresh: true });
    } else if (r?.missing && rec != null) {
      // The file is gone: the tab keeps its name and is marked, and nothing writes it unasked.
      Object.assign(tab, { path, mtime: x.mtime || 0, deleted: true });
    } else if (rec == null) {
      // A missing file, or lost recovery text, has nothing to show; an empty new tab does.
      if (x.path || x.dirty) continue;
      tab.text = '';
    }
    if (x === activeEntry) active = tabs.length;
    tabs.push(tab);
  }
  return { tabs, active, unread, lost, refused };
}

/* ---- export and print ---- */

// The most image data one exported document may carry, in characters of `data:` URLs.
export const MAX_EXPORT_IMAGES = 96 << 20;

export const isPrintKey = (e) => (e.ctrlKey || e.metaKey) && !e.altKey && e.shiftKey && e.key.toLowerCase() === 'p';

export const isQuickKey = (e) => (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'p';
export const isSearchKey = (e) => (e.ctrlKey || e.metaKey) && !e.altKey && e.shiftKey && e.key.toLowerCase() === 'f';

/* ---- app shortcuts and help ---- */

// The app's own Ctrl shortcuts. A chord without Shift also fires with it held, so the ones with Shift
// come first. Every chord here has to be in HELP, which the tests check.
export const APP_KEYS = [
  ['Ctrl+Shift+O', 'openFolder'],
  ['Ctrl+O', 'openFile'],
  ['Ctrl+Shift+S', 'saveAs'],
  ['Ctrl+S', 'save'],
  ['Ctrl+Shift+E', 'diagramMenu'],
  ['Ctrl+N', 'newTab'],
  ['Ctrl+W', 'closeTab'],
  ['Ctrl+/', 'toggleSource'],
  ['Ctrl+Shift+L', 'toggleSidebar'],
  ['Ctrl+,', 'viewSettings'],
  ['Ctrl+Shift+D', 'cycleTheme'],
  ['Ctrl+Shift+Tab', 'prevTab'],
  ['Ctrl+Tab', 'nextTab'],
  ['Ctrl+PageUp', 'prevTab'],
  ['Ctrl+PageDown', 'nextTab'],
];

export function appCommand(e) {
  if (!(e.ctrlKey || e.metaKey)) return null;
  const k = e.key.toLowerCase();
  const found = APP_KEYS.find(([chord]) => {
    const key = chord.split('+').pop().toLowerCase();
    // AltGr arrives as Ctrl+Alt, and some layouts type a character with it on the comma key.
    return key === k && (e.shiftKey || !chord.includes('Shift+')) && !(key === ',' && e.altKey);
  });
  return found ? found[1] : null;
}

// What the help view lists: every keyboard and mouse shortcut, as [keys, what they do].
export const HELP = [
  {
    title: 'Files and tabs',
    rows: [
      [['Ctrl+N'], 'New file'],
      [['Ctrl+O'], 'Open a file'],
      [['Ctrl+Shift+O'], 'Open a folder'],
      [['Ctrl+S'], 'Save'],
      [['Ctrl+Shift+S'], 'Save as'],
      [['Ctrl+W'], 'Close the tab'],
      [['Ctrl+Tab', 'Ctrl+PageDown'], 'Next tab'],
      [['Ctrl+Shift+Tab', 'Ctrl+PageUp'], 'Previous tab'],
      [['Left', 'Right', 'Home', 'End'], 'On the tab bar: choose a tab'],
      [['Delete'], 'On the tab bar: close the tab'],
      [['Enter', 'Space'], 'On the tab bar: back to the editor. On a sidebar item: open it'],
      [['Middle-click'], 'Close a tab'],
      [['Wheel'], 'Over the tab bar: scroll the tabs'],
      [['Right-click', 'Shift+F10', 'Menu key'], 'On a sidebar item: file actions'],
      [['F2'], 'On a sidebar item: rename'],
      [['Delete'], 'On a sidebar item: move to the Recycle Bin'],
      [['Drag and drop'], 'Open files and folders, or insert images'],
    ],
  },
  {
    title: 'Editing and formatting',
    rows: [
      [['Ctrl+B'], 'Bold'],
      [['Ctrl+I'], 'Italic'],
      [['Ctrl+K'], 'Link'],
      [['Ctrl+E'], 'Inline code'],
      [['Ctrl+1', 'Ctrl+2', 'Ctrl+3', 'Ctrl+4', 'Ctrl+5', 'Ctrl+6'], 'Heading level 1 to 6'],
      [['Ctrl+Shift+8'], 'Bulleted list'],
      [['Ctrl+Shift+9'], 'Numbered list'],
      [['Ctrl+Z'], 'Undo'],
      [['Ctrl+Y', 'Alt+U'], 'Redo'],
      [['Ctrl+X', 'Ctrl+C', 'Ctrl+V'], 'Cut, copy, paste (a pasted image is saved beside the document)'],
      [['Enter'], 'New line, continuing a list or quote'],
      [['Shift+Enter'], 'New line'],
      [['Ctrl+Enter'], 'New line below'],
      [['Backspace', 'Delete'], 'Delete a character; Backspace also removes list and quote markers'],
      [['Ctrl+Backspace', 'Ctrl+Delete'], 'Delete a word'],
      [['Ctrl+Shift+K'], 'Delete the line'],
      [['Tab', 'Ctrl+]'], 'Indent (Tab outside tables)'],
      [['Shift+Tab', 'Ctrl+['], 'Outdent (Shift+Tab outside tables)'],
      [['Ctrl+Alt+\\'], 'Fix the indentation'],
      [['Alt+Up', 'Alt+Down'], 'Move the line up or down'],
      [['Alt+Shift+Up', 'Alt+Shift+Down'], 'Copy the line up or down'],
      [['Alt+Shift+A'], 'Comment out'],
      [['Alt+L'], 'Select the line'],
      [['Ctrl+A'], 'Select everything'],
      [['Ctrl+D'], 'Select the next occurrence'],
      [['Ctrl+Alt+Up', 'Ctrl+Alt+Down'], 'Add a cursor above or below'],
      [['Ctrl+Click'], 'Add a cursor (away from links)'],
      [['Esc'], 'Back to one cursor, no selection'],
      [['Esc then Tab'], 'Let Tab leave the editor, once'],
      [['Ctrl+M'], 'Switch Tab between indenting and leaving the editor'],
      [['Click'], 'On a task box: tick or untick it'],
    ],
  },
  {
    title: 'Tables',
    rows: [
      [['Tab'], 'Next cell, adding a row after the last'],
      [['Shift+Tab'], 'Previous cell'],
      [['Alt+Shift+T'], 'Tidy the table'],
      [['Alt+Shift+B'], 'Insert a column before'],
      [['Alt+Shift+I'], 'Insert a column after'],
      [['Alt+Shift+D'], 'Delete the column'],
      [['Alt+Shift+L'], 'Align the column left'],
      [['Alt+Shift+C'], 'Align the column center'],
      [['Alt+Shift+R'], 'Align the column right'],
    ],
  },
  {
    title: 'Search and navigation',
    rows: [
      [['Ctrl+P'], 'Quick open: folder files and recent files and folders'],
      [['Ctrl+Shift+F'], 'Search in the open folder'],
      [['Up', 'Down', 'PageUp', 'PageDown', 'Enter'], 'In quick open and folder search: choose and open'],
      [['Ctrl+F', 'Ctrl+H'], 'Find and replace'],
      [['F3', 'Ctrl+G'], 'Find next'],
      [['Shift+F3', 'Ctrl+Shift+G'], 'Find previous'],
      [['Enter', 'Shift+Enter'], 'In the find box: next or previous. In the replace box, Enter replaces'],
      [['Ctrl+Alt+G'], 'Go to a line'],
      [['Ctrl+Click'], 'Follow a link or footnote'],
      [['Left', 'Right', 'Up', 'Down'], 'Move the cursor'],
      [['Ctrl+Left', 'Ctrl+Right'], 'Move by word'],
      [['Alt+Left', 'Alt+Right'], 'Move by Markdown element'],
      [['Home', 'End'], 'Start or end of the line'],
      [['Ctrl+Home', 'Ctrl+End'], 'Start or end of the document'],
      [['PageUp', 'PageDown'], 'Page up or down'],
      [['Shift+movement'], 'Extend the selection with any of the moves above'],
      [['Ctrl+Shift+\\'], 'Jump to the matching bracket'],
      [['F6', 'Shift+F6'], 'Move between the top bar, sidebar and editor'],
    ],
  },
  {
    title: 'View',
    rows: [
      [['F1'], 'Open or close this help'],
      [['Ctrl+/'], 'Switch between live preview and source'],
      [['Ctrl+Shift+L'], 'Show or hide the sidebar'],
      [['Ctrl+Shift+D'], 'Cycle the theme'],
      [['Ctrl+,'], 'View settings: theme, line width, zoom, spelling'],
      [['Ctrl++'], 'Zoom in'],
      [['Ctrl+-'], 'Zoom out'],
      [['Ctrl+0'], 'Reset the zoom'],
      [['Ctrl+Wheel'], 'Zoom'],
      [['Up', 'Down', 'Home', 'End'], 'In a menu: move between items'],
      [['Esc'], 'Close a menu, dialog or panel'],
      [['Drag'], 'On the sidebar edge: resize it'],
      [['Left', 'Right'], 'On the focused sidebar edge: resize it'],
      [['Double-click'], 'On the sidebar edge: reset the width. On the title bar: maximize or restore'],
      [['Alt+F4'], 'Close emde'],
    ],
  },
  {
    title: 'Export and print',
    rows: [
      [['Ctrl+Shift+P'], 'Print the document'],
      [['Ctrl+Shift+E'], 'Copy or save a diagram'],
      [['Right-click'], 'On a diagram: copy or save it'],
      [['Ctrl+,'], 'View settings, which holds Export HTML, Export PDF and Print'],
    ],
  },
];

export const FEATURES = [
  'Live preview hides Markdown markup except where you are editing.',
  'Tables, task lists, callouts, footnotes, front matter, math and Mermaid diagrams are supported.',
  'The sidebar has a file tree, an article list and an outline.',
  'Autosave covers files that have been saved once; unsaved text comes back at the next start.',
  'Export to HTML or PDF, or print, from the view menu.',
];

// The name shown in the file's title bar: the document's, without its folder or extension.
export const exportTitle = (path) => (path ? baseName(path).replace(/(?!^)\.[^.]*$/, '') : 'Untitled');

/* ---- quick open ---- */

// Recently opened files and folders, the newest first: `{ path }`, or `{ path, dir: true }` for a folder.
export const MAX_RECENT = 30;

export const dropRecent = (list, path) => list.filter((r) => normPath(r.path) !== normPath(path));

export const addRecent = (list, path, dir = false) => [{ path, ...(dir && { dir: true }) }, ...dropRecent(list, path)].slice(0, MAX_RECENT);

// The list from a saved session: older ones have none, and anything that is not an entry is left out.
export function readRecent(saved) {
  if (!Array.isArray(saved)) return [];
  return saved.filter((r) => typeof r?.path === 'string' && r.path).reduceRight((list, r) => addRecent(list, r.path, r.dir === true), []);
}

// The list after `from`, or a folder above it, was renamed to `to`.
export const moveRecent = (list, from, to) => readRecent(list.map((r) => ({ ...r, path: movedPath(r.path, from, to) || r.path })));

// One collator: `localeCompare` with options is far slower for thousands of names.
const byPath = new Intl.Collator(undefined, { numeric: true });

// What quick open offers: the recent entries, then the other files of the open folder. Built from the
// paths alone, so that drawing the list never touches a disk or a share.
export function quickItems(recent, folder, files) {
  const root = folder ? normPath(folder).replace(/\\$/, '') + '\\' : null;
  const item = (path, dir, isRecent) => {
    const name = baseName(path) || path;
    const inside = root !== null && normPath(path).startsWith(root);
    // Inside the open folder, where a file is says enough relative to it.
    const where = inside ? dirName(path).slice(root.length) : baseName(path) ? dirName(path) : '';
    return { path, dir, recent: isRecent, name, where, find: [name.toLowerCase(), normPath(where ? `${where}\\${name}` : name)] };
  };
  const seen = new Set(recent.map((r) => normPath(r.path)));
  // The open folder itself is not something to switch to.
  const shown = recent.filter((r) => !r.dir || root === null || normPath(r.path).replace(/\\$/, '') + '\\' !== root);
  const rest = files.filter((p) => !seen.has(normPath(p))).map((p) => item(p, false, false));
  rest.sort((a, b) => byPath.compare(a.find[1], b.find[1]));
  return [...shown.map((r) => item(r.path, !!r.dir, true)), ...rest];
}

// The items that hold every word of `query`, those matching by name first. At most `limit` are returned,
// with the `total` there are.
export function filterQuick(items, query, limit) {
  const words = query.toLowerCase().replace(/\//g, '\\').split(/\s+/).filter(Boolean);
  const byName = [];
  const byPath = [];
  for (const x of items) {
    if (words.every((w) => x.find[0].includes(w))) byName.push(x);
    else if (words.every((w) => x.find[1].includes(w))) byPath.push(x);
  }
  return { shown: byName.concat(byPath).slice(0, limit), total: byName.length + byPath.length };
}

// What is at a chosen entry: 'file', 'folder', 'missing', or 'unavailable' when that cannot be told, as
// with a drive or share that is away. `stat` and `gone` are the native calls.
export async function locate(path, stat, gone) {
  const st = await stat(path);
  if (st.exists) return st.isDir ? 'folder' : 'file';
  return (await gone(path)) ? 'missing' : 'unavailable';
}

// Runs jobs, and gives `show` the text of one that has taken `delay` ms, the newest if there are
// several, until none that slow is left: then ''. A quick job shows nothing.
export function slowNotes(show, delay = 300) {
  const slow = [];
  return async (text, job) => {
    const entry = { text };
    const timer = setTimeout(() => {
      slow.push(entry);
      show(text);
    }, delay);
    try {
      return await job();
    } finally {
      clearTimeout(timer);
      const i = slow.indexOf(entry);
      if (i >= 0) {
        slow.splice(i, 1);
        show(slow.at(-1)?.text ?? '');
      }
    }
  };
}

/* ---- search in the folder ---- */

// Runs the newest query only. `call` asks the host, `cancel` stops whatever it is doing, and `show` gets
// the answer to the query last given to `run`, never that of an earlier one.
export function searchRunner({ call, cancel, show, delay }) {
  let latest = 0;
  let timer;
  const stop = () => {
    latest++;
    clearTimeout(timer);
    cancel();
  };
  return {
    stop,
    // False if there is nothing to look for.
    run(query) {
      stop();
      if (!query.trim()) return false;
      const mine = latest;
      timer = setTimeout(async () => {
        const result = await call(query);
        if (mine === latest) show(result);
      }, delay);
      return true;
    },
  };
}

// The line under the results: how many there are, and everything that was left out.
export function searchNote({ ok, error, files, truncated, skipped }) {
  if (!ok) return `Could not search: ${error}.`;
  const count = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
  const lines = files.reduce((n, f) => n + f.lines.length, 0);
  const notes = [lines ? `${count(lines, 'line')} in ${count(files.length, 'file')}.` : 'No matches.'];
  if (truncated.results) notes.push('Not every match is shown; type more to narrow the search.');
  if (truncated.files) notes.push('The folder is too large or deep to search all of it.');
  const left = [
    [skipped.large, 'over 2 MB'],
    [skipped.online, 'online only'],
    [skipped.notText, 'not UTF-8 text'],
    [skipped.unreadable, 'unreadable'],
  ];
  if (skipped.folders) notes.push(`${count(skipped.folders, 'folder')} could not be read.`);
  const why = left.filter(([n]) => n).map(([n, what]) => `${n} ${what}`);
  if (why.length) notes.push(`Files not searched: ${why.join(', ')}.`);
  return notes.join(' ');
}

// What to select in `line`, the text now on a match's line: the match where it was found, else its first
// place on the line, else the start of the line, as the file may have changed since the search.
export function matchRange(line, { col, len, start, text }) {
  const found = text.slice(start, start + len);
  const at = line.slice(col, col + len) === found ? col : line.indexOf(found);
  return at < 0 ? [0, 0] : [at, at + len];
}

/* ---- reading settings ---- */

// The zoom levels, as WebView2 zoom factors. Beyond these the window has too little room or text to use.
export const ZOOMS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];

// The level nearest to a saved one; 1 for a session from before zoom was saved.
export const readZoom = (saved) =>
  Number.isFinite(saved) ? ZOOMS.reduce((best, z) => (Math.abs(z - saved) < Math.abs(best - saved) ? z : best)) : 1;

// The level one step in (`dir` 1) or out (-1) from `zoom`, or 1 again (0).
export const stepZoom = (zoom, dir) => (dir ? ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, ZOOMS.indexOf(readZoom(zoom)) + dir))] : 1);

// What a key press asks of the zoom: 1, -1, 0 to reset, or null. It goes by the character, so that + and
// - are found wherever a layout has them. AltGr arrives as Ctrl+Alt and types characters. The number
// row's own shortcuts come first: Ctrl+1 to 6 are headings and Ctrl+Shift+8 and 9 lists, while on a French
// layout the unshifted 6 key types "-".
export function zoomKey(e) {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return null;
  const digit = /^Digit([1-9])$/.exec(e.code)?.[1];
  if (digit && (!e.shiftKey || digit >= '8')) return null;
  if (e.key === '+' || e.key === '=') return 1;
  if (e.key === '-' || e.key === '_') return -1;
  // A French layout types "à" on the 0 key.
  if (e.key === '0' || (e.code === 'Digit0' && !e.shiftKey)) return 0;
  return null;
}

// Ctrl+wheel. A notch of a mouse wheel is one step; the small movements of a touchpad add up to one.
// `delta` is in screen pixels, so that the zoom level does not change how far a step is. Returns the
// step (1 in, -1 out, 0 none yet) and what is carried to the next event.
const WHEEL_STEP = 30;
export function wheelZoom(carry, delta) {
  const sum = Math.sign(carry) === Math.sign(delta) ? carry + delta : delta;
  return Math.abs(sum) < WHEEL_STEP ? { step: 0, carry: sum } : { step: -Math.sign(sum), carry: 0 };
}

// The widest a line of the live view gets, in CSS pixels; `full` has no limit.
export const LINE_WIDTHS = { narrow: 600, normal: 764, wide: 1000, full: 0 };
export const readLineWidth = (saved) => (Object.hasOwn(LINE_WIDTHS, saved) ? saved : 'normal');

/* ---------- diagram export ---------- */
// A copied or saved diagram is written anew from an allow-list: nothing of the rendered SVG goes
// through unless it is named here. Styles are read as computed, so no stylesheet, `style` attribute,
// class or CSS variable is needed, and no script, handler or link can come along.
const SVG_ELEMENTS = new Set(
  ('svg g a switch path rect circle ellipse line polyline polygon text tspan textPath title desc defs marker symbol use ' +
    'clipPath mask pattern linearGradient radialGradient stop filter feDropShadow feGaussianBlur feOffset feMerge ' +
    'feMergeNode feFlood feComposite feColorMatrix feBlend').split(' '),
);
const SVG_GEOMETRY = (
  'viewBox preserveAspectRatio x y x1 y1 x2 y2 cx cy r rx ry fx fy width height d points transform dx dy rotate ' +
  'textLength lengthAdjust startOffset refX refY markerWidth markerHeight markerUnits orient offset gradientUnits ' +
  'gradientTransform spreadMethod patternUnits patternContentUnits patternTransform clipPathUnits maskUnits ' +
  'maskContentUnits filterUnits primitiveUnits stdDeviation in in2 result mode operator values type k1 k2 k3 k4'
).split(' ');
// Numbers, path commands and keywords. No colon, slash or quote, so never an address or a path.
const PLAIN_VALUE = /^[-+.,%() \t\r\nA-Za-z0-9]*$/;

// [property, initial value] for those a child takes from its parent.
const INHERITED = [
  ['fill', 'rgb(0, 0, 0)'], ['fill-opacity', '1'], ['fill-rule', 'nonzero'], ['stroke', 'none'], ['stroke-width', '1px'],
  ['stroke-opacity', '1'], ['stroke-dasharray', 'none'], ['stroke-dashoffset', '0px'], ['stroke-linecap', 'butt'],
  ['stroke-linejoin', 'miter'], ['stroke-miterlimit', '4'], ['marker-start', 'none'], ['marker-mid', 'none'],
  ['marker-end', 'none'], ['font-family', ''], ['font-size', ''], ['font-weight', '400'], ['font-style', 'normal'],
  ['text-anchor', 'start'], ['dominant-baseline', 'auto'], ['letter-spacing', 'normal'], ['word-spacing', '0px'],
  ['paint-order', 'normal'], ['visibility', 'visible'],
];
const OWN = [
  ['opacity', '1'], ['clip-path', 'none'], ['mask', 'none'], ['filter', 'none'], ['stop-color', 'rgb(0, 0, 0)'],
  ['stop-opacity', '1'], ['flood-color', 'rgb(0, 0, 0)'], ['flood-opacity', '1'], ['alignment-baseline', 'auto'],
  ['baseline-shift', '0px'], ['vector-effect', 'none'],
];

const URL_REF = /^url\(\s*(["']?)#([^"')]+)\1\s*\)/;
const XML_INVALID = /[^\t\n\r\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/gu;
const xml = (s) => String(s).replace(XML_INVALID, '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

const BARE_NAME = /^-?[A-Za-z_][-\w]*( -?[A-Za-z_][-\w]*)*$/;

// resvg takes a quoted family name literally and ignores `@font-face`, so names go bare where CSS
// allows, and Virgil is followed by a hand-lettered face that Windows and macOS have.
function fontList(value) {
  const names = value.split(',').map((n) => n.trim().replace(/^(["'])(.*)\1$/, '$2'));
  if (names[0] === 'Virgil' && !names.includes('Comic Sans MS')) names.splice(1, 0, 'Comic Sans MS');
  return names.map((n) => (BARE_NAME.test(n) ? n : `'${n.replace(/["']/g, '')}'`)).join(', ');
}

// A computed value as it may be written, or null.
function styleValue(prop, value, { ids, turned }) {
  const ref = URL_REF.exec(value);
  if (ref) {
    const id = (prop === 'marker-start' && turned.get(ref[2])) || ids.get(ref[2]);
    return id ? `url(#${id})` : null;
  }
  if (/url\s*\(|[\\<>{};@]/i.test(value)) return null;
  if (prop === 'font-family') return /^[-\w ,"']*$/.test(value) ? fontList(value) : 'sans-serif';
  return value;
}

// Not every renderer knows `auto-start-reverse`. At the end of a line `auto` is the same; a marker
// also used at the start gets a twin, turned half around, for that.
const reverses = (e) => e.localName === 'marker' && e.getAttribute('orient') === 'auto-start-reverse';

// The twin's reference point, and the middle of the marker's box, which it is turned about.
function halfTurn(marker) {
  const box = marker.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number) ?? [
    0, 0, Number(marker.getAttribute('markerWidth') ?? 3), Number(marker.getAttribute('markerHeight') ?? 3),
  ];
  const [cx, cy] = [box[0] + box[2] / 2, box[1] + box[3] / 2];
  const ref = (name, mid) => String(num(2 * mid - (Number(marker.getAttribute(name)) || 0)));
  return { cx: num(cx), cy: num(cy), refX: ref('refX', cx), refY: ref('refY', cy) };
}

// merman puts a gantt's "today" line at today's date, which can be far off the chart, and resvg
// crashes on such a file.
function offPicture(e, [x, y, width, height]) {
  const points =
    e.localName === 'line'
      ? ['x1', 'y1', 'x2', 'y2'].map((a) => Number(e.getAttribute(a)))
      : (e.getAttribute('d')?.match(/-?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?/gi) ?? []).map(Number);
  const beyond = (axis, min, size) => {
    const at = points.filter((_, i) => i % 2 === axis);
    return at.length > 0 && (at.every((v) => v < min) || at.every((v) => v > min + size));
  };
  return beyond(0, x, width) || beyond(1, y, height);
}

const elementsOf = (node) => [...node.childNodes].filter((c) => c.nodeType === 1 && SVG_ELEMENTS.has(c.localName));
const localHref = (e) => /^#(.+)$/.exec(e.getAttribute('href') ?? e.getAttribute('xlink:href') ?? '')?.[1];
const FOLLOWS_HREF = new Set(['use', 'textPath', 'linearGradient', 'radialGradient', 'pattern']);

// New names for the ids something refers to. Other ids are dropped: they can hold label text.
function referencedIds(root, styleOf) {
  const wanted = new Set();
  const present = new Set();
  const reversing = new Set();
  const atStart = new Set();
  const walk = (e) => {
    const id = e.getAttribute('id');
    if (id) present.add(id);
    if (id && reverses(e)) reversing.add(id);
    const style = styleOf(e);
    for (const prop of ['fill', 'stroke', 'marker-start', 'marker-mid', 'marker-end', 'clip-path', 'mask', 'filter']) {
      const ref = URL_REF.exec(style.getPropertyValue(prop));
      if (ref) wanted.add(ref[2]);
      if (ref && prop === 'marker-start') atStart.add(ref[2]);
    }
    if (FOLLOWS_HREF.has(e.localName) && localHref(e)) wanted.add(localHref(e));
    elementsOf(e).forEach(walk);
  };
  walk(root);
  const ids = new Map([...wanted].filter((id) => present.has(id)).map((id, i) => [id, `e${i + 1}`]));
  const turned = new Map([...atStart].filter((id) => reversing.has(id)).map((id) => [id, `${ids.get(id)}r`]));
  return { ids, turned };
}

// `over` replaces attributes of the element.
function writeElement(e, context, parent, isRoot, over = {}) {
  const { styleOf, ids, box } = context;
  // A link is only its contents.
  const name = e.localName === 'a' ? 'g' : e.localName;
  const style = styleOf(e);
  const attrs = [];
  const set = (k, v) => attrs.push(` ${k}="${xml(v)}"`);
  const id = over.id ?? ids.get(e.getAttribute('id'));
  if (id) set('id', id);
  if (!isRoot) {
    for (const k of SVG_GEOMETRY) {
      const v = over[k] ?? (k === 'orient' && reverses(e) ? 'auto' : e.getAttribute(k));
      if (v != null && PLAIN_VALUE.test(v)) set(k, v);
    }
  }
  if (FOLLOWS_HREF.has(name) && ids.has(localHref(e))) set('href', '#' + ids.get(localHref(e)));
  const inherited = {};
  for (const [prop, initial] of INHERITED) {
    const value = style.getPropertyValue(prop) || initial;
    inherited[prop] = value;
    if (value === (parent[prop] ?? initial)) continue;
    const safe = styleValue(prop, value, context);
    if (safe != null) set(prop, safe);
  }
  for (const [prop, initial] of OWN) {
    const value = style.getPropertyValue(prop) || initial;
    const safe = value !== initial && styleValue(prop, value, context);
    if (safe) set(prop, safe);
  }
  if (style.getPropertyValue('display') === 'none') set('display', 'none');
  const decoration = style.getPropertyValue('text-decoration-line');
  if (decoration && decoration !== 'none' && PLAIN_VALUE.test(decoration)) set('text-decoration', decoration);
  if ((name === 'marker' || (name === 'svg' && !isRoot)) && style.getPropertyValue('overflow') === 'visible') set('overflow', 'visible');
  const blend = style.getPropertyValue('mix-blend-mode');
  if (/^[a-z-]+$/.test(blend) && blend !== 'normal') set('style', `mix-blend-mode:${blend}`);

  const textual = ['text', 'tspan', 'textPath', 'title', 'desc'].includes(name);
  let body = '';
  for (const c of e.childNodes) {
    if (c.nodeType === 3) body += textual ? xml(c.nodeValue) : '';
    else if (c.nodeType === 1 && SVG_ELEMENTS.has(c.localName)) {
      const todayLine = e.getAttribute('class') === 'today' && (c.localName === 'line' || c.localName === 'path');
      if (todayLine && offPicture(c, box)) continue;
      body += markup(writeElement(c, context, inherited, false));
      const twin = context.turned.get(c.getAttribute('id'));
      if (twin) {
        const { cx, cy, refX, refY } = halfTurn(c);
        const copy = writeElement(c, context, inherited, false, { id: twin, refX, refY });
        body += markup({ ...copy, body: `<g transform="rotate(180 ${cx} ${cy})">${copy.body}</g>` });
      }
    }
  }
  return { name, attrs: attrs.join(''), body };
}

const markup = ({ name, attrs, body }) => `<${name}${attrs}${body ? `>${body}</${name}>` : '/>'}`;

const EXPORT_PAD = 10;
const num = (n) => Math.round(n * 1000) / 1000;

// The rendered diagram `root` as a file of its own, on `background`. `styleOf` gives an element's
// computed style; `font` is the Virgil font in base64, embedded only if the diagram uses it.
export function exportSvg(root, styleOf, { background, font = '' }) {
  const box = (root.getAttribute('viewBox') ?? '').trim().split(/[\s,]+/).map(Number);
  if (box.length !== 4 || !box.every(Number.isFinite) || box[2] <= 0 || box[3] <= 0) throw new Error('the diagram has no size');
  const [x, y, width, height] = [box[0] - EXPORT_PAD, box[1] - EXPORT_PAD, box[2] + 2 * EXPORT_PAD, box[3] + 2 * EXPORT_PAD].map(num);
  const context = { styleOf, box: [x, y, width, height], ...referencedIds(root, styleOf) };
  const svg = writeElement(root, context, {}, true);
  const face =
    /font-family="[^"]*Virgil/.test(`${svg.attrs}${svg.body}`) && /^[A-Za-z0-9+/]+=*$/.test(font)
      ? `<style>@font-face{font-family:'Virgil';src:url(data:font/woff2;base64,${font}) format('woff2')}</style>`
      : '';
  const paper = `<rect x="${x}" y="${y}" width="${width}" height="${height}" fill="${xml(background)}" stroke="none"/>`;
  // On screen a diagram blends only with itself (sankey links multiply), not with the paper.
  return {
    width,
    height,
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${x} ${y} ${width} ${height}" width="${width}" height="${height}"${svg.attrs}>${face}${paper}<g style="isolation:isolate">${svg.body}</g></svg>`,
  };
}

// The pixels of a copied PNG: twice the diagram's size, less where that would be very large.
export const PNG_SIDE = 8192;
export const PNG_AREA = 16_000_000;
export function pngSize(width, height) {
  const scale = Math.min(2, PNG_SIDE / width, PNG_SIDE / height, Math.sqrt(PNG_AREA / (width * height)));
  return { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) };
}

/* ---------- tables ---------- */
// The cells of a table row as the live view shows them.
export function splitRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  let inCode = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && s[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (c === '`') {
      inCode = !inCode;
      cur += c;
    } else if (c === '|' && !inCode) {
      cells.push(cur.trim());
      cur = '';
    } else cur += c;
  }
  cells.push(cur.trim());
  return cells;
}

const WIDE = /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}\p{Emoji_Presentation}]|\ufe0f/u;
const NO_WIDTH = /^[\p{Mn}\p{Me}\p{Cf}]+$/u;
let graphemes;

// How many columns of a monospace font a cell takes.
export function cellWidth(text) {
  if (/^[\x20-\x7e]*$/.test(text)) return text.length;
  graphemes ??= new Intl.Segmenter();
  let n = 0;
  for (const { segment } of graphemes.segment(text)) n += NO_WIDTH.test(segment) ? 0 : WIDE.test(segment) ? 2 : 1;
  return n;
}

// Beyond this a column is not padded, so that one long cell does not bloat every other row.
const PAD_LIMIT = 80;

// The lines of a tidied table, header and delimiter first. `rows` is the header and the body, each
// an array of trimmed cell sources; `aligns` holds '', 'left', 'right' or 'center'. `at[row][col]`
// is where each cell's text starts in its line; `row` counts as `rows` does.
export function formatTable(rows, aligns) {
  const sizes = rows.map((r) => r.map(cellWidth));
  const widths = aligns.map((_, c) => sizes.reduce((w, r) => Math.max(w, Math.min(r[c], PAD_LIMIT)), 3));
  const at = [];
  const lines = rows.map((row, r) => {
    let line = '|';
    at.push(row.map((text, c) => {
      const pad = Math.max(0, widths[c] - sizes[r][c]);
      const before = aligns[c] === 'right' ? pad : aligns[c] === 'center' ? pad >> 1 : 0;
      line += ' ' + ' '.repeat(before);
      const start = line.length;
      line += text + ' '.repeat(pad - before) + ' |';
      return start;
    }));
    return line;
  });
  const delimiter = aligns.map((a, c) => {
    const left = a === 'left' || a === 'center' ? ':' : '';
    const right = a === 'right' || a === 'center' ? ':' : '';
    return left + '-'.repeat(widths[c] - left.length - right.length) + right;
  });
  lines.splice(1, 0, `| ${delimiter.join(' | ')} |`);
  return { lines, at };
}

/* ---------- math ---------- */
// The longest formula that is typeset; anything longer stays text.
export const MAX_TEX = 5000;
// The most HTML one formula may become: a matrix of some hundred cells. More of it stalls the layout.
export const MAX_MATH_HTML = 400_000;

const WORD = /[A-Za-z0-9$]/;

// Dollars with the same quotation marks right around them, as in `"$" or "$"`, are only mentioned:
// they neither open nor close a formula. A regular expression source, matched at the first dollar.
export const QUOTED_DOLLAR = `(?:${['""', "''", '“”', '‘’'].map(([open, close]) => String.raw`(?<=${open})\$\$?(?=${close})`).join('|')})`;
const QUOTED_AT = new RegExp(QUOTED_DOLLAR, 'y');
const quoted = (text, pos) => {
  QUOTED_AT.lastIndex = pos;
  return QUOTED_AT.test(text);
};

// The `$…$` or `$$…$$` formula starting at `pos` of `text`, on one line: { end, tex, display }, or null.
// A dollar next to a letter or digit on the outside, or a space on the inside, does not delimit one,
// so that "$5 and $10" stays prose.
export function mathAt(text, pos) {
  if (text[pos] !== '$' || WORD.test(text[pos - 1] ?? '')) return null;
  let slashes = 0;
  while (text[pos - 1 - slashes] === '\\') slashes++;
  if (slashes % 2 || quoted(text, pos)) return null;
  const mark = text[pos + 1] === '$' ? 2 : 1;
  const start = pos + mark;
  if (mark === 1 && /^\s?$/.test(text[start] ?? '')) return null;
  for (let i = start; i < text.length && i - start <= MAX_TEX; i++) {
    const c = text[i];
    if (c === '\\') i++;
    else if (c === '\n' || c === '`') return null;
    else if (c === '$') {
      // The first dollar closes the formula or there is none.
      const tex = text.slice(start, i);
      if (mark === 2 ? text[i + 1] !== '$' : /\s/.test(text[i - 1])) return null;
      if (quoted(text, i)) return null;
      if (!tex.trim() || WORD.test(text[i + mark] ?? '')) return null;
      return { end: i + mark, tex, display: mark === 2 };
    }
  }
  return null;
}

// Commands that load or link something, or set HTML attributes. `trust: false` refuses them too; this
// shows the source instead of a half-drawn formula.
const UNSAFE_TEX = /\\(href|url|includegraphics|html[A-Za-z]*)(?![A-Za-z@])/;
// Own macros can multiply their output far beyond what `maxExpand` counts.
const DEFINES_TEX = /\\([gex]?def|(re)?newcommand|providecommand|let|futurelet)(?![A-Za-z@])/;

// The HTML of a formula, or why there is none.
export function mathHtml(tex, display) {
  if (tex.length > MAX_TEX) return { ok: false, error: `Formulas over ${MAX_TEX} characters are not typeset` };
  const unsafe = UNSAFE_TEX.exec(tex) ?? DEFINES_TEX.exec(tex);
  if (unsafe) return { ok: false, error: `${unsafe[0]} is not supported` };
  try {
    // Every option is given anew: nothing one formula does can reach the next.
    const html = katex.renderToString(tex, { displayMode: display, throwOnError: true, trust: false, strict: 'ignore', maxSize: 10, maxExpand: 1000, macros: {}, globalGroup: false });
    if (html.length > MAX_MATH_HTML) return { ok: false, error: 'The formula is too large to typeset' };
    return { ok: true, html };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
