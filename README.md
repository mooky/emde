# emde

A small, fast Markdown editor for Windows with live preview. It is a single `emde.exe` written in Rust, with a WebView2 editor surface built on CodeMirror.

![emde in the light theme: the Files sidebar, two tabs, and a rendered note with a task list, a table, a callout and inline math](docs/screenshots/editor-light.png)

![emde in the dark theme: the Outline sidebar and flat black and white Mermaid diagrams](docs/screenshots/diagrams-dark.png)

## Features

- **Live preview.** Markdown markup is hidden except where you are editing. Headings, emphasis, links, task lists, tables, images and fenced code are rendered in place. `Ctrl+/` switches to source mode.
- **Table editing.** In a table `Tab` and `Shift+Tab` move from cell to cell, adding a row after the last one, and [shortcuts](#keyboard-shortcuts) add, remove and align columns and line up the pipes. A table that could be read two ways is left as it is: one with a pipe inside inline code that is not written `\|`, a row with more cells than the header or with no pipe at all, or quote markers that differ between its lines.
- **Callouts.** `> [!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]` and `[!CAUTION]` quotes show a coloured bar and label. As on GitHub, the marker is alone on the first line of a quote that is not inside a list or another quote.
- **Links and footnotes.** `Ctrl+Click` follows inline and reference links, `#heading` and `file.md#heading` links, and footnotes to their definition and back.
- **Front matter.** A YAML block between `---` lines at the top of a file is highlighted and not read as Markdown.
- **Math.** `$…$` and `$$…$$` are typeset with KaTeX, offline; a formula it cannot typeset shows its source. A dollar next to a letter or digit on the outside, or a space on the inside, is plain text, so `$5 and $10` stays as written. A formula on more than one line needs `$$` at the start of a line and at the end of one, with no blank line between. Commands that link or load something (`\href`, `\url`, `\includegraphics`, `\html…`), macro definitions (`\def`, `\newcommand` and the like) and formulas over 5000 characters, or ones that would draw something very large, are not typeset.
- **Mermaid diagrams**, rendered natively in flat black and white, hand drawn, in Mermaid's default theme, or in [theme colours](#diagram-themes).
- **Export and print**, from the view menu in the status bar: the whole document, unsaved edits included, as HTML or PDF, or to the printer (`Ctrl+Shift+P`). It is always in the light style, whatever the theme, zoom or line width. The HTML file is one self-contained page that works offline and runs no scripts. Raw HTML appears as text; comments and front matter are left out. Links other than web, mail, heading and relative ones become plain text, and relative links are text in a PDF or printout too. Local images are embedded (up to 32 MB each and 96 MB of encoded data in all; SVG images as PNG), and remote images are left out.
- **Tabs and one window.** Opening another file while emde is running adds a tab to the existing window.
- **Sidebar** with a file tree, an article list with previews (sort by name or modified date) and a document outline.
- **File actions** from the sidebar's context menu (right-click or `Shift+F10`): new file, new folder, rename, delete and Show in Explorer. Delete moves to the Recycle Bin after a confirmation; where it cannot, such as on a network or removable drive or for something too large for the bin, nothing is deleted. Open tabs follow a rename.
- **Quick open** (`Ctrl+P`): type to filter the open folder's files and the 30 most recently opened files and folders, then `Enter`. A recent entry that no longer exists is removed when chosen; one on a drive or share that is away is kept.
- **Search in the folder** (`Ctrl+Shift+F`): matching lines in the open folder's Markdown and text files, grouped by file, ignoring case. `Enter` or a click opens the file at the match. It searches unsaved text in open tabs and skips the folders Articles skips. It follows no links and does not download online-only files. Not searched either: files over 2 MB or that are not UTF-8 text, and one search stops after reading 256 MB. At most 500 lines (20 per file) are shown, and the panel says when anything was left out.
- **Autosave** for files that have a path (can be turned off), with unsaved text recovered and the session restored at the next start.
- **External changes** are picked up: unmodified tabs reload, and saving over a file that changed on disk asks first.
- **Themes:** System, Light and Dark.
- **Reading settings**, from the view menu in the status bar (`Ctrl+,`) and remembered: zoom from 50% to 200% (`Ctrl` with `+`, `-`, `0` or the mouse wheel), line width in the live view (Narrow, Normal, Wide or Full), and spell checking on or off.
- **Help** (`F1`, or the `?` button in the status bar): every keyboard and mouse shortcut, the main features, and the version and licence.
- **Slim title bar** holding the tabs and window buttons, with Windows 11 snap layouts.
- **Drag and drop** files, folders and images onto the window.
- **Paste images** (PNG, JPEG, GIF, WebP or BMP, up to 32 MB) into a saved document. Each is saved under a new name in the `assets` folder beside the document if there is one, else beside the document, and linked.

### Diagram themes

A diagram follows the app's light or dark theme and is drawn flat, in black and white. The view menu in the status bar can switch all diagrams to **Hand drawn** or **Default**, and the choice is remembered. **Default** is Mermaid's own `default` theme, with its colours, shapes and font, on white in both light and dark mode. A single diagram can ask for the hand-drawn style with `look: handDrawn`, or for the flat one with `look: classic`.

To reuse a diagram elsewhere, point at it for **Copy PNG** and **Save SVG**, right-click it, or press `Ctrl+Shift+E` for the diagram the caret is in (else the first one on screen). The picture is the diagram as shown, in the current light or dark theme and on its background, at its own size whatever the zoom or line width. A saved SVG contains no scripts or links, and carries the hand-drawn font with it; other text uses the fonts of the computer that opens it. A copied PNG is at twice that size, up to 8192 pixels a side and 16 million in all.

Name a `theme` or set `themeVariables` and it is drawn in those colours instead, on the theme's own background, whichever diagram option is chosen. It then looks the same in light and dark mode.

Name a theme in the diagram's frontmatter:

````markdown
```mermaid
---
config:
  theme: forest
---
flowchart LR
  Draft --> Review --> Published
```
````

or in an init directive on the first line:

````markdown
```mermaid
%%{init: {'theme': 'neutral'}}%%
sequenceDiagram
  Alice->>Bob: Hello
  Bob-->>Alice: Hi
```
````

To choose your own colours, start from the `base` theme and override its variables:

````markdown
```mermaid
---
config:
  theme: base
  themeVariables:
    primaryColor: "#ffd8a8"
    primaryBorderColor: "#e8590c"
    primaryTextColor: "#212529"
    lineColor: "#495057"
---
flowchart LR
  Idea --> Plan --> Ship
```
````

The themes are `default`, `base`, `dark`, `forest`, `neutral`, `neo`, `neo-dark`, `redux`, `redux-dark`, `redux-color` and `redux-dark-color`. Any other name gives the `default` theme. HTML labels (`htmlLabels`) are always off.

### Keyboard shortcuts

The main ones are below; press `F1` in emde for all of them.

| Keys | Action |
|:-----|:-------|
| `F1` | Help |
| `Ctrl+N` / `Ctrl+W` | New tab / close tab |
| `Ctrl+O` / `Ctrl+Shift+O` | Open file / open folder |
| `Ctrl+P` | Quick open: folder files and recent files and folders |
| `Ctrl+Shift+F` | Search in the open folder |
| `Ctrl+Shift+P` | Print the document |
| `Shift+F10` | File actions for the focused sidebar item |
| `F2` / `Delete` | Rename, or move to the Recycle Bin, the focused sidebar item |
| `Ctrl+S` / `Ctrl+Shift+S` | Save / save as |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` or `Ctrl+PageDown` / `Ctrl+PageUp` | Next / previous tab |
| `Ctrl+B` / `Ctrl+I` | Bold / italic |
| `Ctrl+K` / `Ctrl+E` | Link / inline code |
| `Ctrl+1` … `Ctrl+6` | Heading level 1 to 6 |
| `Ctrl+Shift+8` / `Ctrl+Shift+9` | Bulleted / numbered list |
| `Tab` / `Shift+Tab` | In a table: next / previous cell. Elsewhere: indent / outdent |
| `Alt+Shift+T` | Tidy the table |
| `Alt+Shift+B` / `Alt+Shift+I` | Insert a column before / after |
| `Alt+Shift+D` | Delete the column |
| `Alt+Shift+L` / `Alt+Shift+C` / `Alt+Shift+R` | Align the column left / center / right |
| `Esc` then `Tab`, or `Ctrl+M` | Let `Tab` leave the editor (`Ctrl+M` switches this on and off) |
| `Ctrl+F` or `Ctrl+H` | Find and replace |
| `Ctrl+/` | Toggle source mode |
| `Ctrl+Shift+E` | Copy or save a diagram |
| `Ctrl+Shift+L` | Toggle sidebar |
| `Ctrl+Shift+D` | Cycle theme |
| `Ctrl++` / `Ctrl+-` / `Ctrl+0` | Zoom in / out / reset |
| `Ctrl+Wheel` | Zoom |
| `Ctrl+,` | View settings: theme, line width, zoom, spelling |
| `Ctrl+Click` | Follow a link or footnote |
| `F6` / `Shift+F6` | Move between the top bar, sidebar and editor |

Press a link, code, heading or list shortcut again to remove the formatting. Pasting a web or mail address over selected text makes it a link, except in code.

## Requirements

- Windows 10 or 11
- [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/) (already present on Windows 11 and most Windows 10 machines)

To build from source you also need:

- [Rust](https://rustup.rs/) (stable, MSVC toolchain, with the Visual Studio C++ Build Tools)
- [Node.js](https://nodejs.org/) 24 (CI uses 24.18.0)

## Install

There is no installer. Download `emde.exe` from [Releases](https://github.com/mooky/emde/releases) and put it wherever you like. `SHA256SUMS.txt` holds its checksum (`Get-FileHash emde.exe`). The exe is not code-signed, so Windows SmartScreen warns on the first run. The version you have is under **About** in the help (`F1`) and in the file's **Properties > Details**.

Or get the source, [build it](#build-windows), and copy `target\release\emde.exe`.

```sh
git clone https://github.com/mooky/emde.git
cd emde
```

## Build (Windows)

Requires [Node.js](https://nodejs.org/) and [Rust](https://rustup.rs/).

Run `build.bat` from any folder, or double-click it. It builds the source currently checked out (it does not pull): `npm ci`, the UI, then `cargo build --release --locked`. The finished app is `target\release\emde.exe`.

If a step fails, the script names it and exits with a non-zero code.

To run the same steps by hand:

```sh
npm ci
npm run build
cargo build --release --locked
```

The UI has to be built first, because the executable embeds `ui/dist`.

## Run

```sh
target\release\emde.exe
target\release\emde.exe notes.md C:\path\to\folder
```

A file path that does not exist yet opens as a new file, which is created when you first save it.

To make emde the handler for `.md`, `.markdown` and `.mdown` files for the current user (no admin rights needed), run `emde.exe --register`. `emde.exe --unregister` removes what emde added and restores the previous default for each extension emde still holds. Windows may still ask you to confirm the default app.

Session, recovery and window data are stored in `%LOCALAPPDATA%\emde`. Set `EMDE_DATA_DIR` to use another folder.

## Test

```sh
npm ci
npm run build
npm test
cargo test --locked
```

`npm test` runs the UI and release script unit tests; `cargo test` runs the Rust ones. CI runs both on Windows.

## Project layout

| Path | Contents |
|:-----|:---------|
| `src/` | Rust app: window, WebView2 host, file access, single instance |
| `ui/src/` | Editor UI (JavaScript and CSS) |
| `ui/test/` | UI unit tests |
| `ui/build.mjs` | esbuild script that writes `ui/dist` |
| `tools/` | Development and release scripts, and sample documents |
| `prototypes/` | Early throwaway benchmarks |
| `licenses/` | Third-party license notices |
| `docs/screenshots/` | Images used in this README |
| `docs/RELEASING.md` | [How a release is made](docs/RELEASING.md) |

## License

emde is released under the [MIT License](LICENSE).

Third-party notices:

- [Virgil font](licenses/Virgil-OFL.txt), SIL Open Font License 1.1
- [Rough.js](licenses/roughjs-MIT.txt), MIT License
- [KaTeX](licenses/KaTeX-MIT.txt), MIT License
- [KaTeX fonts](licenses/KaTeX-fonts-OFL.txt), SIL Open Font License 1.1
- [WebView2 SDK](prototypes/B-webview2/third_party/webview2/LICENSE.txt), used only by the prototypes

Other dependencies are listed in [Cargo.toml](Cargo.toml) and [package.json](package.json) and keep their own licenses. Each release includes `THIRD-PARTY-NOTICES.txt` with all of their license texts.
