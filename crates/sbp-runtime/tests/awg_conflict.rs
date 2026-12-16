use base64::{Engine as _, engine::general_purpose::STANDARD};
use sbp_core::{profiles::import, storage::Settings};
use sbp_runtime::{Runtime, diagnostics};
use serde_json::json;
use std::path::PathBuf;

#[tokio::test]
async fn duplicate_peer_is_reported_before_starting_any_engine() {
    let key = STANDARD.encode([8u8; 32]);
    let server = STANDARD.encode([9u8; 32]);
    let text = format!(
        "[Interface]\nPrivateKey = {key}\nJc = 3\n[Peer]\nPublicKey = {server}\nEndpoint = example.test:1234"
    );
    let mut first = import(&text).unwrap().remove(0);
    first.id = "from-subscription".into();
    let mut second = first.clone();
    second.id = "manual-import".into();
    let mut chain = first.clone();
    chain.id = "chain".into();
    chain.protocol = "chain".into();
    chain.config = json!({"resolved_members": [first, second]});

    let runtime = Runtime::new(PathBuf::new());
    let error = runtime.connect(vec![chain], Settings::default()).await;
    assert_eq!(error, Err("awg_profile_in_use"));
    let events = diagnostics::events(0);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].code, "awg_profile_in_use");
    assert_eq!(events[0].level, "error");
    let log = serde_json::to_string(&events).unwrap();
    for private in [
        key.as_str(),
        server.as_str(),
        "example.test",
        "from-subscription",
    ] {
        assert!(!log.contains(private));
    }
}
