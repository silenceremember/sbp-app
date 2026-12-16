//! WinINet normalizes some legacy exceptions on read, then rejects its own
//! result with ERROR_INVALID_NAME on write. Preserve the user's exact REG_SZ.
use windows_sys::{
    Win32::{
        Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS},
        System::Registry::*,
    },
    core::{PCWSTR, w},
};

const KEY: PCWSTR = w!("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings");
const NAME: PCWSTR = w!("ProxyOverride");

pub(super) fn read() -> Result<Option<String>, &'static str> {
    let mut buffer = vec![0u16; 65536];
    let mut bytes = std::mem::size_of_val(buffer.as_slice()) as u32;
    // SAFETY: KEY and NAME are terminated UTF-16. The buffer is writable for bytes.
    let result = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            KEY,
            NAME,
            RRF_RT_REG_SZ,
            std::ptr::null_mut(),
            buffer.as_mut_ptr().cast(),
            &mut bytes,
        )
    };
    match result {
        ERROR_FILE_NOT_FOUND => Ok(None),
        ERROR_SUCCESS if bytes.is_multiple_of(2) => {
            let value = &buffer[..bytes as usize / 2];
            let value = value.strip_suffix(&[0]).unwrap_or(value);
            if value.contains(&0) {
                return Err("system_proxy_failed");
            }
            String::from_utf16(value)
                .map(Some)
                .map_err(|_| "system_proxy_failed")
        }
        _ => Err("system_proxy_failed"),
    }
}

pub(super) fn restore(value: Option<&str>) -> Result<(), &'static str> {
    let err = "system_proxy_restore_failed";
    if read().map_err(|_| err)?.as_deref() == value {
        return Ok(());
    }
    let status = match value {
        Some(text) => {
            let encoded: Vec<_> = text.encode_utf16().chain(Some(0)).collect();
            // SAFETY: All strings are terminated and live through RegSetKeyValueW.
            unsafe {
                RegSetKeyValueW(
                    HKEY_CURRENT_USER,
                    KEY,
                    NAME,
                    REG_SZ,
                    encoded.as_ptr().cast(),
                    std::mem::size_of_val(encoded.as_slice()) as u32,
                )
            }
        }
        // SAFETY: Only remove a single value when it was originally absent.
        None => unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, KEY, NAME) },
    };
    if status == ERROR_SUCCESS || (value.is_none() && status == ERROR_FILE_NOT_FOUND) {
        Ok(())
    } else {
        Err(err)
    }
}
