//! Windows URL activations only prefill the subscription dialog. They never
//! fetch a URL, change certificate trust or connect a profile on their own.
use std::{collections::VecDeque, sync::Mutex};
use tauri::{Emitter, Manager, State};
use url::Url;

fn subscription_url(link: &str) -> Option<String> {
    let (action, query) = link.split_once('?')?;
    if link.len() > 8192
        || !(action.eq_ignore_ascii_case("sbp://import")
            || action.eq_ignore_ascii_case("sbp://import/"))
        || query.contains(['&', '#'])
        || !query.starts_with("url=")
    {
        return None;
    }

    // Decode once, preserving the subscription's own escapes, query and
    // optional SBP certificate pin. Reject malformed or ambiguous input before
    // URL parsers can silently strip whitespace or convert backslashes.
    let (_, value) = url::form_urlencoded::parse(query.as_bytes()).next()?;
    if !value.get(..8)?.eq_ignore_ascii_case("https://")
        || value.contains(['\\', '"', '\u{fffd}'])
        || value.chars().any(|c| {
            c.is_whitespace()
                || c.is_control()
                || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
        || value.split('%').skip(1).any(|s| {
            !s.get(..2)
                .is_some_and(|pair| pair.bytes().all(|b| b.is_ascii_hexdigit()))
        })
    {
        return None;
    }
    let authority = value[8..].split(['/', '?', '#']).next()?;
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    let target = Url::parse(&value).ok()?;
    if !target.has_host() || target.port() == Some(0) {
        return None;
    }
    // Use the ordinary importer's exact fragment and fingerprint rules.
    super::subscriptions::subscription_input(&value, "", &[]).ok()?;
    Some(value.into_owned())
}

// Keep short bursts of clicks across startup and open dialogs. Never persist
// subscription secrets or put them in the broadcast event.
#[derive(Default)]
pub struct PendingLinks(Mutex<VecDeque<String>>);

impl PendingLinks {
    pub fn at_launch() -> Self {
        let links = Self::default();
        links.enqueue(&std::env::args().collect::<Vec<_>>());
        links
    }

    fn enqueue(&self, args: &[String]) -> bool {
        let [_, flag, link] = args else { return false };
        if flag != "--import-subscription" {
            return false;
        }
        let Some(url) = subscription_url(link) else {
            return false;
        };
        let Ok(mut pending) = self.0.lock() else {
            return false;
        };
        if pending.len() >= 8 || pending.contains(&url) {
            return false;
        }
        pending.push_back(url);
        true
    }

    fn take(&self) -> Option<String> {
        self.0.lock().ok()?.pop_front()
    }
}

pub fn receive(app: &tauri::AppHandle, args: &[String]) {
    if app.state::<PendingLinks>().enqueue(args) {
        let _ = app.emit("subscription-link-pending", ());
    }
}

#[tauri::command]
pub fn take_subscription_link(links: State<'_, PendingLinks>) -> Option<String> {
    links.take()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encode(target: &str) -> String {
        let mut link = Url::parse("sbp://import").unwrap();
        link.query_pairs_mut().append_pair("url", target);
        link.to_string()
    }

    fn launch(target: &str) -> Vec<String> {
        vec![
            "sbp-app.exe".into(),
            "--import-subscription".into(),
            encode(target),
        ]
    }

    #[test]
    fn keeps_pins_and_provider_queries_exactly_once() {
        for target in [
            format!(
                "https://example.test:9443/linker/s/{}/manifest.json#sha256={}",
                "a".repeat(43),
                "f".repeat(64)
            ),
            "https://example.test/list?token=abc+123&format=Clash%20Meta".into(),
        ] {
            let link = encode(&target);
            assert_eq!(subscription_url(&link).as_ref(), Some(&target));
            let slash = link.replace("import?", "import/?");
            assert_eq!(subscription_url(&slash).as_ref(), Some(&target));
        }
    }

    #[test]
    fn rejects_other_actions_and_malformed_targets() {
        for raw in [
            "sbp://connect?url=https%3A%2F%2Fexample.test",
            "sbp://import?url=https://a.test&url=https://b.test",
            "sbp://import?url=https://a.test#ignored",
            "sbp://import?url=https://a.test/%FF",
            "sbp://import?url=https://a.test/%0Aextra",
            "sbp://import?url=https://a.test/%zz",
            "sbp://import?url=https%253A%252F%252Fa.test",
        ] {
            assert!(subscription_url(raw).is_none());
        }
        for target in [
            "http://example.test/file",
            "file:///C:/test",
            "https://user:pass@example.test/",
            "https:///example.test",
            "https://example.test:0/file",
            "https://example.test/#sha256=bad",
            "https://example.test/\" --argument",
            "https://example.test/\u{202e}reversed",
            &format!("https://example.test/{}", "a".repeat(8192)),
        ] {
            assert!(subscription_url(&encode(target)).is_none());
        }
    }

    #[test]
    fn activation_queue_ignores_duplicates_and_other_process_modes() {
        let pending = PendingLinks::default();
        let first = "https://one.test/a";
        let second = "https://two.test/b";
        let mut extra = launch(first);
        extra.push("--unexpected".into());
        assert!(!pending.enqueue(&extra));
        let mut guardian = launch(first);
        guardian[1] = "--sbp-system-proxy".into();
        assert!(!pending.enqueue(&guardian));
        assert!(pending.take().is_none());
        assert!(pending.enqueue(&launch(first)));
        assert!(!pending.enqueue(&launch(first)));
        assert!(pending.enqueue(&launch(second)));
        assert_eq!(pending.take().as_deref(), Some(first));
        assert_eq!(pending.take().as_deref(), Some(second));
        assert!(pending.take().is_none());
    }
}
