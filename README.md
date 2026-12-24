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
- 📱 **Smartphone Companion (PWA)** – Touchpad, Tastatur, App-Start, Status unter `/remote/`. **Mediathek:** Weiterschauen und Bibliothek durchsuchen, auf dem TV abspielen, Zuschauer wechseln, Jellyfin-Konten per Quick Connect oder Passwort hinzufügen, Steam-Konto wechseln.
- 🔒 **NordVPN mit LAN-Bypass** – NordLynx/WireGuard-Tunnel, Heimnetz (Home Assistant, Jellyfin, Hyperion) bleibt außerhalb des Tunnels.
- 💡 **Ambilight** – Hyperion.NG / HyperHDR per JSON-RPC, automatisch synchron zu TV-Standby, Wiedergabe und Gaming.
- 🎶 **MediaBridgeService** – Mediatelemetrie (Titel, Position, Play/Pause) aus Windows **SMTC** und **Jellyfin Sessions** für UIs, MQTT und Ambilight.
- 🏠 **Home Assistant** – eigene Integration (HACS), REST-API (`/api/v1/*`), WebSocket (`/ws`) und MQTT-Auto-Discovery (eingefroren).

## So sieht es aus

| Launcher                                              | Live-Streams                                             |
| ----------------------------------------------------- | -------------------------------------------------------- |
| ![Startseite des Launchers](docs/images/launcher.jpg) | ![Twitch-Streams gefolgter Kanäle](docs/images/live.jpg) |
| **Bildschirmschoner**                                 | **Details**                                              |
| ![Foto mit Uhr und Ort](docs/images/ambient.jpg)      | ![Detailseite eines Films](docs/images/details.jpg)      |

<img src="docs/images/remote.jpg" alt="Fernbedienung auf dem Handy" width="240"> <img src="docs/images/remote-library.jpg" alt="Mediathek auf dem Handy" width="240">

Filme, Kanäle und Fotos auf den Bildern sind erfunden; `pnpm docs:screenshots` nimmt sie neu auf.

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

### A) Windows – Installer (empfohlen)

`QouchPotato-Setup-X.Y.Z-x64.exe` von den [Releases](https://github.com/toeck98/QouchPotato/releases) laden (Prüfsumme in
`SHA256SUMS.txt`, Build-Provenienz per `gh attestation verify`). Ein Installer, zwei Modi – Node.js 24 ist enthalten:

| Modus                                       | Programm / Daten                                                     | Zusätzlich                                                                                                                                                                                                                                 |
| ------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Nur für mich** (`/CURRENTUSER`, Standard) | `%LOCALAPPDATA%\Programs\QouchPotato` / `%LOCALAPPDATA%\QouchPotato` | keine Adminrechte; Autostart-Aufgabe `\QouchPotato\Daemon` für den aktuellen Benutzer                                                                                                                                                      |
| **Für alle Benutzer** (`/ALLUSERS`)         | `Program Files\QouchPotato` / `%ProgramData%\QouchPotato`            | Dienst `QouchPotatoBroker`, Firewall-Regel TCP 8080 (nur Privat/Domäne, LAN), Aufgaben `\QouchPotato\Daemon` (nicht erhöht, für jeden angemeldeten Benutzer) und `\QouchPotato\Updater`; `secrets`, `updates`, `vpn` mit restriktiven ACLs |

Weitere Schalter: `/DATADIR=<Pfad>` (Datenverzeichnis), unbeaufsichtigt `/VERYSILENT /SUPPRESSMSGBOXES /NORESTART`.
Die Deinstallation entfernt Programm, Dienst, Firewall-Regel und Aufgaben, **behält aber das Datenverzeichnis** (Löschen nur
mit `unins000.exe /PURGEDATA`). Reparatur des Datenverzeichnisses (fehlende Ordner, defekte `settings.json`, Rechte):
`node.exe packages\daemon\dist\main.js repair` im Programmverzeichnis.

### A2) Windows – portables ZIP / Appliance-Skript

1. `QouchPotato-X.Y.Z-win-x64.zip` laden, Prüfsumme gegen `SHA256SUMS.txt` vergleichen und entpacken (z. B. nach `C:\QouchPotato`). Das ZIP enthält `node.exe` und alle Produktionsabhängigkeiten.
2. Optional in einer Administrator-PowerShell: `.\deploy\windows\setup-appliance.ps1 -NodePath .\node.exe -WhatIf` (Trockenlauf), danach ohne `-WhatIf`. Details: [`deploy/windows/README.md`](deploy/windows/README.md).
3. Starten: `.\node.exe packages\daemon\dist\main.js` (für die Win32-Anbindung zusätzlich `koffi` bereitstellen, siehe Troubleshooting).
4. Launcher: `http://127.0.0.1:8080/` – Smartphone: `http://<htpc-ip>:8080/remote/`.

Das Setup-Skript richtet außerdem Firewall-Regel, Task-Scheduler-Autostart (`QouchPotato-Daemon`), HDR-Einstellungen und die mpv-/Jellyfin-Konfiguration ein.
Installer und ZIP selbst bauen: `packaging/windows/publish.ps1` + `build-installer.ps1` (Inno Setup 6.7.1), Test: `test-installer.ps1`.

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
| `QOUCHPOTATO_DATA_DIR`         | Datenverzeichnis (Alternative zu `--data-dir <dir>`)                                                     |
| `QOUCHPOTATO_INSTALL_MODE`     | `system` / `user` / `dev` (Alternative zu `--install-mode`)                                              |
| `QOUCHPOTATO_SIMULATE`         | `1` erzwingt simulierte Plattform-Adapter (Alternative zu `--simulate`; auf Nicht-Windows ohnehin aktiv) |
| `QOUCHPOTATO_API_TOKEN`        | API-Token für `/api/v1/*` und `/ws`; hat Vorrang vor Secret-Store, `server.auth_token` und Token-Datei   |
| `QOUCHPOTATO_JELLYFIN_API_KEY` | überschreibt `media.jellyfin.api_key` (analog `QOUCHPOTATO_MQTT_PASSWORD`, `QOUCHPOTATO_HYPERION_TOKEN`) |
| `QOUCHPOTATO_LOG_LEVEL`        | `trace` … `fatal` / `silent` (Standard `info`)                                                           |
| `QOUCHPOTATO_LOG_FILE`         | `0`/`1`: tägliche Logdateien `<Daten>/logs/daemon-YYYY-MM-DD.log` aus/an (Standard: an, außer Simulate)  |

**Datenverzeichnis.** Alles, was der Daemon schreibt, liegt unter einem Verzeichnis (`config/`, `state/`,
`secrets/`, `cache/{images,steam,immich,trailers,yt-dlp}/`, `tools/`, `logs/`, `updates/`, `vpn/`). Vorrang:
`--data-dir` / `QOUCHPOTATO_DATA_DIR` > `data_dir` aus der `install.json` des Installers > Modus-Standard
(`system`: `%ProgramData%\QouchPotato`; `user`: `%LOCALAPPDATA%\QouchPotato`; `dev`/Linux:
`$XDG_CONFIG_HOME/qouchpotato`). Ohne `install.json` gilt unter Windows `user`, sonst `dev` – also derselbe Ort
wie bisher. Liegt `<Daten>/config/config.yaml` vor, wird sie automatisch als Override verwendet (Vorrang:
`--config` > `QOUCHPOTATO_CONFIG` > `<Daten>/config/config.yaml`).

**Secrets** (API-Token, API-Keys, Passwörter) liegen im Secret-Store unter `<Daten>/secrets/` – unter Windows mit
DPAPI verschlüsselt (`*.dpapi`, benötigt `koffi`), sonst als `*.secret`-Dateien mit `0600`. Vorrang:
Umgebungsvariable > Secret-Store > YAML (mit Warnung im Log). Die bestehende Token-Datei `secrets/api-token` wird
beim Start automatisch nach `api.master_token` übernommen und bleibt erhalten. **Einstellungen** der Oberflächen
(`<Daten>/state/settings.json`) laufen über `GET`/`PATCH /api/v1/settings`; `GET /api/v1/diagnostics` liefert
Version, Pfade, Dienststatus, die _Namen_ konfigurierter Secrets und die letzten (geschwärzten) Fehler.

**Protokoll v2:** Alle DTOs (State, Capabilities, Settings, Diagnostics, WebSocket-Nachrichten) sind in
`packages/protocol` als Zod-Schemas definiert; JSON-Schemas für Home Assistant & Co. liegen in
`packages/protocol/schema/` (neu erzeugen: `pnpm gen:protocol-schema`). `GET /api/v1/capabilities` (mit Token) liefert
Protokollversion, die dauerhafte `instance_id` (`<Daten>/state/instance-id`), Version, Installationsart und
Feature-Flags. Auf `/ws` bleiben bestehende Clients bei v1 (`STATE_UPDATED`); wer `HELLO { protocol_version: 2 }`
schickt, bekommt `HELLO_ACK`, nach `SUBSCRIBE` einen `SNAPSHOT { seq }` und danach RFC-6902-`PATCH`es, dazu
`REQUEST`/`RESPONSE`, `EVENT` und beim Beenden `BYE`. Beide UIs nutzen dafür `packages/ui-core`.

Wichtige Abschnitte von `config/default.yaml`:

| Abschnitt   | Inhalt                                                                                                                           |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `server`    | `host` (`0.0.0.0`), `port` (`8080`), `auth_token`, `allow_insecure_no_auth`, `cors_origins`, `allowed_hosts`, `max_ws_per_ip`    |
| `apps`      | `launcher` (`url`, `auto_launch`), `youtube`, `jellyfin`, `steam`, `emulationstation` (Executable, Argumente/Flags)              |
| `cec`       | `enabled`, `client_executable`, `com_port`, `osd_name`, `hdmi_port`, `base_device`, `power_on_tv_on_start`, `standby_tv_on_stop` |
| `vpn`       | `mode` (`wireguard_service` / `nordvpn_cli`), `wireguard`, `cli`, `lan_bypass_subnets`, `countries`, `default_country`           |
| `hyperion`  | `enabled`, `json_rpc_url`, `token`, `instance`, `default_brightness`, `auto_sync.*` (`gaming_mode`: `ambilight`/`off`/`keep`)    |
| `bluetooth` | `enabled`, `poll_interval_ms`, `scan_duration_ms`                                                                                |
| `media`     | `enabled`, `poll_interval_ms`, `smtc.enabled`, `jellyfin.{enabled,server_url,api_key,device_name}`                               |
| `mqtt`      | `enabled`, `broker_url`, `username`, `password`, `client_id`, `home_assistant.{discovery_prefix,node_id}`                        |
| `keymaps`   | `global_intercept_keys`, `navigation_and_media_keys` (Bluetooth-HID und CEC)                                                     |
| `network`   | `wol_mac` (MAC-Adresse für Wake-on-LAN; leer = automatisch die Karte, über die der Client verbunden ist)                         |

Beispiel-Override:

```yaml
server:
  # optional – ohne Eintrag erzeugt der Daemon beim Erststart selbst einen Token
  auth_token: "bitte-aendern" # oder per QOUCHPOTATO_API_TOKEN setzen
  allowed_hosts: ["htpc.fritz.box"] # zusätzliche Hostnamen, unter denen der HTPC aufgerufen wird
mqtt:
  enabled: true
  broker_url: "mqtt://homeassistant.local:1883"
media:
  jellyfin:
    enabled: true
    server_url: "http://192.168.1.10:8096"
```

### Trailer

Die native Windows-Version lädt Trailer für die Karten des Dashboards im Hintergrund in `cache/trailers/` (Standard:
höchstens 50 GB, 100 GB bleiben auf dem Laufwerk frei). Sie pausiert bei Spielen, Wiedergabe und anderen Apps.

- **Quellen:** Trailer-Dateien aus Jellyfin, der Steam-Store und YouTube. Ohne Schlüssel kennt QouchPotato nur die
  YouTube-Links, die Jellyfin selbst mitliefert; mehr finden TMDB, KinoCheck und IGDB (`metadata:`).
- **YouTube:** Das Herunterladen widerspricht den Nutzungsbedingungen von YouTube. `trailers.youtube.enabled: false`
  schaltet nur diese Quelle ab, `trailers.enabled: false` alle.
- **Werkzeuge:** ffmpeg, yt-dlp und deno (rund 190 MB) werden beim ersten Bedarf aus den GitHub-Releases der Projekte
  geladen und geprüft; `trailers.tools.auto_install: false` verhindert das.
- **Im Launcher:** Der Trailer der ausgewählten Karte startet nach kurzer Wartezeit stumm. `M` (Tastatur), `Y` (Gamepad)
  oder der Lautsprecher-Knopf schaltet den Ton um; Musik pausiert so lange. Nach 6 Sekunden ohne Eingabe verschwindet das Menü (Kinomodus); die
  nächste Taste holt es nur zurück. Beides lässt sich unter „Einstellungen → Trailer“ ändern.
- **Falscher Trailer?** In der PWA den Titel unter „Mediathek“ öffnen und einen YouTube-Link einfügen. Unter „System“
  stehen Fortschritt und Speicher; dort lassen sich die Downloads anhalten und der Cache leeren.

### Fotos und Bildschirmschoner

Ohne Eingabe zeigt der Launcher nach 10 Minuten einen Bildschirmschoner: Fotos aus [Immich](https://immich.app/) mit
Uhrzeit, Ort und Datum, ohne Immich nur die Uhrzeit. Spiele und laufende Wiedergabe unterbricht er nicht; jede Taste
beendet ihn, ohne sonst etwas auszulösen. Ein laufender Trailer darf vorher zu Ende spielen, höchstens fünf Minuten.

- **Immich verbinden:** „Einstellungen → Fotos“ am TV. Der API-Schlüssel braucht die Rechte `album.read`, `asset.read`,
  `asset.view` und `memory.read`. Er liegt im Secret-Store und wird nie an Launcher oder Handy ausgegeben.
- **Auswahl:** Alben wählst du unter „Fotos“ oder in der PWA unter „System“. Dazu kommen auf Wunsch die Erinnerungen
  des Tages. Videos werden ausgelassen.
- **Scharf in 4K:** QouchPotato zeigt die Vorschaubilder von Immich. Für einen 4K-Fernseher dort unter
  „Administration → Einstellungen → Bilder“ die Vorschaugröße auf 2160p stellen.
- **Anpassen:** Startzeit, Fotowechsel, Hochformat, Einblendungen, Ambilight und das Ausschalten des Fernsehers stehen
  unter „Einstellungen → Bildschirmschoner“.

### Musik

QouchPotato spielt YouTube Music im Hintergrund, auch während du im Launcher blätterst oder der Bildschirmschoner läuft.
Den Ton erzeugt die freie Desktop-App [Pear Desktop](https://github.com/pear-devs/pear-desktop) (MIT); sie gehört nicht
zum Lieferumfang. Bei Google meldest du dich nur dort an.

1. _Installieren:_ Pear Desktop auf dem HTPC installieren, einmal starten und bei YouTube Music anmelden.
2. _Verbinden:_ Im Launcher „Musik“ öffnen und „Verbinden“ wählen. QouchPotato schaltet dafür das Plugin „API Server“ der
   App ein, macht es nur auf dem HTPC selbst erreichbar und startet die App neu.

- **Steuern:** auf der Seite „Musik“ im Launcher, in der PWA oder in Home Assistant. Der laufende Titel steht oben in der
  Navigation. Playlists und Alben lassen sich suchen oder als Link einfügen; sie starten erst nach einigen Sekunden,
  weil die App dafür neu startet.
- **Zusammen mit Apps:** Filme, YouTube und Trailer mit Ton halten die Musik an. Wie es danach weitergeht und ob sie in
  Spielen weiterläuft, steht unter „Einstellungen → Musik“.

### Twitch

Der Launcher zeigt unter „Start“ und „Live“, welche Kanäle deines Twitch-Kontos gerade senden, dazu beliebte Streams.

1. _App anlegen (einmalig):_ Unter [dev.twitch.tv/console/apps](https://dev.twitch.tv/console/apps) eine Anwendung mit
   Client-Typ **Öffentlich** und Weiterleitungs-URL `http://localhost` anlegen. Ein Client-Secret ist nicht nötig. Die
   vertrauliche App für IGDB (`metadata.igdb`) eignet sich dafür nicht.
2. _Anmelden:_ In der PWA unter „Mediathek → Konten“ oder am TV unter „Einstellungen → Twitch“ die Client-ID eintragen
   und den angezeigten Code bei Twitch bestätigen.

Streams laufen im offiziellen Twitch-Player in einem eigenen Fenster, mit Werbung wie auf twitch.tv:

| Taste                        | Aktion                                        |
| ---------------------------- | --------------------------------------------- |
| ▲ / ▼, Kanal +/−, Vor/Zurück | Nächster / vorheriger gefolgter Live-Kanal    |
| ◀ / ▶                        | Chat ein- und ausblenden                      |
| OK, Play/Pause               | Anhalten und fortsetzen                       |
| Back, Home, Stop             | Zurück zum Launcher; das Fenster wird beendet |

- **Einmal mit der Maus:** Den Cookie-Hinweis im Chat und Warnungen vor Inhalten für Erwachsene zeigt Twitch in seinem
  Fenster. Sie lassen sich nur mit einer Maus bestätigen, ebenso eine Anmeldung zum Mitschreiben.
- **Eigene Taste:** `ACTION_LAUNCH_TWITCH` lässt sich in `keymaps.global_intercept_keys` belegen. Die Aktion öffnet den
  zuletzt gesehenen Kanal, sonst den gefolgten mit den meisten Zuschauern.
- **Am Handy:** In der PWA lassen sich Streams starten, der Kanal wechseln und der Chat umschalten.

QouchPotato darf nur lesen, welchen Kanälen du folgst. Ist der HTPC länger als 30 Tage aus, läuft die Anmeldung ab und
muss wiederholt werden.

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
| Kanal + / −         | Kanalwechsel, solange Twitch läuft               |

**Bluetooth / Gamepad** – Controller im Launcher unter _Bluetooth_ koppeln; Navigation per D-Pad/Stick, Bestätigen/Zurück per A/B. Globale Hotkeys: `Browser Home` und `F10` (Ambilight).

**Smartphone PWA** – im Launcher **„Handy koppeln“** wählen: der QR-Code (enthält URL und Zugangs-Token) erscheint für 60 Sekunden (Zurück/Escape schließt ihn sofort). Scannen öffnet `http://<htpc-ip>:8080/remote/` bereits authentifiziert; danach „Zum Startbildschirm hinzufügen“.

**Home Assistant (HACS-Integration, empfohlen)** – steuert den HTPC lokal per WebSocket. Benötigt Home Assistant 2026.3 oder neuer.

1. _Installieren:_ In HACS `https://github.com/toeck98/QouchPotato` als benutzerdefiniertes Repository (Typ „Integration“)
   hinzufügen, **QouchPotato** herunterladen und Home Assistant neu starten.
2. _Koppeln:_ Der HTPC erscheint per mDNS (`_qouchpotato._tcp`) unter _Einstellungen → Geräte & Dienste_; sonst
   _Integration hinzufügen → QouchPotato_ wählen und Adresse und Port (`8080`) eingeben. Danach im
   Launcher „Handy koppeln“ wählen und den 6-stelligen Code eingeben (alternativ ein vorhandenes API-Token).
3. _Entfernen:_ Den Eintrag unter _Geräte & Dienste_ löschen, danach QouchPotato in HACS entfernen und Home Assistant neu
   starten. Das Gerät zusätzlich im Launcher unter „Handy koppeln“ entfernen, damit das Token ungültig wird.

| Plattform       | Entitäten                                                                                                                                   |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `media_player`  | Wiedergabe, Lautstärke, App-Auswahl (Quelle), Medienbrowser, Ein/Aus. Ist der HTPC aus, bleibt die Entität `off` und lässt sich einschalten |
| `media_player`  | Musik im Hintergrund: Titel, Lautstärke, Zufall, Wiederholen, Favoriten; erscheint, sobald die Musik eingerichtet ist                       |
| `remote`        | `remote.send_command` mit `up`, `down`, `left`, `right`, `ok`, `back`, `home`, `red`, `green`, `yellow`, `blue`, Medientasten               |
| `light`         | Ambilight: an/aus, Helligkeit, Effekte                                                                                                      |
| `select`        | VPN-Land, Ambilight-Modus, Ambilight-Effekt                                                                                                 |
| `switch`        | VPN, Ambient-Sperre, automatische Updates¹                                                                                                  |
| `number`        | Leerlaufzeit bis zum Ambient-Modus¹ ², Speicherplatz für Trailer¹ ²                                                                         |
| `sensor`        | Aktive App, Installationsart², öffentliche IP-Adresse², Ablauf des HTTPS-Zertifikats                                                        |
| `binary_sensor` | Verbindung, Broker-Dienst, Windows-Helper, Fernseher (CEC), Gaming, Ambient-Modus                                                           |
| `button`        | Nach Updates suchen, Fernseher in Standby, Ambient-Modus starten³, Daemon neu starten³                                                      |
| `event`         | Tasten der TV-Fernbedienung (HDMI-CEC)²                                                                                                     |
| `update`        | Neue QouchPotato-Versionen anzeigen und installieren                                                                                        |

¹ Ändern erfordert ein API-Token mit Vollzugriff; ein per Code gekoppeltes Home Assistant darf Einstellungen nur lesen.
² Standardmäßig deaktiviert. ³ Nicht verfügbar, bis der Daemon die Funktion unterstützt.

_Optionen_ (_Geräte & Dienste → QouchPotato → Konfigurieren_):

- **Aktion beim Ausschalten:** Fernseher in Standby (Standard), HTPC in den Energiesparmodus, beides oder herunterfahren.
- **Lautstärkeregelung:** Lautstärke des HTPC (Standard), des Fernsehers/Receivers per HDMI-CEC oder keine.
- **MAC-Adresse für Wake-on-LAN:** leer lassen, um die vom HTPC gemeldete Adresse zu verwenden. Wake-on-LAN muss im BIOS
  und in Windows aktiviert sein; Home Assistant muss im selben Netz stehen.

_Aktionen:_ `qouchpotato.send_text` (`text`, optional `submit`) tippt einen Text, `qouchpotato.launch_app` (`app`: `launcher`,
`youtube`, `jellyfin`, `twitch`, `steam`, `emulationstation`) startet eine App, `qouchpotato.switch_steam_account` (`account`: Profilname oder SteamID64) wechselt das
Steam-Konto. Bei mehreren HTPCs zusätzlich `config_entry_id` angeben.

_Medienbrowser:_ Er zeigt jedes Jellyfin- und Steam-Konto als eigenen Ordner; ein Eintrag startet mit dem Konto, unter dem
er gefunden wurde. Der Ordner „Twitch“ enthält die Live-Streams. Bei Steam-Spielen meldet QouchPotato dafür bei Bedarf das andere Konto an und startet Steam neu.
`media_player.play_media` nimmt auch eine reine Eintrags-ID (`jf:…`, `steam:…`, `tw:<Kanal>`) an, dann wählt der HTPC das Konto.
Die Entität für die Musik zeigt Favoriten und zuletzt Gehörtes und spielt auch Links von YouTube Music.

**Home Assistant (MQTT, eingefroren)** – `mqtt.enabled: true` setzen; die Entitäten erscheinen per Auto-Discovery unter dem
Präfix `homeassistant`. Dieser Weg bleibt funktionsfähig, bekommt aber keine neuen Funktionen und enthält keinen
`media_player` mehr. Sind MQTT und die Integration gleichzeitig aktiv, weist Home Assistant unter _Reparaturen_ darauf hin.

## Sicherheit & Hinweise

- **Nur im LAN betreiben**, niemals ins Internet exponieren. Der Daemon lauscht standardmäßig auf `0.0.0.0:8080`.
- **HTTPS ist optional**, mit eigenen Zertifikatsdateien oder über einen Reverse-Proxy: [`docs/user/https.md`](docs/user/https.md).
- **Authentifizierung ist immer aktiv** (siehe Migrationshinweis unten). `/health` und die UIs bleiben ohne Token erreichbar.
- **Härtung:** Same-Origin-CORS, `Host`-Allowlist gegen DNS-Rebinding, Rate-Limits auf Power/Input/Bluetooth (HTTP 429), WebSocket-Limits (64 KiB pro Nachricht, 30-s-Heartbeat, max. `max_ws_per_ip` Verbindungen pro IP), Security-Header und eine Content-Security-Policy für die UIs.
- **Trailer-Suche ist aus**, bis du sie unter `metadata:` einschaltest. TMDB, KinoCheck und IGDB erfahren dann, welche Titel gesucht werden (IDs, bei Spielen ohne Steam-Seite der Name). This product uses the TMDB API but is not endorsed or certified by TMDB.
- **Keine Secrets im Repo** – Token, API-Keys, Passwörter und VPN-Profile nur per Umgebungsvariable oder lokaler Override-Datei.
- **Keine GPL-Binaries** (`ffmpeg`, `mpv`) im Release-Bundle; siehe [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
- Sicherheitslücken bitte privat melden: [`SECURITY.md`](SECURITY.md).

### ⚠️ Breaking Change: sichere Standardwerte (Migrationshinweis)

- **Auth standardmäßig aktiv.** Ein leerer `server.auth_token` schaltet die Authentifizierung **nicht** mehr ab.
  Vorrang: `QOUCHPOTATO_API_TOKEN` > `server.auth_token` > Token-Datei. Ist nichts gesetzt, erzeugt der Daemon beim
  Erststart einen zufälligen 256-Bit-Token (Dateirechte `0600`, Verzeichnis `0700`) und loggt nur den Speicherort:
  - Windows: `%LOCALAPPDATA%\QouchPotato\secrets\api-token`
  - Linux/macOS: `$XDG_CONFIG_HOME/qouchpotato/secrets/api-token` (Fallback `~/.config/qouchpotato/secrets/api-token`)

  Der Kiosk-Launcher bekommt den Token automatisch; Smartphones koppeln über „Handy koppeln“. Für Home Assistant
  oder Skripte den Token aus der Datei lesen (oder selbst per `QOUCHPOTATO_API_TOKEN` setzen). Ohne Token nur
  explizit per `server.allow_insecure_no_auth: true` – ausschließlich für Tests/isolierte Setups.
- **CORS same-origin.** Bei leerem `server.cors_origins` sendet der Daemon keine CORS-Header mehr (kein
  `Access-Control-Allow-Origin: *`). Browser-Dashboards auf anderen Origins (z. B. `http://ha.local:8123`)
  müssen explizit eingetragen werden; auch `/ws` lehnt fremde Origins ab. Die eigenen UIs sind same-origin.
- **`Host`-Allowlist.** Anfragen mit unbekanntem `Host`-Header werden mit `400 invalid_host` abgewiesen. Immer
  erlaubt: `localhost`, `127.0.0.1`, `[::1]`, die IP-Adressen der Netzwerkkarten, der Rechnername und
  `<rechnername>.local`. Weitere Namen (z. B. `htpc.fritz.box`) unter `server.allowed_hosts` eintragen.

## Troubleshooting

| Problem                                                  | Lösung                                                                                                                                                                                                                                     |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Optional dependency "koffi" could not be loaded`        | Unter Windows `pnpm --filter @qouchpotato/daemon add koffi` ausführen (oder `setup-appliance.ps1 -InstallWin32Koffi`) und neu bauen.                                                                                                       |
| `F12` löst nichts aus                                    | `F12` ist unter Windows für Debugger reserviert und kann nicht als globaler Hotkey registriert werden. Nutze `Browser Home` oder `F10`.                                                                                                    |
| CEC reagiert nicht                                       | `cec.com_port` auf den COM-Port des Pulse-Eight-Adapters setzen (z. B. `COM3`; leer = Auto-Erkennung), `cec-client`-Pfad prüfen, HDMI-Port (`hdmi_port`) und SIMPLINK am TV aktivieren.                                                    |
| HDR/Dolby Vision fehlt                                   | Windows-HDR pro Display aktivieren (Win+Alt+B) und „HDR-Video streamen“ einschalten (`setup-appliance.ps1` ohne `-SkipHdr`); Jellyfin-/mpv-Konfiguration aus `config/` prüfen.                                                             |
| Kein Atmos / Bitstream                                   | Im Windows-Soundpanel **Exklusivmodus** (WASAPI Exclusive) für das HDMI-Gerät erlauben und das Ausgabeformat passend (Dolby Atmos für Heimkino) wählen.                                                                                    |
| Ton kommt aus dem falschen Gerät                         | QouchPotato macht vor jedem App-Start den HDMI-Ausgang der Grafikkarte am TV zum Standardgerät und stellt ihn auf 100 %. Wird er nicht erkannt: `audio.tv_output` auf einen Teil des Gerätenamens setzen; `off` lässt Windows unverändert. |
| PWA lässt sich nicht installieren                        | Installierbare PWAs und Service Worker brauchen **HTTPS** (außer `localhost`). Im LAN reicht `http://<ip>:8080/remote/` als Web-App; für die Installation HTTPS einrichten: [`docs/user/https.md`](docs/user/https.md).                    |
| Home Assistant/Jellyfin bei aktivem VPN nicht erreichbar | `vpn.lan_bypass_subnets` prüfen – das Heimnetz muss enthalten sein.                                                                                                                                                                        |
| `400 invalid_host`                                       | Der HTPC wurde über einen unbekannten Hostnamen aufgerufen (DNS-Rebinding-Schutz). Den Namen unter `server.allowed_hosts` eintragen.                                                                                                       |
| `401` / PWA meldet „Nicht gekoppelt“                     | Im Launcher „Handy koppeln“ wählen und den QR-Code scannen; für Skripte/Home Assistant den Token aus der Token-Datei (siehe Migrationshinweis) verwenden.                                                                                  |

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
media telemetry (Windows SMTC + Jellyfin sessions), a smartphone companion PWA and a Home Assistant integration.

**Features:** 10-foot launcher · YouTube TV · Jellyfin TV · Steam/ES-DE · Bluetooth & gamepad navigation ·
LG SIMPLINK remote · phone PWA at `/remote/` · NordVPN (NordLynx/WireGuard) · Ambilight auto-sync · MediaBridgeService ·
MQTT auto-discovery.

**Quick start**

- _Windows:_ run `QouchPotato-Setup-X.Y.Z-x64.exe` from the releases (bundles Node.js 24). "Just me"
  (`/CURRENTUSER`, default) needs no admin rights; "All users" (`/ALLUSERS`) adds the `QouchPotatoBroker` service, a
  LAN-only firewall rule and restrictive ACLs on `%ProgramData%\QouchPotato`. Uninstalling keeps the data directory
  unless `/PURGEDATA` is passed; `node.exe packages\daemon\dist\main.js repair` fixes a damaged data directory.
  Alternatively unpack the portable `QouchPotato-X.Y.Z-win-x64.zip` and run `deploy\windows\setup-appliance.ps1`
  as Administrator (`-WhatIf` first).
- _Linux (development):_ `pnpm install --frozen-lockfile && pnpm build && node packages/daemon/dist/main.js --simulate`,
  then open <http://127.0.0.1:8080/>.

**Configuration:** defaults live in `config/default.yaml`; override via `--config <file>` / `QOUCHPOTATO_CONFIG`.
Environment variables: `QOUCHPOTATO_CONFIG`, `QOUCHPOTATO_DATA_DIR`, `QOUCHPOTATO_INSTALL_MODE`, `QOUCHPOTATO_SIMULATE`,
`QOUCHPOTATO_API_TOKEN`, `QOUCHPOTATO_JELLYFIN_API_KEY`, `QOUCHPOTATO_LOG_LEVEL`, `QOUCHPOTATO_LOG_FILE`.
All writable data lives in one data directory (`--data-dir`, else `install.json`, else `%LOCALAPPDATA%\QouchPotato`
on Windows / `$XDG_CONFIG_HOME/qouchpotato` elsewhere). Secrets go to `<dataDir>/secrets` (DPAPI on Windows,
`0600` files otherwise; precedence env > secret store > YAML). UI settings: `GET`/`PATCH /api/v1/settings`;
support snapshot: `GET /api/v1/diagnostics` (secret names only, redacted errors). Protocol v2: DTO schemas in
`packages/protocol` (JSON Schema export in `packages/protocol/schema/`), `GET /api/v1/capabilities` with a persistent
`instance_id`, and `/ws` negotiation via `HELLO` → `HELLO_ACK` → `SUBSCRIBE` → `SNAPSHOT`/`PATCH` (clients without
`HELLO` keep the v1 `STATE_UPDATED` stream).
Run it on your LAN only — see [SECURITY.md](SECURITY.md).

**Home Assistant integration (HACS):** controls the appliance locally: media player (playback, volume, apps, power with
Wake-on-LAN), remote, Ambilight light, selects (VPN country, Ambilight mode/effect), switches (VPN, ambient inhibitor,
automatic updates), numbers, sensors, buttons, a `remote_key` event and the update entity. Requires Home Assistant 2026.3
or newer. While the appliance is unreachable the media player is `off` (so it can be turned on), everything else is
unavailable.
_Install:_ add this repository to HACS as a custom repository (type "Integration"), download **QouchPotato** and restart
Home Assistant. The appliance is discovered through mDNS, or add the integration manually with its address and port
(`8080`); then choose “Handy koppeln” in the launcher and enter the 6-digit code (or use an existing API token). _Remove:_ delete the entry under _Devices &
services_, remove QouchPotato from HACS, restart Home Assistant and revoke the paired device in QouchPotato.
_Options:_ turn off action (TV standby, suspend the appliance, both, shut down), volume control (appliance, TV/receiver through
HDMI-CEC, none) and the MAC address for Wake-on-LAN (empty: the address the appliance reports).
_Actions:_ `qouchpotato.send_text` (`text`, optional `submit`) and `qouchpotato.launch_app` (`app`),
`qouchpotato.switch_steam_account` (`account`: profile name or SteamID64); add `config_entry_id` if
there is more than one appliance. Changing daemon settings (automatic updates, numbers) needs a full-access API token; a
paired Home Assistant can only read them. MQTT discovery is frozen: it keeps working, but gets no new features and no longer
contains a media player.

**Breaking change (secure defaults):** authentication is always on. Precedence: `QOUCHPOTATO_API_TOKEN` >
`server.auth_token` > a random 256-bit token generated on first start and stored with mode `0600` at
`%LOCALAPPDATA%\QouchPotato\secrets\api-token` (Windows) or `$XDG_CONFIG_HOME/qouchpotato/secrets/api-token`
(fallback `~/.config/…`). Only `server.allow_insecure_no_auth: true` disables auth. An empty `server.cors_origins`
now means same-origin only (no `Access-Control-Allow-Origin: *`), and unknown `Host` headers are rejected with
`400 invalid_host` — add extra host names to `server.allowed_hosts`. Phones pair via “Handy koppeln” in the launcher
(the QR code is shown for 60 s).

**License:** [MIT](LICENSE). The release bundle contains no GPL binaries (`ffmpeg`, `mpv`);
see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Contributions: [CONTRIBUTING.md](CONTRIBUTING.md).
