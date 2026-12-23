# QouchPotato 🥔🛋️

[![CI](https://github.com/toeck98/QouchPotato/actions/workflows/ci.yml/badge.svg)](https://github.com/toeck98/QouchPotato/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/toeck98/QouchPotato)](https://github.com/toeck98/QouchPotato/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node >=22](https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js&logoColor=white)](https://nodejs.org/)

**QouchPotato** macht aus einem x86-Windows-11-PC eine modulare **HomeTheater-Appliance**: Ein Daemon vereint
10-Foot-Launcher, YouTube TV, Jellyfin, Steam/ES-DE, Bluetooth-Controller, LG-SIMPLINK-Fernbedienung (HDMI-CEC),
NordVPN, Ambilight und Home-Assistant-Anbindung – bedienbar per TV-Fernbedienung, Gamepad oder Smartphone.

## Inhalt

- [Features](#features) · [Architektur](#architektur) · [Voraussetzungen](#voraussetzungen)
- [Schnellstart](#schnellstart) · [Konfiguration](#konfiguration--umgebungsvariablen) · [Bedienung](#bedienung)
- [Sicherheit](#sicherheit--hinweise) · [Troubleshooting](#troubleshooting) · [Roadmap & Links](#roadmap--weiterführende-dokumente)
- [English](#english)

## Features

- 📺 **10-Foot Launcher** – Fullscreen-Oberfläche mit Spatial Navigation (Fernbedienung, Tastatur, Gamepad), startet auf Wunsch automatisch im Kiosk-Modus.
- ▶️ **YouTube TV** – Edge im Kiosk-Modus mit Smart-TV-User-Agent.
- 🎞️ **Jellyfin TV** – Jellyfin Media Player mit mpv; HDR10, Dolby Vision und Dolby Atmos (Passthrough/WASAPI) durch mitgelieferte Beispielkonfigurationen.
- 🎮 **Steam Big Picture & ES-DE** – Spiele und Emulation als vollwertige Apps mit Fokus-Handling.
- 🎧 **Bluetooth, Controller & Gamepad** – Geräte koppeln/verwalten und den Launcher per Gamepad steuern.
- 📡 **LG SIMPLINK (HDMI-CEC)** – TV-Fernbedienung inkl. **Farbtasten** (Rot/Grün/Gelb/Blau), TV-Power und Eingangswahl über Pulse-Eight USB-CEC.
- 📱 **Smartphone Companion (PWA)** – Touchpad, Tastatur, App-Start, Status unter `/remote/`.
- 🔒 **NordVPN mit LAN-Bypass** – NordLynx/WireGuard-Tunnel, Heimnetz (Home Assistant, Jellyfin, Hyperion) bleibt außerhalb des Tunnels.
- 💡 **Ambilight** – Hyperion.NG / HyperHDR per JSON-RPC, automatisch synchron zu TV-Standby, Wiedergabe und Gaming.
- 🎶 **MediaBridgeService** – Mediatelemetrie (Titel, Position, Play/Pause) aus Windows **SMTC** und **Jellyfin Sessions** für UIs, MQTT und Ambilight.
- 🏠 **Home Assistant** – MQTT mit Auto-Discovery, REST-API (`/api/v1/*`) und WebSocket (`/ws`).

## Architektur

```mermaid
flowchart LR
  subgraph Inputs
    CEC[LG SIMPLINK / HDMI-CEC]
    BT[Bluetooth / Gamepad / Tastatur]
    PWA[Smartphone PWA]
    HA[Home Assistant MQTT]
  end
  subgraph Core["Core Daemon (Node.js)"]
    API[REST + WebSocket]
    SM[State & Keymaps]
    SVC[App-, VPN-, Media-, Bluetooth-Services]
  end
  subgraph Apps
    L[Launcher]
    YT[YouTube TV]
    JF[Jellyfin / mpv]
    ST[Steam / ES-DE]
  end
  subgraph Grabber
    HY[Hyperion / HyperHDR]
  end
  subgraph Homelab
    NV[NordVPN / WireGuard]
    JS[Jellyfin Server]
    MQ[MQTT Broker]
  end
  CEC --> SM
  BT --> SM
  PWA --> API
  HA --> MQ --> SVC
  API --> SM --> SVC
  SVC --> L & YT & JF & ST
  SVC --> HY
  SVC --> NV
  SVC --> JS
```

Monorepo (pnpm workspaces): `packages/daemon` (Core), `packages/ui-launcher` (10-Foot UI), `packages/ui-remote` (PWA),
`config/` (Standardkonfiguration, mpv/Jellyfin-Beispiele), `deploy/windows/` (Setup-Skript).

## Voraussetzungen

**Hardware**

- x86-64-PC mit Windows 11, Intel- oder NVIDIA-GPU (HDR10/Dolby Vision, HDMI 2.x)
- **Pulse-Eight USB-CEC-Adapter** für LG SIMPLINK / HDMI-CEC
- Optional: Hyperion/HyperHDR-Ambilight (HDMI-Grabber + LED-Streifen, ggf. auf separatem Host)

**Software**

- Windows 11, **Node.js 24 LTS** (Appliance-Ziel; Entwicklung/CI laufen auch mit Node 22), [pnpm](https://pnpm.io/) (nur für Entwicklung bzw. `pnpm install --prod`)
- Microsoft **Edge** (YouTube TV)
- **Jellyfin Media Player** (bringt mpv mit)
- **Steam** und **ES-DE** (EmulationStation Desktop Edition) – optional
- **WireGuard** + NordVPN-Konto (NordLynx-Profile) – optional
- libCEC / `cec-client` für HDMI-CEC, Hyperion.NG oder HyperHDR – optional

## Schnellstart

### A) Windows – Release-Bundle

1. Neuestes `qouchpotato-vX.Y.Z.zip` von den [Releases](https://github.com/toeck98/QouchPotato/releases) laden, Prüfsumme gegen `SHA256SUMS.txt` vergleichen und entpacken (z. B. nach `C:\QouchPotato`).
2. In einer Administrator-PowerShell: `.\deploy\windows\setup-appliance.ps1 -WhatIf` (Trockenlauf), danach ohne `-WhatIf`. Details: [`deploy/windows/README.md`](deploy/windows/README.md).
3. Abhängigkeiten installieren und starten:

   ```powershell
   pnpm install --prod --frozen-lockfile
   pnpm --filter @qouchpotato/daemon add koffi   # Win32-Anbindung (oder setup-appliance.ps1 -InstallWin32Koffi)
   node packages\daemon\dist\main.js
   ```

4. Launcher: `http://127.0.0.1:8080/` – Smartphone: `http://<htpc-ip>:8080/remote/`.

Das Setup-Skript richtet außerdem Firewall-Regel, Task-Scheduler-Autostart (`QouchPotato-Daemon`), HDR-Einstellungen und die mpv-/Jellyfin-Konfiguration ein.

### B) Linux – Entwicklung & `--simulate`

```bash
git clone https://github.com/toeck98/QouchPotato.git && cd QouchPotato
pnpm install --frozen-lockfile
pnpm typecheck && pnpm test && pnpm build
node packages/daemon/dist/main.js --simulate     # oder: QOUCHPOTATO_SIMULATE=1
```

Im Simulationsmodus (automatisch auf jedem Nicht-Windows-System) werden keine echten Prozesse, Fenster, CEC-Geräte oder VPN-Verbindungen angefasst. Launcher: <http://127.0.0.1:8080/>, PWA: <http://127.0.0.1:8080/remote/>, Health: <http://127.0.0.1:8080/health>.

## Konfiguration & Umgebungsvariablen

Die Standardkonfiguration ist [`config/default.yaml`](config/default.yaml); das Schema (zod, strikt) steht in
[`packages/daemon/src/config/schema.ts`](packages/daemon/src/config/schema.ts). Eigene Werte gehören in eine
**Override-Datei**, die per Deep-Merge über die Defaults gelegt wird – ändere `default.yaml` nicht direkt.

```bash
node packages/daemon/dist/main.js --config /pfad/zu/override.yaml
```

| Variable                       | Wirkung                                                                                                  |
| ------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `QOUCHPOTATO_CONFIG`           | Pfad zur Override-Datei (Alternative zu `--config <file>`)                                               |
| `QOUCHPOTATO_SIMULATE`         | `1` erzwingt simulierte Plattform-Adapter (Alternative zu `--simulate`; auf Nicht-Windows ohnehin aktiv) |
| `QOUCHPOTATO_API_TOKEN`        | überschreibt `server.auth_token` (Token für `/api/v1/*` und `/ws`)                                       |
| `QOUCHPOTATO_JELLYFIN_API_KEY` | überschreibt `media.jellyfin.api_key`                                                                    |

Wichtige Abschnitte von `config/default.yaml`:

| Abschnitt   | Inhalt                                                                                                                           |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `server`    | `host` (`0.0.0.0`), `port` (`8080`), `auth_token`, `cors_origins`                                                                |
| `apps`      | `launcher` (`url`, `auto_launch`), `youtube`, `jellyfin`, `steam`, `emulationstation` (Executable, Argumente/Flags)              |
| `cec`       | `enabled`, `client_executable`, `com_port`, `osd_name`, `hdmi_port`, `base_device`, `power_on_tv_on_start`, `standby_tv_on_stop` |
| `vpn`       | `mode` (`wireguard_service` / `nordvpn_cli`), `wireguard`, `cli`, `lan_bypass_subnets`, `countries`, `default_country`           |
| `hyperion`  | `enabled`, `json_rpc_url`, `token`, `instance`, `default_brightness`, `auto_sync.*` (`gaming_mode`: `ambilight`/`off`/`keep`)    |
| `bluetooth` | `enabled`, `poll_interval_ms`, `scan_duration_ms`                                                                                |
| `media`     | `enabled`, `poll_interval_ms`, `smtc.enabled`, `jellyfin.{enabled,server_url,api_key,device_name}`                               |
| `mqtt`      | `enabled`, `broker_url`, `username`, `password`, `client_id`, `home_assistant.{discovery_prefix,node_id}`                        |
| `keymaps`   | `global_intercept_keys`, `navigation_and_media_keys` (Bluetooth-HID und CEC)                                                     |

Beispiel-Override:

```yaml
server:
  auth_token: "bitte-aendern" # oder per QOUCHPOTATO_API_TOKEN setzen
mqtt:
  enabled: true
  broker_url: "mqtt://homeassistant.local:1883"
media:
  jellyfin:
    enabled: true
    server_url: "http://192.168.1.10:8096"
```

## Bedienung

**LG SIMPLINK (Farbtasten der TV-Fernbedienung)** – Standardbelegung:

| Taste               | Aktion                                           |
| ------------------- | ------------------------------------------------ |
| Home / Root Menu    | Zurück zum Launcher                              |
| 🔴 Rot (F2)         | YouTube TV starten                               |
| 🟢 Grün (F3)        | Jellyfin starten                                 |
| 🟡 Gelb (F4)        | Ambilight an/aus                                 |
| 🔵 Blau (F1)        | VPN-Overlay umschalten                           |
| Pfeile / OK / Back  | Navigation (`VK_UP` … `VK_RETURN` / `VK_ESCAPE`) |
| Play / Pause / Stop | Medientasten                                     |

**Bluetooth / Gamepad** – Controller im Launcher unter _Bluetooth_ koppeln; Navigation per D-Pad/Stick, Bestätigen/Zurück per A/B. Globale Hotkeys: `Browser Home` und `F10` (Ambilight).

**Smartphone PWA** – `http://<htpc-ip>:8080/remote/` öffnen (QR-Code im Launcher) und „Zum Startbildschirm hinzufügen“. Ist ein Token gesetzt, fragt die PWA danach.

**Home Assistant (MQTT)** – `mqtt.enabled: true` setzen; die Entitäten erscheinen per Auto-Discovery unter dem Präfix `homeassistant`.

## Sicherheit & Hinweise

- **Nur im LAN betreiben**, niemals ins Internet exponieren. Der Daemon lauscht standardmäßig auf `0.0.0.0:8080`.
- **Auth-Token setzen** (`server.auth_token` oder `QOUCHPOTATO_API_TOKEN`); leer bedeutet _keine_ Authentifizierung. `/health` und die UIs bleiben offen.
- **Keine Secrets im Repo** – Token, API-Keys, Passwörter und VPN-Profile nur per Umgebungsvariable oder lokaler Override-Datei.
- **Keine GPL-Binaries** (`ffmpeg`, `mpv`) im Release-Bundle; siehe [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
- Sicherheitslücken bitte privat melden: [`SECURITY.md`](SECURITY.md).

## Troubleshooting

| Problem                                                  | Lösung                                                                                                                                                                                                   |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Optional dependency "koffi" could not be loaded`        | Unter Windows `pnpm --filter @qouchpotato/daemon add koffi` ausführen (oder `setup-appliance.ps1 -InstallWin32Koffi`) und neu bauen.                                                                     |
| `F12` löst nichts aus                                    | `F12` ist unter Windows für Debugger reserviert und kann nicht als globaler Hotkey registriert werden. Nutze `Browser Home` oder `F10`.                                                                  |
| CEC reagiert nicht                                       | `cec.com_port` auf den COM-Port des Pulse-Eight-Adapters setzen (z. B. `COM3`; leer = Auto-Erkennung), `cec-client`-Pfad prüfen, HDMI-Port (`hdmi_port`) und SIMPLINK am TV aktivieren.                  |
| HDR/Dolby Vision fehlt                                   | Windows-HDR pro Display aktivieren (Win+Alt+B) und „HDR-Video streamen“ einschalten (`setup-appliance.ps1` ohne `-SkipHdr`); Jellyfin-/mpv-Konfiguration aus `config/` prüfen.                           |
| Kein Atmos / Bitstream                                   | Im Windows-Soundpanel **Exklusivmodus** (WASAPI Exclusive) für das HDMI-Gerät erlauben und das Ausgabeformat passend (Dolby Atmos für Heimkino) wählen.                                                  |
| PWA lässt sich nicht installieren                        | Installierbare PWAs und Service Worker brauchen **HTTPS** (außer `localhost`). Im LAN reicht `http://<ip>:8080/remote/` als Web-App; für Installation einen HTTPS-Reverse-Proxy im Heimnetz vorschalten. |
| Home Assistant/Jellyfin bei aktivem VPN nicht erreichbar | `vpn.lan_bypass_subnets` prüfen – das Heimnetz muss enthalten sein.                                                                                                                                      |

## Roadmap & weiterführende Dokumente

Die Roadmap und der Entwicklungsplan stehen in [`AGENT_PLAN.md`](AGENT_PLAN.md).

- [`deploy/windows/README.md`](deploy/windows/README.md) – Windows-Setup-Skript
- [`CHANGELOG.md`](CHANGELOG.md) – Änderungen je Release
- [`AGENT_PLAN.md`](AGENT_PLAN.md) – Architektur, Roadmap, Backlog
- [`SECURITY.md`](SECURITY.md) – Sicherheitsrichtlinie
- [`CONTRIBUTING.md`](CONTRIBUTING.md) – Mitwirken
- [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) – Drittlizenzen
- [`LICENSE`](LICENSE) – MIT

## English

**QouchPotato** turns an x86 Windows 11 PC into a modular home-theater appliance. A Node.js daemon combines a
10-foot launcher, YouTube TV, Jellyfin (mpv, HDR10/Dolby Vision/Atmos), Steam Big Picture and ES-DE, Bluetooth
controllers, LG SIMPLINK (HDMI-CEC, including colour keys), NordVPN with LAN bypass, Hyperion/HyperHDR Ambilight,
media telemetry (Windows SMTC + Jellyfin sessions), a smartphone companion PWA and Home Assistant (MQTT).

**Features:** 10-foot launcher · YouTube TV · Jellyfin TV · Steam/ES-DE · Bluetooth & gamepad navigation ·
LG SIMPLINK remote · phone PWA at `/remote/` · NordVPN (NordLynx/WireGuard) · Ambilight auto-sync · MediaBridgeService ·
MQTT auto-discovery.

**Quick start**

- _Windows:_ download the release zip, run `deploy\windows\setup-appliance.ps1` as Administrator
  (`-WhatIf` first), then `pnpm install --prod --frozen-lockfile`, add `koffi`, and start
  `node packages\daemon\dist\main.js`.
- _Linux (development):_ `pnpm install --frozen-lockfile && pnpm build && node packages/daemon/dist/main.js --simulate`,
  then open <http://127.0.0.1:8080/>.

**Configuration:** defaults live in `config/default.yaml`; override via `--config <file>` / `QOUCHPOTATO_CONFIG`.
Environment variables: `QOUCHPOTATO_CONFIG`, `QOUCHPOTATO_SIMULATE`, `QOUCHPOTATO_API_TOKEN`, `QOUCHPOTATO_JELLYFIN_API_KEY`.
Run it on your LAN only and set an API token — see [SECURITY.md](SECURITY.md).

**License:** [MIT](LICENSE). The release bundle contains no GPL binaries (`ffmpeg`, `mpv`);
see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Contributions: [CONTRIBUTING.md](CONTRIBUTING.md).
