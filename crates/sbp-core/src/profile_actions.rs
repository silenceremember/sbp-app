use crate::{editor, profiles::Profile, storage::Library};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub fn selected<'a>(lib: &'a Library, ids: &[String]) -> Result<Vec<&'a Profile>, &'static str> {
    if ids.is_empty() || ids.len() > 4096 {
        return Err("invalid_selection");
    }
    let mut seen = HashSet::new();
    ids.iter()
        .filter(|id| seen.insert(*id))
        .map(|id| {
            lib.profiles
                .iter()
                .find(|p| &p.id == id)
                .ok_or("profile_not_found")
        })
        .collect()
}
fn remap(profiles: &mut [Profile], ids: &HashMap<String, String>) {
    for p in profiles {
        if let Some(id) = ids.get(&p.id) {
            p.id = id.clone();
        }
        if matches!(p.protocol.as_str(), "policy" | "chain")
            && let Some(members) = p.config["members"].as_array_mut()
        {
            for id in members {
                if let Some(next) = id.as_str().and_then(|s| ids.get(s)) {
                    *id = json!(next);
                }
            }
        }
        // Derive the editor from the authoritative configuration after remapping.
        p.editor = None;
    }
}
pub fn clone_selected(lib: &mut Library, ids: &[String]) -> Result<(), &'static str> {
    let mut copies: Vec<_> = selected(lib, ids)?.into_iter().cloned().collect();
    if lib.profiles.len() + copies.len() > 4096 {
        return Err("too_many_profiles");
    }
    let ids = copies
        .iter()
        .map(|p| (p.id.clone(), uuid::Uuid::new_v4().to_string()))
        .collect();
    remap(&mut copies, &ids);
    for p in &mut copies {
        p.name = format!("{} (копия)", p.name.chars().take(240).collect::<String>());
        p.source = None;
    }
    lib.profiles.extend(copies);
    Ok(())
}
pub fn duplicate_ids(lib: &Library, ids: &[String]) -> Result<Vec<String>, &'static str> {
    let mut seen = HashSet::new();
    Ok(selected(lib, ids)?
        .into_iter()
        .filter(|p| {
            let mut config = p.config.clone();
            if !matches!(p.protocol.as_str(), "custom" | "policy" | "chain")
                && let Some(o) = config.as_object_mut()
            {
                o.remove("tag");
            }
            !seen.insert(json!([p.engine, p.protocol, config, p.group, p.source]).to_string())
        })
        .map(|p| p.id.clone())
        .collect())
}
pub fn ensure_removable(lib: &Library, ids: &[String]) -> Result<(), &'static str> {
    if lib
        .settings
        .advanced
        .services
        .rules
        .iter()
        .any(|r| r.mode == "profile" && ids.contains(&r.target))
    {
        return Err("profile_in_routing_rule");
    }
    selected(lib, ids)?;
    if lib
        .settings
        .advanced
        .rules
        .iter()
        .any(|r| r.action == "profile" && ids.contains(&r.target))
    {
        return Err("profile_in_routing_rule");
    }
    if lib.profiles.iter().any(|p| {
        !ids.contains(&p.id)
            && matches!(p.protocol.as_str(), "policy" | "chain")
            && p.config["members"].as_array().is_some_and(|a| {
                a.iter()
                    .any(|id| id.as_str().is_some_and(|s| ids.iter().any(|i| i == s)))
            })
    }) {
        return Err("profile_in_composition");
    }
    Ok(())
}
pub fn move_group(lib: &mut Library, ids: &[String], group: &str) -> Result<(), &'static str> {
    selected(lib, ids)?;
    if group.trim().is_empty() || group.len() > 256 {
        return Err("invalid_profile_name");
    }
    for p in &mut lib.profiles {
        if ids.contains(&p.id) {
            p.group = group.trim().into();
        }
    }
    Ok(())
}
pub fn reorder(lib: &mut Library, ids: &[String], direction: &str) -> Result<(), &'static str> {
    selected(lib, ids)?;
    let picked = |p: &Profile| ids.contains(&p.id);
    match direction {
        "up" => {
            for i in 1..lib.profiles.len() {
                if picked(&lib.profiles[i]) && !picked(&lib.profiles[i - 1]) {
                    lib.profiles.swap(i, i - 1);
                }
            }
        }
        "down" => {
            for i in (0..lib.profiles.len().saturating_sub(1)).rev() {
                if picked(&lib.profiles[i]) && !picked(&lib.profiles[i + 1]) {
                    lib.profiles.swap(i, i + 1);
                }
            }
        }
        "top" => lib.profiles.sort_by_key(|p| !picked(p)),
        "bottom" => lib.profiles.sort_by_key(picked),
        _ => return Err("invalid_reorder"),
    }
    Ok(())
}
// Treat both old archives and the source of a new share as untrusted. Only
// the validated device configuration can travel in a native WG profile.
fn validate_awg_archive(p: &mut Profile) -> Result<(), &'static str> {
    if p.engine == crate::profiles::Engine::AmneziaWg {
        let raw = p.config["config"]
            .as_str()
            .ok_or("invalid_profile_archive")?;
        let validated = crate::profiles::import_wireguard(raw)?;
        p.config = validated.config;
        p.original = validated.original;
    }
    Ok(())
}

pub fn export(lib: &Library, ids: &[String]) -> Result<String, &'static str> {
    let mut pending: std::collections::VecDeque<_> = selected(lib, ids)?
        .into_iter()
        .map(|p| p.id.clone())
        .collect();
    let mut included = HashSet::new();
    let mut profiles = Vec::new();
    while let Some(id) = pending.pop_front() {
        if !included.insert(id.clone()) {
            continue;
        }
        let p = lib
            .profiles
            .iter()
            .find(|p| p.id == id)
            .ok_or("composition_member_missing")?;
        editor::resolve(lib, p)?;
        if let Some(members) = p.config["members"].as_array() {
            pending.extend(
                members
                    .iter()
                    .filter_map(|id| id.as_str().map(str::to_owned)),
            );
        }
        let mut copy = p.clone();
        copy.source = None;
        copy.editor = None;
        validate_awg_archive(&mut copy)?;
        profiles.push(copy);
    }
    serde_json::to_string_pretty(&json!({"schema":"sbp.profiles.v1","profiles":profiles}))
        .map_err(|_| "export_failed")
}
pub fn import_archive(config: &Value) -> Result<Vec<Profile>, &'static str> {
    let mut profiles: Vec<Profile> = serde_json::from_value(config["profiles"].clone())
        .map_err(|_| "invalid_profile_archive")?;
    if profiles.is_empty() || profiles.len() > 4096 {
        return Err("invalid_profile_archive");
    }
    let mut ids = HashMap::new();
    for p in &profiles {
        if ids
            .insert(p.id.clone(), uuid::Uuid::new_v4().to_string())
            .is_some()
        {
            return Err("invalid_profile_archive");
        }
        if p.name.trim().is_empty() || p.name.len() > 256 || p.group.len() > 256 {
            return Err("invalid_profile_archive");
        }
    }
    remap(&mut profiles, &ids);
    for p in &mut profiles {
        p.source = None;
        p.original = serde_json::to_string(&p.config).map_err(|_| "invalid_profile_archive")?;
        validate_awg_archive(p)?;
    }
    let lib = Library {
        profiles: profiles.clone(),
        ..Default::default()
    };
    for p in &profiles {
        editor::resolve(&lib, p)?;
    }
    Ok(profiles)
}
pub fn share(lib: &Library, id: &str) -> Result<String, &'static str> {
    let p = lib
        .profiles
        .iter()
        .find(|p| p.id == id)
        .ok_or("profile_not_found")?;
    // Reuse an interoperable source link only when it still describes the saved config.
    if let Ok(original) = crate::profiles::import_link(&p.original)
        && original.config == p.config
    {
        if !p.original.starts_with("vmess://")
            && let Ok(mut url) = url::Url::parse(&p.original)
        {
            url.set_fragment(Some(&p.name));
            return Ok(url.to_string());
        }
        return Ok(p.original.clone());
    }
    if let Some(link) = standard_link(p)
        && crate::profiles::import_link(&link).is_ok_and(|candidate| candidate.config == p.config)
    {
        return Ok(link);
    }
    Ok(format!(
        "sbp-profile://{}",
        URL_SAFE_NO_PAD.encode(export(lib, &[id.into()])?)
    ))
}

fn standard_link(p: &Profile) -> Option<String> {
    use base64::engine::general_purpose::STANDARD;
    let mut copy = p.clone();
    copy.editor = None;
    let d = editor::draft(&copy);
    let field = |key: &str| d.fields.get(key).cloned().unwrap_or_default();
    let scheme = match p.protocol.as_str() {
        "shadowsocks" => "ss",
        "naive" => "naive+https",
        "vless" | "trojan" | "socks" | "http" | "hysteria2" | "tuic" | "anytls" => {
            p.protocol.as_str()
        }
        "vmess" => {
            return Some(format!("vmess://{}",STANDARD.encode(json!({"v":"2","ps":p.name,"add":p.server,"port":p.port,"id":field("id"),"aid":field("alter_id"),"scy":field("cipher"),"net":field("type"),"host":field("host"),"path":field("path"),"tls":if field("security")=="tls"{"tls"}else{""},"sni":field("sni"),"fp":field("fp"),"alpn":field("alpn")}).to_string())));
        }
        _ => return None,
    };
    let mut url = url::Url::parse(&format!("{scheme}://localhost")).ok()?;
    url.set_host(Some(&p.server)).ok()?;
    url.set_port(Some(p.port)).ok()?;
    let user = match p.protocol.as_str() {
        "vless" | "tuic" => field("id"),
        "socks" | "http" | "naive" => field("username"),
        "shadowsocks" => {
            URL_SAFE_NO_PAD.encode(format!("{}:{}", field("method"), field("password")))
        }
        _ => field("password"),
    };
    url.set_username(&user).ok()?;
    if ["socks", "http", "naive", "tuic"].contains(&p.protocol.as_str()) && !user.is_empty() {
        url.set_password(Some(&field("password"))).ok()?;
    }
    if p.protocol != "shadowsocks" {
        let mut q = url.query_pairs_mut();
        for (k, v) in &d.fields {
            if !v.is_empty()
                && !["id", "username", "password", "cipher", "method", "alter_id"]
                    .contains(&k.as_str())
            {
                q.append_pair(k, v);
            }
        }
        if p.config["obfs"]["type"].is_string() {
            q.append_pair("obfs", p.config["obfs"]["type"].as_str()?);
            q.append_pair("obfs-password", p.config["obfs"]["password"].as_str()?);
        }
    }
    url.set_fragment(Some(&p.name));
    Some(url.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn library() -> Library {
        let mut l = Library::default();
        l.import("trojan://test@example.com:443#One", "Personal")
            .unwrap();
        l
    }
    #[test]
    fn clone_and_archive_remap_compositions_without_subscription_authority() {
        let mut l = library();
        let member = l.profiles[0].id.clone();
        let p = editor::Draft {
            name: "Chain".into(),
            group: "Personal".into(),
            protocol: "chain".into(),
            members: vec![member.clone()],
            ..Default::default()
        }
        .build()
        .unwrap();
        let chain = p.id.clone();
        l.profiles.push(p);
        assert!(ensure_removable(&l, std::slice::from_ref(&member)).is_err());
        clone_selected(&mut l, &[member.clone(), chain.clone()]).unwrap();
        assert_eq!(l.profiles[3].config["members"][0], l.profiles[2].id);
        let archive = export(&l, std::slice::from_ref(&chain)).unwrap();
        let imported = import_archive(&serde_json::from_str(&archive).unwrap()).unwrap();
        assert_eq!(imported.len(), 2);
        assert!(
            imported
                .iter()
                .all(|p| p.source.is_none() && p.id != member && p.id != chain)
        );
        assert_eq!(
            duplicate_ids(
                &l,
                &l.profiles.iter().map(|p| p.id.clone()).collect::<Vec<_>>()
            )
            .unwrap(),
            vec![l.profiles[2].id.clone()]
        );
    }
    #[test]
    fn form_links_and_mixed_archive_links_round_trip() {
        let mut l = library();
        let p = editor::Draft {
            name: "Edited".into(),
            group: "Personal".into(),
            protocol: "vless".into(),
            server: "example.com".into(),
            port: 443,
            fields: std::collections::BTreeMap::from([(
                "id".into(),
                "00000000-0000-4000-8000-000000000001".into(),
            )]),
            ..Default::default()
        }
        .build()
        .unwrap();
        let id = p.id.clone();
        l.profiles.push(p);
        let link = share(&l, &id).unwrap();
        assert!(link.starts_with("vless://"));
        assert_eq!(
            crate::profiles::import(&link).unwrap()[0].config,
            l.profiles[1].config
        );
        let custom = editor::Draft {
            name: "JSON".into(),
            group: "Personal".into(),
            protocol: "custom".into(),
            configuration: r#"{"outbounds":[{"protocol":"freedom"}]}"#.into(),
            ..Default::default()
        }
        .build()
        .unwrap();
        let id = custom.id.clone();
        l.profiles.push(custom);
        let archive = share(&l, &id).unwrap();
        assert!(archive.starts_with("sbp-profile://"));
        assert_eq!(
            crate::profiles::import(&format!("{archive}\n{link}\n{archive}"))
                .unwrap()
                .len(),
            3
        );
    }
    #[test]
    fn reorder_keeps_selected_block_order() {
        let mut l = library();
        let id = l.profiles[0].id.clone();
        clone_selected(&mut l, std::slice::from_ref(&id)).unwrap();
        clone_selected(&mut l, std::slice::from_ref(&id)).unwrap();
        let ids = vec![l.profiles[1].id.clone(), l.profiles[2].id.clone()];
        reorder(&mut l, &ids, "up").unwrap();
        assert_eq!(l.profiles[0].id, ids[0]);
        assert_eq!(l.profiles[1].id, ids[1]);
    }
}
