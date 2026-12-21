import {
  newDraft, defaultNetwork, defaultAdvanced,
  type ProfileDraft,
  type Subscription,
  type Library,
  type Profile,
  type Runtime,
  type Settings,
  type ZapretStatus,
} from "./api";
import { localServiceId, needsServiceProfile, services } from "./serviceRules";

const key = "sbp-interface-demo-v1";
const now = () => Math.floor(Date.now() / 1000);
const date = (days: number) =>
  new Date(Date.now() + days * 86400000).toISOString();
const emptyZapret = (): ZapretStatus => ({
  running: false, available: false, owned: false,
  auto_update: true, auto_vpn: false, update_error: null,
  version: "", latest: null, strategies: [], active_strategy: null,
  rules_changed: [], rules_restart: false, rules_error: null,
});
const disconnected = (): Runtime => ({
  mode: "vpn",
  session_active: false,
  state: "disconnected",
  profile_id: null,
  error: null,
  port: null,
  latency_ms: null,
  sent: 0,
  received: 0,
  switches: 0,
});
// Keep only the displayed name in the demo cache, never the subscription URL.
function demoFeedName(url: URL) {
  const clean = (text: string) => {
    const label = text.trim();
    if (!label || new TextEncoder().encode(label).length > 256 ||
        /:\/\/|[\p{Cc}\ufffd\u202a-\u202e\u2066-\u2069]/u.test(label)) return "";
    return label;
  };
  const fragment = url.hash.slice(1).replace(/^(?:name|title)=/, "");
  if (fragment && !/[&=#?]/.test(fragment) && !fragment.startsWith("/")) {
    try {
      const label = clean(decodeURIComponent(fragment));
      if (label) return label;
    } catch {
      // Ignore malformed escapes in the optional label.
    }
  }
  for (const [key, value] of url.searchParams) {
    if (key === "name" || key === "title") {
      const label = clean(value);
      if (label) return label;
    }
  }
  return "SUB";
}

function seed(): Library {
  const profiles: Profile[] = [];
  for (const [city, host] of [
    ["София", "sofia"],
    ["Франкфурт", "frankfurt"],
    ["Амстердам", "amsterdam"],
  ]) {
    for (const [protocol, label, engine, port] of [
      ["vless", "VLESS Reality", "xray", 443],
      ["amneziawg", "AmneziaWG", "amnezia_wg", 51820],
      ["bypass-telemost", "Telemost", "bypass", 443],
    ] as const) {
      profiles.push({
        id: `${host}-${protocol}`,
        name: `${city}: ${label}`,
        protocol,
        engine,
        server: `${host}.example.invalid`,
        server_label: city,
        transport:
          protocol === "vless"
            ? "xhttp"
            : protocol === "amneziawg"
              ? "udp"
              : "webrtc",
        tls:
          protocol === "vless"
            ? "reality"
            : protocol === "amneziawg"
              ? "none"
              : "dtls",
        port,
        group: "Основная",
        source: "demo-main",
        warnings: [],
      });
    }
  }
  for (const [id, name, protocol, group, source, warnings] of [
    ["vk", "Резерв: VK", "bypass-vk", "Whitelist", "demo-reserve", []],
    [
      "dion",
      "Резерв: DION",
      "bypass-dion",
      "Whitelist",
      "demo-reserve",
      ["Требуется авторизация провайдера"],
    ],
    ["trojan", "Личный: Trojan", "trojan", "Личные", null, []],
    ["socks", "Рабочий SOCKS5", "socks", "Личные", null, []],
    ["http", "HTTP-прокси для браузера", "http", "Личные", null, []],
    [
      "expired",
      "Архив: Стокгольм",
      "vless",
      "Архив",
      "demo-expired",
      ["Срок подписки истёк"],
    ],
    [
      "unavailable",
      "Токио: недоступный узел",
      "vless",
      "Тест ошибок",
      null,
      ["Узел недоступен"],
    ],
    [
      "long",
      "Нью-Йорк: резервный сервер с длинным названием для проверки таблицы",
      "vless",
      "Тест ошибок",
      null,
      [],
    ],
  ] as const) {
    profiles.push({
      id,
      name,
      protocol,
      engine: protocol.startsWith("bypass-") ? "bypass" : "xray",
      server: `${id}.example.invalid`,
      port: 443,
      group,
      source,
      warnings: [...warnings],
    });
  }
  return {
    profiles,
    selected: profiles[0].id,
    settings: {
      connection_mode: "vpn",
      proxy_port: 10808,
      auto_switch: false,
      theme: "dark",
      language: "ru",
      test_url: "https://www.gstatic.com/generate_204",
      dns: ["1.1.1.1", "8.8.8.8"],
      updates: { automatic: true, download_automatically: true },
    },
    subscriptions: [
      {
        id: "demo-main",
        name: "Основная",
        server: "sofia.example.invalid",
        expires_at: date(28),
        active: true,
        revision: 42,
        refreshed_at: now() - 90,
        error: null,
      },
      {
        id: "demo-reserve",
        name: "Whitelist: резерв",
        server: "frankfurt.example.invalid",
        expires_at: date(2),
        active: true,
        revision: 17,
        refreshed_at: now() - 3600,
        error: "subscription_network_failed",
      },
      {
        id: "demo-expired",
        name: "Архивная подписка",
        server: "stockholm.example.invalid",
        expires_at: date(-3),
        active: false,
        revision: 8,
        refreshed_at: now() - 86400,
        error: null,
      },
    ],
  };
}

// This backend never calls native IPC, starts an engine or sends network requests.
// Persist only synthetic summaries/settings, never imported credentials or URLs.
export class DemoBackend {
  private testResults = new Map<string, { kind: string; ok: boolean }>();
  private drafts = new Map<string, ProfileDraft>();
  private library = seed();
  private runtime = disconnected();
  private zapret = emptyZapret();
  editZapretRules(...files: string[]) {
    this.zapret.rules_changed = files;
    this.zapret.rules_restart = this.zapret.running && files.some(file =>
      file === "general-" + this.zapret.active_strategy + ".txt" ||
      (file === "Discord.txt" && this.zapret.active_discord) ||
      (file === "YouTube.txt" && this.zapret.active_youtube));
  }
  private serviceTested = false;
  private transitionAt = 0;
  private trafficAt = Date.now();
  private update = {
    state: "idle",
    version: "0.3.0",
    notes: "Демонстрация обновления: улучшения интерфейса и подключения.",
    downloaded: 0,
    total: 80 * 1048576,
    last_checked: 0,
    error: null,
  };
  private downloadAt = 0;
  constructor(private storage?: Pick<Storage, "getItem" | "setItem">) {
    try {
      const saved = JSON.parse(storage?.getItem(key) || "null");
      if (
        saved?.version === 1 &&
        Array.isArray(saved.library?.profiles) &&
        Array.isArray(saved.library?.subscriptions) &&
        saved.library?.settings
      )
        this.library = saved.library;
    } catch {
      /* A broken demo cache is safe to regenerate. */
    }
    // Migrate only known sample labels, never profiles added or renamed by a user.
    const samples = seed();
    const legacyGroups: Record<string, string> = {
      "SBP · Основная": "Основная",
      "Whitelist · Резерв": "Whitelist: резерв",
    };
    for (const profile of this.library.profiles) {
      const sample = samples.profiles.find(p => p.id === profile.id);
      if (sample && profile.name.replaceAll(" · ", ": ") === sample.name)
        profile.name = sample.name;
      if (sample && legacyGroups[profile.group]) profile.group = legacyGroups[profile.group];
    }
    for (const subscription of this.library.subscriptions) {
      if (samples.subscriptions.some(s => s.id === subscription.id) && legacyGroups[subscription.name])
        subscription.name = legacyGroups[subscription.name];
    }
  }
  private view() {
    const value = structuredClone(this.library);
    // Upgrade only synthetic metadata in an existing demo cache.
    for (const subscription of value.subscriptions) {
      if (subscription.id === "demo-main") {
        subscription.usage ||= {
          upload: 2 * 1073741824,
          download: 26 * 1073741824,
          total: 100 * 1073741824,
        };
        subscription.routing ||= [
          { kind: "geosite", value: "ru", action: "direct" },
        ];
      }
    }
    for (const p of value.profiles) {
      p.server_label ||= p.id.startsWith("sofia-")
        ? "София"
        : p.id.startsWith("frankfurt-")
          ? "Франкфурт"
          : p.id.startsWith("amsterdam-")
            ? "Амстердам"
            : p.server;
      if (p.source === "demo-reserve") p.server_label = "Франкфурт";
      if (p.id === "expired") p.server_label = "Стокгольм";
      p.transport ||= p.protocol.startsWith("bypass-")
        ? "webrtc"
        : ["wireguard", "amneziawg", "tuic", "hysteria2"].includes(p.protocol)
          ? "udp"
          : p.protocol === "vless"
            ? "xhttp"
            : "tcp";
      p.tls ||= p.protocol.startsWith("bypass-")
        ? "dtls"
        : p.protocol === "vless"
          ? "reality"
          : ["trojan", "tuic", "hysteria2", "anytls"].includes(p.protocol)
            ? "tls"
            : "none";
    }
    return value;
  }
  private save() {
    this.library.selected = this.library.profiles.some(
      (p) => p.id === this.library.selected,
    )
      ? this.library.selected
      : (this.library.profiles[0]?.id ?? null);
    if (
      this.runtime.profile_id &&
      this.runtime.profile_id !== localServiceId &&
      !this.library.profiles.some((p) => p.id === this.runtime.profile_id)
    )
      this.runtime = disconnected();
    try {
      this.storage?.setItem(
        key,
        JSON.stringify({ version: 1, library: this.library }),
      );
    } catch {
      /* Demo remains usable without browser storage. */
    }
    return this.view();
  }
  async call(
    command: string,
    args: Record<string, unknown> = {},
  ): Promise<unknown> {
    switch (command) {
      case "settings_defaults":
        return {
          ...seed().settings,
          connection_mode: "proxy", system_proxy: /Windows/i.test(navigator.userAgent),
          speed_test_url: "https://speed.cloudflare.com/__down?bytes=10000000",
          updates: { automatic: true, download_automatically: true, install_on_exit: false },
          advanced: { ...defaultAdvanced, network: { ...defaultNetwork },
            bypass_lan: false, block_ads: false, default_route: "proxy" },
        } satisfies Settings;
      case "initialize":
      case "library":
        return this.view();
      case "android_wifi":
        return true;
      case "android_local": {
        if (!args.enabled) return this.call("disconnect");
        if (this.runtime.session_active && this.runtime.profile_id !== localServiceId)
          throw new Error("service_busy");
        if (needsServiceProfile(this.library.settings.advanced?.services?.rules))
          throw new Error("local_requires_profile");
        this.runtime = {
          ...disconnected(), mode: "vpn", session_active: true,
          state: "connected", profile_id: localServiceId,
        };
        this.trafficAt = Date.now();
        return;
      }
      case "android_apps":
        return [
          { id: "org.telegram.messenger", name: "Telegram" },
          { id: "com.discord", name: "Discord" },
          { id: "com.android.chrome", name: "Chrome" },
          { id: "com.google.android.youtube", name: "YouTube" },
          { id: "com.spotify.music", name: "Spotify" },
        ];
      case "service_probe":
      case "service_status": {
        if (command === "service_probe") this.serviceTested = true;
        const config = this.library.settings.advanced?.services;
        const rules = config?.rules ?? [];
        const active = this.runtime.state === "connected";
        const local = this.runtime.profile_id === localServiceId;
        const ids = [...services.map(([id]) => id), ...rules.filter(rule => rule.domain).map(rule => rule.id)];
        return {
          network: config?.remember_wifi ? "Wi-Fi (сохранена)" : "Wi-Fi",
          active, local, checking: false,
          rows: ids.map((id, i) => {
            const mode = rules.find(r => r.id === id)?.mode;
            const tested = (this.serviceTested && !["block", "proxy", "profile"].includes(mode || "")
              && (mode !== "byedpi" || active)) || (active && (mode === "auto" || mode === "byedpi"));
            const reachable = i !== 2 && i !== 3;
            const route = mode === "auto" ? reachable ? "direct" : local ? "pending" : "proxy"
              : mode === "byedpi" && !reachable ? local ? "pending" : "proxy" : mode;
            return {
              id, route: active && route ? route : "off",
              reachable: tested ? reachable : null,
              latency_ms: tested && reachable ? 25 + i * 7 : null,
              direct_bytes: active && (route === "direct" || route === "byedpi") ? 725000 * (i + 1) : 0,
            };
          }),
        };
      }
      case "set_zapret_auto_update":
        this.zapret.auto_update = Boolean(args.enabled);
        return structuredClone(this.zapret);
      case "set_zapret_auto_vpn":
        this.zapret.auto_vpn = Boolean(args.enabled);
        return structuredClone(this.zapret);
      case "zapret_status":
        return structuredClone(this.zapret);
      case "uninstall_zapret": {
        if (this.zapret.running) throw new Error("zapret_stop_required");
        const { auto_update, auto_vpn } = this.zapret;
        this.zapret = { ...emptyZapret(), auto_update, auto_vpn };
        return structuredClone(this.zapret);
      }
      case "check_zapret_update":
        this.zapret.latest = "2.0.1";
        return structuredClone(this.zapret);
      case "repair_zapret_rules":
        if (!this.zapret.available) throw new Error("zapret_rules_unavailable");
        if (this.zapret.running) throw new Error("zapret_stop_first");
        this.zapret = { ...this.zapret, rules_changed: [], rules_restart: false, rules_error: null };
        return structuredClone(this.zapret);
      case "download_zapret":
        if (this.zapret.running) throw new Error("zapret_stop_first");
        this.zapret = {
          ...this.zapret, available: true, version: this.zapret.latest || "2.0.0",
          strategies: ["ALT1", "ALT2", "ALT12"], rules_changed: [], rules_restart: false, rules_error: null,
        };
        return structuredClone(this.zapret);
      case "open_zapret_folder":
        if (!this.zapret.available) throw new Error("zapret_download_failed");
        return;
      case "start_zapret":
        if (this.zapret.running) return structuredClone(this.zapret);
        if (!args.discord && !args.youtube) throw new Error("zapret_start_failed");
        if (!this.zapret.strategies.includes(String(args.strategy)))
          throw new Error("zapret_strategy_missing");
        this.zapret = {
          ...this.zapret, running: true, owned: true, rules_restart: false, active_strategy: String(args.strategy),
          active_discord: !!args.discord, active_youtube: !!args.youtube,
        };
        return structuredClone(this.zapret);
      case "stop_zapret":
        if (this.zapret.owned)
          this.zapret = { ...this.zapret, running: false, owned: false, rules_restart: false, active_strategy: null, active_discord: false, active_youtube: false };
        return structuredClone(this.zapret);
      case "profile_action": {
        const ids = args.ids as string[],
          action = String(args.action),
          list = this.library.profiles;
        if (action === "clone") {
          for (const p of list.filter((p) => ids.includes(p.id))) {
            const id = crypto.randomUUID();
            list.push({ ...p, id, source: null, name: p.name + " (копия)" });
            const d = this.drafts.get(p.id);
            if (d) this.drafts.set(id, { ...structuredClone(d), id });
          }
        } else if (action === "group") {
          for (const p of list)
            if (ids.includes(p.id)) p.group = String(args.value);
        } else if (action === "top" || action === "bottom")
          list.sort(
            (a, b) =>
              (Number(ids.includes(a.id)) - Number(ids.includes(b.id))) *
              (action === "top" ? -1 : 1),
          );
        else if (action === "up") {
          for (let i = 1; i < list.length; i++)
            if (ids.includes(list[i].id) && !ids.includes(list[i - 1].id))
              [list[i - 1], list[i]] = [list[i], list[i - 1]];
        } else if (action === "down") {
          for (let i = list.length - 2; i >= 0; i--)
            if (ids.includes(list[i].id) && !ids.includes(list[i + 1].id))
              [list[i], list[i + 1]] = [list[i + 1], list[i]];
        }
        return this.save();
      }
      case "test_profile": {
        await new Promise((r) => setTimeout(r, 300));
        const p = this.library.profiles.find((p) => p.id === args.id);
        if (!p) throw Error("profile_not_found");
        const ok = p.id !== "unavailable";
        const kind = String(args.kind);
        if (!args.background || ok) this.testResults.set(p.id, { kind, ok });
        return {
          kind,
          ok,
          latency_ms: ok ? 34 : null,
          mbps: ok && kind === "speed" ? 85.6 : null,
          bytes: kind === "speed" ? 10000000 : 0,
          error: ok ? null : "connection_probe_failed",
          tested_at: now(),
        };
      }
      case "cancel_profile_tests":
        return;
      case "profile_cleanup_candidates": {
        const ids = args.ids as string[],
          seen = new Set<string>();
        return this.library.profiles
          .filter((p) => ids.includes(p.id))
          .filter((p) => {
            if (args.kind === "failed") {
              const r = this.testResults.get(p.id);
              return r && !r.ok && r.kind !== "tcp";
            }
            const k = JSON.stringify([
              p.server,
              p.port,
              p.protocol,
              p.group,
              p.source,
            ]);
            if (seen.has(k)) return true;
            seen.add(k);
            return false;
          })
          .map((p) => p.id);
      }
      case "share_profile":
        return {
          text: "vless://00000000-0000-4000-8000-000000000001@demo.example.invalid:443#SBP",
          svg: null,
        };
      case "export_profiles":
        throw Error(
          "Экспорт реальных конфигураций доступен в обычном запуске приложения.",
        );
      case "select_profile":
        this.library.selected = String(args.id);
        this.save();
        return;
      case "clear_statistics":
        this.runtime.sent = 0;
        this.runtime.received = 0;
        return;
      case "save_settings":
        this.library.settings = structuredClone(args.settings as Settings);
        return this.save();
      case "remove_profiles":
        this.library.profiles = this.library.profiles.filter(
          (p) => !(args.ids as string[]).includes(p.id),
        );
        return this.save();
      case "get_profile": {
        const p = this.library.profiles.find((p) => p.id === args.id);
        if (!p) throw new Error("profile_not_found");
        return structuredClone({
          ...(this.drafts.get(p.id) ?? newDraft(p.protocol, p.group)),
          id: p.id,
          name: p.name,
          group: p.group,
          server: p.server,
          port: p.port,
        });
      }
      case "profile_configuration":
        return {
          ...structuredClone(args.draft as ProfileDraft),
          raw_outbound: JSON.stringify(
            { protocol: (args.draft as ProfileDraft).protocol, settings: {} },
            null,
            2,
          ),
        };
      case "validate_profile":
        throw new Error(
          "Проверка движком доступна в обычном запуске приложения.",
        );
      case "save_profile": {
        const draft = structuredClone(args.draft as ProfileDraft);
        if (!draft.name.trim() || !draft.group.trim())
          throw new Error("invalid_profile_name");
        const existing = this.library.profiles.find((p) => p.id === draft.id);
        const id =
          existing && !existing.source ? existing.id : crypto.randomUUID();
        draft.id = id;
        this.drafts.set(id, draft);
        this.library.profiles = this.library.profiles.filter(
          (p) => p.id !== id,
        );
        this.library.profiles.push({
          id,
          name: draft.name,
          group: draft.group,
          server: draft.server,
          port: draft.port,
          protocol: draft.protocol,
          engine: "demo",
          source: null,
          warnings: [],
        });
        this.library.selected = id;
        return this.save();
      }
      case "update_profile": {
        const p = this.library.profiles.find((p) => p.id === args.id);
        if (!p) throw new Error("profile_not_found");
        if (!String(args.name).trim() || !String(args.group).trim())
          throw new Error("invalid_profile_name");
        p.name = String(args.name).trim();
        p.group = String(args.group).trim();
        return this.save();
      }
      case "import_profiles": {
        const text = String(args.text ?? "").trim();
        if (!text) throw new Error("empty_import");
        const incoming = text.split(/\s+/).map((link) => {
          let url: URL;
          try {
            url = new URL(link);
          } catch {
            throw new Error("invalid_profile_link");
          }
          const protocol = url.protocol.slice(0, -1);
          if (
            ![
              "vless",
              "vmess",
              "trojan",
              "ss",
              "socks",
              "http",
              "https",
              "amneziawg",
            ].includes(protocol) ||
            !url.hostname
          )
            throw new Error("unsupported_protocol");
          return {
            id: crypto.randomUUID(),
            name:
              decodeURIComponent(url.hash.slice(1)) || `Импорт: ${protocol}`,
            protocol,
            engine: protocol === "amneziawg" ? "amnezia_wg" : "xray",
            server: "import.example.invalid",
            port: Number(url.port) || 443,
            group: String(args.group || "Личные"),
            source: null,
            warnings: ["Демопрофиль: подключение имитируется"],
          };
        });
        this.library.profiles.push(...incoming);
        return this.save();
      }
      case "connect_profile": {
        const p = this.library.profiles.find((p) => p.id === args.id);
        if (!p) throw new Error("profile_not_found");
        if (
          p.source &&
          !this.library.subscriptions.find(
            (s) =>
              s.id === p.source &&
              s.active &&
              Date.parse(s.expires_at) > Date.now(),
          )
        )
          throw new Error("subscription_expired");
        if (p.id === "unavailable" || p.id === "dion") {
          this.runtime = {
            ...disconnected(),
            state: "failed",
            error: "connection_probe_failed",
          };
          throw new Error("connection_probe_failed");
        }
        this.library.selected = p.id;
        this.save();
        const connectionSettings =
          (args.preview as Settings | undefined) ?? this.library.settings;
        this.runtime = {
          ...disconnected(),
          mode: connectionSettings.connection_mode,
          state: "connecting",
          session_active: true,
          profile_id: p.id,
          port: connectionSettings.proxy_port,
        };
        this.transitionAt = Date.now() + 900;
        return;
      }
      case "disconnect":
        this.runtime = disconnected();
        return;
      case "check_proxy_port": {
        const active_port = this.runtime.session_active ? this.runtime.port : null;
        return { status: active_port === args?.port ? "owned" : "free", active_port, auto_select: true };
      }
      case "runtime_status": {
        if (
          ["connecting", "switching"].includes(this.runtime.state) &&
          Date.now() >= this.transitionAt
        ) {
          this.runtime.state = "connected";
          this.runtime.latency_ms = 38;
          this.trafficAt = Date.now();
        }
        if (this.runtime.state === "connected") {
          const elapsed = Math.max(0, Date.now() - this.trafficAt) / 1000;
          this.runtime.received += Math.floor(elapsed * 215000);
          this.runtime.sent += Math.floor(elapsed * 24000);
          this.trafficAt = Date.now();
        }
        return structuredClone(this.runtime);
      }
      case "check_udp":
        return this.runtime.state === "connected";
      case "add_subscription": {
        let url: URL;
        try {
          url = new URL(String(args.url));
        } catch {
          throw new Error("invalid_subscription_path");
        }
        if (url.protocol !== "https:")
          throw new Error("invalid_subscription_path");
        const previous = this.library.subscriptions.find((s) => s.id === args.replaceId);
        if (args.replaceId && !previous) throw new Error("subscription_not_found");
        const id = previous?.id ?? crypto.randomUUID();
        const kind = url.pathname.endsWith("/manifest.json") ? "sbp" : "external";
        const demoLinkName = kind === "external" ? demoFeedName(url) : "Новая подписка";
        const preferences = previous?.preferences ?? { name: "", refresh_seconds: 0, use_proxy: false };
        const name = preferences.name.trim() || demoLinkName;
        const subscription: Subscription & { demoLinkName: string } = {
          kind,
          demoLinkName,
          preferences: { ...preferences, happ: !!args.happ },
          id,
          name,
          server: "subscription.example.invalid",
          expires_at: date(30),
          active: true,
          revision: 1,
          refreshed_at: now(),
          error: null,
        };
        if (previous) {
          Object.assign(previous, subscription);
          for (const profile of this.library.profiles) {
            if (profile.source === id) profile.group = name;
          }
        } else {
          this.library.subscriptions.push(subscription);
          this.library.profiles.push({
            ...seed().profiles[0],
            id: crypto.randomUUID(),
            source: id,
            group: name,
            name: "Новый сервер: VLESS",
          });
        }
        return this.save();
      }
      case "update_subscription_preferences": {
        const sub = this.library.subscriptions.find((s) => s.id === args.id);
        if (!sub) throw new Error("subscription_not_found");
        sub.preferences = args.preferences as NonNullable<
          typeof sub.preferences
        >;
        const fallback = "demoLinkName" in sub && typeof sub.demoLinkName === "string"
          ? sub.demoLinkName
          : sub.kind === "external" ? "SUB" : sub.name;
        sub.name = sub.preferences.name.trim() || fallback;
        for (const profile of this.library.profiles) {
          if (profile.source === sub.id) profile.group = sub.name;
        }
        return this.save();
      }
      case "refresh_subscription": {
        const s = this.library.subscriptions.find((s) => s.id === args.id);
        if (!s) throw new Error("subscription_not_found");
        s.refreshed_at = now();
        s.error = null;
        s.revision++;
        return this.save();
      }
      case "remove_subscription":
        this.library.subscriptions = this.library.subscriptions.filter(
          (s) => s.id !== args.id,
        );
        this.library.profiles = this.library.profiles.filter(
          (p) => p.source !== args.id,
        );
        return this.save();
      case "update_status": {
        if (this.update.state === "downloading") {
          this.update.downloaded = Math.min(
            this.update.total,
            Math.floor(
              ((Date.now() - this.downloadAt) / 3000) * this.update.total,
            ),
          );
          if (this.update.downloaded === this.update.total)
            this.update.state = "ready";
        }
        return { ...this.update };
      }
      case "check_update":
        this.update.state = "available";
        this.update.last_checked = now();
        return { ...this.update };
      case "download_update":
        this.downloadAt = Date.now();
        this.update.state = "downloading";
        this.update.downloaded = 0;
        return { ...this.update };
      case "install_update":
        this.update.state = "up_to_date";
        this.update.notes =
          "Демонстрация завершена. Файлы приложения не изменялись.";
        return;
      case "demo_scenario": {
        this.runtime = disconnected();
        this.zapret = emptyZapret();
        this.library = seed();
        switch (args.scenario) {
          case "empty":
            this.library.profiles = [];
            this.library.subscriptions = [];
            break;
          case "large": {
            const templates = this.library.profiles.slice(0, 9);
            this.library.profiles = Array.from({ length: 240 }, (_, i) => ({
              ...templates[i % templates.length],
              id: `large-${i}`,
              name: `${templates[i % templates.length].name}: ${String(i + 1).padStart(3, "0")}`,
            }));
            break;
          }
          case "connected":
            this.runtime = {
              ...disconnected(),
              state: "connected",
              session_active: true,
              profile_id: this.library.profiles[0].id,
              port: 10808,
              latency_ms: 38,
              sent: 21500000,
              received: 380000000,
            };
            this.trafficAt = Date.now();
            break;
          case "failover":
            this.runtime = {
              ...disconnected(),
              state: "switching",
              session_active: true,
              profile_id: this.library.profiles[3].id,
              port: 10808,
              switches: 1,
            };
            this.transitionAt = Date.now() + 2200;
            break;
          case "error":
            this.runtime = {
              ...disconnected(),
              state: "failed",
              error: "no_available_profile",
            };
            break;
        }
        this.update = {
          ...this.update,
          state: "idle",
          downloaded: 0,
          last_checked: 0,
          error: null,
        };
        return this.save();
      }
      default:
        throw new Error(
          `Демостенд: действие «${command}» пока не имитируется.`,
        );
    }
  }
}

export const demo = new DemoBackend(
  typeof window === "undefined" ? undefined : window.localStorage,
);
