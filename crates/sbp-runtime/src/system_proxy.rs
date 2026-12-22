//! WinINet per-connection options, restored by a separate guardian even if the GUI dies.
//! https://learn.microsoft.com/en-us/windows/win32/wininet/setting-and-retrieving-internet-options
#[path = "proxy_override.rs"]
mod proxy_override;

use std::{
    ffi::c_void,
    io::{BufRead, Write},
    ptr,
    sync::mpsc,
    time::Duration,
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
#[derive(Clone, PartialEq)]
struct Snapshot {
    flags: u32,
    server: String,
    bypass: String,
    pac: String,
}
const REPLACED: &str = "system_proxy_replaced";
const FAILED: &str = "system_proxy_failed";
const EXITED: &str = "system_proxy_guardian_exited";
const RESTORE_FAILED: &str = "system_proxy_restore_failed";

impl Snapshot {
    fn local(port: u16, bypass: String) -> Self {
        Self {
            flags: 3, // PROXY_TYPE_DIRECT | PROXY_TYPE_PROXY
            server: format!("127.0.0.1:{port}"),
            bypass,
            pac: String::new(),
        }
    }

    fn matches_request(&self, requested: &Snapshot) -> bool {
        // WinINet normalizes exception lists. Verify the effective manual
        // endpoint, then monitor the entire returned snapshot, bypass included.
        self.flags & 2 != 0 && self.flags & (4 | 8) == 0 && self.server == requested.server
    }

    fn proxy_active(&self) -> bool {
        self.flags & 2 != 0 && !self.server.is_empty()
            || self.flags & 4 != 0 && !self.pac.is_empty()
    }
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
            return Err(match std::io::Error::last_os_error().raw_os_error() {
                Some(123) => "invalid_proxy_bypass",
                _ => FAILED,
            });
        }
    }
    Ok(())
}
fn refresh_proxy_cache() -> bool {
    // INTERNET_OPTION_REFRESH re-reads the configured proxy, without writing it.
    unsafe { InternetSetOptionW(ptr::null_mut(), 37, ptr::null_mut(), 0) != 0 }
}
fn notify() -> Result<(), &'static str> {
    let changed = unsafe { InternetSetOptionW(ptr::null_mut(), 39, ptr::null_mut(), 0) };
    let refreshed = refresh_proxy_cache();
    if changed == 0 || !refreshed {
        return Err(FAILED);
    }
    Ok(())
}
pub(super) fn external_proxy_active() -> bool {
    read().is_ok_and(|settings| settings.proxy_active())
}

// Pass only the local HTTP port to the transport. Never propagate proxy
// credentials, PAC URLs, external proxy addresses or a SOCKS-only listener.
pub fn local_http_proxy_port(host: &str) -> Option<u16> {
    let settings = read().ok()?;
    explicit_local_http_proxy(&settings, host)
}

fn explicit_local_http_proxy(settings: &Snapshot, host: &str) -> Option<u16> {
    if settings.flags & 2 == 0 || settings.flags & 4 != 0 {
        return None;
    }
    let host = host.to_ascii_lowercase();
    for rule in settings.bypass.split(';') {
        let rule = rule.trim().to_ascii_lowercase();
        let rule = rule.strip_prefix("http://").unwrap_or(&rule);
        let rule = rule.strip_suffix(":80").unwrap_or(rule);
        if rule == "*"
            || rule == host
            || rule
                .strip_prefix("*.")
                .is_some_and(|suffix| host.ends_with(&format!(".{suffix}")))
        {
            return None;
        }
    }
    let server = settings.server.trim().to_ascii_lowercase();
    let endpoint = if server.contains('=') {
        server
            .split(';')
            .find_map(|value| value.trim().strip_prefix("http="))?
    } else {
        &server
    };
    let endpoint = endpoint.strip_prefix("http://").unwrap_or(endpoint);
    let (address, port) = endpoint.split_once(':')?;
    if !matches!(address, "127.0.0.1" | "localhost") {
        return None;
    }
    port.parse::<u16>().ok().filter(|&p| p > 0)
}

#[test]
fn http_gateway_respects_system_settings_and_exclusions() {
    let mut s = Snapshot::local(19000, "localhost;<local>".to_owned());
    let check = |s: &Snapshot| explicit_local_http_proxy(s, "gw.amnezia.org");
    assert_eq!(check(&s), Some(19000));
    s.server = "socks=127.0.0.1:42;http=localhost:8080".into();
    assert_eq!(check(&s), Some(8080));
    for bypass in ["*", "*.amnezia.org", "gw.amnezia.org:80"] {
        s.bypass = bypass.into();
        assert_eq!(check(&s), None);
    }
    s.bypass.clear();
    for endpoint in [
        "https=127.0.0.1:88",
        "socks=localhost:42",
        "user:secret@localhost:42",
        "10.0.0.1:80",
        "localhost:0",
        "127.0.0.1:65536",
    ] {
        s.server = endpoint.into();
        assert_eq!(check(&s), None);
    }
    s.server = "127.0.0.1:42".into();
    s.flags = 1;
    assert_eq!(check(&s), None);
}

/// Read only the WinINet exception list. PAC URLs and proxy credentials must
/// never be passed back to the WebView.
pub fn exclusions() -> Result<String, &'static str> {
    let list = proxy_override::read()?.unwrap_or_default();
    if list.len() > 16384 || list.chars().any(char::is_control) {
        return Err("invalid_proxy_bypass");
    }
    Ok(list)
}

fn report(code: &str) -> std::io::Result<()> {
    let mut output = std::io::stdout().lock();
    writeln!(output, "{code}")?;
    output.flush()
}

fn restore_if_owned(
    installed: &Snapshot,
    previous: &Snapshot,
    raw: Option<&str>,
    read: impl Fn() -> Result<Snapshot, &'static str>,
    set: impl Fn(&Snapshot) -> Result<(), &'static str>,
    restore: impl FnOnce(Option<&str>) -> Result<(), &'static str>,
    notify: impl FnOnce() -> Result<(), &'static str>,
) -> Result<(), &'static str> {
    let check_owner = || {
        if read().map_err(|_| RESTORE_FAILED)? == *installed {
            Ok(())
        } else {
            Err(REPLACED)
        }
    };
    check_owner()?;
    if set(previous).is_err() {
        // Some pre-existing ProxyOverride values read successfully but are
        // rejected by InternetSetOptionW(75) with ERROR_INVALID_NAME.
        check_owner()?;
        set(&Snapshot {
            bypass: String::new(),
            ..previous.clone()
        })
        .map_err(|_| RESTORE_FAILED)?;
    }
    // WinINet also normalizes accepted lists. Restore the exact previous text
    // (including an absent value), and broadcast even if restoring it fails.
    let restored = restore(raw);
    let notified = notify();
    restored.and(notified).map_err(|_| RESTORE_FAILED)
}

fn supervise(installed: &Snapshot) -> Result<(), &'static str> {
    // EOF on the parent pipe also covers crashes. Keep ownership checks in
    // this process so no WinINet strings need to cross the diagnostics pipe.
    let (closed, parent) = mpsc::channel();
    std::thread::Builder::new()
        .spawn(move || {
            let _ = std::io::stdin().lock().read_line(&mut String::new());
            let _ = closed.send(());
        })
        .map_err(|_| FAILED)?;
    report("READY").map_err(|_| FAILED)?;
    while let Err(mpsc::RecvTimeoutError::Timeout) = parent.recv_timeout(Duration::from_secs(1)) {
        if read()? != *installed {
            return Err(REPLACED);
        }
    }
    Ok(())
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
        let raw = proxy_override::read()?;
        let ours = Snapshot::local(
            port,
            args.get(3)
                .cloned()
                .unwrap_or_else(|| "localhost;127.*;[::1];<local>".into()),
        );
        // A legacy list imported from Windows may be valid in ProxyOverride
        // but rejected by the per-connection API. Never drop those exclusions.
        let applied = match set(&ours) {
            Ok(()) => Ok(()),
            Err("invalid_proxy_bypass") if !ours.bypass.is_empty() => {
                if read()? != previous {
                    return Err(REPLACED);
                }
                set(&Snapshot::local(port, String::new()))?;
                proxy_override::restore(Some(&ours.bypass)).map_err(|_| FAILED)
            }
            Err(error) => return Err(error),
        };
        let activated = applied.and(notify());
        let installed = read().or_else(|_| read())?;
        if !installed.matches_request(&ours) {
            return Err(REPLACED);
        }
        let result = activated.and_then(|_| supervise(&installed));
        if result == Err(REPLACED) {
            return result;
        }
        restore_if_owned(
            &installed,
            &previous,
            raw.as_deref(),
            read,
            set,
            proxy_override::restore,
            notify,
        )?;
        result
    };
    let _ = report(match run() {
        Ok(()) => "RESTORED",
        Err(REPLACED) => "REPLACED",
        Err(RESTORE_FAILED) => "RESTORE_FAILED",
        Err(_) => "ERROR",
    });
    true
}
fn guardian_error(line: &str) -> &'static str {
    match line.trim() {
        "REPLACED" => REPLACED,
        "RESTORE_FAILED" => RESTORE_FAILED,
        "ERROR" => FAILED,
        _ => EXITED,
    }
}
async fn guardian_result(
    mut output: impl tokio::io::AsyncBufRead + Unpin,
    refresh_parent: impl FnOnce() -> bool,
) -> Result<(), &'static str> {
    use tokio::io::AsyncBufReadExt;
    let mut line = String::new();
    match output.read_line(&mut line).await {
        Ok(_) if line.trim() == "RESTORED" => {
            // The guardian and the app are different WinINet clients. Refresh
            // this process before Guard::stop returns and TUN checks the proxy.
            // A cache refresh failure does not undo the guardian's restoration.
            // Never infer ownership from the port: the user can reuse it.
            let _ = refresh_parent();
            Ok(())
        }
        Ok(_) => Err(guardian_error(&line)),
        Err(_) => Err(EXITED),
    }
}

pub struct Guard {
    child: tokio::process::Child,
    result: tokio::task::JoinHandle<Result<(), &'static str>>,
}

impl Guard {
    pub async fn stop(mut self) -> Result<(), &'static str> {
        drop(self.child.stdin.take());
        tokio::time::timeout(Duration::from_secs(5), async {
            self.child.wait().await.map_err(|_| RESTORE_FAILED)?;
            self.result.await.map_err(|_| RESTORE_FAILED)?
        })
        .await
        .map_err(|_| RESTORE_FAILED)?
    }
}

pub async fn start(
    port: u16,
    bypass: &str,
    failure: tokio::sync::mpsc::Sender<&'static str>,
) -> Result<Guard, &'static str> {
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
        return Err(if line.is_empty() {
            FAILED
        } else {
            guardian_error(&line)
        });
    }
    let result = tokio::spawn(async move {
        let result = guardian_result(reader, refresh_proxy_cache).await;
        if let Err(error) = result {
            let _ = failure.send(error).await;
        }
        result
    });
    Ok(Guard { child, result })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    fn ours() -> Snapshot {
        Snapshot::local(
            10818,
            "localhost;127.*;[::1];www.example.test;<local>".into(),
        )
    }

    #[test]
    fn activation_checks_the_effective_proxy_before_ready() {
        let requested = ours();
        let mut current = ours();
        current.bypass.push(';');
        assert!(current.matches_request(&requested));
        for flags in [1, 3 | 4, 3 | 8] {
            current.flags = flags;
            assert!(!current.matches_request(&requested));
        }
        assert!(!Snapshot::local(10808, String::new()).matches_request(&requested));
    }

    #[test]
    fn failed_restore_retries_only_without_the_bypass_and_preserves_exact_text() {
        let previous = Snapshot::local(10808, "example.test;".repeat(75));
        let raw = format!("{};;", previous.bypass);
        let calls = Cell::new(0);
        let result = restore_if_owned(
            &ours(),
            &previous,
            Some(&raw),
            || Ok(ours()),
            |candidate| {
                assert_eq!(candidate.flags, previous.flags);
                assert_eq!(candidate.server, previous.server);
                assert_eq!(candidate.pac, previous.pac);
                let first = calls.get() == 0;
                calls.set(calls.get() + 1);
                if first {
                    assert_eq!(candidate.bypass, previous.bypass);
                    Err(FAILED)
                } else {
                    assert!(candidate.bypass.is_empty());
                    Ok(())
                }
            },
            |value| {
                assert_eq!(calls.get(), 2);
                assert_eq!(value, Some(raw.as_str()));
                calls.set(3);
                Ok(())
            },
            || {
                assert_eq!(calls.get(), 3);
                calls.set(4);
                Ok(())
            },
        );
        assert_eq!(result, Ok(()));
        assert_eq!(calls.get(), 4);
    }

    #[test]
    fn changed_proxy_pac_or_exceptions_are_never_overwritten() {
        let previous = Snapshot::local(10808, String::new());
        for changed in [
            previous.clone(),
            Snapshot { flags: 1, ..ours() },
            Snapshot {
                pac: "http://example.test/".into(),
                ..ours()
            },
            Snapshot {
                bypass: String::new(),
                ..ours()
            },
        ] {
            assert_eq!(
                restore_if_owned(
                    &ours(),
                    &previous,
                    None,
                    || Ok(changed.clone()),
                    |_| panic!(),
                    |_| panic!(),
                    || panic!()
                ),
                Err(REPLACED)
            );
        }
    }

    #[test]
    fn takeover_during_a_failed_write_cancels_the_fallback() {
        let previous = Snapshot::local(10808, String::new());
        let changed = Cell::new(false);
        assert_eq!(
            restore_if_owned(
                &ours(),
                &previous,
                None,
                || Ok(if changed.get() {
                    previous.clone()
                } else {
                    ours()
                }),
                |_| {
                    assert!(!changed.replace(true));
                    Err(FAILED)
                },
                |_| panic!(),
                || panic!()
            ),
            Err(REPLACED)
        );
    }

    #[test]
    fn absent_override_and_restore_errors_are_handled_even_after_a_normal_write() {
        let notified = Cell::new(false);
        assert_eq!(
            restore_if_owned(
                &ours(),
                &Snapshot::local(10808, String::new()),
                None,
                || Ok(ours()),
                |_| Ok(()),
                |value| {
                    assert!(value.is_none());
                    Err(FAILED)
                },
                || {
                    notified.set(true);
                    Ok(())
                }
            ),
            Err(RESTORE_FAILED)
        );
        assert!(notified.get());
    }

    #[tokio::test]
    async fn restored_proxy_is_checked_again_even_when_it_uses_the_same_port() {
        let same_port = Snapshot::local(10818, "other.example".into());
        for (restored, active) in [
            (Snapshot { flags: 1, ..ours() }, false),
            (same_port, true),
            (Snapshot::local(10808, String::new()), true),
            (
                Snapshot {
                    flags: 4,
                    pac: "https://example.test/proxy.pac".into(),
                    ..ours()
                },
                true,
            ),
        ] {
            let mut parent = ours();
            guardian_result(&b"RESTORED\r\n"[..], || {
                parent = restored.clone();
                true
            })
            .await
            .unwrap();
            assert!(parent == restored);
            assert_eq!(parent.proxy_active(), active);
        }
    }

    #[tokio::test]
    async fn only_known_guardian_events_can_reach_the_worker() {
        assert_eq!(
            guardian_result(&b"RESTORED\r\n"[..], || false).await,
            Ok(())
        );
        for (line, code) in [
            ("REPLACED\n", REPLACED),
            ("ERROR\n", FAILED),
            ("RESTORE_FAILED\n", RESTORE_FAILED),
            ("", EXITED),
            ("untrusted content\n", EXITED),
        ] {
            assert_eq!(
                guardian_result(line.as_bytes(), || panic!()).await,
                Err(code)
            );
        }
    }
}
