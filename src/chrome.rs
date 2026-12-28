//! The custom title bar is drawn by the page, but the WebView2 child covers the whole client area,
//! so Windows never asks our window what is under the mouse. Two invisible child windows above it
//! answer instead: one over the maximize button, which gives Windows 11 its snap layouts, and one
//! along the top edge for resizing. Dragging is the page's `app-region: drag`.
use crate::{Proxy, UserEvent, WindowAction};
use std::cell::Cell;
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::HiDpi::{GetDpiForWindow, GetSystemMetricsForDpi};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{TrackMouseEvent, TME_LEAVE, TME_NONCLIENT, TRACKMOUSEEVENT};
use windows_sys::Win32::UI::WindowsAndMessaging::*;

struct Zone {
    top_edge: bool,
    proxy: Proxy,
    hover: Cell<bool>,
    pressed: Cell<bool>,
}

pub struct Zones {
    parent: HWND,
    max: HWND,
    top: HWND,
}

/// Call after the webview exists, so the zones are above it.
pub fn create(parent: HWND, proxy: &Proxy) -> Zones {
    Zones { parent, max: zone(parent, proxy, false), top: zone(parent, proxy, true) }
}

fn zone(parent: HWND, proxy: &Proxy, top_edge: bool) -> HWND {
    let class: Vec<u16> = "emde_hit_zone\0".encode_utf16().collect();
    unsafe {
        let instance = GetModuleHandleW(std::ptr::null());
        let mut wc: WNDCLASSW = std::mem::zeroed();
        wc.lpfnWndProc = Some(proc);
        wc.hInstance = instance;
        wc.lpszClassName = class.as_ptr();
        wc.hCursor = LoadCursorW(std::ptr::null_mut(), IDC_ARROW);
        // Fails harmlessly the second time.
        RegisterClassW(&wc);
        // Layered child windows need the Windows 8+ entry in assets/emde.manifest.
        let hwnd = CreateWindowExW(
            WS_EX_LAYERED,
            class.as_ptr(),
            std::ptr::null(),
            WS_CHILD | WS_CLIPSIBLINGS,
            0,
            0,
            0,
            0,
            parent,
            std::ptr::null_mut(),
            instance,
            std::ptr::null(),
        );
        if hwnd.is_null() {
            eprintln!("hit zone: {}", std::io::Error::last_os_error());
            return hwnd;
        }
        // Alpha 0 would not be hit-testable.
        SetLayeredWindowAttributes(hwnd, 0, 1, LWA_ALPHA);
        // Leaked on purpose: it lives as long as the process.
        let data = Box::new(Zone { top_edge, proxy: proxy.clone(), hover: Cell::new(false), pressed: Cell::new(false) });
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, Box::into_raw(data) as isize);
        hwnd
    }
}

impl Zones {
    /// The maximize button's rectangle in physical client pixels.
    pub fn place_max(&self, x: i32, y: i32, w: i32, h: i32) {
        unsafe { SetWindowPos(self.max, HWND_TOP, x, y, w, h, SWP_NOACTIVATE | SWP_SHOWWINDOW) };
        // The top edge stays above it, as it does over a native caption button.
        self.place_top();
    }

    /// Call when the window's size or DPI changes. A maximized window has no edge to resize.
    pub fn place_top(&self) {
        unsafe {
            if IsZoomed(self.parent) != 0 {
                ShowWindow(self.top, SW_HIDE);
                return;
            }
            let mut r: RECT = std::mem::zeroed();
            GetClientRect(self.parent, &mut r);
            let border = GetSystemMetricsForDpi(SM_CYFRAME, GetDpiForWindow(self.parent)).max(4);
            SetWindowPos(self.top, HWND_TOP, 0, 0, r.right, border, SWP_NOACTIVATE | SWP_SHOWWINDOW);
        }
    }
}

/// What the top edge does at `x` of `width`: the ends resize diagonally.
fn top_hit(x: i32, width: i32, corner: i32) -> u32 {
    if x < corner {
        HTTOPLEFT
    } else if x >= width - corner {
        HTTOPRIGHT
    } else {
        HTTOP
    }
}

unsafe extern "system" fn proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    let data = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const Zone;
    let Some(z) = data.as_ref() else { return DefWindowProcW(hwnd, msg, wparam, lparam) };
    let send = |a: WindowAction| {
        let _ = z.proxy.send_event(UserEvent::Window(a));
    };
    match msg {
        WM_NCHITTEST if z.top_edge => {
            let mut r: RECT = std::mem::zeroed();
            GetWindowRect(hwnd, &mut r);
            let x = i32::from(lparam as u16 as i16) - r.left;
            let corner = 2 * (r.bottom - r.top);
            return top_hit(x, r.right - r.left, corner) as LRESULT;
        }
        WM_NCHITTEST => return HTMAXBUTTON as LRESULT,
        // Hand the press to the real window, which starts its resize loop.
        WM_NCLBUTTONDOWN | WM_NCLBUTTONDBLCLK if z.top_edge => return SendMessageW(GetParent(hwnd), msg, wparam, lparam),
        // Not passed to DefWindowProc, which would draw and track a classic caption button.
        WM_NCLBUTTONDOWN | WM_NCLBUTTONDBLCLK => {
            z.pressed.set(true);
            return 0;
        }
        WM_NCLBUTTONUP if !z.top_edge => {
            if z.pressed.replace(false) {
                send(WindowAction::ToggleMaximize);
            }
            return 0;
        }
        WM_NCMOUSEMOVE if !z.top_edge && !z.hover.replace(true) => {
            let mut t = TRACKMOUSEEVENT {
                cbSize: std::mem::size_of::<TRACKMOUSEEVENT>() as u32,
                dwFlags: TME_LEAVE | TME_NONCLIENT,
                hwndTrack: hwnd,
                dwHoverTime: 0,
            };
            TrackMouseEvent(&mut t);
            send(WindowAction::MaximizeHover(true));
        }
        WM_NCMOUSELEAVE if !z.top_edge => {
            z.hover.set(false);
            z.pressed.set(false);
            send(WindowAction::MaximizeHover(false));
        }
        _ => {}
    }
    DefWindowProcW(hwnd, msg, wparam, lparam)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn top_edge_has_corners() {
        assert_eq!(top_hit(0, 100, 8), HTTOPLEFT);
        assert_eq!(top_hit(50, 100, 8), HTTOP);
        assert_eq!(top_hit(92, 100, 8), HTTOPRIGHT);
    }
}
