#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

#[cfg(not(target_os = "windows"))]
fn main() {
    eprintln!("caps-lang is a Windows-only utility.");
    std::process::exit(1);
}

#[cfg(target_os = "windows")]
mod app {
    use core::ffi::c_void;
    use core::ptr::{null, null_mut};
    use core::sync::atomic::{AtomicBool, AtomicPtr, AtomicU32, AtomicU8, Ordering};
    use std::thread;
    use std::time::{Duration, Instant};

    use windows_sys::Win32::Foundation::{
        CloseHandle, ERROR_ACCESS_DENIED, ERROR_ALREADY_EXISTS, GetLastError, HANDLE, HWND,
        INVALID_HANDLE_VALUE, LPARAM, LRESULT, WPARAM,
    };
    use windows_sys::Win32::Storage::FileSystem::{FILE_TYPE_UNKNOWN, GetFileType};
    use windows_sys::Win32::System::Console::{
        ATTACH_PARENT_PROCESS, AttachConsole, GetStdHandle, STD_ERROR_HANDLE, STD_OUTPUT_HANDLE,
    };
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::System::Threading::{
        CreateMutexW, OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject,
    };
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, GetKeyboardLayout, GetKeyboardLayoutList, VK_CAPITAL, VK_LCONTROL,
        VK_LMENU, VK_LSHIFT, VK_LWIN, VK_RCONTROL, VK_RMENU, VK_RSHIFT, VK_RWIN,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, ChangeWindowMessageFilterEx, CreateWindowExW, DefWindowProcW,
        DestroyWindow, DispatchMessageW, FindWindowExW, GUITHREADINFO, GetClassNameW,
        GetForegroundWindow, GetGUIThreadInfo, GetMessageW, GetWindowThreadProcessId, HC_ACTION,
        HWND_MESSAGE, IsWindow, KBDLLHOOKSTRUCT, LLKHF_INJECTED, MSG, MSGFLT_ALLOW, PostMessageW,
        PostQuitMessage, RegisterClassW, SetWindowsHookExW, TranslateMessage, UnhookWindowsHookEx,
        WH_KEYBOARD_LL, WM_APP, WM_DESTROY, WM_ENDSESSION, WM_INPUTLANGCHANGEREQUEST, WM_KEYDOWN,
        WM_KEYUP, WM_SYSKEYDOWN, WM_SYSKEYUP, WNDCLASSW,
    };

    const VERSION: &str = env!("CARGO_PKG_VERSION");

    const MUTEX_NAME: &str = "Local\\toolbox.caps-lang.v1";
    const WINDOW_CLASS: &str = "ToolboxCapsLangHiddenWnd";

    const WM_APP_STOP: u32 = WM_APP + 2;

    const HKL_NEXT: LPARAM = 1;
    const LOST_KEYUP_TIMEOUT_MS: u32 = 1500;
    const RAPID_SWITCH_WINDOW_MS: u32 = 150;

    const STATE_IDLE: u8 = 0;
    const STATE_SWALLOWING: u8 = 1;
    const STATE_PASSING_THROUGH: u8 = 2;

    static CAPS_STATE: AtomicU8 = AtomicU8::new(STATE_IDLE);
    static LAST_CAPS_DOWN_MS: AtomicU32 = AtomicU32::new(0);
    static SHIFT_USED_WITH_OTHER_KEY: AtomicBool = AtomicBool::new(false);
    static LAST_SWITCH_TID: AtomicU32 = AtomicU32::new(0);
    static LAST_SWITCH_MS: AtomicU32 = AtomicU32::new(0);
    static LAST_REQUESTED_HKL: AtomicPtr<c_void> = AtomicPtr::new(null_mut());

    const HELP_TEXT: &str = "\
caps-lang - switch Windows keyboard layout with CapsLock

Usage:
  caps-lang [options]

Behavior:
  CapsLock          Switch to the next keyboard layout (no Windows HUD popup;
                    holding CapsLock does not flip layouts repeatedly)
  Shift+CapsLock    Toggle real CapsLock normally
  Other modifiers   Ctrl/Alt/Win + CapsLock are passed through unchanged

Options:
      --stop        Stop the running caps-lang instance in this session
      --status      Check whether caps-lang is running (exit 0 if running, 1 if not)
  -V, --version     Print version and exit
  -h, --help        Show this help and exit

Notes:
  - Enforces a single instance per desktop session via a named mutex; starting
    a second copy exits cleanly with status 0.
  - Run via an elevated logon Scheduled Task (see win/install.ps1) so CapsLock
    also works when an Administrator window has focus.
";

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(core::iter::once(0)).collect()
    }

    fn has_valid_std_handle(std_id: u32) -> bool {
        let h = unsafe { GetStdHandle(std_id) };
        if h.is_null() || h == INVALID_HANDLE_VALUE {
            return false;
        }
        unsafe { GetFileType(h) != FILE_TYPE_UNKNOWN }
    }

    /// Attach to the parent console when invoked interactively from cmd/PowerShell
    /// without breaking redirected pipes/files (such as SSH or pipelines).
    fn attach_parent_console() {
        if !has_valid_std_handle(STD_OUTPUT_HANDLE) && !has_valid_std_handle(STD_ERROR_HANDLE) {
            unsafe {
                AttachConsole(ATTACH_PARENT_PROCESS);
            }
        }
    }

    fn find_running_window() -> HWND {
        let class = wide(WINDOW_CLASS);
        unsafe { FindWindowExW(HWND_MESSAGE, null_mut(), class.as_ptr(), null()) }
    }

    fn cmd_status() -> i32 {
        attach_parent_console();
        let hwnd = find_running_window();
        if hwnd.is_null() {
            println!("caps-lang is not running");
            1
        } else {
            let mut pid = 0u32;
            unsafe {
                GetWindowThreadProcessId(hwnd, &mut pid);
            }
            println!("caps-lang is running (pid {pid})");
            0
        }
    }

    fn cmd_stop() -> i32 {
        attach_parent_console();
        let hwnd = find_running_window();
        if hwnd.is_null() {
            println!("caps-lang is not running");
            return 0;
        }

        let mut pid = 0u32;
        unsafe {
            GetWindowThreadProcessId(hwnd, &mut pid);
        }

        let proc_handle = if pid != 0 {
            unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) }
        } else {
            null_mut()
        };

        let posted = unsafe { PostMessageW(hwnd, WM_APP_STOP, 0, 0) } != 0;
        if !posted {
            if !proc_handle.is_null() {
                unsafe {
                    CloseHandle(proc_handle);
                }
            }
            let err = unsafe { GetLastError() };
            eprintln!("caps-lang: failed to signal pid {pid} (win32 error {err})");
            return 1;
        }

        let stopped = if !proc_handle.is_null() {
            let wait = unsafe { WaitForSingleObject(proc_handle, 2000) };
            unsafe {
                CloseHandle(proc_handle);
            }
            wait == 0
        } else {
            // Caller may have lower integrity than an elevated daemon; poll window lifetime.
            let deadline = Instant::now() + Duration::from_secs(2);
            loop {
                if unsafe { IsWindow(hwnd) } == 0 {
                    break true;
                }
                if Instant::now() >= deadline {
                    break false;
                }
                thread::sleep(Duration::from_millis(25));
            }
        };

        if stopped {
            println!("caps-lang stopped (pid {pid})");
            0
        } else {
            eprintln!("caps-lang: timed out waiting for pid {pid} to exit");
            1
        }
    }

    fn is_vk_down(vk: u16) -> bool {
        unsafe { (GetAsyncKeyState(vk as i32) as u16 & 0x8000) != 0 }
    }

    fn shift_down() -> bool {
        is_vk_down(VK_LSHIFT) || is_vk_down(VK_RSHIFT)
    }

    fn other_modifier_down() -> bool {
        const MODS: [u16; 6] = [
            VK_LCONTROL,
            VK_RCONTROL,
            VK_LMENU,
            VK_RMENU,
            VK_LWIN,
            VK_RWIN,
        ];
        MODS.iter().any(|&vk| is_vk_down(vk))
    }

    fn is_modifier_vk(vk: u32) -> bool {
        matches!(
            vk as u16,
            VK_LSHIFT
                | VK_RSHIFT
                | VK_LCONTROL
                | VK_RCONTROL
                | VK_LMENU
                | VK_RMENU
                | VK_LWIN
                | VK_RWIN
        )
    }

    fn is_window_class(hwnd: HWND, expected: &str) -> bool {
        let mut buf = [0u16; 64];
        let len = unsafe { GetClassNameW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
        if len <= 0 {
            return false;
        }
        String::from_utf16_lossy(&buf[..len as usize]) == expected
    }

    fn resolve_target() -> (HWND, u32) {
        let fg = unsafe { GetForegroundWindow() };
        let mut gti: GUITHREADINFO = unsafe { core::mem::zeroed() };
        gti.cbSize = core::mem::size_of::<GUITHREADINFO>() as u32;
        let has_gti = unsafe { GetGUIThreadInfo(0, &mut gti) } != 0;

        if !fg.is_null() {
            let fg_tid = unsafe { GetWindowThreadProcessId(fg, null_mut()) };
            if has_gti && !gti.hwndFocus.is_null() {
                let focus_tid = unsafe { GetWindowThreadProcessId(gti.hwndFocus, null_mut()) };
                // Cross-thread focused child (e.g. UWP CoreWindow inside ApplicationFrameWindow,
                // XAML islands in Start/Search, embedded hosts).
                if focus_tid != 0 && focus_tid != fg_tid {
                    return (gti.hwndFocus, focus_tid);
                }
            }

            if is_window_class(fg, "ApplicationFrameWindow") {
                let core_class = wide("Windows.UI.Core.CoreWindow");
                let core_hwnd =
                    unsafe { FindWindowExW(fg, null_mut(), core_class.as_ptr(), null()) };
                if !core_hwnd.is_null() {
                    let core_tid = unsafe { GetWindowThreadProcessId(core_hwnd, null_mut()) };
                    return (core_hwnd, if core_tid != 0 { core_tid } else { fg_tid });
                }
            }

            return (fg, fg_tid);
        }

        if has_gti {
            if !gti.hwndFocus.is_null() {
                let tid = unsafe { GetWindowThreadProcessId(gti.hwndFocus, null_mut()) };
                return (gti.hwndFocus, tid);
            }
            if !gti.hwndActive.is_null() {
                let tid = unsafe { GetWindowThreadProcessId(gti.hwndActive, null_mut()) };
                return (gti.hwndActive, tid);
            }
        }

        (null_mut(), 0)
    }

    fn next_hkl_for(target_tid: u32, now_ms: u32) -> LPARAM {
        let mut layouts = [null_mut(); 16];
        let count = unsafe { GetKeyboardLayoutList(layouts.len() as i32, layouts.as_mut_ptr()) };
        if count < 2 {
            return HKL_NEXT;
        }
        let list = &layouts[..(count as usize).min(layouts.len())];
        let current = unsafe { GetKeyboardLayout(target_tid) };

        // If we just switched this thread and its layout hasn't updated yet, advance
        // from the last requested HKL so rapid double-taps toggle cleanly.
        let last_tid = LAST_SWITCH_TID.load(Ordering::Relaxed);
        let last_ms = LAST_SWITCH_MS.load(Ordering::Relaxed);
        let last_hkl = LAST_REQUESTED_HKL.load(Ordering::Relaxed);
        let base = if last_tid == target_tid
            && !last_hkl.is_null()
            && now_ms.wrapping_sub(last_ms) < RAPID_SWITCH_WINDOW_MS
            && current != last_hkl
        {
            last_hkl
        } else {
            current
        };

        let next = match list.iter().position(|&h| h == base) {
            Some(i) => list[(i + 1) % list.len()],
            None => list[0],
        };

        LAST_SWITCH_TID.store(target_tid, Ordering::Relaxed);
        LAST_SWITCH_MS.store(now_ms, Ordering::Relaxed);
        LAST_REQUESTED_HKL.store(next, Ordering::Relaxed);
        next as LPARAM
    }

    fn switch_layout(now_ms: u32) {
        let (target, target_tid) = resolve_target();
        if !target.is_null() {
            let next_hkl = next_hkl_for(target_tid, now_ms);
            unsafe {
                // Non-blocking: posted directly from WH_KEYBOARD_LL so WM_INPUTLANGCHANGEREQUEST
                // lands in the target thread's posted queue (higher GetMessage priority than
                // hardware WM_KEYDOWN) before the next typed character is processed.
                PostMessageW(target, WM_INPUTLANGCHANGEREQUEST, 0, next_hkl);
            }
        }
    }

    unsafe extern "system" fn ll_keyboard_proc(
        code: i32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        if code == HC_ACTION as i32 && lparam != 0 {
            let kbd = unsafe { &*(lparam as *const KBDLLHOOKSTRUCT) };
            if (kbd.flags & LLKHF_INJECTED) == 0 {
                let is_down = wparam == WM_KEYDOWN as WPARAM || wparam == WM_SYSKEYDOWN as WPARAM;
                let is_up = wparam == WM_KEYUP as WPARAM || wparam == WM_SYSKEYUP as WPARAM;

                if kbd.vkCode == VK_CAPITAL as u32 {
                    if is_down {
                        let prev_ms = LAST_CAPS_DOWN_MS.swap(kbd.time, Ordering::Relaxed);
                        let state = CAPS_STATE.load(Ordering::Relaxed);
                        let stale = state != STATE_IDLE
                            && kbd.time.wrapping_sub(prev_ms) > LOST_KEYUP_TIMEOUT_MS;

                        if state == STATE_SWALLOWING && !stale {
                            // Swallow auto-repeat while CapsLock is held.
                            return 1;
                        }
                        if state == STATE_PASSING_THROUGH && !stale {
                            return unsafe { CallNextHookEx(null_mut(), code, wparam, lparam) };
                        }

                        // Pass through Ctrl/Alt/Win combos and deliberate Shift+CapsLock.
                        // If Shift was already used with another key (fast-typing rollover after
                        // a comma, punctuation, or capital letter), still switch layout.
                        let deliberate_shift =
                            shift_down() && !SHIFT_USED_WITH_OTHER_KEY.load(Ordering::Relaxed);
                        if !other_modifier_down() && !deliberate_shift {
                            CAPS_STATE.store(STATE_SWALLOWING, Ordering::Relaxed);
                            switch_layout(kbd.time);
                            return 1;
                        }

                        CAPS_STATE.store(STATE_PASSING_THROUGH, Ordering::Relaxed);
                    } else if is_up {
                        let prev = CAPS_STATE.swap(STATE_IDLE, Ordering::Relaxed);
                        if prev == STATE_SWALLOWING {
                            return 1;
                        }
                    }
                } else if is_down {
                    if !is_modifier_vk(kbd.vkCode) && shift_down() {
                        SHIFT_USED_WITH_OTHER_KEY.store(true, Ordering::Relaxed);
                    }
                } else if is_up
                    && (kbd.vkCode == VK_LSHIFT as u32 || kbd.vkCode == VK_RSHIFT as u32)
                {
                    let other_shift = if kbd.vkCode == VK_LSHIFT as u32 {
                        VK_RSHIFT
                    } else {
                        VK_LSHIFT
                    };
                    if !is_vk_down(other_shift) {
                        SHIFT_USED_WITH_OTHER_KEY.store(false, Ordering::Relaxed);
                    }
                }
            }
        }

        unsafe { CallNextHookEx(null_mut(), code, wparam, lparam) }
    }

    unsafe extern "system" fn wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            WM_APP_STOP => {
                unsafe {
                    DestroyWindow(hwnd);
                }
                0
            }
            WM_ENDSESSION => {
                if wparam != 0 {
                    unsafe {
                        DestroyWindow(hwnd);
                    }
                }
                0
            }
            WM_DESTROY => {
                unsafe {
                    PostQuitMessage(0);
                }
                0
            }
            _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
        }
    }

    fn run_daemon() -> i32 {
        let mutex_name = wide(MUTEX_NAME);
        let mutex: HANDLE = unsafe { CreateMutexW(null(), 0, mutex_name.as_ptr()) };
        let last_err = unsafe { GetLastError() };

        if mutex.is_null() {
            if last_err == ERROR_ACCESS_DENIED {
                attach_parent_console();
                println!("caps-lang is already running");
                return 0;
            }
            attach_parent_console();
            eprintln!("caps-lang: CreateMutexW failed (win32 error {last_err})");
            return 1;
        }

        if last_err == ERROR_ALREADY_EXISTS {
            unsafe {
                CloseHandle(mutex);
            }
            attach_parent_console();
            println!("caps-lang is already running");
            return 0;
        }

        let hinstance = unsafe { GetModuleHandleW(null()) };
        let class_name = wide(WINDOW_CLASS);

        let wc = WNDCLASSW {
            style: 0,
            lpfnWndProc: Some(wnd_proc),
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance: hinstance,
            hIcon: null_mut(),
            hCursor: null_mut(),
            hbrBackground: null_mut(),
            lpszMenuName: null(),
            lpszClassName: class_name.as_ptr(),
        };

        if unsafe { RegisterClassW(&wc) } == 0 {
            let err = unsafe { GetLastError() };
            unsafe {
                CloseHandle(mutex);
            }
            attach_parent_console();
            eprintln!("caps-lang: RegisterClassW failed (win32 error {err})");
            return 1;
        }

        let hwnd = unsafe {
            CreateWindowExW(
                0,
                class_name.as_ptr(),
                class_name.as_ptr(),
                0,
                0,
                0,
                0,
                0,
                HWND_MESSAGE,
                null_mut(),
                hinstance,
                null(),
            )
        };

        if hwnd.is_null() {
            let err = unsafe { GetLastError() };
            unsafe {
                CloseHandle(mutex);
            }
            attach_parent_console();
            eprintln!("caps-lang: CreateWindowExW failed (win32 error {err})");
            return 1;
        }

        // Allow non-elevated `caps-lang --stop` to signal an elevated daemon across UIPI.
        unsafe {
            ChangeWindowMessageFilterEx(hwnd, WM_APP_STOP, MSGFLT_ALLOW, null_mut());
        }

        let hook = unsafe { SetWindowsHookExW(WH_KEYBOARD_LL, Some(ll_keyboard_proc), hinstance, 0) };
        if hook.is_null() {
            let err = unsafe { GetLastError() };
            unsafe {
                DestroyWindow(hwnd);
                CloseHandle(mutex);
            }
            attach_parent_console();
            eprintln!("caps-lang: SetWindowsHookExW failed (win32 error {err})");
            return 1;
        }

        let mut msg: MSG = unsafe { core::mem::zeroed() };
        while unsafe { GetMessageW(&mut msg, null_mut(), 0, 0) } > 0 {
            unsafe {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }

        unsafe {
            UnhookWindowsHookEx(hook);
            if IsWindow(hwnd) != 0 {
                DestroyWindow(hwnd);
            }
            CloseHandle(mutex);
        }

        0
    }

    pub fn run() -> i32 {
        let mut args = std::env::args().skip(1);
        match args.next().as_deref() {
            None => run_daemon(),
            Some("-h" | "--help" | "/?" | "-?") => {
                attach_parent_console();
                print!("{HELP_TEXT}");
                0
            }
            Some("-V" | "--version") => {
                attach_parent_console();
                println!("caps-lang {VERSION}");
                0
            }
            Some("--stop") => cmd_stop(),
            Some("--status") => cmd_status(),
            Some(other) => {
                attach_parent_console();
                eprintln!("caps-lang: unknown option '{other}'");
                eprintln!("Run 'caps-lang --help' for usage.");
                2
            }
        }
    }
}

#[cfg(target_os = "windows")]
fn main() {
    std::process::exit(app::run());
}
