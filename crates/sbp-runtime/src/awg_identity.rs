//! A second transport for the same peer changes the endpoint used by its
//! server. Profile IDs vary across clones and imports, so compare key pairs
//! in memory only. Never include a key or its digest in logs or in Status.
use super::{HashSet, Profile, Value};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use sha2::{Digest, Sha256};

pub(super) type Peers = HashSet<[u8; 32]>;
const CONFLICT: &str = "awg_profile_in_use";

/// Compare imported device identity without disclosing keys to the caller.
pub fn has_awg_device(profiles: &[Profile], target: &Profile) -> bool {
    let Some(identity) = target.config["config"].as_str().and_then(peer) else {
        return false;
    };
    profiles.iter().any(|p| {
        matches!(p.protocol.as_str(), "amneziawg" | "awg" | "wireguard")
            && p.config["config"].as_str().and_then(peer) == Some(identity)
    })
}

fn peer(text: &str) -> Option<[u8; 32]> {
    let mut private = None;
    let mut public = None;
    for line in text.lines() {
        let line = line.split('#').next()?.trim();
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let key = key.trim();
        if key.eq_ignore_ascii_case("PrivateKey") {
            private = Some(value.trim());
        } else if key.eq_ignore_ascii_case("PublicKey") {
            public = Some(value.trim());
        }
    }
    let mut secret = [0u8; 32];
    let mut server = [0u8; 32];
    if STANDARD.decode_slice(private?, &mut secret).ok()? != 32
        || STANDARD.decode_slice(public?, &mut server).ok()? != 32
    {
        return None; // Invalid profiles are handled by the normal engine validation.
    }
    // X25519 ignores these bits, so noncanonical encodings can be the same peer.
    secret[0] &= 248;
    secret[31] = (secret[31] & 127) | 64;
    Some(
        Sha256::new()
            .chain_update(secret)
            .chain_update(server)
            .finalize()
            .into(),
    )
}

fn members(protocol: &str, config: &Value) -> Result<Peers, &'static str> {
    let mut peers = Peers::new();
    if matches!(protocol, "amneziawg" | "awg" | "wireguard") {
        if let Some(key) = config["config"].as_str().and_then(peer) {
            peers.insert(key);
        }
    } else if let Some(children) = config["resolved_members"].as_array() {
        let sequential = protocol == "policy" && config["strategy"] == "fallback";
        for child in children {
            let other = members(
                child["protocol"].as_str().unwrap_or_default(),
                &child["config"],
            )?;
            if !sequential && !peers.is_disjoint(&other) {
                return Err(CONFLICT);
            }
            peers.extend(other);
        }
    }
    Ok(peers)
}

pub(super) fn session(profiles: &[Profile], targets: &[Profile]) -> Result<Peers, &'static str> {
    // Route targets run together. Main profiles are alternatives, each
    // concurrent only with the targets. start_routed reuses an exact ID.
    let mut running = Peers::new();
    for target in targets {
        let other = members(&target.protocol, &target.config)?;
        if !running.is_disjoint(&other) {
            return Err(CONFLICT);
        }
        running.extend(other);
    }
    let mut all = running.clone();
    for profile in profiles {
        if targets.iter().any(|target| target.id == profile.id) {
            continue;
        }
        let other = members(&profile.protocol, &profile.config)?;
        if !running.is_disjoint(&other) {
            return Err(CONFLICT);
        }
        all.extend(other);
    }
    Ok(all)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn awg(server: u8) -> Profile {
        let text = format!(
            "[Interface]\nPrivateKey = {}\nJc = 3\n[Peer]\nPublicKey = {}\nEndpoint = example.test:1234",
            STANDARD.encode([8u8; 32]),
            STANDARD.encode([server; 32])
        );
        sbp_core::profiles::import(&text).unwrap().remove(0)
    }

    #[test]
    fn peers_follow_keys_not_names_ids_or_endpoints() {
        let main = awg(2);
        let mut copy = awg(2);
        copy.config["config"] = json!(
            copy.original
                .replace("PrivateKey =", "PRIVATEKEY=")
                .replace("example.test", "other.test")
        );
        let selected = std::slice::from_ref(&main);
        assert!(session(selected, selected).is_ok());
        assert!(session(selected, &[awg(9)]).is_ok());
        assert_eq!(session(selected, &[copy.clone()]).err(), Some(CONFLICT));
        assert_eq!(
            session(&[], &[main.clone(), copy.clone()]).err(),
            Some(CONFLICT)
        );
        assert!(session(&[main, copy], &[]).is_ok());
    }

    #[test]
    fn chains_and_balancers_are_concurrent_but_fallbacks_are_sequential() {
        let mut group = awg(1);
        group.protocol = "policy".into();
        group.config = json!({"strategy":"fallback","resolved_members":[awg(2),awg(2)]});
        assert!(session(std::slice::from_ref(&group), &[]).is_ok());
        assert_eq!(
            session(std::slice::from_ref(&group), &[awg(2)]).err(),
            Some(CONFLICT)
        );
        group.config["strategy"] = json!("leastPing");
        assert_eq!(
            session(std::slice::from_ref(&group), &[]).err(),
            Some(CONFLICT)
        );
        group.protocol = "chain".into();
        assert_eq!(session(&[group], &[]).err(), Some(CONFLICT));
    }
}
