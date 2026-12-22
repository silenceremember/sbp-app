import { invoke, isTauri } from "@tauri-apps/api/core";
import { defaultProfileGroup } from "./profileGroups";

export const demoEnabled =
  import.meta.env.DEV && import.meta.env.VITE_SBP_DEMO === "1";
export const isAndroid =
  typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent);

export type Profile = {
  // Only present on a derived Premium row. The endpoint can change when issued.
  premium_country?: string;
  server_label?: string;
  protocol_hint?: string;
  transport?: string;
  tls?: string;
  id: string;
  name: string;
  protocol: string;
  engine: string;
  server: string;
  port: number;
  group: string;
  source: string | null;
  warnings: string[];
};
export type RouteCondition = {
  kind: string;
  values: string[];
  negate?: boolean;
};
export type RouteRule = {
  kind: string;
  value: string;
  action: string;
  id?: string;
  name?: string;
  disabled?: boolean;
  target?: string;
  conditions?: RouteCondition[];
};
export type ActiveConnection = {
  id: string;
  process: string;
  host: string;
  ip: string;
  port: number;
  network: string;
  upload: number;
  download: number;
  rule: string;
  rule_id: string;
  action: string;
  target: string;
};
export const defaultNetwork = {
  tun_mtu: 1280,
  tun_stack: "mixed",
  tun_auto_route: true,
  tun_strict_route: true,
  tun_ipv6: true,
  sniff: true,
  log_level: "warn",
  tls_fingerprint: "",
  proxy_bypass: "localhost;127.*;[::1]",
  proxy_bypass_local: true,
  lan_enabled: false,
  lan_port: 10809,
  lan_username: "",
  lan_password: "",
  dns_remote: "",
  dns_direct: "1.1.1.1",
  dns_bootstrap: "1.1.1.1",
  dns_hosts: "",
  dns_disable_cache: false,
  dns_block_https: false,
  auto_check_minutes: 0,
  test_timeout_secs: 20,
  speed_test_mib: 10,
};
export type NetworkSettings = typeof defaultNetwork;
export const defaultZapret = { discord: false, youtube: false, strategy: "ALT12" };
export type ZapretStatus = {
  running: boolean;
  available: boolean;
  owned: boolean;
  version: string;
  auto_update: boolean;
  auto_vpn: boolean;
  update_error: string | null;
  rules_changed?: string[];
  rules_restart?: boolean;
  rules_error?: string | null;
  strategies: string[];
  latest: string | null;
  active_strategy: string | null;
  active_discord?: boolean;
  active_youtube?: boolean;
};
export type ServiceRule = {
  id: string;
  domain: string;
  mode: "auto" | "direct" | "byedpi" | "proxy" | "block" | "profile";
  target: string;
};
export type ServiceSettings = {
  rules: ServiceRule[];
  apps: string[];
  app_mode: "all" | "include" | "exclude";
  remember_wifi: boolean;
};
export const defaultServices: ServiceSettings = {
  rules: [],
  apps: [],
  app_mode: "all",
  remember_wifi: false,
};
export type AndroidApp = { id: string; name: string };
export type ServiceRow = {
  id: string;
  route: "direct" | "byedpi" | "proxy" | "block" | "profile" | "pending" | "off";
  reachable: boolean | null;
  latency_ms: number | null;
  direct_bytes: number;
};
export type ServiceStatus = {
  network: string;
  active: boolean;
  local?: boolean;
  checking: boolean;
  rows: ServiceRow[];
};
export type AdvancedSettings = {
  services?: ServiceSettings;
  network?: NetworkSettings;
  zapret?: typeof defaultZapret;
  rules: RouteRule[];
  bypass_lan?: boolean;
  block_ads?: boolean;
  default_route?: "proxy" | "direct";
  routing_mode?: "rules" | "global" | "direct";
  dns_mode: string;
  dns_strategy: string;
  xray_template: string;
  singbox_template: string;
  hotkey_toggle: string;
  hotkey_show: string;
};
export const defaultAdvanced: AdvancedSettings = {
  rules: [],
  zapret: defaultZapret,
  routing_mode: "rules",
  dns_mode: "engine",
  dns_strategy: "prefer_ipv4",
  xray_template: "",
  singbox_template: "",
  hotkey_toggle: "",
  hotkey_show: "",
};
export type Settings = {
  advanced?: AdvancedSettings;
  updates: { automatic: boolean; download_automatically: boolean; install_on_exit?: boolean };
  connection_mode: "proxy" | "vpn";
  proxy_port: number;
  system_proxy?: boolean;
  speed_test_url?: string;
  auto_switch?: boolean;
  theme: string;
  language: string;
  test_url: string;
  dns: string[];
};
export type Library = {
  profiles: Profile[];
  settings: Settings;
  selected: string | null;
  subscriptions: Subscription[];
};
export type Subscription = {
  mirror_count?: number;
  last_authority?: string;
  using_mirror?: boolean;
  usage?: {
    upload: number | null;
    download: number | null;
    total: number | null;
  };
  routing?: RouteRule[];
  kind?: "sbp" | "external" | "premium";
  preferences?: {
    name: string;
    refresh_seconds: number;
    use_proxy: boolean;
    ignore_routing?: boolean;
    happ?: boolean;
  };
  id: string;
  name: string;
  server: string;
  expires_at: string;
  active: boolean;
  revision: number;
  refreshed_at: number;
  error: string | null;
};
export type Runtime = {
  route_targets?: {
    profile_id: string | null;
    state: string;
    error: string | null;
  }[];
  mode: string;
  session_active: boolean;
  state: string;
  profile_id: string | null;
  error: string | null;
  port: number | null;
  lan_port?: number | null;
  latency_ms: number | null;
  sent: number;
  received: number;
  switches: number;
};

export async function call<T>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  if (demoEnabled)
    return (await import("./demo")).demo.call(command, args) as Promise<T>;
  if (!isTauri())
    throw new Error(
      "Откройте SBP App как приложение. Браузерный просмотр не имеет доступа к профилям и VPN.",
    );
  return invoke<T>(command, args);
}

const errors: Record<string, string> = {
  invalid_service_rule: "Проверьте домен и маршрут в разделе «Сервисы».",
  local_requires_profile: "Для маршрута «Через сервер» и отдельного профиля нужен обычный режим. Измените правила или выберите профиль на вкладке «Профили».",
  invalid_service_target: "Выберите доступный профиль для сервиса.",
  invalid_service_app: "Проверьте список приложений для VPN в разделе «Сервисы».",
  android_wifi_permission: "Для распознавания Wi-Fi нужен доступ к местоположению. Разрешите его в настройках Android.",
  android_wifi_limit: "Сохранены правила для 64 сетей. Чтобы очистить список, выключите «Запоминать Wi-Fi» и сохраните настройки.",
  android_wifi_unavailable: "Не удалось определить сеть Wi-Fi. Проверьте подключение и доступ к местоположению.",
  android_apps_failed: "Не удалось загрузить список приложений. Повторите попытку.",
  already_connected: "Сначала отключите текущий профиль.",
  android_background_failed: "Не удалось запустить фоновую службу Android. Проверьте разрешения приложения.",
  android_vpn_status_failed: "Не удалось проверить состояние VPN в Android.",
  service_busy: "Проверка уже идёт. Дождитесь результата.",
  service_unavailable: "Не удалось проверить сервисы. Проверьте сеть и повторите попытку.",
  zapret_auto_vpn: "Zapret не смог подключиться напрямую. SBP запускает выбранный профиль для системы.",
  zapret_auto_failed: "Не удалось запустить резервный профиль для Zapret. Проверьте профиль и разрешения Windows.",
  zapret_auto_local_optional: "Автоматическое подключение VPN для Zapret недоступно в режиме ручного локального прокси.",
  zapret_auto_direct: "SBP не запустил VPN для Zapret. В маршрутизации выбран прямой доступ по умолчанию.",
  zapret_discord_direct: "Discord доступен напрямую. Новые соединения пойдут без VPN.",
  zapret_discord_proxy: "Discord не отвечает напрямую. Новые соединения пойдут через выбранный профиль.",
  zapret_youtube_direct: "YouTube доступен напрямую. Новые соединения пойдут без VPN.",
  zapret_youtube_proxy: "YouTube не отвечает напрямую. Новые соединения пойдут через выбранный профиль.",
  zapret_waiting: "Zapret ожидает запуска. Откройте вкладку «Zapret» в настройках.",
  zapret_update_failed: "Не удалось проверить обновления Zapret. Проверьте доступ к GitHub и повторите попытку.",
  zapret_incompatible: "Эта версия Zapret несовместима с SBP App. Проверьте обновления приложения.",
  zapret_stop_first: "Сначала остановите Zapret, затем повторите действие.",
  zapret_stop_required: "Zapret всё ещё работает. Остановите его в программе, которая его запустила, и повторите удаление.",
  zapret_remove_failed: "Не удалось удалить Zapret. Закройте открытые файлы Zapret и проверьте права на запись в его папку.",
  zapret_busy: "Zapret занят или его состояние изменилось. Повторите попытку.",
  zapret_strategy_missing: "В установленной версии Zapret нет этой стратегии. Выберите другую на вкладке «Zapret».",
  zapret_control_failed: "Не удалось переключить маршрут Zapret. Проверьте подключение.",
  zapret_download_failed: "Не удалось загрузить Zapret. Проверьте доступ к GitHub и повторите попытку.",
  zapret_rules_invalid: "Zapret не может применить правила. Проверьте формат файлов или верните исходные правила.",
  zapret_rules_unavailable: "Не удалось прочитать правила Zapret. Проверьте доступ к папке правил.",
  zapret_rules_busy: "Файлы правил Zapret заняты. Завершите редактирование и повторите попытку.",
  zapret_rules_modified: "Правила Zapret изменились. Проверьте обновления ещё раз.",
  zapret_rules_backup_failed: "Не удалось сохранить копию правил Zapret. Проверьте место на диске и права на запись.",
  zapret_package_invalid: "Загруженный пакет Zapret не прошёл проверку. Запуск отменён.",
  zapret_start_failed: "Не удалось запустить Zapret. Проверьте права администратора и повторите попытку.",
  zapret_cancelled: "Запуск Zapret отменён.",
  invalid_import_link: "В ссылке нет корректного адреса подписки. Вставьте исходную ссылку HTTPS.",
  probe_fallback: "Проверка HTTPS на втором сайте через тот же профиль",
  proxy_busy: "Достигнут лимит одновременных запросов к прокси",
  proxy_upstream_failed: "Локальному прокси не удалось передать запрос движку",
  proxy_handshake_timeout: "Истекло время согласования с локальным прокси",
  proxy_port_changed: "Порт занят. SBP выбрал свободный. В приложениях с ручным прокси включите системные настройки",
  listener_ready: "Локальный прокси готов",
  engine_starting: "Запуск движка",
  room_start_retry: "Нет ответа. Повторный вход в ту же комнату.",
  room_dns_failed: "DNS не вернул адрес сервиса для входа в комнату.",
  telemost_signal_failed: "Не удалось связаться с сервером сигнализации Телемоста.",
  telemost_media_failed: "Не удалось открыть медиаканал Телемоста.",
  telemost_room_rejected: "Телемост отклонил запрос на вход в комнату.",
  telemost_network_failed: "Нет ответа от сервера Телемоста при входе в комнату.",
  vpn_adapter_not_ready: "Windows не успела назначить адрес VPN-адаптеру.",
  vpn_shutdown_failed: "Не получено подтверждение закрытия VPN-адаптера Windows.",
  vpn_route_amnezia: "Windows направляет трафик к серверу через Amnezia. Отключите VPN в Amnezia и повторите подключение.",
  vpn_route_other: "Windows направляет трафик к серверу через другой VPN. Отключите его и повторите подключение.",
  vpn_amnezia_active: "Туннель Amnezia активен. Если в обоих приложениях выбран один профиль AWG, отключите его в Amnezia.",
  vpn_tunnel_active: "Другой VPN может помешать режиму «VPN устройства». Отключите его и повторите подключение.",
  vpn_amnezia_service: "Служба туннеля Amnezia запущена, активный адаптер не найден. Проверьте в Amnezia, отключён ли VPN.",
  vpn_amnezia_background: "Amnezia работает в фоне. Активный туннель не обнаружен. Если связь оборвалась, проверьте KillSwitch и отключите VPN в самой Amnezia.",
  vpn_route_missing: "Windows не нашла маршрут к серверу. Проверьте подключение к сети и повторите попытку.",
  vpn_dns_amnezia: "Маршрут к начальному DNS-серверу проходит через Amnezia. Отключите VPN в Amnezia и повторите подключение.",
  vpn_check_unavailable: "Не удалось проверить конфликты VPN. Проверьте, не подключён ли другой VPN.",
  telemost_waiting: "Телемост не подтвердил допуск из комнаты ожидания.",
  probe_started: "Проверка HTTPS",
  xhttp_listener_timeout: "Локальный прокси XHTTP не успел запуститься",
  xhttp_probe_retry: "Повторная проверка HTTPS на том же профиле XHTTP",
  xhttp_restart: "Нет ответа по HTTPS. Повторно запускаю Xray с тем же профилем",
  xhttp_probe_timeout: "Профиль XHTTP не ответил на повторную проверку HTTPS",
  probe_ok: "Проверка HTTPS пройдена",
  probe_timeout: "Истекло время проверки HTTPS",
  probe_http_status: "Сервер проверки вернул неожиданный статус",
  probe_connect_failed: "Не удалось подключиться к серверу проверки HTTPS",
  probe_tls_failed: "Ошибка TLS при проверке HTTPS",
  probe_transport_failed: "Ошибка передачи данных при проверке HTTPS",
  health_check_failed: "Проверка связи не удалась, подключение сохранено",
  health_restored: "Связь восстановлена",
  system_proxy_activated: "Системный прокси включён",
  tun_peer_dns_ready: "Адрес VPN-сервера определён до запуска туннеля",
  tun_peer_dns_failed: "Не удалось определить адрес VPN-сервера. Проверьте DNS и повторите подключение.",
  tun_ready: "Интерфейс TUN готов",
  tun_dns_ipv4_only: "В сети нет маршрута IPv6. DNS в TUN выдаёт только IPv4.",
  tun_external_proxy: "В Windows включён другой системный прокси. Отключите его, чтобы браузер использовал выбранный VPN и правила приложений.",
  tun_dns_reset: "DNS-подключения обновлены для нового маршрута",
  vpn_control_failed: "Потеряна связь с модулем TUN.",
  vpn_peer_route_failed: "Windows не смогла настроить маршрут до VPN-сервера. Подключение остановлено.",
  subscription_refresh_failed: "Не удалось обновить подписку",
  profile_in_routing_rule:
    "Профиль назначен выходом правила. Сначала измените или удалите это правило.",
  routing_target_not_found:
    "Сервер из правила не найден. Выберите другой выход или отключите правило.",
  too_many_routing_targets:
    "Одновременно можно назначить до 16 разных выходов.",
  connections_unavailable:
    "Список соединений пока недоступен. Дождитесь запуска движка.",
  connections_too_many: "Слишком большой список соединений.",
  connection_changed:
    "Подключение изменилось во время проверки. Повторите диагностику.",
  not_connected: "Сначала подключите VPN или прокси.",
  tls_certificate_failed: "Сертификат TLS не прошёл проверку.",
  tls_handshake_failed: "Не удалось согласовать TLS-соединение.",
  authentication_failed: "Сервер отклонил учётные данные.",
  dns_lookup_failed: "Движок не смог разрешить имя через DNS.",
  connection_refused: "Сервер отказал в соединении.",
  connection_timeout: "Истекло время ожидания соединения.",
  network_unreachable: "Сеть недоступна.",
  engine_configuration_failed: "Движок отклонил конфигурацию.",
  engine_failure: "Движок сообщил об ошибке подключения.",
  invalid_clash_config: "Некорректная конфигурация Clash.",
  clash_remote_providers_unsupported:
    "Clash содержит внешние providers. Нужна подписка с включёнными узлами и правилами.",
  clash_option_unsupported:
    "В Clash есть параметры, которые пока нельзя перенести в sing-box без изменения поведения.",
  clash_protocol_unsupported:
    "Этот протокол Clash пока не поддерживается импортом.",
  clash_transport_unsupported:
    "Этот транспорт Clash пока не поддерживается импортом.",
  clash_group_unsupported:
    "Импорт Clash поддерживает группы select и url-test с перечисленными узлами.",
  clash_rule_unsupported:
    "В Clash есть неподдерживаемое правило маршрутизации.",
  clash_dns_unsupported:
    "У этой Clash-конфигурации собственная DNS-политика. Автоматический перенос пока недоступен.",
  invalid_subscription_routing:
    "Сервер передал некорректные правила маршрутизации.",
  unsupported_subscription_routing:
    "Формат серверных правил пока не поддерживается. Предыдущая подписка сохранена.",
  invalid_selection: "Выберите профили.",
  profile_in_composition:
    "Профиль входит в группу или цепочку. Сначала уберите из неё профиль или удалите их вместе.",
  invalid_profile_archive: "Некорректный архив профилей SBP.",
  test_route_unverified: isAndroid
    ? "Замер пропущен. Сеть изменилась или нет прямого подключения. Проверьте сеть и отключите сторонний VPN, если он включён."
    : "Замер пропущен. Для этого сервера нельзя подтвердить прямой маршрут. Отключите другой VPN и повторите проверку.",
  tcp_test_not_applicable:
    "TCP-тест неприменим к этому профилю. Используйте реальную задержку.",
  tcp_test_failed: "TCP-соединение не установлено за 5 секунд.",
  speed_test_failed: "Не удалось загрузить данные через профиль.",
  speed_test_too_small: "Сервер отдал меньше 64 КБ. Скорость не рассчитана.",
  profile_test_busy: "Уже выполняется тест профиля.",
  profile_test_in_use: "Профиль уже используется. Отключите его перед отдельной проверкой.",
  profile_test_no_response: "Нет ответа на текущую проверку HTTPS. Повторите попытку позже.",
  test_cancelled: "Проверка остановлена.",
  test_timeout: "Истекло время проверки.",
  engine_job_failed:
    "Не удалось привязать движок к процессу SBP App. Перезапустите приложение.",
  system_proxy_failed: "Не удалось применить системный прокси Windows.",
  system_proxy_restore_failed: "Не удалось вернуть предыдущий системный прокси Windows. Проверьте параметры прокси в Windows.",
  system_proxy_replaced: "Другое приложение сменило системный прокси. Отключите в нём управление прокси и подключитесь заново.",
  system_proxy_guardian_exited: "Прерван контроль системного прокси Windows. Проверьте параметры прокси.",
  vpn_helper_exited: "Потеряно соединение с VPN-адаптером Windows. Подключитесь заново.",
  invalid_routing_mode: "Неизвестный режим маршрутизации.",

  invalid_test_url: "Для проверки подключения и скорости укажите адрес HTTPS.",
  invalid_port: "Порт должен быть от 1 до 65535.",
  invalid_wireguard_config:
    "Проверьте конфигурацию WireGuard: Interface, Peer, ключи, адрес и Endpoint.",
  missing_wireguard_address:
    "Укажите адрес интерфейса WireGuard с маской, например 10.0.0.2/32.",
  missing_outbounds:
    "В JSON нет исходящих подключений outbounds или endpoints.",
  config_engine_mismatch:
    "Движок или протокол не соответствует JSON-конфигурации.",
  unsupported_xray_transport:
    "Этот транспорт Xray не поддерживается формой. Используйте JSON-редактор.",
  missing_reality_public_key: "Укажите публичный ключ Reality.",
  invalid_xhttp_extra: "Поле XHTTP extra должно содержать корректный JSON.",
  unsupported_bypass_provider: "Провайдер подключения не поддерживается.",
  invalid_bypass_parameter: "В параметрах подключения найдено неподдерживаемое поле.",
  subscription_method_mismatch:
    "Протокол профиля не совпадает с данными подписки.",
  update_subscription_required:
    "В этой сборке источник обновлений недоступен.",
  update_server_unavailable:
    "Сервер обновлений недоступен. Повторите проверку позже.",
  update_signature_invalid:
    "Подпись обновления не совпадает. Установка отменена.",
  update_hash_mismatch: "Файл обновления повреждён. Загрузите его заново.",
  update_rollback_rejected: "Установка более старой версии заблокирована.",
  update_manifest_expired:
    "Список обновлений устарел. Повторите проверку позже.",
  update_target_unavailable:
    "Обновление для этого устройства пока не опубликовано.",
  update_install_failed:
    "Установить обновление не удалось. Проверьте обновления и повторите установку.",
  update_download_failed:
    "Не удалось загрузить обновление. Повторите загрузку.",
  android_update_install_permission_required:
    "Разрешите SBP App устанавливать обновления в открывшемся системном окне, затем нажмите «Установить обновление» ещё раз.",
  vpn_elevation_denied:
    "Для VPN требуется разрешение Windows. Подтвердите запрос управления учётными записями.",
  vpn_engine_not_installed: "В этой сборке отсутствует системный VPN-движок.",
  vpn_start_failed: "Не удалось запустить системный VPN.",
  android_vpn_start_failed:
    "Не удалось включить VPN. Разрешите подключение в системном окне Android.",
  invalid_routing_rule: "Проверьте домен, CIDR или порт правила маршрутизации.",
  invalid_hotkey:
    "Не удалось прочитать сочетание клавиш. Пример: Control+Alt+S.",
  duplicate_hotkey: "Для разных действий нужны разные сочетания клавиш.",
  hotkey_registration_failed:
    "Сочетание уже занято другой программой или недоступно. Выберите другое.",
  reserved_template_tag:
    "Имена proxy, local и sbp-upstream зарезервированы приложением.",
  invalid_backup: "Это не совместимая резервная копия SBP App.",
  backup_failed:
    "Не удалось записать резервную копию. Проверьте папку и права доступа.",
  windows_action_failed:
    "Windows не выполнила действие. Проверьте разрешение администратора.",
  desktop_only: "Эта функция доступна в PC-версии.",
  subscription_proxy_not_connected:
    "Сначала подключите VPN или локальный прокси для обновления через него.",
  invalid_subscription_preferences:
    "Интервал обновления должен быть от 30 секунд до 24 часов.",
  session_refresh_denied: "Соединение закрыто. Сервер отказал в обновлении подписки. Проверьте доступ по ссылке.",
  session_subscription_inactive: "Соединение закрыто. Сервер сообщил, что подписка отключена.",
  session_subscription_expired: "Соединение закрыто. Срок подписки истёк. Обновите её после продления.",
  session_profile_withdrawn: "Соединение закрыто. Прежнего профиля больше нет в списке. Выберите доступный профиль.",
  session_profile_unavailable: "Соединение закрыто. Один из профилей маршрута недоступен. Проверьте подписки и правила.",
  session_refresh_replan_failed: "Соединение закрыто. После обновления подписки SBP не смог заново запустить маршрут.",
  subscription_expired: "Подписка отключена или истёк срок её действия.",
  profile_not_found: "Профиль больше недоступен. Выберите другой профиль.",
  subscription_access_denied:
    "Доступ к подписке отозван. Её подключения отключены.",
  invalid_subscription_url: "Вставьте полную ссылку на подписку.",
  subscription_html_response: "Вместо профилей получена веб-страница. Проверьте, что скопировали ссылку на подписку.",
  unsupported_happ_subscription: "SBP не открывает зашифрованные ключи Happ. Запросите у провайдера обычную ссылку HTTPS.",
  invalid_subscription_bundle: "Не удалось прочитать файл .sbp. Запросите новую копию подписки.",
  import_too_large: "Размер файла подписки не должен превышать 8 МиБ.",
  subscription_not_found: "Подписки уже нет в списке.",
  subscription_already_exists: "Эта подписка уже есть в списке.",
  subscription_device_mismatch: "Это другое устройство. Добавьте его как отдельную подписку.",
  subscription_in_use: "Сначала отключитесь от этой подписки, затем повторите замену.",
  subscription_replacement_denied: "Не удалось проверить новую ссылку. Прежняя подписка сохранена.",
  subscription_file_revoked: "Доступ был отключён. Обновите подписку с сервера для проверки продления.",
  invalid_subscription_profile: "Не удалось прочитать один из профилей подписки.",
  subscription_revision_rollback: "Эта копия подписки устарела. Сохранена более новая версия.",
  profile_generation_rollback: "В подписке устаревшие ключи. Сохранены действующие профили.",
  invalid_subscription_mirror: "Проверьте резервные адреса. Скопируйте ссылку целиком.",
  subscription_mirrors_unavailable: "Не удалось получить подписку ни с одной панели. Проверьте сеть и повторите попытку.",
  invalid_subscription_path: "Проверьте ссылку. Возможно, скопирована только её часть.",
  invalid_subscription_token: "Ссылка неполная или повреждена. Скопируйте её заново.",
  subscription_requires_https: "Ссылка на подписку должна начинаться с https://",
  subscription_certificate_required:
    "Не удалось подтвердить адрес сервера подписки. Проверьте ссылку.",
  subscription_certificate_mismatch:
    "Сертификат сервера изменился. Уточните у владельца, менял ли он сертификат.",
  subscription_network_failed:
    "Сервер подписки не отвечает. Проверьте доступ к сети и повторите попытку.",
  subscription_server_unavailable:
    "Сервер подписки временно недоступен. Повторим обновление автоматически.",
  invalid_certificate_pin:
    "В ссылке неверные данные сертификата. Скопируйте её заново.",
  settings_protection_failed:
    "Не удалось прочитать сохранённые настройки с помощью защиты устройства.",
  settings_read_failed:
    "Не удалось прочитать настройки. Проверьте доступ к папке приложения.",
  settings_invalid_content:
    "Файл настроек повреждён. Исходный файл сохранён без изменений.",
  settings_directory_failed:
    "Не удалось создать папку настроек. Проверьте права записи.",
  settings_too_large:
    "Слишком большой объём настроек и профилей. Изменения не сохранены.",
  settings_loading: "Настройки ещё загружаются.",
  settings_write_failed:
    "Не удалось сохранить настройки. Проверьте доступ к папке приложения.",
  settings_commit_failed: "Не удалось записать настройки. Изменения отменены.",
  empty_import: "Вставьте ссылку или конфигурацию.",
  unsupported_protocol: "Неизвестный формат ссылки.",
  invalid_profile_link: "Не удалось прочитать ссылку. Проверьте её целиком.",
  amnezia_subscription_key:
    "Вставьте ключ Amnezia Premium версии 2 в поле «Добавить подписку». Для отдельного профиля импортируйте файл .conf.",
  invalid_premium_key: "Проверьте ключ Amnezia Premium. Скопируйте его целиком из письма или кабинета.",
  premium_gateway_not_configured: "Не удалось получить доступ к Amnezia Premium. Обновите приложение и повторите попытку.",
  premium_input: "Проверьте ключ подписки и выбранную локацию.",
  premium_gateway_key: "Прямое подключение недоступно. Откройте кабинет Amnezia.",
  premium_timeout: "Сервер Amnezia не ответил вовремя. Повторите запрос или выберите страну с сохранённым профилем.",
  premium_network: "Не удалось связаться с Amnezia. Проверьте подключение к интернету.",
  premium_response: "Не удалось обработать ответ Amnezia. Откройте кабинет и проверьте подписку.",
  premium_auth: "Amnezia не приняла ключ. Проверьте его в личном кабинете.",
  premium_expired: "Срок подписки закончился. Проверьте подписку в кабинете Amnezia.",
  premium_limit: "Нет свободных подключений. В меню подписки откройте «Устройства» и отключите ненужное.",
  premium_inactive: "Устройство больше не привязано. Выберите локацию в Amnezia Premium, чтобы подключить это устройство заново.",
  premium_rate_limit: "Слишком много запросов. Повторите попытку позже.",
  premium_not_found: "Запись уже недоступна. Обновите список устройств.",
  premium_verification: "Amnezia требует подтверждения. Откройте кабинет.",
  premium_update: "Для этой операции требуется обновить клиент.",
  premium_rejected: "Amnezia отклонила запрос. Проверьте подписку в кабинете.",
  premium_no_account: "Сначала добавьте ключ Amnezia Premium.",
  premium_storage: "Не удалось открыть сохранённую подписку на этом устройстве.",
  premium_unavailable: "Не удалось запустить модуль Amnezia. Откройте кабинет или переустановите приложение.",
  premium_test_active: "Сначала отключите Amnezia Premium. Проверка других стран может прервать текущее соединение.",
  premium_test_restore: "Не удалось обновить профиль исходной страны. Подключитесь к ней ещё раз.",
  premium_active: "Сначала отключите активное подключение Amnezia Premium.",
  premium_local_endpoint: "Amnezia вернула локальный адрес без удалённого сервера. Выберите другую локацию или обновите конфигурацию в меню Premium.",
  premium_location: "Обновите список локаций Amnezia и выберите доступный протокол.",
  premium_changed: "Список устройств изменился. Обновите его перед отключением.",
  premium_replace_required: "На устройстве уже есть ключ Premium. Чтобы сменить подписку, откройте меню Amnezia Premium и выберите «Забыть ключ».",
  premium_share_failed: "Не удалось передать ключ. Откройте SBP App и повторите попытку.",
  premium_share_qr_limit: "Ключ слишком длинный для QR-кода. Сохраните файл .vpn или скопируйте ключ.",
  premium_share_save: "Не удалось сохранить ключ. Выберите новое имя файла с расширением .vpn и доступную папку.",
  premium_busy: "Дождитесь завершения предыдущей операции Amnezia.",
  premium_dashboard_unavailable: "Не удалось открыть кабинет Amnezia. Проверьте подключение или выберите готовый файл .conf.",
  invalid_premium_profile: "Не удалось прочитать профиль Amnezia. Обновите подписку или проверьте файл конфигурации.",
  premium_download_failed: "Загрузка прервалась. Скачайте профиль ещё раз.",
  premium_desktop_only: "Откройте Amnezia Premium в приложении SBP для Windows.",
  premium_profile_expired: "Обновите конфигурацию в меню Amnezia Premium или выберите файл профиля повторно.",
  premium_profile_pending: "Сначала добавьте или отмените предыдущий профиль.",
  premium_profile_duplicate: "Такой профиль уже есть на этом устройстве.",
  invalid_base64: "Это не ссылка, конфигурация или подписка в Base64.",
  engine_not_installed: "Нужный движок отсутствует в этой сборке.",
  xray_assets_unavailable: "Не удалось подготовить базы GeoIP и GeoSite. Освободите место и перезапустите SBP.",
  engine_exited: "Движок завершил работу. Проверьте профиль и журнал подключения.",
  transport_join_failed: "Не удалось войти в комнату. Проверьте ссылку и доступность сервиса.",
  bitrix_call_inactive: "Битрикс не видит активного звонка. Организатор должен запустить конференцию.",
  bitrix_call_ended: "Сеанс Битрикс завершён. Подключитесь повторно.",
  bitrix_invalid_link: "Некорректная ссылка на конференцию Битрикс.",
  bitrix_network_timeout: "Битрикс не ответил вовремя.",
  bitrix_network_failed: "Не удалось установить сетевое соединение с Битрикс.",
  bitrix_signal_failed: "Битрикс прервал соединение при установке звонка.",
  bitrix_media_failed: "Не удалось запустить передачу данных в звонке Битрикс.",
  bitrix_guest_failed: "Не удалось войти в конференцию Битрикс как гость.",
  bitrix_room_assignment_failed: "Битрикс не выдал параметры медиасервера для этой комнаты.",
  bitrix_conference_unavailable: "Не удалось получить данные конференции Битрикс. Проверьте ссылку и доступ к комнате.",
  transport_captcha_required: "Для входа в комнату сервис запросил проверку CAPTCHA.",
  connection_probe_failed:
    "Профиль не прошёл проверку доступа в интернет. Повторите попытку или выберите другой сервер.",
  no_available_profile:
    "Ни один профиль выбранной группы не прошёл проверку подключения.",
  invalid_proxy_port: "Порт прокси должен быть от 1024 до 65535.",
  proxy_port_unavailable:
    "Не удалось открыть локальный порт. Выберите свободный порт для SOCKS5 и HTTP в основных настройках.",
  invalid_lan_proxy:
    "Для LAN нужен отдельный порт от 1024, логин без двоеточия и пароль (до 255 байт каждый).",
  lan_port_unavailable: "Порт LAN-прокси занят или недоступен.",
  invalid_tun_settings: "Проверьте MTU (от 1280 до 9000) и сетевой стек TUN.",
  invalid_engine_settings: "Недопустимый уровень журнала или TLS fingerprint.",
  invalid_auto_check_interval: "Выберите интервал автопроверки профилей в основных настройках.",
  invalid_test_limits: "Таймаут: от 3 до 120 секунд. Объём проверки: от 1 до 100 МиБ.",
  invalid_proxy_bypass:
    "Исключения прокси: адреса через точку с запятой, без переносов строк.",
  invalid_dns_hosts:
    "Hosts: домен и IP-адреса через пробел, одна запись на строку.",
  invalid_dns: "Укажите от 1 до 8 IP-адресов DNS.",
  engine_validation_failed:
    "Движок отклонил конфигурацию. Проверьте обязательные поля и параметры транспорта.",
  engine_validation_timeout: "Движок не завершил проверку за 15 секунд.",
  invalid_uuid: "UUID должен иметь вид xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx.",
  invalid_json: "Ошибка в JSON-конфигурации.",
  invalid_server: "Укажите адрес сервера и порт от 1 до 65535.",
  missing_identity: "Заполните учётные данные протокола.",
  invalid_wireguard_key: "Ключ WireGuard должен содержать 32 байта в Base64.",
  invalid_profile_name: "Заполните название профиля и группу.",
  invalid_composition_members: "Выберите от 1 до 32 разных участников.",
  composition_cycle_or_too_large:
    "В группе или цепочке обнаружен цикл либо слишком много вложенных участников.",
  composition_member_missing:
    "Один из участников удалён. Измените состав группы или цепочки.",
  chain_hop_not_supported:
    "Whitelist Bypass и произвольный JSON могут быть только первым узлом цепочки.",
  chain_upstream_unavailable: "Не запустился предыдущий узел цепочки.",
  awg_upstream_failed: "Для AmneziaWG в цепочке нужен рабочий UDP через предыдущий узел и IP-адрес сервера.",
  awg_profile_in_use: "Два профиля AWG в SBP используют один ключ. Отключите дубликат или выберите профиль с другим ключом.",
  awg_handshake_timeout: "AmneziaWG не получила подтверждение от сервера. Проверьте, не подключён ли этот профиль в другом клиенте. Для Amnezia Premium попробуйте обновить конфигурацию в меню подписки или выбрать VLESS.",
  awg_dns_failed: "Сервер AmneziaWG подтвердил соединение, но DNS внутри туннеля не вернул адрес. Проверьте DNS профиля.",
  awg_https_failed: "AmneziaWG и DNS работают, но проверка HTTPS не прошла. Проверьте адрес теста в настройках.",
  custom_chain_hop_not_supported:
    "Произвольный JSON может быть только первым узлом цепочки.",
  profiles_changed_retry:
    "Список профилей обновился во время проверки. Повторите сохранение.",
  qr_not_found:
    "QR-код не найден. Покажите код целиком или выберите изображение крупнее.",
  invalid_image:
    "Не удалось прочитать изображение. Поддерживаются PNG, JPEG, WebP и BMP.",
  image_too_large: "Изображение слишком большое (максимум 18 МБ).",
  clipboard_empty: "В буфере обмена нет текста.",
  clipboard_unavailable:
    "Не удалось прочитать буфер обмена. Повторите попытку.",
  screen_capture_failed: "Не удалось прочитать изображение экрана.",
};

export function errorText(error: unknown): string {
  const code = error instanceof Error ? error.message : String(error);
  return Object.prototype.hasOwnProperty.call(errors, code) ? errors[code] : code;
}

export type ProfileDraft = {
  id: string | null;
  name: string;
  group: string;
  protocol: string;
  server: string;
  port: number;
  fields: Record<string, string>;
  configuration: string;
  raw_outbound: string;
  raw_mode: boolean;
  engine: string;
  members: string[];
  strategy: string;
};
export const protocols = [
  ["vmess", "VMess"],
  ["vless", "VLESS"],
  ["shadowsocks", "Shadowsocks"],
  ["trojan", "Trojan"],
  ["hysteria2", "Hysteria2"],
  ["wireguard", "WireGuard"],
  ["socks", "SOCKS"],
  ["http", "HTTP"],
  ["tuic", "TUIC"],
  ["anytls", "AnyTLS"],
  ["naive", "NaïveProxy"],
  ["amneziawg", "AmneziaWG"],
] as const;
export const newDraft = (
  protocol: string,
  group = defaultProfileGroup(protocol),
): ProfileDraft => ({
  id: null,
  name: "",
  group,
  protocol,
  server: "",
  port: 443,
  fields: {
    type: "raw",
    security: protocol === "trojan" ? "tls" : "none",
    method: "aes-128-gcm",
  },
  configuration: "",
  raw_outbound: "",
  raw_mode: false,
  engine: "xray",
  members: [],
  strategy: "leastPing",
});

export type TestKind = "tcp" | "delay" | "speed";
export type TestResult = {
  automatic?: boolean;
  kind: TestKind;
  ok: boolean;
  latency_ms: number | null;
  mbps: number | null;
  bytes: number;
  error: string | null;
  tested_at: number;
};
export type TestResults = Record<string, Partial<Record<TestKind, TestResult>>>;
