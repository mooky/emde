// Prototype A: pure Win32 + RichEdit (Msftedit). No third-party deps.
// Usage: emde-a.exe file.md [--bench out.txt]
#include <windows.h>
#include <richedit.h>
#include <shellapi.h>
#include <algorithm>
#include <string>
#include <vector>
#include <cstdio>

static HWND g_edit;
static std::wstring g_bench;
static LARGE_INTEGER g_freq;

static std::wstring ReadUtf8File(const wchar_t* path) {
    HANDLE h = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, 0, OPEN_EXISTING, 0, 0);
    if (h == INVALID_HANDLE_VALUE) return L"";
    DWORD n = GetFileSize(h, 0), got = 0;
    std::string b(n, 0);
    ReadFile(h, &b[0], n, &got, 0);
    CloseHandle(h);
    size_t off = (got >= 3 && (uint8_t)b[0] == 0xEF && (uint8_t)b[1] == 0xBB) ? 3 : 0;
    int w = MultiByteToWideChar(CP_UTF8, 0, b.data() + off, got - off, 0, 0);
    std::wstring s(w, 0);
    MultiByteToWideChar(CP_UTF8, 0, b.data() + off, got - off, &s[0], w);
    std::wstring o; o.reserve(s.size());  // RichEdit wants \r line breaks
    for (size_t i = 0; i < s.size(); i++) { if (s[i] == L'\r') continue; o += (s[i] == L'\n') ? L'\r' : s[i]; }
    return o;
}

static void WriteBench(const wchar_t* line) {
    if (g_bench.empty()) return;
    FILE* f = _wfopen(g_bench.c_str(), L"a, ccs=UTF-8");
    if (f) { fwprintf(f, L"%s\n", line); fclose(f); }
}

static double MsSinceProcessStart() {
    FILETIME c, e, k, u, now;
    GetProcessTimes(GetCurrentProcess(), &c, &e, &k, &u);
    GetSystemTimeAsFileTime(&now);
    ULARGE_INTEGER a, b; a.LowPart = c.dwLowDateTime; a.HighPart = c.dwHighDateTime;
    b.LowPart = now.dwLowDateTime; b.HighPart = now.dwHighDateTime;
    return (double)(b.QuadPart - a.QuadPart) / 10000.0;
}

#define WM_READY (WM_APP + 1)

static void RunTyping(HWND hwnd) {
    SetFocus(g_edit);
    SendMessageW(g_edit, EM_SETSEL, 0, 0);
    std::vector<double> ms;
    for (int i = 0; i < 300; i++) {
        LARGE_INTEGER t0, t1; QueryPerformanceCounter(&t0);
        SendMessageW(g_edit, WM_CHAR, L'a' + (i % 26), 1);
        UpdateWindow(g_edit);  // force synchronous paint
        QueryPerformanceCounter(&t1);
        ms.push_back((double)(t1.QuadPart - t0.QuadPart) * 1000.0 / g_freq.QuadPart);
    }
    std::sort(ms.begin(), ms.end());
    wchar_t buf[256];
    swprintf(buf, 256, L"typing_ms median=%.3f p95=%.3f max=%.3f n=%zu", ms[ms.size() / 2], ms[ms.size() * 95 / 100], ms.back(), ms.size());
    WriteBench(buf);
    WriteBench(L"done");
    PostMessageW(hwnd, WM_CLOSE, 0, 0);
}

static LRESULT CALLBACK WndProc(HWND h, UINT m, WPARAM w, LPARAM l) {
    switch (m) {
    case WM_SIZE: if (g_edit) MoveWindow(g_edit, 0, 0, LOWORD(l), HIWORD(l), TRUE); return 0;
    case WM_SETFOCUS: SetFocus(g_edit); return 0;
    case WM_READY: {
        wchar_t buf[128]; swprintf(buf, 128, L"ready_ms=%.1f", MsSinceProcessStart()); WriteBench(buf);
        if (!g_bench.empty()) SetTimer(h, 1, 7000, 0);
        return 0;
    }
    case WM_TIMER: KillTimer(h, 1); RunTyping(h); return 0;
    case WM_DESTROY: PostQuitMessage(0); return 0;
    }
    return DefWindowProcW(h, m, w, l);
}

int WINAPI wWinMain(HINSTANCE hi, HINSTANCE, PWSTR, int) {
    QueryPerformanceFrequency(&g_freq);
    int argc; LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    std::wstring path;
    for (int i = 1; i < argc; i++) {
        if (!wcscmp(argv[i], L"--bench") && i + 1 < argc) g_bench = argv[++i]; else path = argv[i];
    }
    LoadLibraryW(L"Msftedit.dll");
    WNDCLASSW wc = {}; wc.lpfnWndProc = WndProc; wc.hInstance = hi; wc.lpszClassName = L"EmdeA";
    wc.hCursor = LoadCursor(0, IDC_ARROW); wc.hbrBackground = (HBRUSH)(COLOR_WINDOW + 1);
    RegisterClassW(&wc);
    HWND hwnd = CreateWindowW(L"EmdeA", L"emde A (Win32+RichEdit)", WS_OVERLAPPEDWINDOW, CW_USEDEFAULT, CW_USEDEFAULT, 1000, 700, 0, 0, hi, 0);
    g_edit = CreateWindowExW(0, MSFTEDIT_CLASS, L"", WS_CHILD | WS_VISIBLE | WS_VSCROLL | ES_MULTILINE | ES_AUTOVSCROLL | ES_NOHIDESEL, 0, 0, 10, 10, hwnd, 0, hi, 0);
    SendMessageW(g_edit, EM_SETTEXTMODE, TM_PLAINTEXT, 0);
    SendMessageW(g_edit, EM_EXLIMITTEXT, 0, 0x7FFFFFF);
    HFONT f = CreateFontW(-18, 0, 0, 0, FW_NORMAL, 0, 0, 0, DEFAULT_CHARSET, 0, 0, CLEARTYPE_QUALITY, FIXED_PITCH, L"Consolas");
    SendMessageW(g_edit, WM_SETFONT, (WPARAM)f, TRUE);
    if (!path.empty()) SetWindowTextW(g_edit, ReadUtf8File(path.c_str()).c_str());
    RECT r; GetClientRect(hwnd, &r); MoveWindow(g_edit, 0, 0, r.right, r.bottom, TRUE);
    ShowWindow(hwnd, g_bench.empty() ? SW_SHOW : SW_SHOWNOACTIVATE);
    UpdateWindow(hwnd); UpdateWindow(g_edit);
    PostMessageW(hwnd, WM_READY, 0, 0);
    MSG msg;
    while (GetMessageW(&msg, 0, 0, 0)) { TranslateMessage(&msg); DispatchMessageW(&msg); }
    return 0;
}
