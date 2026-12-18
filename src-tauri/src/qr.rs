use base64::{Engine as _, engine::general_purpose::STANDARD};

pub(crate) fn decode(image: image::GrayImage) -> Result<Vec<String>, String> {
    let mut prepared = rqrr::PreparedImage::prepare(image);
    let mut results = Vec::new();
    for grid in prepared.detect_grids() {
        if let Ok((_, text)) = grid.decode()
            && text.len() <= 1024 * 1024
            && !results.contains(&text)
        {
            results.push(text);
        }
    }
    if results.is_empty() {
        return Err("qr_not_found".into());
    }
    Ok(results)
}
#[tauri::command]
pub async fn scan_qr_image(data: String) -> Result<Vec<String>, String> {
    if data.len() > 24 * 1024 * 1024 {
        return Err("image_too_large".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = STANDARD.decode(data).map_err(|_| "invalid_image")?;
        let mut reader = image::ImageReader::new(std::io::Cursor::new(bytes))
            .with_guessed_format()
            .map_err(|_| "invalid_image")?;
        let mut limits = image::Limits::default();
        limits.max_image_width = Some(16384);
        limits.max_image_height = Some(16384);
        limits.max_alloc = Some(192 * 1024 * 1024);
        reader.limits(limits);
        let image = reader.decode().map_err(|_| "invalid_image")?;
        decode(image.into_luma8())
    })
    .await
    .map_err(|_| "qr_scan_failed")?
}
#[tauri::command]
pub async fn scan_qr_screen() -> Result<Vec<String>, String> {
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(|| decode(win::screen()?))
            .await
            .map_err(|_| "qr_scan_failed")?
    }
    #[cfg(not(windows))]
    Err("screen_scan_unavailable".into())
}
#[tauri::command]
pub async fn read_clipboard(_app: tauri::AppHandle) -> Result<String, String> {
    #[cfg(windows)]
    {
        win::clipboard()
    }
    #[cfg(target_os = "android")]
    {
        use tauri::Manager;
        tauri::async_runtime::spawn_blocking(move || {
            _app.state::<tauri_plugin_sbp_platform::Platform<tauri::Wry>>()
                .read_clipboard()
        })
        .await
        .map_err(|_| "clipboard_unavailable")?
    }
    #[cfg(not(any(windows, target_os = "android")))]
    Err("clipboard_unavailable".into())
}
#[cfg(windows)]
mod win {
    use std::{ffi::c_void, ptr};
    type Handle = *mut c_void;
    #[link(name = "user32")]
    unsafe extern "system" {
        fn RegisterClipboardFormatW(name: *const u16) -> u32;
        fn OpenClipboard(window: Handle) -> i32;
        fn CloseClipboard() -> i32;
        fn GetClipboardData(format: u32) -> Handle;
        fn EmptyClipboard() -> i32;
        fn SetClipboardData(format: u32, data: Handle) -> Handle;
        fn GetDC(window: Handle) -> Handle;
        fn ReleaseDC(window: Handle, dc: Handle) -> i32;
        fn GetSystemMetrics(index: i32) -> i32;
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GlobalLock(handle: Handle) -> Handle;
        fn GlobalUnlock(handle: Handle) -> i32;
        fn GlobalSize(handle: Handle) -> usize;
        fn GlobalAlloc(flags: u32, bytes: usize) -> Handle;
        fn GlobalFree(handle: Handle) -> Handle;
    }
    #[repr(C)]
    struct BitmapInfo {
        size: u32,
        width: i32,
        height: i32,
        planes: u16,
        bits: u16,
        compression: u32,
        image_size: u32,
        x: i32,
        y: i32,
        used: u32,
        important: u32,
        color: u32,
    }
    #[link(name = "gdi32")]
    unsafe extern "system" {
        fn CreateCompatibleDC(dc: Handle) -> Handle;
        fn DeleteDC(dc: Handle) -> i32;
        fn SelectObject(dc: Handle, object: Handle) -> Handle;
        fn DeleteObject(object: Handle) -> i32;
        fn CreateDIBSection(
            dc: Handle,
            info: *const BitmapInfo,
            usage: u32,
            bits: *mut Handle,
            section: Handle,
            offset: u32,
        ) -> Handle;
        fn BitBlt(
            target: Handle,
            x: i32,
            y: i32,
            width: i32,
            height: i32,
            source: Handle,
            sx: i32,
            sy: i32,
            op: u32,
        ) -> i32;
    }
    // Ask Windows not to keep this clipboard item in history or cloud sync.
    // Install the marker before publishing any text. Ownership transfers on success.
    fn private_clipboard_item() -> bool {
        let name: Vec<u16> = "ExcludeClipboardContentFromMonitorProcessing\0"
            .encode_utf16()
            .collect();
        unsafe {
            let format = RegisterClipboardFormatW(name.as_ptr());
            if format == 0 {
                return false;
            }
            let marker = GlobalAlloc(0x42, 4); // GMEM_MOVEABLE | GMEM_ZEROINIT
            if marker.is_null() {
                return false;
            }
            if SetClipboardData(format, marker).is_null() {
                GlobalFree(marker);
                return false;
            }
            true
        }
    }

    pub fn copy(text: &str, window: Handle, private: bool) -> Result<(), String> {
        let data = zeroize::Zeroizing::new(text.encode_utf16().chain(Some(0)).collect::<Vec<_>>());
        unsafe {
            let memory = GlobalAlloc(2, data.len() * 2);
            if memory.is_null() {
                return Err("clipboard_unavailable".into());
            }
            let target = GlobalLock(memory) as *mut u16;
            if target.is_null() {
                GlobalFree(memory);
                return Err("clipboard_unavailable".into());
            }
            ptr::copy_nonoverlapping(data.as_ptr(), target, data.len());
            GlobalUnlock(memory);
            if OpenClipboard(window) == 0 {
                GlobalFree(memory);
                return Err("clipboard_unavailable".into());
            }
            let ok = EmptyClipboard() != 0
                && (!private || private_clipboard_item())
                && !SetClipboardData(13, memory).is_null();
            CloseClipboard();
            if !ok {
                GlobalFree(memory);
                return Err("clipboard_unavailable".into());
            }
            Ok(())
        }
    }
    pub fn clipboard() -> Result<String, String> {
        unsafe {
            if OpenClipboard(ptr::null_mut()) == 0 {
                return Err("clipboard_unavailable".into());
            }
            let result = (|| {
                let handle = GetClipboardData(13);
                if handle.is_null() {
                    return Err("clipboard_empty".into());
                }
                let size = GlobalSize(handle);
                if size > 16 * 1024 * 1024 {
                    return Err("import_too_large".into());
                }
                let data = GlobalLock(handle) as *const u16;
                if data.is_null() {
                    return Err("clipboard_unavailable".into());
                }
                let units = std::slice::from_raw_parts(data, size / 2);
                let end = units.iter().position(|c| *c == 0).unwrap_or(units.len());
                let result = String::from_utf16_lossy(&units[..end]);
                GlobalUnlock(handle);
                if result.trim().is_empty() {
                    Err("clipboard_empty".into())
                } else {
                    Ok(result)
                }
            })();
            CloseClipboard();
            result
        }
    }
    pub fn screen() -> Result<image::GrayImage, String> {
        unsafe {
            let (x, y, w, h) = (
                GetSystemMetrics(76),
                GetSystemMetrics(77),
                GetSystemMetrics(78),
                GetSystemMetrics(79),
            );
            if w <= 0 || h <= 0 || (w as u64 * h as u64) > 48_000_000 {
                return Err("screen_capture_failed".into());
            }
            let dc = GetDC(ptr::null_mut());
            if dc.is_null() {
                return Err("screen_capture_failed".into());
            }
            let target = CreateCompatibleDC(dc);
            if target.is_null() {
                ReleaseDC(ptr::null_mut(), dc);
                return Err("screen_capture_failed".into());
            }
            let info = BitmapInfo {
                size: 40,
                width: w,
                height: -h,
                planes: 1,
                bits: 32,
                compression: 0,
                image_size: 0,
                x: 0,
                y: 0,
                used: 0,
                important: 0,
                color: 0,
            };
            let mut bits = ptr::null_mut();
            let bitmap = CreateDIBSection(dc, &info, 0, &mut bits, ptr::null_mut(), 0);
            if bitmap.is_null() || bits.is_null() {
                DeleteDC(target);
                ReleaseDC(ptr::null_mut(), dc);
                return Err("screen_capture_failed".into());
            }
            let old = SelectObject(target, bitmap);
            let success = BitBlt(target, 0, 0, w, h, dc, x, y, 0x40CC0020);
            let result = if success != 0 {
                let pixels =
                    std::slice::from_raw_parts(bits as *const u8, w as usize * h as usize * 4);
                let gray = pixels
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .map(|p| {
                        ((p[2] as u32 * 299 + p[1] as u32 * 587 + p[0] as u32 * 114) / 1000) as u8
                    })
                    .collect();
                image::GrayImage::from_raw(w as u32, h as u32, gray)
                    .ok_or_else(|| "screen_capture_failed".into())
            } else {
                Err("screen_capture_failed".into())
            };
            SelectObject(target, old);
            DeleteObject(bitmap);
            DeleteDC(target);
            ReleaseDC(ptr::null_mut(), dc);
            result
        }
    }
}

#[cfg(windows)]
pub(super) fn copy_subscription(
    text: &str,
    window: &tauri::WebviewWindow,
) -> Result<(), &'static str> {
    let owner = window.hwnd().map_err(|_| "clipboard_unavailable")?.0 as *mut _;
    win::copy(text, owner, true).map_err(|_| "clipboard_unavailable")
}

#[tauri::command]
pub fn copy_text(text: String, app: tauri::AppHandle) -> Result<(), String> {
    if text.len() > 8 * 1024 * 1024 || text.contains('\0') {
        return Err("import_too_large".into());
    }
    #[cfg(windows)]
    {
        use tauri::Manager;
        let window = app
            .get_webview_window("main")
            .ok_or("clipboard_unavailable")?;
        win::copy(
            &text,
            window.hwnd().map_err(|_| "clipboard_unavailable")?.0 as *mut _,
            false,
        )
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        Err("clipboard_unavailable".into())
    }
}

#[cfg(all(test, windows))]
#[test]
fn premium_qr_reaches_the_local_account_parser() {
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use qrcode::{Color, QrCode};

    let payload = br#"{"config_version":2,"api_config":{"service_type":"amnezia-premium"},"auth_data":{"api_key":"synthetic-owner-key"}}"#;
    let key = format!("vpn://{}", URL_SAFE_NO_PAD.encode(payload));
    let qr = QrCode::new(key.as_bytes()).unwrap();
    let side = (qr.width() as u32 + 8) * 5;
    let image = image::GrayImage::from_fn(side, side, |x, y| {
        let coords = (
            (x / 5).wrapping_sub(4) as usize,
            (y / 5).wrapping_sub(4) as usize,
        );
        let dark = coords.0 < qr.width() && coords.1 < qr.width() && qr[coords] == Color::Dark;
        image::Luma([if dark { 0 } else { 255 }])
    });
    let mut codes = decode(image).unwrap();
    assert_eq!(codes.len(), 1);
    assert!(crate::premium_account::premium_is_key(codes.pop().unwrap()));
}
