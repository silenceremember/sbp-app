//! WinINet per-connection options, restored by a separate guardian even if the GUI dies.
//! https://learn.microsoft.com/en-us/windows/win32/wininet/setting-and-retrieving-internet-options
use std::{
    ffi::c_void,
    io::{BufRead, Write},
    ptr,
};
#[repr(C)]
#[derive(Clone, Copy)]
union Data {
    number: u32,
    string: *mut u16,
    time: u64,
}
#[repr(C)]
struct OptionValue {
    kind: u32,
    data: Data,
}
#[repr(C)]
struct Options {
    size: u32,
    connection: *mut u16,
    count: u32,
    error: u32,
    values: *mut OptionValue,
}
#[link(name = "wininet")]
unsafe extern "system" {
    fn InternetQueryOptionW(
        handle: *mut c_void,
        option: u32,
        buffer: *mut c_void,
        size: *mut u32,
    ) -> i32;
    fn InternetSetOptionW(handle: *mut c_void, option: u32, buffer: *mut c_void, size: u32) -> i32;
}
#[link(name = "kernel32")]
unsafe extern "system" {
    fn GlobalFree(memory: *mut c_void) -> *mut c_void;
}
#[derive(PartialEq)]
struct Snapshot {
    flags: u32,
    server: String,
    bypass: String,
    pac: String,
}
fn options(values: &mut [OptionValue]) -> Options {
    Options {
        size: std::mem::size_of::<Options>() as u32,
        connection: ptr::null_mut(),
        count: values.len() as u32,
        error: 0,
        values: values.as_mut_ptr(),
    }
}
fn read() -> Result<Snapshot, &'static str> {
    let mut values = [1, 2, 3, 4].map(|kind| OptionValue {
        kind,
        data: Data { time: 0 },
    });
    let mut list = options(&mut values);
    let mut size = list.size;
    let success = unsafe {
        InternetQueryOptionW(
            ptr::null_mut(),
            75,
            &mut list as *mut _ as *mut _,
            &mut size,
        )
    };
    let flags = unsafe { values[0].data.number };
    let mut strings = Vec::new();
    for value in &values[1..] {
        unsafe {
            let p = value.data.string;
            let text = if p.is_null() {
                String::new()
            } else {
                let mut n = 0;
                while n < 65536 && *p.add(n) != 0 {
                    n += 1;
                }
                String::from_utf16_lossy(std::slice::from_raw_parts(p, n))
            };
            if !p.is_null() {
                GlobalFree(p as *mut _);
            }
            strings.push(text);
        }
    }
    if success == 0 {
        return Err("system_proxy_failed");
    }
    Ok(Snapshot {
        flags,
        server: strings.remove(0),
        bypass: strings.remove(0),
        pac: strings.remove(0),
    })
}
fn set(snapshot: &Snapshot) -> Result<(), &'static str> {
    let mut strings: Vec<Vec<u16>> = [&snapshot.server, &snapshot.bypass, &snapshot.pac]
        .iter()
        .map(|s| s.encode_utf16().chain(Some(0)).collect())
        .collect();
    let mut values = vec![OptionValue {
        kind: 1,
        data: Data {
            number: snapshot.flags,
        },
    }];
    for (i, s) in strings.iter_mut().enumerate() {
        values.push(OptionValue {
            kind: i as u32 + 2,
            data: Data {
                string: s.as_mut_ptr(),
            },
        });
    }
    let mut list = options(&mut values);
    unsafe {
        if InternetSetOptionW(
            ptr::null_mut(),
            75,
            &mut list as *mut _ as *mut _,
            list.size,
        ) == 0
        {
            return Err("system_proxy_failed");
        }
        InternetSetOptionW(ptr::null_mut(), 39, ptr::null_mut(), 0);
        InternetSetOptionW(ptr::null_mut(), 37, ptr::null_mut(), 0);
    }
    Ok(())
}
/// Read only the WinINet exception list. PAC URLs and proxy credentials must
/// never be passed back to the WebView.
pub fn exclusions() -> Result<String, &'static str> {
    let list = read()?.bypass;
    if list.len() > 16384 || list.chars().any(char::is_control) {
        return Err("invalid_proxy_bypass");
    }
    Ok(list)
}

pub fn guardian() -> bool {
    let args: Vec<_> = std::env::args().collect();
    if args.get(1).map(String::as_str) != Some("--sbp-system-proxy") {
        return false;
    }
    let run = || -> Result<(), &'static str> {
        let port: u16 = args
            .get(2)
            .ok_or("invalid_port")?
            .parse()
            .map_err(|_| "invalid_port")?;
        if port < 1024 {
            return Err("invalid_port");
        }
        let previous = read()?;
        let ours = Snapshot {
            flags: 3,
            // One mixed listener for all applications, including clients which
            // only understand the single-address form of ProxyServer.
            server: format!("127.0.0.1:{port}"),
            bypass: args
                .get(3)
                .cloned()
                .unwrap_or_else(|| "localhost;127.*;[::1];<local>".into()),
            pac: String::new(),
        };
        if let Err(e) = set(&ours) {
            let _ = set(&previous);
            return Err(e);
        }
        println!("READY");
        let _ = std::io::stdout().flush();
        // Parent owns the sole writing end. EOF also arrives on crash or forced exit.
        let mut line = String::new();
        let _ = std::io::stdin().lock().read_line(&mut line);
        // Never overwrite changes made by another application during this session.
        if read().is_ok_and(|current| current == ours) {
            set(&previous)?;
        }
        Ok(())
    };
    if run().is_err() {
        println!("ERROR");
    }
    true
}
pub async fn start(port: u16, bypass: &str) -> Result<tokio::process::Child, &'static str> {
    use tokio::io::AsyncBufReadExt;
    let mut child =
        tokio::process::Command::new(std::env::current_exe().map_err(|_| "system_proxy_failed")?)
            .arg("--sbp-system-proxy")
            .arg(port.to_string())
            .arg(bypass)
            .creation_flags(0x08000000)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map_err(|_| "system_proxy_failed")?;
    let stdout = child.stdout.take().ok_or("system_proxy_failed")?;
    let mut reader = tokio::io::BufReader::new(stdout);
    let mut line = String::new();
    let ready = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        reader.read_line(&mut line),
    )
    .await;
    if !matches!(ready, Ok(Ok(_))) || line.trim() != "READY" {
        drop(child.stdin.take());
        return Err("system_proxy_failed");
    }
    Ok(child)
}
