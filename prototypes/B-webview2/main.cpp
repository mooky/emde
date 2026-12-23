// Prototype B: native Win32 shell + WebView2 (static loader), single <textarea> editor page.
// Usage: mdit-b.exe file.md [--bench out.txt] [--udf userDataDir]
#include <windows.h>
#include <shellapi.h>
#include <algorithm>
#include <functional>
#include <string>
#include <vector>
#include <cstdio>
#include "third_party/webview2/WebView2.h"

static const wchar_t* kHtml = LR"(<!doctype html><meta charset=utf-8>
<style>html,body{margin:0;height:100%}textarea{box-sizing:border-box;width:100%;height:100%;border:0;outline:0;resize:none;
padding:24px 48px;font:18px/1.5 Consolas,monospace;background:Canvas;color:CanvasText}</style>
<textarea id=ta spellcheck=false autofocus></textarea>
<script>
const ta=document.getElementById('ta'), wv=window.chrome.webview;
wv.addEventListener('message',e=>{ta.value=e.data;ta.focus();ta.setSelectionRange(0,0);
  requestAnimationFrame(()=>requestAnimationFrame(()=>wv.postMessage('loaded')));});
ta.addEventListener('input',()=>wv.postMessage('input'));
wv.postMessage('page');
</script>)";

template <class I, class... A>
struct Cb : I {
    std::function<HRESULT(A...)> f; LONG rc = 1;
    explicit Cb(std::function<HRESULT(A...)> fn) : f(std::move(fn)) {}
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID r, void** o) override {
        if (r == IID_IUnknown || r == __uuidof(I)) { *o = this; AddRef(); return S_OK; }
        *o = nullptr; return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return InterlockedIncrement(&rc); }
    ULONG STDMETHODCALLTYPE Release() override { LONG n = InterlockedDecrement(&rc); if (!n) delete this; return n; }
    HRESULT STDMETHODCALLTYPE Invoke(A... a) override { return f(a...); }
};

static HWND g_hwnd;
static ICoreWebView2Controller* g_ctl;
static ICoreWebView2* g_wv;
static std::wstring g_bench, g_path, g_udf, g_text;
static LARGE_INTEGER g_freq, g_t0;
static std::vector<double> g_ms;
static int g_sent;

static std::wstring ReadUtf8File(const wchar_t* path) {
    HANDLE h = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, 0, OPEN_EXISTING, 0, 0);
    if (h == INVALID_HANDLE_VALUE) return L"";
    DWORD n = GetFileSize(h, 0), got = 0; std::string b(n, 0);
    ReadFile(h, &b[0], n, &got, 0); CloseHandle(h);
    size_t off = (got >= 3 && (uint8_t)b[0] == 0xEF && (uint8_t)b[1] == 0xBB) ? 3 : 0;
    int w = MultiByteToWideChar(CP_UTF8, 0, b.data() + off, got - off, 0, 0);
    std::wstring s(w, 0); MultiByteToWideChar(CP_UTF8, 0, b.data() + off, got - off, &s[0], w);
    return s;
}
static void WriteBench(const wchar_t* line) {
    if (g_bench.empty()) return;
    FILE* f = _wfopen(g_bench.c_str(), L"a, ccs=UTF-8");
    if (f) { fwprintf(f, L"%s\n", line); fclose(f); }
}
static double MsSinceProcessStart() {
    FILETIME c, e, k, u, now; GetProcessTimes(GetCurrentProcess(), &c, &e, &k, &u); GetSystemTimeAsFileTime(&now);
    ULARGE_INTEGER a, b; a.LowPart = c.dwLowDateTime; a.HighPart = c.dwHighDateTime; b.LowPart = now.dwLowDateTime; b.HighPart = now.dwHighDateTime;
    return (double)(b.QuadPart - a.QuadPart) / 10000.0;
}

#define WM_TYPE_START (WM_APP + 1)
#define WM_TYPE_NEXT  (WM_APP + 2)

static void SendKey(int i) {
    wchar_t ch = L'a' + (i % 26);
    wchar_t p[256];
    swprintf(p, 256, L"{\"type\":\"keyDown\",\"text\":\"%c\",\"key\":\"%c\"}", ch, ch);
    QueryPerformanceCounter(&g_t0);
    g_wv->CallDevToolsProtocolMethod(L"Input.dispatchKeyEvent", p, nullptr);
    swprintf(p, 256, L"{\"type\":\"keyUp\",\"key\":\"%c\"}", ch);
    g_wv->CallDevToolsProtocolMethod(L"Input.dispatchKeyEvent", p, nullptr);
}

static LRESULT CALLBACK WndProc(HWND h, UINT m, WPARAM w, LPARAM l) {
    switch (m) {
    case WM_SIZE: if (g_ctl) { RECT r; GetClientRect(h, &r); g_ctl->put_Bounds(r); } return 0;
    case WM_SETFOCUS: if (g_ctl) g_ctl->MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC); return 0;
    case WM_TIMER:
        KillTimer(h, 1); g_sent = 0; g_ms.clear(); SendKey(0); return 0;
    case WM_DESTROY: PostQuitMessage(0); return 0;
    }
    return DefWindowProcW(h, m, w, l);
}

static void OnMessage(const std::wstring& s) {
    if (s == L"page") { g_wv->PostWebMessageAsString(g_text.c_str()); }
    else if (s == L"loaded") {
        wchar_t buf[128]; swprintf(buf, 128, L"ready_ms=%.1f", MsSinceProcessStart()); WriteBench(buf);
        g_ctl->MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
        if (!g_bench.empty()) SetTimer(g_hwnd, 1, 7000, 0);
    } else if (s == L"input") {
        LARGE_INTEGER t1; QueryPerformanceCounter(&t1);
        g_ms.push_back((double)(t1.QuadPart - g_t0.QuadPart) * 1000.0 / g_freq.QuadPart);
        if (++g_sent < 300) { SendKey(g_sent); return; }
        std::sort(g_ms.begin(), g_ms.end());
        wchar_t buf[256];
        swprintf(buf, 256, L"typing_ms median=%.3f p95=%.3f max=%.3f n=%zu", g_ms[g_ms.size() / 2], g_ms[g_ms.size() * 95 / 100], g_ms.back(), g_ms.size());
        WriteBench(buf); WriteBench(L"done");
        PostMessageW(g_hwnd, WM_CLOSE, 0, 0);
    }
}

int WINAPI wWinMain(HINSTANCE hi, HINSTANCE, PWSTR, int) {
    QueryPerformanceFrequency(&g_freq);
    CoInitializeEx(0, COINIT_APARTMENTTHREADED);
    int argc; LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    for (int i = 1; i < argc; i++) {
        if (!wcscmp(argv[i], L"--bench") && i + 1 < argc) g_bench = argv[++i];
        else if (!wcscmp(argv[i], L"--udf") && i + 1 < argc) g_udf = argv[++i];
        else g_path = argv[i];
    }
    if (g_udf.empty()) { wchar_t t[MAX_PATH]; GetTempPathW(MAX_PATH, t); g_udf = std::wstring(t) + L"mdit-b-udf"; }
    if (!g_path.empty()) g_text = ReadUtf8File(g_path.c_str());

    WNDCLASSW wc = {}; wc.lpfnWndProc = WndProc; wc.hInstance = hi; wc.lpszClassName = L"MditB";
    wc.hCursor = LoadCursor(0, IDC_ARROW); wc.hbrBackground = (HBRUSH)(COLOR_WINDOW + 1);
    RegisterClassW(&wc);
    g_hwnd = CreateWindowW(L"MditB", L"mdit B (Win32+WebView2)", WS_OVERLAPPEDWINDOW, CW_USEDEFAULT, CW_USEDEFAULT, 1000, 700, 0, 0, hi, 0);
    ShowWindow(g_hwnd, g_bench.empty() ? SW_SHOW : SW_SHOWNOACTIVATE);
    UpdateWindow(g_hwnd);

    auto envDone = new Cb<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler, HRESULT, ICoreWebView2Environment*>(
        [](HRESULT hr, ICoreWebView2Environment* env) -> HRESULT {
            if (FAILED(hr)) { WriteBench(L"env_failed"); return hr; }
            auto ctlDone = new Cb<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler, HRESULT, ICoreWebView2Controller*>(
                [](HRESULT hr, ICoreWebView2Controller* c) -> HRESULT {
                    if (FAILED(hr)) { WriteBench(L"ctl_failed"); return hr; }
                    g_ctl = c; c->AddRef(); c->get_CoreWebView2(&g_wv);
                    RECT r; GetClientRect(g_hwnd, &r); c->put_Bounds(r);
                    EventRegistrationToken tok;
                    g_wv->add_WebMessageReceived(new Cb<ICoreWebView2WebMessageReceivedEventHandler, ICoreWebView2*, ICoreWebView2WebMessageReceivedEventArgs*>(
                        [](ICoreWebView2*, ICoreWebView2WebMessageReceivedEventArgs* a) -> HRESULT {
                            LPWSTR s = nullptr; if (SUCCEEDED(a->TryGetWebMessageAsString(&s))) { OnMessage(s); CoTaskMemFree(s); }
                            return S_OK; }), &tok);
                    g_wv->NavigateToString(kHtml);
                    return S_OK; });
            env->CreateCoreWebView2Controller(g_hwnd, ctlDone);
            return S_OK; });
    HRESULT hr = CreateCoreWebView2EnvironmentWithOptions(nullptr, g_udf.c_str(), nullptr, envDone);
    if (FAILED(hr)) WriteBench(L"create_env_failed");

    MSG msg;
    while (GetMessageW(&msg, 0, 0, 0)) { TranslateMessage(&msg); DispatchMessageW(&msg); }
    return 0;
}
