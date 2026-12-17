//! Read-only preflight and postflight for independent Windows transport tests.
//! Never resolve a profile outside its engine or change the current VPN route.
use sbp_core::profiles::Profile;
use serde_json::Value;
use std::{collections::BTreeSet, net::IpAddr, ptr};
use windows_sys::Win32::{
    NetworkManagement::{
        IpHelper::{
            FreeMibTable, GetBestInterfaceEx, GetIfEntry2, GetIfTable2, GetIpForwardTable2,
            IF_TYPE_ETHERNET_CSMACD, IF_TYPE_FASTETHER, IF_TYPE_FASTETHER_FX,
            IF_TYPE_GIGABITETHERNET, IF_TYPE_IEEE80211, IF_TYPE_PPP, IF_TYPE_TUNNEL,
            IF_TYPE_WWANPP, IF_TYPE_WWANPP2, MIB_IF_ROW2, MIB_IF_TABLE2, MIB_IPFORWARD_ROW2,
            MIB_IPFORWARD_TABLE2,
        },
        Ndis::{
            IfOperStatusUp, MediaConnectStateConnected, NET_IF_ADMIN_STATUS_UP, TUNNEL_TYPE_NONE,
        },
    },
    Networking::WinSock::{AF_INET, AF_INET6, AF_UNSPEC, SOCKADDR_IN, SOCKADDR_IN6, SOCKADDR_INET},
};

const UNKNOWN: &str = "test_route_unverified";

#[derive(Default)]
struct Hops {
    addresses: BTreeSet<IpAddr>,
    dynamic: bool,
}

impl Hops {
    fn collect(
        &mut self,
        protocol: &str,
        server: &str,
        config: &Value,
        depth: usize,
    ) -> Result<(), &'static str> {
        if depth > 8 {
            return Err(UNKNOWN);
        }
        if matches!(protocol, "chain" | "policy") {
            let members = config["resolved_members"]
                .as_array()
                .filter(|v| !v.is_empty())
                .ok_or(UNKNOWN)?;
            for child in members {
                self.collect(
                    child["protocol"].as_str().ok_or(UNKNOWN)?,
                    child["server"].as_str().unwrap_or_default(),
                    &child["config"],
                    depth + 1,
                )?;
                // Later hops are reached through the first, while a policy
                // can open any of its alternatives directly.
                if protocol == "chain" {
                    break;
                }
            }
        } else if protocol == "custom" || protocol.starts_with("bypass-") {
            self.dynamic = true;
        } else if let Ok(ip) = server.trim_matches(['[', ']']).parse::<IpAddr>() {
            let ip = ip.to_canonical();
            if ip.is_unspecified() || ip.is_multicast() {
                return Err(UNKNOWN);
            }
            if ip.is_loopback() {
                // A local relay has an unknown external destination.
                self.dynamic = true;
            } else {
                self.addresses.insert(ip);
            }
        } else {
            self.dynamic = true;
        }
        Ok(())
    }
}

pub(super) fn check(profile: &Profile) -> Result<(), &'static str> {
    let mut hops = Hops::default();
    hops.collect(&profile.protocol, &profile.server, &profile.config, 0)?;
    if hops.addresses.into_iter().all(direct) && (!hops.dynamic || clear_routes()) {
        Ok(())
    } else {
        Err(UNKNOWN)
    }
}

fn physical(row: &MIB_IF_ROW2) -> bool {
    // HardwareInterface must be set, ConnectorPresent may vary.
    row.InterfaceAndOperStatusFlags._bitfield & !0x04 == 0x01
        && row.OperStatus == IfOperStatusUp
        && row.AdminStatus == NET_IF_ADMIN_STATUS_UP
        && row.MediaConnectState == MediaConnectStateConnected
        && row.TunnelType == TUNNEL_TYPE_NONE
        && matches!(
            row.Type,
            IF_TYPE_ETHERNET_CSMACD
                | IF_TYPE_FASTETHER
                | IF_TYPE_FASTETHER_FX
                | IF_TYPE_GIGABITETHERNET
                | IF_TYPE_IEEE80211
                | IF_TYPE_WWANPP
                | IF_TYPE_WWANPP2
        )
}

fn direct(ip: IpAddr) -> bool {
    let destination = match ip {
        IpAddr::V4(ip) => {
            let mut addr = SOCKADDR_IN {
                sin_family: AF_INET,
                ..Default::default()
            };
            addr.sin_addr.S_un.S_addr = u32::from_ne_bytes(ip.octets());
            SOCKADDR_INET { Ipv4: addr }
        }
        IpAddr::V6(ip) => {
            let mut addr = SOCKADDR_IN6 {
                sin6_family: AF_INET6,
                ..Default::default()
            };
            addr.sin6_addr.u.Byte = ip.octets();
            SOCKADDR_INET { Ipv6: addr }
        }
    };
    let mut index = 0;
    // SAFETY: the tagged address and both output buffers live through these
    // synchronous IP Helper calls. No connection or packet is generated.
    if unsafe { GetBestInterfaceEx(ptr::from_ref(&destination).cast(), &mut index) } != 0
        || index == 0
    {
        return false;
    }
    let mut row = MIB_IF_ROW2 {
        InterfaceIndex: index,
        ..Default::default()
    };
    unsafe {
        GetIfEntry2(&mut row) == 0 && row.InterfaceIndex == index && physical(&row) && !tunnel(&row)
    }
}

fn tunnel(row: &MIB_IF_ROW2) -> bool {
    if row.TunnelType != TUNNEL_TYPE_NONE || matches!(row.Type, IF_TYPE_TUNNEL | IF_TYPE_PPP) {
        return true;
    }
    // Wintun and TAP may present as virtual Ethernet. Include SBP itself.
    [&row.Alias, &row.Description].iter().any(|name| {
        let end = name.iter().position(|&n| n == 0).unwrap_or(name.len());
        let text = String::from_utf16_lossy(&name[..end]).to_ascii_lowercase();
        [
            "sbp app",
            "wintun",
            "wireguard",
            "amnezia",
            "tap-windows",
            "vpn",
            "sing-box",
            "v2rayn",
            "tun2socks",
            "tailscale",
        ]
        .iter()
        .any(|s| text.contains(*s))
    })
}

// Include more-specific public routes too, e.g. 2000::/3 on an otherwise
// unrecognised virtual adapter. Local Docker and link-local routes alone
// cannot divert public destinations.
fn internet_route(route: &MIB_IPFORWARD_ROW2) -> bool {
    if route.Loopback || route.ValidLifetime == 0 {
        return false;
    }
    let dest = &route.DestinationPrefix;
    let len = dest.PrefixLength;
    // SAFETY: the IP Helper prefix is read only through its matching family.
    unsafe {
        match dest.Prefix.si_family {
            AF_INET => {
                let ip =
                    std::net::Ipv4Addr::from(dest.Prefix.Ipv4.sin_addr.S_un.S_addr.to_ne_bytes());
                let private = match ip.octets() {
                    [10, ..] => len >= 8,
                    [172, 16..=31, ..] => len >= 12,
                    [192, 168, ..] => len >= 16,
                    _ => false,
                };
                !(private
                    || len >= 4 && ip.is_multicast()
                    || len >= 8 && ip.is_loopback()
                    || len >= 16 && ip.is_link_local()
                    || ip.is_broadcast())
            }
            AF_INET6 => {
                let ip = std::net::Ipv6Addr::from(dest.Prefix.Ipv6.sin6_addr.u.Byte);
                !(len >= 8 && ip.is_multicast()
                    || len >= 10 && ip.is_unicast_link_local()
                    || len >= 7 && ip.is_unique_local()
                    || len == 128 && ip.is_loopback())
            }
            _ => false,
        }
    }
}

// A domain can resolve to either family, and a dynamic transport may open
// several sockets. Check all available default routes and split VPNs.
fn clear_snapshot(adapters: &[MIB_IF_ROW2], routes: &[MIB_IPFORWARD_ROW2]) -> bool {
    if adapters
        .iter()
        .any(|row| row.OperStatus == IfOperStatusUp && tunnel(row))
    {
        return false;
    }
    let mut found = false;
    for route in routes {
        if !internet_route(route) {
            continue;
        }
        let Some(row) = adapters
            .iter()
            .find(|r| r.InterfaceIndex == route.InterfaceIndex)
        else {
            return false;
        };
        if row.OperStatus != IfOperStatusUp {
            continue;
        }
        if !physical(row) {
            return false;
        }
        found |= route.DestinationPrefix.PrefixLength == 0;
    }
    found
}

fn clear_routes() -> bool {
    let mut interfaces: *mut MIB_IF_TABLE2 = ptr::null_mut();
    let mut routes: *mut MIB_IPFORWARD_TABLE2 = ptr::null_mut();
    // SAFETY: each successful call returns a table of NumEntries contiguous
    // rows. The slices never escape and both tables are freed after reading.
    unsafe {
        if GetIfTable2(&mut interfaces) != 0 || interfaces.is_null() {
            return false;
        }
        if GetIpForwardTable2(AF_UNSPEC, &mut routes) != 0 || routes.is_null() {
            FreeMibTable(interfaces.cast());
            return false;
        }
        let clear = clear_snapshot(
            std::slice::from_raw_parts(
                ptr::addr_of!((*interfaces).Table).cast(),
                (*interfaces).NumEntries as usize,
            ),
            std::slice::from_raw_parts(
                ptr::addr_of!((*routes).Table).cast(),
                (*routes).NumEntries as usize,
            ),
        );
        FreeMibTable(routes.cast());
        FreeMibTable(interfaces.cast());
        clear
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use windows_sys::Win32::NetworkManagement::Ndis::IfOperStatusDown;

    fn wifi(index: u32) -> MIB_IF_ROW2 {
        let mut row = MIB_IF_ROW2 {
            Type: IF_TYPE_IEEE80211,
            InterfaceIndex: index,
            OperStatus: IfOperStatusUp,
            AdminStatus: NET_IF_ADMIN_STATUS_UP,
            MediaConnectState: MediaConnectStateConnected,
            ..Default::default()
        };
        row.InterfaceAndOperStatusFlags._bitfield = 5;
        row
    }

    fn route(index: u32, family: u16, prefix: u8) -> MIB_IPFORWARD_ROW2 {
        let mut row = MIB_IPFORWARD_ROW2 {
            InterfaceIndex: index,
            ValidLifetime: 60,
            ..Default::default()
        };
        row.DestinationPrefix.Prefix.si_family = family;
        row.DestinationPrefix.PrefixLength = prefix;
        row
    }

    #[test]
    fn incomplete_member_cannot_be_measured() {
        let config = json!({"resolved_members":[{"id":"a","config":{}}]});
        assert_eq!(Hops::default().collect("policy", "", &config, 0), Err(UNKNOWN));
    }

    #[test]
    fn policy_checks_all_first_hops_only() {
        let mut hops = Hops::default();
        let config = json!({"resolved_members":[
            {"protocol":"chain","config":{"resolved_members":[
                {"protocol":"vless","server":"192.0.2.1"},
                {"protocol":"socks","server":"inside.example"}
            ]}},
            {"protocol":"wireguard","server":"[2001:db8::1]"},
            {"protocol":"vless","server":"::ffff:192.0.2.1"}
        ]});
        hops.collect("policy", "", &config, 0).unwrap();
        assert_eq!(hops.addresses.len(), 2);
        assert!(
            hops.addresses
                .contains(&"192.0.2.1".parse::<IpAddr>().unwrap())
        );
        assert!(
            hops.addresses
                .contains(&"2001:db8::1".parse::<IpAddr>().unwrap())
        );
        assert!(!hops.dynamic);
        assert_eq!(hops.collect("chain", "", &Value::Null, 0), Err(UNKNOWN));
    }

    #[test]
    fn a_dynamic_hop_also_needs_the_default_route() {
        for (protocol, server) in [
            ("vless", "example.org"),
            ("bypass-telemost", "192.0.2.1"),
            ("custom", ""),
            ("socks", "127.0.0.1"),
        ] {
            let mut hops = Hops::default();
            hops.collect(protocol, server, &Value::Null, 0).unwrap();
            assert!(hops.dynamic && hops.addresses.is_empty());
        }
    }

    #[test]
    fn missing_virtual_or_split_routes_cannot_produce_a_verified_result() {
        let wifi = wifi(1);
        let v4 = route(1, AF_INET, 0);
        let v6 = route(1, AF_INET6, 0);
        assert!(clear_snapshot(&[wifi], &[v4]));
        assert!(clear_snapshot(&[wifi], &[v6]));
        assert!(clear_snapshot(&[wifi], &[v4, v6]));
        assert!(!clear_snapshot(&[wifi], &[]));
        assert!(!clear_snapshot(&[wifi], &[route(2, AF_INET6, 0)]));
        let mut other = wifi;
        other.InterfaceIndex = 2;
        other.InterfaceAndOperStatusFlags._bitfield = 0;
        assert!(!physical(&other));
        for family in [AF_INET, AF_INET6] {
            for prefix in [0, 1, 3, 24] {
                assert!(!clear_snapshot(
                    &[wifi, other],
                    &[v4, route(2, family, prefix)]
                ));
            }
        }
    }

    #[test]
    fn virtual_lan_alone_is_not_an_internet_route() {
        let wan = wifi(1);
        let mut private = wifi(2);
        private.InterfaceAndOperStatusFlags._bitfield = 0;
        let mut lan = route(2, AF_INET, 16);
        let mut address = SOCKADDR_IN {
            sin_family: AF_INET,
            ..Default::default()
        };
        address.sin_addr.S_un.S_addr = u32::from_ne_bytes([172, 20, 0, 0]);
        lan.DestinationPrefix.Prefix = SOCKADDR_INET { Ipv4: address };
        assert!(clear_snapshot(
            &[wan, private],
            &[route(1, AF_INET, 0), lan]
        ));
        let mut split = route(2, AF_INET6, 3);
        let mut v6 = SOCKADDR_IN6 {
            sin6_family: AF_INET6,
            ..Default::default()
        };
        v6.sin6_addr.u.Byte = "2000::".parse::<std::net::Ipv6Addr>().unwrap().octets();
        split.DestinationPrefix.Prefix = SOCKADDR_INET { Ipv6: v6 };
        assert!(!clear_snapshot(
            &[wan, private],
            &[route(1, AF_INET, 0), split]
        ));
    }

    #[test]
    fn active_tunnels_block_unknown_destinations_but_idle_adapters_do_not() {
        let wan = wifi(1);
        let route = route(1, AF_INET, 0);
        for name in ["SBP App", "AmneziaVPN", "WireGuard Tunnel", "Wintun"] {
            let mut vpn = wifi(2);
            for (dst, src) in vpn.Alias.iter_mut().zip(name.encode_utf16()) {
                *dst = src;
            }
            assert!(!clear_snapshot(&[wan, vpn], &[route]));
            vpn.OperStatus = IfOperStatusDown;
            assert!(clear_snapshot(&[wan, vpn], &[route]));
        }
    }
}
