# mdit prototypes (throwaway benchmarks)
- A-native: Win32 C++ + RichEdit (Msftedit), zero deps. B-webview2: Win32 C++ shell + WebView2 (SDK Microsoft.Web.WebView2 1.0.4370.26, static loader; textarea page).
- Build: `build.bat` (needs VS2022 C++ tools) -> out\. Bench: `bench\run-bench.ps1 -Exe out\mdit-X.exe -File bench\sample-small.md -Runs 5 [-Udf dir -FreshUdf]`.
- 200 KB sample is generated (repeat "## Section N" blocks to ~200000 chars); not committed.
- Idle RAM = process tree WorkingSet/PrivateBytes 4 s after ready. Typing: A = SendMessage(WM_CHAR)+forced paint x300; B = CDP Input.dispatchKeyEvent -> page `input` event round trip x300 (no vsync/paint; not directly comparable).
