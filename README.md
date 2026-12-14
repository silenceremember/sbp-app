# SBP App

Клиент для Windows x64. Импортируйте подписку SBP или отдельный профиль, выберите сервер и протокол, затем нажмите «Подключить». Для мониторинга доступны журнал событий и список соединений.

## Установка и запуск

Загрузите Windows x64 установщик или архив portable из [раздела Releases](../../releases). У бета-версии нет цифровой подписи Windows. Сверить файлы можно командой `Get-FileHash -Algorithm SHA256` и опубликованным `SHA256SUMS.txt`. Бета-версии устанавливаются вручную. Встроенное обновление проверяет подписанные стабильные выпуски.

Для интерфейса нужен Microsoft Edge WebView2 Runtime. В режиме VPN Windows может запросить разрешение на создание сетевого интерфейса.

**Установщик** создаёт обычную установку для текущего пользователя Windows. Клиент защищает данные подключений с помощью Windows DPAPI.

**Portable** запускается из папки с правом записи. Сохраните в неё `sbp-app.exe`. Клиент автоматически создаст рядом `sbp-app.json`. Для переноса между компьютерами **данные подключений в этом файле хранятся без шифрования**. Храните его отдельно от общих папок, не прикладывайте к отчётам об ошибках и не добавляйте в Git.

Клиент распаковывает исполняемые модули, сетевые движки и лицензии в общий кэш текущего пользователя `%LOCALAPPDATA%\SBP App Portable\`. При замене portable-версии закройте приложение, сохраните резервную копию конфигурации и замените только `sbp-app.exe`.

## Подключение и диагностика

«Подключить» запускает выбранный профиль. Перебор узлов возможен в явно настроенной группе с резервированием. Для обычного профиля при медленном ответе штатного сайта проверки клиент проверяет другой сайт через тот же узел. Если проверка связи перестаёт проходить во время работы, событие попадает в журнал, а подключение сохраняется.

Чтобы перенести исключения уже работающего системного прокси, откройте «Настройки» → «Прокси» → «Добавить из Windows». Проверьте список перед сохранением. Для режима VPN используйте правила маршрутизации.

При ошибке откройте «Логи» и найдите запись по времени попытки. В отчёте укажите версию клиента, версию Windows, протокол, режим подключения и шаги для повторения. Перед публикацией удалите из фрагмента журнала адреса серверов, ссылки подписок, ключи и другие личные данные.

## Сборка Windows x64

Нужны Node.js 24 с npm, Go 1.26.1, Rust stable для MSVC, Visual Studio Build Tools с компонентами C++ и Windows SDK. Запускайте команды PowerShell из корня проекта в чистой рабочей копии. Скрипт подготовки загружает архивы движков, сверяет SHA-256 и собирает вспомогательные модули.

```powershell
npm.cmd ci
powershell -NoProfile -File scripts/prepare-windows.ps1
npm.cmd run tauri -- build --bundles nsis
```

Для portable используйте готовую сборку интерфейса из предыдущего шага. При стандартном расположении каталога Cargo выполните следующие команды.

```powershell
$env:SBP_PORTABLE_BIN_DIR = (Resolve-Path target/release).Path
cargo build --locked --release -p sbp-portable
New-Item -ItemType Directory -Force artifacts/portable | Out-Null
Copy-Item target/release/sbp-portable.exe artifacts/portable/sbp-app.exe
```

Установщик и portable можно упаковать вместе с контрольными суммами командой `powershell -NoProfile -File scripts/package-beta.ps1`.

Проверки интерфейса и основной логики можно выполнить отдельно.

```powershell
npm.cmd test
cargo test --locked -p sbp-core -p sbp-runtime
```

## Лицензии и исходный код

Исходный код SBP App распространяется по [GPL-3.0-only](LICENSE). В этом репозитории находятся [интерфейс](src), [клиент Tauri](src-tauri), [библиотеки и загрузчик portable](crates) и [вспомогательные модули Go](engines). Для воспроизведения сборки используйте исходники соответствующего тега.

Сторонние компоненты сохраняют собственные лицензии. Версии и контрольные суммы зафиксированы в [скрипте подготовки](scripts/prepare-windows.ps1), [go.mod транспорта](engines/transport/go.mod), [go.mod TUN](engines/tun/go.mod), [Cargo.lock](Cargo.lock) и [package-lock.json](package-lock.json).

| Компонент и исходники | Лицензия |
| --- | --- |
| [Xray-core v26.11.9](https://github.com/XTLS/Xray-core/tree/v26.11.9) | MPL-2.0 |
| [sing-box v1.14.4](https://github.com/SagerNet/sing-box/tree/v1.14.4) | [GPL-3.0-or-later и условия использования названия](https://github.com/SagerNet/sing-box/blob/v1.14.4/LICENSE) |
| [Wintun](https://www.wintun.net/) | Wintun Prebuilt Binaries License для поставляемой DLL |
| [amneziawg-go v3.1.20260828](https://github.com/amnezia-vpn/amneziawg-go/tree/v3.1.20260828) | [MIT](engines/transport/AMNEZIAWG-GO-LICENSE.txt) |
| [whitelist-bypass v0.5.2](https://github.com/kulikov0/whitelist-bypass/tree/v0.5.2) | [MIT](engines/transport/WHITELIST-BYPASS-LICENSE.txt) |
| [headless-client v0.1.0](https://github.com/kulikov0/headless-client/tree/v0.1.0) | MIT |
| [go-socks5 v0.1.4](https://github.com/things-go/go-socks5/tree/v0.1.4) | [MIT](engines/transport/GO-SOCKS5-LICENSE.txt) |

Тексты лицензий поставляемых движков находятся в каталоге `engines` рядом с их исполняемыми файлами. SBP App является самостоятельным проектом.
