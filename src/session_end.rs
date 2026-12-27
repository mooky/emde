//! Windows sign-out and shutdown end the process without a close request, so save state when asked
//! whether the session may end. (tao does not handle WM_QUERYENDSESSION.)
use crate::{host::FLUSHED, store};
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};
use tao::{platform::windows::WindowExtWindows, window::Window};
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows_sys::Win32::System::Threading::SetProcessShutdownParameters;
use windows_sys::Win32::UI::Shell::{DefSubclassProc, SetWindowSubclass};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    DispatchMessageW, PeekMessageW, TranslateMessage, MSG, PM_REMOVE, WM_QUERYENDSESSION,
};

/// Windows treats an app as hung after 5 seconds.
const LIMIT: Duration = Duration::from_secs(3);

struct Watch {
    window: std::rc::Rc<Window>,
    flush: Box<dyn Fn()>,
}

/// `flush` asks the page to save; it answers with the `flushed` command.
pub fn watch(window: std::rc::Rc<Window>, flush: impl Fn() + 'static) {
    let hwnd = window.hwnd() as HWND;
    // Leaked on purpose: it lives as long as the process.
    let data = Box::into_raw(Box::new(Watch { window, flush: Box::new(flush) }));
    unsafe {
        // Ask this process before those at the default level, which include the WebView2 ones it needs.
        SetProcessShutdownParameters(0x300, 0);
        SetWindowSubclass(hwnd, Some(proc), 1, data as usize);
    }
}

unsafe extern "system" fn proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM, _id: usize, data: usize) -> LRESULT {
    if msg == WM_QUERYENDSESSION {
        let watch = &*(data as *const Watch);
        FLUSHED.store(false, Ordering::SeqCst);
        (watch.flush)();
        // The page's messages arrive through this thread's queue, so keep it moving while waiting.
        let start = Instant::now();
        let mut m: MSG = std::mem::zeroed();
        while !FLUSHED.load(Ordering::SeqCst) && start.elapsed() < LIMIT {
            while PeekMessageW(&mut m, std::ptr::null_mut(), 0, 0, PM_REMOVE) != 0 {
                TranslateMessage(&m);
                DispatchMessageW(&m);
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        store::save_window_state(&watch.window);
    }
    DefSubclassProc(hwnd, msg, wparam, lparam)
}
