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
) -> Result<Vec<Country>> {
    if codes.is_empty() || codes.len() > 1024 {
        return Err("premium_location");
    }
    let mut seen = HashSet::new();
    let mut countries = Vec::new();
    for code in codes {
        if active && code != installed {
            return Err("premium_test_active");
        }
        if seen.insert(code) {
            countries.push(account.country(code)?.clone());
        }
    }
    Ok(countries)
}

fn failed(code: &'static str) -> TestResult {
    TestResult {
        kind: "delay".into(),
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
) -> Result<()> {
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

    let mut account = session.0.lock().await;
    let path = Record::location(&app)?;
    let mut record = Record::read(&path)?;
    let key = record.credentials()?;
    if !account.same_account(&key) {
        return Err(CHANGED);
    }
    let active = is_active(&state, &record).await;
    let (settings, installed) = {
        let guard = state.store.lock().map_err(|_| "state_unavailable")?;
        let lib = &guard.as_ref().ok_or("settings_loading")?.library;
        (
            lib.settings.clone(),
            managed_index(lib, &record).map(|i| lib.profiles[i].clone()),
        )
    };
    if active && installed.is_none() {
        return Err("premium_test_active");
    }
    let countries = plan(&account, &codes, active, &record.country)?;
    let needs_grant = countries.iter().any(|c| {
        c.code != record.country
            || installed.is_none()
            || record.expires.is_some_and(|until| until <= now())
    });
    if !active && needs_grant {
        // Only a deliberate foreground action may provision a location.
        // Confirm the same subscription and the local slot once for the batch.
        let live = fetch(&app, &record, &key).await?;
        let current = live.view.devices.iter().any(|d| d.current);
        if !current && full(&live.view) {
            return Err("premium_limit");
        }
        if !current && installed.is_some() && !record.country.is_empty() {
            return Err("premium_inactive");
        }
        plan(&live, &codes, false, &record.country)?;
        *account = live;
    }
    let restore = if !active && installed.is_some() && !record.country.is_empty() && needs_grant {
        Some(account.country(&record.country)?.clone())
    } else {
        None
    };
    let mut rotated = false;
    let run = async {
        for country in &countries {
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
                    record.expires = Some(0);
                    record.write(&path)?;
                }
                account.checked_at = None;
                rotated = true;
                match request_profile(&app, &record, &key, country).await {
                    Ok((profile, _)) => profile,
                    Err(
                        error @ ("premium_not_found"
                        | "premium_location"
                        | "invalid_premium_profile"),
                    ) => {
                        events
                            .send(Progress {
                                code,
                                result: Some(failed(error)),
                            })
                            .map_err(|_| "test_cancelled")?;
                        continue;
                    }
                    // Do not retry account, network or rate-limit failures on every row.
                    Err(error) => return Err(error),
                }
            };
            let result = state
                .runtime
                .test_profile(&profile, &settings, "delay")
                .await;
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
                | "premium_update"
                | "premium_limit")
        ) {
            return outcome;
        }
        // Keep the user's selected server and all other profiles untouched.
        provision(&app, &state, &mut record, &key, &original, false)
            .await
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
