use std::ffi::c_void;
#[repr(C)]
struct Blob {
    size: u32,
    data: *mut u8,
}
#[link(name = "crypt32")]
unsafe extern "system" {
    fn CryptProtectData(
        input: *const Blob,
        description: *const u16,
        entropy: *const Blob,
        reserved: *mut c_void,
        prompt: *mut c_void,
        flags: u32,
        output: *mut Blob,
    ) -> i32;
    fn CryptUnprotectData(
        input: *const Blob,
        description: *mut *mut u16,
        entropy: *const Blob,
        reserved: *mut c_void,
        prompt: *mut c_void,
        flags: u32,
        output: *mut Blob,
    ) -> i32;
}
#[link(name = "kernel32")]
unsafe extern "system" {
    fn LocalFree(memory: *mut c_void) -> *mut c_void;
}
pub fn transform(data: &[u8], decrypt: bool) -> Result<Vec<u8>, &'static str> {
    if data.len() > 64 * 1024 * 1024 {
        return Err("settings_too_large");
    }
    let input = Blob {
        size: data.len() as u32,
        data: data.as_ptr() as *mut u8,
    };
    let mut output = Blob {
        size: 0,
        data: std::ptr::null_mut(),
    };
    let ok = unsafe {
        if decrypt {
            CryptUnprotectData(
                &input,
                std::ptr::null_mut(),
                std::ptr::null(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                1,
                &mut output,
            )
        } else {
            CryptProtectData(
                &input,
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                1,
                &mut output,
            )
        }
    };
    if ok == 0 {
        return Err("settings_protection_failed");
    }
    let result = if output.size as usize > 64 * 1024 * 1024 || output.data.is_null() {
        Err("settings_protection_failed")
    } else {
        Ok(unsafe { std::slice::from_raw_parts(output.data, output.size as usize) }.to_vec())
    };
    unsafe {
        LocalFree(output.data as *mut c_void);
    }
    result
}
#[cfg(test)]
mod tests {
    #[test]
    fn dpapi_roundtrip_and_tampering() {
        let encrypted = super::transform(b"profile secret", false).unwrap();
        assert_ne!(encrypted, b"profile secret");
        assert_eq!(
            super::transform(&encrypted, true).unwrap(),
            b"profile secret"
        );
        let mut bad = encrypted;
        let last = bad.len() - 1;
        bad[last] ^= 1;
        assert!(super::transform(&bad, true).is_err());
    }
}
