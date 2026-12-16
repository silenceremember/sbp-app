use super::*;

#[test]
fn custom_domains_are_ordered_and_deduplicated() {
    let text = "\u{feff}# список\r\n Video.EXAMPLE.org \t# comment\r\n\t\r\nExample.Org\nvideo.example.org\nxn--bcher-kva.example\n";
    assert_eq!(
        parse_domains(text.as_bytes()).unwrap(),
        ["video.example.org", "example.org", "xn--bcher-kva.example"]
    );
    for hosts in [DISCORD_DOMAINS, YOUTUBE_DOMAINS] {
        assert_eq!(parse_domains(hosts.join("\r\n").as_bytes()).unwrap(), hosts);
    }
}

#[test]
fn invalid_domains_reject_the_whole_list() {
    for invalid in [
        "",
        "# comment only",
        " \t\r\n",
        "example",
        "example.org.",
        ".example.org",
        "example..org",
        "-bad.example",
        "bad-.example",
        "a.123",
        "127.0.0.1",
        "127.1",
        "127.0.0.0x1",
        "[::1]",
        "::1",
        "example.org:443",
        "*.example.org",
        "https://example.org",
        "example.org/path",
        "example.org#fragment",
        "test@domain.org",
        "a.example,b.example",
        "a.example b.example",
        "example.\0org",
        "пример.рф",
        "ok.example\n--bad",
        "ok.example\n127.0.0.1",
        "ok.example\n../example.org",
    ] {
        assert_eq!(
            parse_domains(invalid.as_bytes()),
            Err("zapret_rules_invalid"),
            "{invalid:?}"
        );
    }
    assert_eq!(
        parse_domains(b"a.example\n#\xff"),
        Err("zapret_rules_invalid")
    );
    let long = format!("{}.example", "a".repeat(64));
    assert!(parse_domains(long.as_bytes()).is_err());
    let long = [
        "a".repeat(63),
        "b".repeat(63),
        "c".repeat(63),
        "d".repeat(62),
    ]
    .join(".");
    assert!(parse_domains(long.as_bytes()).is_err());
    assert!(parse_domains(&long.as_bytes()[..253]).is_ok());
}

#[test]
fn domain_lists_enforce_both_limits() {
    let mut entries = "one.example\n".repeat(4096);
    assert_eq!(parse_domains(entries.as_bytes()).unwrap(), ["one.example"]);
    entries.push_str("one.example");
    assert!(parse_domains(entries.as_bytes()).is_err());
    let mut bytes = b"one.example\n#".to_vec();
    bytes.resize(256 * 1024, b'a');
    assert!(parse_domains(&bytes).is_ok());
    bytes.push(b'a');
    assert!(parse_domains(&bytes).is_err());
}

#[tokio::test]
async fn rule_files_are_snapshotted_for_each_adapter_and_controller() {
    let temp = tempfile::tempdir().unwrap();
    let discord = temp.path().join("Discord.txt");
    let youtube = temp.path().join("YouTube.txt");
    for mode in ["proxy", "vpn"] {
        let mut settings = Settings {
            connection_mode: mode.into(),
            ..Settings::default()
        };
        settings.advanced.zapret.discord = true;
        settings.advanced.zapret.youtube = true;
        let read = || {
            let mut policy = Compiled::default();
            append_routes_from(&settings, &mut policy, Some(temp.path()));
            policy
        };
        std::fs::write(&discord, b"example.org").unwrap();
        std::fs::write(&youtube, b"video.example.org").unwrap();
        let mut first = read();
        assert_eq!(first.rules[0]["domain_suffix"], json!(["example.org"]));
        assert_eq!(
            first.rules[1]["domain_suffix"],
            json!(["video.example.org"])
        );
        let controller = Controller::for_policy(&mut first).await.unwrap();
        let key = handoff_key(String::new(), &first);
        std::fs::write(&discord, b"EXAMPLE.org # Ignore changes to comments").unwrap();
        assert_eq!(key, handoff_key(String::new(), &read()));
        std::fs::write(&discord, b"new.example.org").unwrap();
        let second = read();
        assert_ne!(key, handoff_key(String::new(), &second));
        assert_eq!(second.rules[0]["domain_suffix"], json!(["new.example.org"]));
        std::fs::remove_file(&discord).unwrap();
        let removed = read();
        assert_eq!(selectors(&removed), [Service::YouTube]);
        assert_eq!(removed.rules.len(), 1);
        assert_eq!(
            removed.rules[0]["domain_suffix"],
            json!(["video.example.org"])
        );
        std::fs::write(&youtube, b"*.org").unwrap();
        let broken = read();
        assert!(broken.outbounds.is_empty() && broken.rules.is_empty());
        assert_eq!(
            controller.zapret_services,
            [Service::Discord, Service::YouTube]
        );
    }
}

#[test]
fn tun_handoff_only_depends_on_route_options() {
    let mut settings = Settings {
        connection_mode: "vpn".into(),
        ..Settings::default()
    };
    let original = crate::vpn_settings_key(&settings);
    settings.advanced.zapret.strategy = "General".into();
    assert_eq!(crate::vpn_settings_key(&settings), original);
    settings.advanced.zapret.discord = true;
    let discord = crate::vpn_settings_key(&settings);
    assert_ne!(discord, original);
    settings.advanced.zapret.youtube = true;
    assert_ne!(crate::vpn_settings_key(&settings), discord);
}

#[tokio::test]
#[ignore = "Live HTTPS and an explicitly supplied local SOCKS5 profile"]
async fn live_service_decisions() {
    let Some(port) = std::env::var("SBP_ZAPRET_TEST_SOCKS")
        .ok()
        .and_then(|v| v.parse::<u16>().ok())
    else {
        return;
    };
    let context = EngineContext {
        root: std::env::var_os("SBP_TEST_ENGINE_DIR").unwrap().into(),
        bootstrap: None,
    };
    let mut settings = Settings::default();
    settings.advanced.zapret.discord = true;
    settings.advanced.zapret.youtube = true;
    let profile = sbp_core::profiles::import_link(
        "vless://11111111-1111-4111-8111-111111111111@127.0.0.1:443?security=none",
    )
    .unwrap();
    let upstream = proxy::Endpoint {
        port,
        username: String::new(),
        password: String::new(),
    };
    let (router, mut compiled) =
        crate::routing::build(&profile, &settings, &upstream, &BTreeMap::new()).unwrap();
    let controller = Controller::for_policy(&mut compiled).await.unwrap();
    let mut engine = start_leaf(&context, &router, &settings, None, Some(controller.clone()))
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(8), async {
        while proxy::open_authenticated(&engine.endpoint).await.is_err() {
            engine.check_alive().unwrap();
            sleep(Duration::from_millis(40)).await;
        }
    })
    .await
    .unwrap();
    let _guard = watch(&settings, Some(controller.clone())).unwrap();
    let control = Router::new(controller, false).unwrap();
    let endpoint = &engine.endpoint;
    let socks = reqwest::Proxy::all(format!("socks5h://127.0.0.1:{}", endpoint.port))
        .unwrap()
        .basic_auth(&endpoint.username, &endpoint.password);
    let client = reqwest::Client::builder()
        .no_proxy()
        .proxy(socks)
        .timeout(Duration::from_secs(12))
        .build()
        .unwrap();
    sleep(Duration::from_secs(7)).await;
    println!("Winws running: {}", running());
    for (service, url, expected) in [
        (Service::Discord, "https://discord.com/api/v10/gateway", 200),
        (
            Service::YouTube,
            "https://www.youtube.com/generate_204",
            204,
        ),
        (
            Service::YouTube,
            "https://redirector.googlevideo.com/generate_204",
            204,
        ),
    ] {
        let response = control
            .api(reqwest::Method::GET, service.tag())
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap();
        let data: serde_json::Value = serde_json::from_slice(&response).unwrap();
        let current = data["now"].as_str().unwrap();
        println!("{} chose {current}", service.tag());
        assert!(running() || current == "proxy");
        let status = client.get(url).send().await.unwrap().status();
        println!("HTTPS: {}", status.as_u16());
        assert_eq!(status.as_u16(), expected);
    }
}
use crate::{EngineContext, proxy, start_leaf};
use sbp_core::{advanced::RouteRule, profiles::Engine};
use std::collections::BTreeMap;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

#[test]
fn opt_in_only_and_explicit_rules_win() {
    let mut settings = Settings::default();
    assert!(services(&settings).next().is_none());
    settings.advanced.zapret.youtube = true;
    settings.advanced.rules.push(RouteRule {
        kind: "domain".into(),
        value: "blocked.youtube.com".into(),
        action: "block".into(),
        ..Default::default()
    });
    settings.connection_mode = "vpn".into();
    let compiled = crate::windows_policy(&settings, &BTreeMap::new()).unwrap();
    assert_eq!(compiled.rules.len(), 2);
    assert_eq!(compiled.rules[0]["action"], "reject");
    assert_eq!(compiled.rules[1]["domain_suffix"], json!(YOUTUBE_DOMAINS));
    assert_eq!(compiled.outbounds.len(), 1);
    assert_eq!(compiled.outbounds[0]["default"], "tunnel");
    assert_eq!(compiled.outbounds[0]["interrupt_exist_connections"], true);
    assert_eq!(
        compiled.outbounds[0]["outbounds"],
        json!(["tunnel", "transport"])
    );
    settings.advanced.network.sniff = false;
    assert!(services(&settings).next().is_none());
    settings.advanced.network.sniff = true;
    for mode in ["global", "direct"] {
        settings.advanced.routing_mode = mode.into();
        let policy = crate::windows_policy(&settings, &BTreeMap::new()).unwrap();
        assert!(policy.outbounds.is_empty() && policy.rules.is_empty());
    }
    settings.advanced.routing_mode = "rules".into();
    settings.advanced.default_route = "direct".into();
    assert!(services(&settings).next().is_none());
}

// Both exits terminate on loopback. A marker from the actual CONNECT receiver
// distinguishes the route without accessing the public network.
async fn exit_server(marker: u8) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut request = Vec::new();
                while request.len() < 4096 && !request.ends_with(b"\r\n\r\n") {
                    let Ok(b) = stream.read_u8().await else {
                        return;
                    };
                    request.push(b);
                }
                assert!(request.starts_with(b"CONNECT "));
                stream
                    .write_all(b"HTTP/1.1 200 Connection established\r\n\r\n")
                    .await
                    .unwrap();
                stream.write_u8(marker).await.unwrap();
                let _ = stream.read_u8().await;
            });
        }
    });
    port
}

async fn stream_route(endpoint: &proxy::Endpoint, domain: &str) -> (u8, tokio::net::TcpStream) {
    let mut s = proxy::open_authenticated(endpoint).await.unwrap();
    let mut request = vec![5, 1, 0];
    request.extend(proxy::domain_address(domain, 443).unwrap());
    s.write_all(&request).await.unwrap();
    let mut reply = [0; 10];
    s.read_exact(&mut reply).await.unwrap();
    assert_eq!(reply[1], 0);
    s.write_u8(42).await.unwrap();
    (s.read_u8().await.unwrap(), s)
}

async fn route(endpoint: &proxy::Endpoint, domain: &str) -> u8 {
    stream_route(endpoint, domain).await.0
}

#[tokio::test]
#[ignore = "Requires packaged sing-box in SBP_TEST_ENGINE_DIR"]
async fn real_android_selectors_restore_the_selected_profile() {
    use crate::mobile_services;
    use sbp_core::services::{BUILTINS, ServiceRule, Services};
    use std::collections::BTreeMap;
    tokio::time::timeout(Duration::from_secs(30),async {
        let context=EngineContext{root: std::env::var_os("SBP_TEST_ENGINE_DIR").unwrap().into(),bootstrap:None};
        let mut services=Services::default();
        for id in BUILTINS {
            services.rules.push(ServiceRule{id:id.into(),mode:match id {
                "spotify"=>"profile","instagram"=>"byedpi",_=>"auto"
            }.into(),target:if id=="spotify"{"my-second-server"}else{""}.into(),..Default::default()});
        }
        services.rules.push(ServiceRule{id:"site_local".into(),domain:"sub.youtube.com".into(),mode:"direct".into(),target:String::new()});
        let mut outputs=BTreeMap::new();
        for (tag,marker) in [("proxy",b'P'),("direct",b'D'),("sbpm-byedpi",b'B'),("my-second-server",b'S')]{
            outputs.insert(tag.to_string(),json!({"type":"http","tag":tag,"server":"127.0.0.1","server_port":exit_server(marker).await}));
        }
        let mut policy=Compiled::default();
        mobile_services::append_routes(&services,&mut policy,&outputs).unwrap();
        policy.outbounds.push(outputs["proxy"].clone());
        let mut p=sbp_core::profiles::import_link("vless://11111111-1111-4111-8111-111111111111@127.0.0.1:443?security=none").unwrap();
        p.engine=Engine::SingBox;
        p.protocol="custom".into();
        p.config=json!({"outbounds":policy.outbounds,"route":{"rules":policy.rules,"final":"proxy"}});
        let mut controller=Controller::reserve(policy.labels).await.unwrap();
        controller.services=services.rules;
        let mut engine=start_leaf(&context,&p,&Settings::default(),None,Some(controller.clone())).await.unwrap();
        while proxy::open_authenticated(&engine.endpoint).await.is_err(){
            engine.check_alive().unwrap();
            sleep(Duration::from_millis(50)).await;
        }
        let ep=&engine.endpoint;
        assert_eq!(route(ep,"discord.com").await,b'P');
        assert_eq!(route(ep,"sub.youtube.com").await,b'D');
        assert_eq!(route(ep,"open.spotify.com").await,b'S');
        assert!(mobile_services::switch(&controller,"discord","direct").await);
        assert!(mobile_services::switch(&controller,"instagram","byedpi").await);
        assert_eq!(route(ep,"www.instagram.com").await,b'B');
        assert_eq!(route(ep,"www.youtube.com").await,b'P');
        let (marker,mut stream)=stream_route(ep,"cdn.discordapp.com").await;
        assert_eq!(marker,b'D');
        assert!(mobile_services::switch(&controller,"discord","proxy").await);
        assert!(!tokio::time::timeout(Duration::from_secs(2),stream.read_u8()).await.unwrap().is_ok());
        assert_eq!(route(ep,"www.discord.com").await,b'P');
        assert_eq!(route(ep,"www.instagram.com").await,b'B');
    }).await.unwrap()
}

#[tokio::test]
#[ignore = "Requires packaged sing-box in SBP_TEST_ENGINE_DIR"]
async fn real_router_switches_independent_services_and_restores_profile() {
    tokio::time::timeout(Duration::from_secs(20),async {
        for mode in ["proxy","vpn"] {
            let context=EngineContext{root: std::env::var_os("SBP_TEST_ENGINE_DIR").unwrap().into(),bootstrap:None};
            let mut settings = Settings { connection_mode: mode.into(), ..Settings::default() };
            settings.advanced.zapret.discord=true;
            settings.advanced.zapret.youtube=true;
            settings.advanced.network.sniff=mode=="vpn";
            let mut policy=Compiled::default();
            append_routes(&settings,&mut policy);
            let (profile,direct)=tags(mode=="vpn");
            for (tag,marker) in [(profile,b'P'),(direct,b'D')] {
                policy.outbounds.push(json!({"type":"http","tag":tag,"server":"127.0.0.1","server_port":exit_server(marker).await}));
            }
            let mut route_profile=sbp_core::profiles::import_link("vless://11111111-1111-4111-8111-111111111111@127.0.0.1:443?security=none").unwrap();
            route_profile.engine=Engine::SingBox;
            route_profile.protocol="custom".into();
            route_profile.config=json!({"outbounds":policy.outbounds,"route":{"rules":policy.rules,"final":profile}});
            let controller=Controller::reserve(policy.labels).await.unwrap();
            let router=Router::new(controller.clone(),mode=="vpn").unwrap();
            let mut engine=start_leaf(&context,&route_profile,&settings,None,Some(controller)).await.unwrap();
            while proxy::open_authenticated(&engine.endpoint).await.is_err(){
                engine.check_alive().unwrap();
                sleep(Duration::from_millis(40)).await;
            }
            let endpoint=&engine.endpoint;
            assert_eq!(route(endpoint,"discord.com").await,b'P');
            assert!(router.switch(Service::Discord,true).await);
            assert_eq!(route(endpoint,"cdn.discordapp.com").await,b'D');
            assert_eq!(route(endpoint,"notdiscord.com").await,b'P');
            assert_eq!(route(endpoint,"youtube.com").await,b'P');
            assert!(router.switch(Service::YouTube,true).await);
            let (exit, mut stream) = stream_route(endpoint, "video.googlevideo.com").await;
            assert_eq!(exit,b'D');
            assert!(router.video_in_progress().await);
            assert_eq!(route(endpoint,"mail.google.com").await,b'P');
            assert!(router.switch(Service::Discord,false).await);
            assert_eq!(route(endpoint,"discord.com").await,b'P');
            assert_eq!(route(endpoint,"www.youtube.com").await,b'D');
            assert!(router.switch(Service::YouTube,false).await);
            assert!(!tokio::time::timeout(Duration::from_secs(2),stream.read_u8()).await.unwrap().is_ok());
            assert_eq!(route(endpoint,"www.youtube.com").await,b'P');
        }
    }).await.unwrap()
}
