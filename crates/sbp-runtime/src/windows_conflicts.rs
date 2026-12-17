//! Read-only checks before SBP creates any routes. No DNS lookups, packets,
//! shell commands, process command lines, or changes to the other VPN.
use crate::diagnostics::Details;
use sbp_core::storage::Settings;
use std::{net::IpAddr, ptr, time::Duration};
use windows_sys::Win32::{
    Foundation::{
        CloseHandle, ERROR_HOST_UNREACHABLE, ERROR_NETWORK_UNREACHABLE, ERROR_NOT_FOUND,
        INVALID_HANDLE_VALUE,
    },
    NetworkManagement::{
        IpHelper::{FreeMibTable, GetBestRoute2, GetIfTable2, MIB_IF_ROW2, MIB_IF_TABLE2},
        Ndis::IfOperStatusUp,
    },
    Networking::WinSock::{AF_INET, AF_INET6, SOCKADDR_IN, SOCKADDR_IN6, SOCKADDR_INET},
    System::{
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
            TH32CS_SNAPPROCESS,
        },
        Services::{
            CloseServiceHandle, ENUM_SERVICE_STATUS_PROCESSW, EnumServicesStatusExW,
            OpenSCManagerW, SC_ENUM_PROCESS_INFO, SC_MANAGER_ENUMERATE_SERVICE, SERVICE_ACTIVE,
            SERVICE_RUNNING, SERVICE_WIN32,
        },
    },
};

fn wide(s: &[u16]) -> String {
    let end = s.iter().position(|&n| n == 0).unwrap_or(s.len());
    String::from_utf16_lossy(&s[..end])
}

pub(super) fn running(names: &[&str]) -> bool {
    // Keep only a boolean. In particular, service arguments may contain keys.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return false;
        }
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut more = Process32FirstW(snapshot, &mut entry);
        while more != 0 {
            let file = wide(&entry.szExeFile);
            if names.iter().any(|name| file.eq_ignore_ascii_case(name)) {
                break;
            }
            more = Process32NextW(snapshot, &mut entry);
        }
        CloseHandle(snapshot);
        more != 0
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Kind {
    Amnezia,
    OtherVpn,
    Ordinary,
    Missing,
    Unknown,
}

fn classify(alias: &str, description: &str) -> Kind {
    // The SBP adapter may still be up on a warm switch. Its driver also
    // contains "Wintun" in the description.
    if alias.eq_ignore_ascii_case("SBP App") {
        return Kind::Ordinary;
    }
    let name = format!("{alias} {description}").to_ascii_lowercase();
    if name.contains("amnezia") {
        Kind::Amnezia
    } else if [
        "wireguard",
        "wintun",
        "tap-windows",
        "openvpn",
        "sing-box",
        "v2rayn",
        "tun2socks",
    ]
    .iter()
    .any(|tag| name.contains(tag))
    {
        Kind::OtherVpn
    } else {
        Kind::Ordinary
    }
}

fn adapters() -> Option<Vec<(u32, Kind)>> {
    let mut table: *mut MIB_IF_TABLE2 = ptr::null_mut();
    // GetIfTable2 allocates a table with NumEntries rows. Copy only their
    // classification while the system-owned allocation is still alive.
    unsafe {
        if GetIfTable2(&mut table) != 0 || table.is_null() {
            return None;
        }
        let rows = std::slice::from_raw_parts(
            ptr::addr_of!((*table).Table).cast::<MIB_IF_ROW2>(),
            (*table).NumEntries as usize,
        );
        let result = rows
            .iter()
            .filter(|r| r.OperStatus == IfOperStatusUp)
            .map(|r| {
                (
                    r.InterfaceIndex,
                    classify(&wide(&r.Alias), &wide(&r.Description)),
                )
            })
            .collect();
        FreeMibTable(table.cast());
        Some(result)
    }
}

fn destination(ip: IpAddr) -> SOCKADDR_INET {
    match ip {
        IpAddr::V4(v4) => {
            let mut addr = SOCKADDR_IN {
                sin_family: AF_INET,
                ..Default::default()
            };
            addr.sin_addr.S_un.S_addr = u32::from_ne_bytes(v4.octets());
            SOCKADDR_INET { Ipv4: addr }
        }
        IpAddr::V6(v6) => {
            let mut addr = SOCKADDR_IN6 {
                sin6_family: AF_INET6,
                ..Default::default()
            };
            addr.sin6_addr.u.Byte = v6.octets();
            SOCKADDR_INET { Ipv6: addr }
        }
    }
}

fn route(ip: IpAddr, up: &[(u32, Kind)]) -> Kind {
    let mut row = Default::default();
    let mut source = Default::default();
    // Only query the OS routing table. A hostname must never be resolved
    // outside the selected transport to run this diagnostic.
    let result = unsafe {
        GetBestRoute2(
            ptr::null(),
            0,
            ptr::null(),
            &destination(ip),
            0,
            &mut row,
            &mut source,
        )
    };
    match result {
        0 => up
            .iter()
            .find(|(index, _)| *index == row.InterfaceIndex)
            .map(|(_, kind)| *kind)
            .unwrap_or(Kind::Unknown),
        ERROR_NETWORK_UNREACHABLE | ERROR_HOST_UNREACHABLE | ERROR_NOT_FOUND => Kind::Missing,
        _ => Kind::Unknown,
    }
}

fn tunnel_service(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    name.starts_with("amneziawgtunnel$") || name.starts_with("wireguardtunnel$amnezia")
}

fn active_tunnel_service() -> bool {
    // The normal AmneziaVPN-service stays up without a tunnel. Look only
    // for a running per-tunnel service and never read its configuration.
    unsafe {
        let scm = OpenSCManagerW(ptr::null(), ptr::null(), SC_MANAGER_ENUMERATE_SERVICE);
        if scm.is_null() {
            return false;
        }
        // The API accepts up to 256 KiB. Provide pointer alignment for
        // ENUM_SERVICE_STATUS_PROCESSW, followed by its UTF-16 strings.
        const SIZE: usize = 256 * 1024;
        let mut buf = vec![0usize; SIZE / size_of::<usize>()];
        let (mut count, mut needed) = (0, 0);
        let ok = EnumServicesStatusExW(
            scm,
            SC_ENUM_PROCESS_INFO,
            SERVICE_WIN32,
            SERVICE_ACTIVE,
            buf.as_mut_ptr().cast(),
            SIZE as u32,
            &mut needed,
            &mut count,
            ptr::null_mut(),
            ptr::null(),
        );
        CloseServiceHandle(scm);
        if ok == 0 {
            return false;
        }
        let entries = std::slice::from_raw_parts(
            buf.as_ptr().cast::<ENUM_SERVICE_STATUS_PROCESSW>(),
            count as usize,
        );
        entries.iter().any(|entry| {
            if entry.ServiceStatusProcess.dwCurrentState != SERVICE_RUNNING
                || entry.lpServiceName.is_null()
            {
                return false;
            }
            // The service key is a null-terminated string inside buf.
            // Only inspect the prefix. The suffix may be a profile name.
            let ptr = entry.lpServiceName;
            let offset = (ptr as usize).wrapping_sub(buf.as_ptr() as usize);
            if offset >= SIZE || !offset.is_multiple_of(2) {
                return false;
            }
            tunnel_service(&wide(std::slice::from_raw_parts(
                ptr,
                ((SIZE - offset) / 2).min(32),
            )))
        })
    }
}

#[derive(Default, Debug, PartialEq)]
pub(super) struct Check {
    warning: Option<&'static str>,
    if_failed: Option<&'static str>,
}

impl Check {
    fn warn(code: &'static str) -> Self {
        Self {
            warning: Some(code),
            if_failed: None,
        }
    }

    fn later(code: &'static str) -> Self {
        Self {
            warning: None,
            if_failed: Some(code),
        }
    }

    pub(super) fn on_failure(&self, error: &str) {
        if let Some(code) = self.if_failed
            && matches!(
                error,
                "awg_handshake_timeout"
                    | "connection_probe_failed"
                    | "xhttp_probe_timeout"
                    | "transport_join_failed"
                    | "telemost_network_failed"
                    | "bitrix_network_timeout"
                    | "room_dns_failed"
                    | "bitrix_network_failed"
            )
        {
            if code == "vpn_amnezia_background" {
                Details::default().info(code);
            } else {
                Details::default().warn(code);
            }
        }
    }
}

fn finding(up: &[(u32, Kind)], routes: &[Kind], dns: Kind, awg: bool, vpn: bool) -> Check {
    if routes.contains(&Kind::Amnezia) {
        Check::warn("vpn_route_amnezia")
    } else if routes.contains(&Kind::OtherVpn) {
        Check::warn("vpn_route_other")
    } else if !routes.is_empty() && routes.iter().all(|kind| *kind == Kind::Missing) {
        Check::later("vpn_route_missing")
    } else if dns == Kind::Amnezia {
        Check::warn("vpn_dns_amnezia")
    } else if (awg || vpn) && up.iter().any(|(_, k)| *k == Kind::Amnezia) {
        Check::warn("vpn_amnezia_active")
    } else if vpn && up.iter().any(|(_, k)| *k == Kind::OtherVpn) {
        Check::warn("vpn_tunnel_active")
    } else if routes.contains(&Kind::Unknown) {
        Check::later("vpn_check_unavailable")
    } else {
        Check::default()
    }
}

fn snapshot(peers: &[IpAddr], dns: Option<IpAddr>, awg: bool, vpn: bool) -> Check {
    let Some(up) = adapters() else {
        return Check::later("vpn_check_unavailable");
    };
    let routes: Vec<_> = peers.iter().map(|ip| route(*ip, &up)).collect();
    let dns = dns.map(|ip| route(ip, &up)).unwrap_or(Kind::Ordinary);
    let result = finding(&up, &routes, dns, awg, vpn);
    if result != Check::default() || up.iter().any(|(_, k)| *k == Kind::Amnezia) {
        return result;
    }
    if active_tunnel_service() {
        return Check::later("vpn_amnezia_service");
    }
    if running(&[
        "AmneziaVPN.exe",
        "AmneziaVPN-service.exe",
        "AmneziaWG.exe",
        "amneziawg-go.exe",
    ]) {
        return Check::later("vpn_amnezia_background");
    }
    Check::default()
}

pub(super) async fn inspect(peers: &[IpAddr], awg: bool, settings: &Settings) -> Check {
    let vpn = settings.connection_mode == "vpn";
    // AWG resolves its own traffic inside the tunnel. A Windows route to
    // that DNS address does not describe where those lookups actually go.
    let dns = (!awg && (peers.is_empty() || settings.advanced.network.custom_dns()))
        .then(|| settings.advanced.network.dns_bootstrap.parse().ok())
        .flatten();
    let peers = peers.to_vec();
    let sample = tokio::task::spawn_blocking(move || snapshot(&peers, dns, awg, vpn));
    let check = tokio::time::timeout(Duration::from_millis(350), sample)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_else(|| Check::later("vpn_check_unavailable"));
    if let Some(code) = check.warning {
        Details::default().warn(code);
    }
    check
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diagnostics::events;
    use Kind::*;

    #[test]
    fn own_interface_and_idle_service_are_not_other_vpns() {
        assert_eq!(classify("SBP App", "Wintun Userspace Tunnel"), Ordinary);
        assert_eq!(classify("Ethernet", "Realtek"), Ordinary);
        assert_eq!(classify("AmneziaVPN", "WireGuard Tunnel"), Amnezia);
        assert_eq!(classify("Work", "AmneziaWG Tunnel"), Amnezia);
        assert_eq!(classify("Other", "WireGuard Tunnel"), OtherVpn);
        assert!(!tunnel_service("AmneziaVPN-service"));
        assert!(!tunnel_service("AmneziaVPN"));
        assert!(tunnel_service("AmneziaWGTunnel$my-profile"));
        assert!(tunnel_service("WireGuardTunnel$AmneziaVPN"));
    }

    #[test]
    fn prefer_relevant_routes_and_keep_unrelated_adapters_quiet() {
        let up = [(1, Ordinary), (2, Amnezia), (3, OtherVpn)];
        assert_eq!(
            finding(&up, &[OtherVpn, Amnezia], Amnezia, true, true),
            Check::warn("vpn_route_amnezia")
        );
        assert_eq!(
            finding(&up, &[OtherVpn], Ordinary, false, false),
            Check::warn("vpn_route_other")
        );
        assert_eq!(
            finding(&up, &[], Amnezia, false, false),
            Check::warn("vpn_dns_amnezia")
        );
        assert_eq!(
            finding(&up, &[Ordinary], Ordinary, true, false),
            Check::warn("vpn_amnezia_active")
        );
        assert_eq!(
            finding(&up, &[Ordinary], Ordinary, false, false),
            Check::default()
        );
        assert_eq!(
            finding(&up[2..], &[], Ordinary, false, true),
            Check::warn("vpn_tunnel_active")
        );
        assert_eq!(
            finding(&up, &[Missing], Ordinary, true, true),
            Check::later("vpn_route_missing")
        );
        assert_eq!(
            finding(&[], &[Ordinary, Missing], Ordinary, false, false),
            Check::default()
        );
        assert_eq!(
            finding(&[], &[Unknown], Ordinary, false, false),
            Check::later("vpn_check_unavailable")
        );
    }

    #[test]
    fn a_background_process_is_only_a_hint_after_network_failure() {
        let check = Check::later("vpn_amnezia_background");
        let first = events(0).last().map_or(0, |e| e.id);
        check.on_failure("engine_config_failed");
        check.on_failure("awg_https_failed");
        assert!(
            !events(first)
                .iter()
                .any(|e| e.code == "vpn_amnezia_background")
        );
        check.on_failure("awg_handshake_timeout");
        let entries = events(first);
        let hint = entries
            .iter()
            .find(|e| e.code == "vpn_amnezia_background")
            .unwrap();
        assert_eq!(hint.level, "info");
        let data = serde_json::to_value(hint).unwrap();
        assert_eq!(data.as_object().unwrap().len(), 5);
    }

    #[test]
    fn windows_routes_use_correct_byte_order_and_native_adapter_indices() {
        let up = adapters().expect("Windows adapter table");
        assert_eq!(route("127.0.0.1".parse().unwrap(), &up), Ordinary);
        let addr = destination("192.0.2.135".parse().unwrap());
        let v6 = destination("2001:db8::1".parse().unwrap());
        unsafe {
            assert_eq!(
                addr.Ipv4.sin_addr.S_un.S_addr.to_ne_bytes(),
                [192, 0, 2, 135]
            );
            assert_eq!(
                v6.Ipv6.sin6_addr.u.Byte,
                "2001:db8::1"
                    .parse::<std::net::Ipv6Addr>()
                    .unwrap()
                    .octets()
            );
        }
        let current = std::env::current_exe().unwrap();
        assert!(running(&[current.file_name().unwrap().to_str().unwrap()]));
        let _ = active_tunnel_service();
    }
}
