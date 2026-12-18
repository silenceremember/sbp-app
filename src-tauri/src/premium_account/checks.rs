//! Manual reachability checks for Premium. The provider issues a device
//! configuration per location, so a sweep uses just this installation, serially.
use super::*;
use sbp_runtime::TestResult;
use tauri::ipc::Channel;

#[derive(Serialize, Clone)]
pub struct Progress {
    code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<TestResult>,
}

fn plan(
    account: &Account,
    codes: &[String],
    active: bool,
    installed: &str,
) -> Result<Vec<SelectedCountry>> {
    if codes.is_empty() || codes.len() > 2048 {
        return Err("premium_location");
    }
    let mut seen = HashSet::new();
    let mut countries = Vec::new();
    for code in codes {
        if active && code != installed {
            return Err("premium_test_active");
        }
        if seen.insert(code) {
            countries.push(account.country(code)?);
        }
    }
    Ok(countries)
}

fn test_kind(kind: Option<&str>) -> Result<&'static str> {
    match kind {
        None | Some("delay") => Ok("delay"),
        Some("speed") => Ok("speed"),
        _ => Err("invalid_test_kind"),
    }
}

// A cloned AWG profile may hold the same device under a different id.
// Check before requesting a new country, which rotates the grant.
pub(super) fn device_aliases(lib: &Library, installed: Option<&Profile>) -> Vec<String> {
    let Some(device) = installed else {
        return Vec::new();
    };
    lib.profiles
        .iter()
        .filter(|peer| {
            peer.id != device.id
                && matches!(peer.protocol.as_str(), "amneziawg" | "awg" | "wireguard")
                && sbp_runtime::has_awg_device(std::slice::from_ref(device), peer)
        })
        .map(|peer| peer.id.clone())
        .collect()
}

fn failed(kind: &str, code: &'static str) -> TestResult {
    TestResult {
        kind: kind.into(),
        ok: false,
        latency_ms: None,
        mbps: None,
        bytes: 0,
        error: Some(code.to_owned()),
        tested_at: now(),
    }
}

#[tauri::command]
pub async fn premium_test_countries(
    app: AppHandle,
    state: State<'_, AppState>,
    session: State<'_, Session>,
    codes: Vec<String>,
    events: Channel<Progress>,
    kind: Option<String>,
) -> Result<()> {
    let kind = test_kind(kind.as_deref())?;
    let starting = state
        .connection
        .try_lock()
        .map_err(|_| "profile_test_busy")?;
    let _slot = state
        .profile_testing
        .try_lock()
        .map_err(|_| "profile_test_busy")?;
    let cancel = state.cancel_test.notified();
    tokio::pin!(cancel);
    cancel.as_mut().enable();
    drop(starting);

    let (_gateway, mut account) = tokio::select! {
        biased;
        _=&mut cancel => return Err("test_cancelled"),
        locks=async { (session.1.lock().await, session.0.lock().await) } => locks,
    };
    let path = Record::location(&app)?;
    let mut record = Record::read(&path)?;
    let key = record.credentials()?;
    if !account.same_account(&key) {
        return Err(CHANGED);
    }
    let active = is_active(&state, &record).await;
    let (settings, installed, aliases) = {
        let guard = state.store.lock().map_err(|_| "state_unavailable")?;
        let lib = &guard.as_ref().ok_or("settings_loading")?.library;
        let installed = managed_index(lib, &record)
            .map(|i| lib.profiles[i].clone())
            .filter(|p| remote_peer(&p.server));
        let aliases = device_aliases(lib, installed.as_ref());
        (lib.settings.clone(), installed, aliases)
    };
    for alias in aliases {
        if state.runtime.uses_profile(&alias).await {
            return Err("premium_test_active");
        }
    }
    if active && installed.is_none() {
        return Err("premium_test_active");
    }
    if !active && installed.is_some() && !record.country.is_empty() {
        account.check_saved(&key, &record)?;
    }
    let countries = plan(&account, &codes, active, &record.country)?;
    // Check the Android route before issuing a single grant. A third-party
    // VPN must not turn a full subscription check into a misleading result.
    #[cfg(target_os = "android")]
    let initial_network = crate::profile_actions::direct_network(&app)
        .await
        .ok_or("test_route_unverified")?;
    let needs_grant = countries.iter().any(|c| {
        c.code != record.country
            || installed.is_none()
            || record.expires.is_some_and(|until| until <= now())
    });
    if !active && needs_grant {
        // Only a deliberate foreground action may provision a location.
        // Confirm the same subscription and the local slot once for the batch.
        if let Some(error) = account.recent_network_error() {
            return Err(error);
        }
        let update = tokio::select! {
            biased;
            _=&mut cancel => return Err("test_cancelled"),
            update=lookup(&app, &record, &key) => update,
        };
        account.remember(update);
        if let Some(error) = account.view.issue {
            return Err(error);
        }
        let current = account.view.devices.iter().any(|d| d.current);
        if !current && full(&account.view) {
            return Err("premium_limit");
        }
        if !current && installed.is_some() && !record.country.is_empty() {
            return Err("premium_inactive");
        }
        plan(&account, &codes, false, &record.country)?;
    }
    let restore = if !active && installed.is_some() && !record.country.is_empty() && needs_grant {
        Some(account.country(&record.country)?)
    } else {
        None
    };
    let mut rotated = false;
    let run = async {
        for country in &countries {
            #[cfg(target_os = "android")]
            if crate::profile_actions::direct_network(&app).await.as_ref() != Some(&initial_network)
            {
                return Err("test_route_unverified");
            }
            let code = country.code.clone();
            events
                .send(Progress {
                    code: code.clone(),
                    result: None,
                })
                .map_err(|_| "test_cancelled")?;
            let profile = if let Some(local) = installed.as_ref().filter(|_| {
                active
                    || (!rotated
                        && record.country == code
                        && record.expires.is_none_or(|t| t > now()))
            }) {
                local.clone()
            } else {
                if !rotated && restore.is_some() {
                    // After cancellation or a crash a previous device key may be obsolete.
                    // A normal reconnect will renew it instead of using stale credentials.
                    record.invalidate_grant(&path)?;
                }
                account.checked_at = None;
                rotated = true;
                let result =
                    request_profile(&app, &mut record, &path, &key, country, Grant::Refresh).await;
                match account.grant_result(&key, result) {
                    Ok((profile, _)) => profile,
                    Err(
                        error @ ("premium_not_found"
                        | "premium_location"
                        | "invalid_premium_profile"
                        | "premium_local_endpoint"),
                    ) => {
                        events
                            .send(Progress {
                                code,
                                result: Some(failed(kind, error)),
                            })
                            .map_err(|_| "test_cancelled")?;
                        continue;
                    }
                    // Do not retry account, network or rate-limit failures on every row.
                    Err(error) => return Err(error),
                }
            };
            let result =
                crate::profile_actions::measure(&app, &state, &profile, &settings, kind).await;
            #[cfg(target_os = "android")]
            if result.error.as_deref() == Some("test_route_unverified")
                || crate::profile_actions::direct_network(&app).await.as_ref()
                    != Some(&initial_network)
            {
                return Err("test_route_unverified");
            }
            events
                .send(Progress {
                    code,
                    result: Some(result),
                })
                .map_err(|_| "test_cancelled")?;
        }
        Ok(())
    };
    let outcome = tokio::select! {
        biased;
        _=&mut cancel => Err("test_cancelled"),
        outcome=run => outcome,
    };
    if let Some(original) = restore.filter(|_| rotated) {
        if matches!(
            outcome,
            Err("premium_rate_limit"
                | "premium_auth"
                | "premium_expired"
                | "premium_verification"
                | "premium_rejected"
                | "premium_update"
                | "premium_limit")
        ) {
            return outcome;
        }
        // Keep the user's selected server and all other profiles untouched.
        let result = provision(&app, &state, &mut record, &key, &original, Grant::Refresh).await;
        account
            .grant_result(&key, result)
            .map_err(|_| "premium_test_restore")?;
    }
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    fn account() -> Account {
        let mut a = Account::default();
        for code in ["nl", "hr"] {
            a.view.countries.push(Country {
                code: code.into(),
                name: code.into(),
                protocols: vec!["awg".into()],
            });
        }
        a
    }
    #[test]
    fn country_and_protocol_together_identify_a_grant_and_a_check() {
        let mut a = account();
        a.view.countries.extend([
            Country {
                code: "GL".into(),
                name: "Greenland".into(),
                protocols: vec!["awg".into(), "VLESS".into()],
            },
            Country {
                code: "only".into(),
                name: "VLESS".into(),
                protocols: vec!["vless".into()],
            },
        ]);
        let ids = vec![
            "GL".into(),
            "GL:vless".into(),
            "GL".into(),
            "only:vless".into(),
        ];
        let order = plan(&a, &ids, false, "GL").unwrap();
        assert_eq!(
            order
                .iter()
                .map(|c| split_target(&c.code))
                .collect::<Vec<_>>(),
            [("GL", "awg"), ("GL", "vless"), ("only", "vless")]
        );
        assert_eq!(
            plan(&a, &ids, true, "GL").err(),
            Some("premium_test_active")
        );
        assert!(plan(&a, &ids[1..2], true, "GL:vless").is_ok());
        for invalid in [
            "GL:awg",
            "GL:vless:vless",
            "gl:vless",
            "only",
            "nl:vless",
            "GL:proxy",
            "",
        ] {
            assert_eq!(a.country(invalid).err(), Some("premium_location"));
        }
    }

    #[test]
    fn active_device_may_have_a_second_profile_id() {
        let private = STANDARD.encode([1u8; 32]);
        let public = STANDARD.encode([2u8; 32]);
        let profile = premium_device_config(&format!(
            "[Interface]\nPrivateKey = {private}\nAddress = 10.1.1.2/32\nJc = 5\n[Peer]\nPublicKey = {public}\nAllowedIPs = 0.0.0.0/0\nEndpoint = example.org:443\n"
        )).unwrap();
        let mut lib = Library::default();
        lib.profiles.push(profile.clone());
        let mut copy = profile.clone();
        copy.id = "clone".into();
        lib.profiles.push(copy);
        assert_eq!(device_aliases(&lib, Some(&profile)), ["clone"]);
        assert!(device_aliases(&lib, None).is_empty());
    }

    #[test]
    fn default_uses_https_and_speed_failures_stay_in_their_column() {
        assert_eq!(test_kind(None), Ok("delay"));
        assert_eq!(test_kind(Some("delay")), Ok("delay"));
        let kind = test_kind(Some("speed")).unwrap();
        let error = failed(kind, "premium_not_found");
        assert_eq!(error.kind, "speed");
        assert_eq!(error.error.as_deref(), Some("premium_not_found"));
        assert!(!error.ok);
        for invalid in ["tcp", "ping", ""] {
            assert_eq!(test_kind(Some(invalid)), Err("invalid_test_kind"));
        }
    }

    #[test]
    fn only_known_locations_once_and_no_switch_during_active_use() {
        let account = account();
        let ids = vec!["hr".into(), "nl".into(), "hr".into()];
        let order = plan(&account, &ids, false, "hr").unwrap();
        assert_eq!(
            order.iter().map(|c| c.code.as_str()).collect::<Vec<_>>(),
            ["hr", "nl"]
        );
        assert_eq!(
            plan(&account, &ids, true, "hr").err(),
            Some("premium_test_active")
        );
        assert!(plan(&account, &ids[..1], true, "hr").is_ok());
        assert_eq!(
            plan(&account, &["unlisted".into()], false, "").err(),
            Some("premium_location")
        );
        assert!(plan(&account, &[], false, "").is_err());
    }
}
