//! Text search across the open folder. It looks at the files the Articles view lists and at the text
//! files beside them, follows no links, downloads nothing and writes nothing.
use crate::host::{decode, drive_device, is_drive_path, is_md_like, is_online_only, link_target, real_path, walk_folder};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::Read;
use std::os::windows::fs::MetadataExt;
use std::path::{Path, PathBuf};

/// A longer query is cut to this.
const MAX_QUERY: usize = 200;
/// Larger files are not read.
const MAX_FILE: u64 = 2 << 20;
/// The most that is read in one search.
const MAX_TOTAL: u64 = 256 << 20;
/// Matching lines shown for one file, and in all.
const MAX_FILE_LINES: usize = 20;
const MAX_LINES: usize = 500;
/// Characters of a snippet, and how many of them may come before the match.
const SNIPPET: usize = 160;
const LEAD: usize = 40;

/// One character for one, so that a place in the folded text is the same place in the original.
fn fold(c: char) -> char {
    if c.is_ascii() {
        return c.to_ascii_lowercase();
    }
    // By way of the capital, so that both small sigmas match. A letter whose capital is two, such as ß,
    // stays itself.
    let mut upper = c.to_uppercase();
    let one = match (upper.next(), upper.next()) {
        (Some(u), None) => u,
        _ => c,
    };
    one.to_lowercase().next().unwrap_or(c)
}

/// The first match of the folded `needle` in `line`. Offsets are in UTF-16 units, as the page counts:
/// `col` and `len` place the match in the line, `start` places it in the snippet.
fn find(line: &str, needle: &str, number: usize) -> Option<Value> {
    let folded: String = line.chars().map(fold).collect();
    let at = folded.find(needle)?;
    let first = folded[..at].chars().count();
    let chars: Vec<char> = line.chars().collect();
    let end = first + needle.chars().count();
    let units = |c: &[char]| c.iter().map(|c| c.len_utf16()).sum::<usize>();
    let indent = chars.iter().take_while(|c| c.is_whitespace()).count().min(first);
    let from = first.saturating_sub(LEAD).max(indent);
    let to = chars.len().min(end.max(from + SNIPPET));
    let mut text = String::from(if from > indent { "…" } else { "" });
    let start = units(&['…']) * usize::from(from > indent) + units(&chars[from..first]);
    text.extend(chars[from..to].iter().map(|&c| if c.is_control() { ' ' } else { c }));
    if to < chars.len() {
        text.push('…');
    }
    Some(json!({ "line": number, "col": units(&chars[..first]), "len": units(&chars[first..end]), "start": start, "text": text }))
}

/// The matching lines of `text`, at most `limit`, and whether there are more.
fn matches(text: &str, needle: &str, limit: usize) -> (Vec<Value>, bool) {
    // Lines end where the editor ends them.
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut found = vec![];
    for (i, line) in text.split('\n').enumerate() {
        if let Some(m) = find(line, needle, i + 1) {
            if found.len() == limit {
                return (found, true);
            }
            found.push(m);
        }
    }
    (found, false)
}

/// The folder on disk. A drive path is followed only where `real_path` allows, as for loading images,
/// so that a link to another computer is never opened. A share the user opened is used as it is.
fn root(folder: &str) -> Option<PathBuf> {
    if folder.starts_with(r"\\") {
        return Some(folder.into());
    }
    if !is_drive_path(folder) {
        return None;
    }
    let full = std::path::absolute(folder).ok()?;
    real_path(full.to_str()?, drive_device, link_target)
}

fn key(path: &str) -> String {
    path.replace('/', "\\").to_lowercase()
}

/// Searches the files of `folder` for `query`, ignoring case. `open` holds the paths and unsaved text of
/// open tabs, which is searched instead of the file. Stops as soon as `cancelled` says so.
pub fn search(folder: &str, query: &str, open: &Value, cancelled: &dyn Fn() -> bool) -> Value {
    search_within(folder, query, open, MAX_TOTAL, cancelled)
}

fn search_within(folder: &str, query: &str, open: &Value, mut budget: u64, cancelled: &dyn Fn() -> bool) -> Value {
    let stopped = || json!({ "ok": false, "cancelled": true });
    if cancelled() {
        return stopped();
    }
    let fail = |error: &str| json!({ "ok": false, "error": error });
    if folder.is_empty() {
        return fail("no folder is open");
    }
    let Some(root) = root(folder).filter(|r| std::fs::read_dir(r).is_ok()) else {
        return fail("the folder cannot be read");
    };
    let needle: String = query.chars().take(MAX_QUERY).map(fold).collect();
    let unsaved: HashMap<String, &str> = open
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|t| Some((key(t["path"].as_str()?), t["text"].as_str()?)))
        .collect();
    let mut files: Vec<(String, Value)> = vec![];
    let mut total = 0;
    let (mut large, mut online, mut not_text, mut unreadable) = (0, 0, 0, 0);
    let (mut more_lines, mut more_files) = (false, false);
    // Nothing more is read once this is set. The walk goes on, so that what it leaves out is still said.
    let mut done = false;
    let walk = |entry: &std::fs::DirEntry, kind: std::fs::FileType| {
        if cancelled() {
            return false;
        }
        if done {
            return true;
        }
        // Not a link: `is_file` is false for those.
        if !kind.is_file() || !is_md_like(&entry.file_name().to_string_lossy()) {
            return true;
        }
        let at = entry.path();
        let Ok(rel) = at.strip_prefix(&root).map(Path::to_string_lossy) else { return true };
        let path = format!("{}\\{rel}", folder.trim_end_matches(['\\', '/']));
        let read;
        let text = match unsaved.get(&key(&path)) {
            Some(text) => *text,
            None => {
                // From the folder listing, so that nothing is opened to learn it.
                let Ok(meta) = entry.metadata() else {
                    unreadable += 1;
                    return true;
                };
                if is_online_only(meta.file_attributes()) {
                    online += 1;
                    return true;
                }
                if meta.len() > MAX_FILE {
                    large += 1;
                    return true;
                }
                if meta.len() > budget {
                    more_files = true;
                    done = true;
                    return true;
                }
                let mut bytes = Vec::new();
                // One byte over the limit tells a file that has grown since it was listed.
                if std::fs::File::open(&at).and_then(|f| f.take(MAX_FILE + 1).read_to_end(&mut bytes)).is_err() {
                    unreadable += 1;
                    return true;
                }
                budget = budget.saturating_sub(bytes.len() as u64);
                if bytes.len() as u64 > MAX_FILE {
                    large += 1;
                    return true;
                }
                let Some((text, _)) = decode(bytes) else {
                    not_text += 1;
                    return true;
                };
                read = text;
                &read
            }
        };
        let room = MAX_LINES - total;
        let (lines, more) = matches(text, &needle, room.min(MAX_FILE_LINES));
        // No room left, and here is one more.
        if room == 0 {
            more_lines |= more;
            done = more;
            return true;
        }
        more_lines |= more;
        if !lines.is_empty() {
            total += lines.len();
            files.push((key(&rel), json!({ "path": path, "name": rel, "lines": lines, "more": more })));
        }
        true
    };
    let (complete, folders) = if needle.trim().is_empty() { (true, 0) } else { walk_folder(&root, walk) };
    if cancelled() {
        return stopped();
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));
    json!({
        "ok": true,
        "files": files.into_iter().map(|f| f.1).collect::<Vec<_>>(),
        "truncated": { "results": more_lines, "files": more_files || !complete },
        "skipped": { "large": large, "online": online, "notText": not_text, "unreadable": unreadable, "folders": folders },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::TempDir;
    use std::cell::Cell;

    fn run(folder: &Path, query: &str) -> Value {
        search(folder.to_str().unwrap(), query, &Value::Null, &|| false)
    }

    fn names(r: &Value) -> Vec<&str> {
        r["files"].as_array().unwrap().iter().map(|f| f["name"].as_str().unwrap()).collect()
    }

    /// What the page would select, cut from the line by its UTF-16 offsets.
    fn units(text: &str, from: &Value, len: &Value) -> String {
        let all: Vec<u16> = text.encode_utf16().collect();
        let from = from.as_u64().unwrap() as usize;
        String::from_utf16(&all[from..from + len.as_u64().unwrap() as usize]).unwrap()
    }

    #[test]
    fn matches_are_listed_by_file_with_line_and_snippet() {
        let t = TempDir::new();
        t.file("b.md", "one\r\n  The Needle here\r\nneedle and needle\rlast NEEDLE");
        t.file(r"a\c.txt", "needle");
        t.file("none.md", "hay");
        let r = run(t.path(), "needle");
        assert_eq!(names(&r), [r"a\c.txt", "b.md"]);
        assert_eq!(r["files"][1]["path"], t.path().join("b.md").to_str().unwrap());
        let lines: Vec<u64> = r["files"][1]["lines"].as_array().unwrap().iter().map(|l| l["line"].as_u64().unwrap()).collect();
        assert_eq!(lines, [2, 3, 4]);
        let first = &r["files"][1]["lines"][0];
        assert_eq!(first["text"], "The Needle here");
        assert_eq!((first["col"].as_u64(), first["start"].as_u64(), first["len"].as_u64()), (Some(6), Some(4), Some(6)));
        assert_eq!(r["truncated"], json!({ "results": false, "files": false }));
    }

    #[test]
    fn case_is_ignored_beyond_ascii_and_positions_stay_right() {
        for (line, query, found) in [
            ("😀 𝔘 Ärger", "ärGER", "Ärger"),
            ("ΟΔΟΣ οδος", "οδος", "ΟΔΟΣ"),
            ("İstanbul", "istanbul", "İstanbul"),
            ("die STRAẞE", "straße", "STRAẞE"),
            ("x\tПРИВЕТ", "привет", "ПРИВЕТ"),
        ] {
            let needle: String = query.chars().map(fold).collect();
            let m = find(line, &needle, 1).unwrap_or_else(|| panic!("{query}"));
            assert_eq!(units(line, &m["col"], &m["len"]), found);
            assert_eq!(units(m["text"].as_str().unwrap(), &m["start"], &m["len"]), found);
        }
        // ß is not one s.
        assert!(find("straße", "strase", 1).is_none());
    }

    #[test]
    fn a_long_line_gives_a_short_snippet_around_the_match() {
        let line = format!("{}needle{}", "😀".repeat(5_000), "b".repeat(5_000));
        let m = find(&line, "needle", 1).unwrap();
        let text = m["text"].as_str().unwrap();
        assert!(text.starts_with('…') && text.ends_with('…'));
        assert_eq!(text.chars().count(), SNIPPET + 2);
        assert_eq!(units(text, &m["start"], &m["len"]), "needle");
        assert_eq!(m["col"], 10_000);
    }

    #[test]
    fn markup_in_a_file_stays_text() {
        let m = find("<img src=x onerror=alert(1)> needle", "needle", 1).unwrap();
        assert_eq!(m["text"], "<img src=x onerror=alert(1)> needle");
    }

    #[test]
    fn the_folders_and_files_articles_leaves_out_are_left_out() {
        let t = TempDir::new();
        for name in [r"node_modules\a.md", r"target\a.md", r".git\a.md", ".hidden.md", "a.png", "a.rs", r"sub\ok.md"] {
            t.file(name, "needle");
        }
        assert_eq!(names(&run(t.path(), "needle")), [r"sub\ok.md"]);
    }

    #[test]
    fn files_that_are_not_utf8_or_too_large_are_counted_and_not_searched() {
        let t = TempDir::new();
        t.file("latin1.md", b"needle \xe9");
        t.file("utf16.md", b"n\0e\0");
        t.file("binary.txt", b"needle\0\x01");
        t.file("large.md", format!("needle{}", " ".repeat(MAX_FILE as usize)));
        t.file("bom.md", "\u{feff}needle");
        let r = run(t.path(), "needle");
        assert_eq!(names(&r), ["bom.md"]);
        assert_eq!(r["files"][0]["lines"][0]["col"], 0);
        assert_eq!(r["skipped"], json!({ "large": 1, "online": 0, "notText": 3, "unreadable": 0, "folders": 0 }));
    }

    #[test]
    fn online_only_files_are_not_opened() {
        use std::os::windows::ffi::OsStrExt;
        let t = TempDir::new();
        let cloud = t.file("cloud.md", "needle");
        let wide: Vec<u16> = cloud.as_os_str().encode_wide().chain([0]).collect();
        // OFFLINE, which is how a placeholder can be told apart and can be set on any file.
        assert_ne!(unsafe { windows_sys::Win32::Storage::FileSystem::SetFileAttributesW(wide.as_ptr(), 0x1000) }, 0);
        let r = run(t.path(), "needle");
        assert!(names(&r).is_empty());
        assert_eq!(r["skipped"]["online"], 1);
    }

    #[test]
    fn unsaved_text_of_an_open_tab_is_searched_instead_of_the_file() {
        let t = TempDir::new();
        let a = t.file("a.md", "old needle");
        t.file("b.md", "nothing");
        let tab = |p: PathBuf, text: &str| json!({ "path": p.to_str().unwrap().to_uppercase().replace('\\', "/"), "text": text });
        let open = json!([tab(a, "typed"), tab(t.path().join("b.md"), "new needle"), tab(t.path().join("gone.md"), "needle")]);
        let r = search(t.path().to_str().unwrap(), "needle", &open, &|| false);
        assert_eq!(names(&r), ["b.md"]);
        assert_eq!(r["files"][0]["lines"][0]["text"], "new needle");
    }

    #[test]
    fn results_are_bounded_and_say_so() {
        let t = TempDir::new();
        t.file("a.md", "needle\n".repeat(MAX_FILE_LINES + 1));
        let r = run(t.path(), "needle");
        assert_eq!(r["files"][0]["lines"].as_array().unwrap().len(), MAX_FILE_LINES);
        assert_eq!(r["files"][0]["more"], true);
        assert_eq!(r["truncated"], json!({ "results": true, "files": false }));
        for i in 0..MAX_LINES / MAX_FILE_LINES + 2 {
            t.file(&format!("f{i:02}.md"), "needle\n".repeat(MAX_FILE_LINES));
        }
        let r = run(t.path(), "needle");
        let shown: usize = r["files"].as_array().unwrap().iter().map(|f| f["lines"].as_array().unwrap().len()).sum();
        assert_eq!(shown, MAX_LINES);
        assert_eq!(r["truncated"]["results"], true);
    }

    #[test]
    fn exactly_the_most_results_is_not_truncated() {
        let t = TempDir::new();
        for i in 0..MAX_LINES / MAX_FILE_LINES {
            t.file(&format!("f{i:02}.md"), "needle\n".repeat(MAX_FILE_LINES));
        }
        t.file("z.md", "hay");
        assert_eq!(run(t.path(), "needle")["truncated"], json!({ "results": false, "files": false }));
    }

    #[test]
    fn a_folder_too_deep_or_too_much_to_read_is_said() {
        let t = TempDir::new();
        t.file(r"1\2\3\4\5\6\7\8\9\deep.md", "needle");
        let r = run(t.path(), "needle");
        assert!(names(&r).is_empty());
        assert_eq!(r["truncated"]["files"], true);
        let t = TempDir::new();
        t.file("a.md", "needle");
        t.file("b.md", "needle");
        let r = search_within(t.path().to_str().unwrap(), "needle", &Value::Null, 8, &|| false);
        assert_eq!(names(&r), ["a.md"]);
        assert_eq!(r["truncated"]["files"], true);
    }

    #[test]
    fn too_deep_is_still_said_when_there_are_more_matches_than_shown() {
        // One file with more matches than are shown for it, then more than are shown in all.
        for files in [1, MAX_LINES / MAX_FILE_LINES + 2] {
            let t = TempDir::new();
            for i in 0..files {
                t.file(&format!("f{i:02}.md"), "needle\n".repeat(MAX_FILE_LINES + 1));
            }
            t.file(r"1\2\3\4\5\6\7\8\9\deep.md", "needle");
            assert_eq!(run(t.path(), "needle")["truncated"], json!({ "results": true, "files": true }), "{files}");
        }
    }

    /// A folder whose listing is denied to everyone until this is dropped.
    struct Unlistable(PathBuf);

    impl Unlistable {
        fn new(dir: PathBuf) -> Self {
            let guard = Unlistable(dir);
            guard.icacls(&["/deny", "*S-1-1-0:(RD)"]);
            assert!(std::fs::read_dir(&guard.0).is_err());
            guard
        }

        fn icacls(&self, args: &[&str]) {
            let out = std::process::Command::new("icacls").arg(&self.0).args(args).output().unwrap();
            assert!(out.status.success(), "{out:?}");
        }
    }

    impl Drop for Unlistable {
        fn drop(&mut self) {
            self.icacls(&["/remove:d", "*S-1-1-0"]);
        }
    }

    #[test]
    fn folders_that_cannot_be_read_are_counted() {
        let t = TempDir::new();
        t.file("a.md", "needle");
        t.file(r"locked\in.md", "needle");
        t.file(r"sub\locked\in.md", "needle");
        t.file(r"sub\ok.md", "needle");
        let _locked = [r"locked", r"sub\locked"].map(|d| Unlistable::new(t.path().join(d)));
        let r = run(t.path(), "needle");
        assert_eq!(names(&r), ["a.md", r"sub\ok.md"]);
        assert_eq!(r["skipped"]["folders"], 2);
        assert_eq!(r["truncated"], json!({ "results": false, "files": false }));
        // Still counted when the list fills, or the reading ends, before the walk gets to them.
        let r = search_within(t.path().to_str().unwrap(), "needle", &Value::Null, 1, &|| false);
        assert_eq!(r["skipped"]["folders"], 2);
        for i in 0..MAX_LINES / MAX_FILE_LINES + 1 {
            t.file(&format!("f{i:02}.md"), "needle\n".repeat(MAX_FILE_LINES));
        }
        let r = run(t.path(), "needle");
        assert_eq!(r["truncated"], json!({ "results": true, "files": false }));
        assert_eq!(r["skipped"]["folders"], 2);
    }

    #[test]
    fn a_cancelled_search_stops_reading() {
        let t = TempDir::new();
        for i in 0..50 {
            t.file(&format!("{i}.md"), "needle");
        }
        let asked = Cell::new(0);
        let cancelled = || {
            asked.set(asked.get() + 1);
            asked.get() > 3
        };
        let r = search(t.path().to_str().unwrap(), "needle", &Value::Null, &cancelled);
        assert_eq!(r, json!({ "ok": false, "cancelled": true }));
        // Once more after the walk, and not once per file.
        assert_eq!(asked.get(), 5);
    }

    #[test]
    fn a_blank_query_or_no_folder_finds_nothing() {
        let t = TempDir::new();
        t.file("a.md", "a b");
        assert!(names(&run(t.path(), "  ")).is_empty());
        assert_eq!(run(Path::new(""), "a")["ok"], false);
        assert_eq!(run(&t.path().join("missing"), "a")["ok"], false);
    }

    /// Junctions need no special rights, unlike symbolic links.
    #[test]
    fn links_out_of_the_folder_are_not_followed() {
        let t = TempDir::new();
        t.file(r"outside\secret.md", "needle");
        t.file(r"open\in.md", "needle");
        let (link, target) = (t.path().join(r"open\out"), t.path().join("outside"));
        let out = std::process::Command::new("cmd").args(["/c", "mklink", "/J"]).args([&link, &target]).output().unwrap();
        assert!(out.status.success(), "{out:?}");
        assert_eq!(names(&run(&t.path().join("open"), "needle")), ["in.md"]);
        // A folder that is itself a local junction opens, as in the sidebar.
        assert_eq!(names(&run(&link, "needle")), ["secret.md"]);
        // Symbolic links need Developer Mode or elevation. One to another computer is never opened.
        if std::os::windows::fs::symlink_file(target.join("secret.md"), t.path().join(r"open\file.md")).is_ok() {
            std::os::windows::fs::symlink_dir(r"\\host.invalid\s", t.path().join(r"open\far")).unwrap();
            assert_eq!(names(&run(&t.path().join("open"), "needle")), ["in.md"]);
            assert_eq!(run(&t.path().join(r"open\far"), "needle")["ok"], false);
        }
    }
}
