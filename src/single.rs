//! Single-instance: first process owns a mutex + named pipe; later launches
//! forward their file arguments over the pipe and exit.
use crate::{Proxy, UserEvent};
use std::io::{Read, Write};
use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Storage::FileSystem::PIPE_ACCESS_INBOUND;
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PIPE_READMODE_BYTE, PIPE_TYPE_BYTE, PIPE_WAIT,
};
use windows_sys::Win32::System::Threading::CreateMutexW;

const PIPE: &str = r"\\.\pipe\mdit-single-instance-v1";

pub struct Guard(#[allow(dead_code)] HANDLE);
unsafe impl Send for Guard {}

pub enum Role {
    Primary(Guard),
    Secondary,
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}

pub fn acquire(paths: &[String]) -> Role {
    unsafe {
        let h = CreateMutexW(std::ptr::null(), 0, wide("Local\\mdit-single-instance-v1").as_ptr());
        if !h.is_null() && GetLastError() == ERROR_ALREADY_EXISTS {
            CloseHandle(h);
            // Forward paths (possibly none: just focus) to the primary instance.
            let payload = paths.join("\n");
            for _ in 0..40 {
                if let Ok(mut f) = std::fs::OpenOptions::new().write(true).open(PIPE) {
                    let _ = f.write_all(payload.as_bytes());
                    return Role::Secondary;
                }
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            return Role::Primary(Guard(std::ptr::null_mut())); // primary unresponsive: run anyway
        }
        Role::Primary(Guard(h))
    }
}

pub fn listen(proxy: Proxy) {
    std::thread::spawn(move || unsafe {
        loop {
            let pipe = CreateNamedPipeW(
                wide(PIPE).as_ptr(),
                PIPE_ACCESS_INBOUND,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
                1,
                0,
                65536,
                0,
                std::ptr::null(),
            );
            if pipe == INVALID_HANDLE_VALUE {
                return;
            }
            let connected = ConnectNamedPipe(pipe, std::ptr::null_mut()) != 0 || GetLastError() == 535; // ERROR_PIPE_CONNECTED
            if connected {
                // Wrap the handle in a File for reading; File closes it on drop.
                use std::os::windows::io::FromRawHandle;
                let mut f = std::fs::File::from_raw_handle(pipe as _);
                let mut buf = Vec::new();
                let _ = (&mut f).take(1 << 20).read_to_end(&mut buf);
                let s = String::from_utf8_lossy(&buf).to_string();
                let v: Vec<String> = s.lines().filter(|l| !l.is_empty()).map(String::from).collect();
                let _ = proxy.send_event(UserEvent::OpenPaths(v));
                // `f` dropped here closes the pipe handle.
            } else {
                DisconnectNamedPipe(pipe);
                CloseHandle(pipe);
            }
        }
    });
}
