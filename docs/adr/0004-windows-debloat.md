# ADR 0004: Opt-in-Debloat für Windows 11

- **Status:** vorgeschlagen – geplant, noch keine Code-Umsetzung
- **Kontext:** Phase 0 des Windows-11-Debloat-Plans. Diese Datei legt den Rahmen fest; die mit `[U]` markierten Annahmen
  sind noch ungeprüft.
- **Ideenquelle:** [`Raphire/Win11Debloat`](https://github.com/Raphire/Win11Debloat)

## Kontext

Auf dem HTPC stören Werbung, Vorschläge, Widgets und vorinstallierte Consumer-Apps die Bedienung am Fernseher.
Gleichzeitig hängt QouchPotato an vielen Windows-Bausteinen (Edge, SMTC, HDR, CEC, VPN). Ein pauschales Debloating kann
diese unbemerkt beschädigen. Entfernt werden darf deshalb nur, was ausdrücklich gewählt wurde und sich zurücknehmen
lässt.

## Entscheidung

1. QouchPotato bekommt ein **eigenes, deklaratives Modul für Windows PowerShell 5.1** unter `deploy/windows/debloat/`:

   | Datei            | Aufgabe                                   |
   | ---------------- | ----------------------------------------- |
   | `debloat.ps1`    | Einstieg mit `-Action`                    |
   | `QpDebloat.psm1` | Logik für Status, Plan, Anwenden und Undo |
   | `catalog.json`   | Maßnahmen je Profil und Scope             |
   | `protected.json` | Do-Not-Touch-Liste, im Code erzwungen     |

2. **Win11Debloat dient ausschließlich als Ideenquelle.** Es gibt keinen Download zur Laufzeit und kein Vendoring.
3. **Standard ist AUS** (`None`). Ohne ausdrückliche Wahl ändert sich nichts.
4. Alle drei Profile werden angeboten. Beim Anwenden wählt der Nutzer die Stufe ausdrücklich.

### Profile

| Profil        | Scope                                                    | Inhalt                                                                                           |
| ------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `Safe`        | nur User                                                 | Werbung, Tipps, Vorschläge, Websuche im Startmenü und Werbe-ID aus; keine App wird entfernt      |
| `Recommended` | User + Machine                                           | `Safe` und die Maßnahmen unten                                                                   |
| `Aggressive`  | User + Machine, ausdrückliche Wahl mit Zusatzbestätigung | `Recommended`; Smartphone-Link, Quick Assist, Karten und Cross-Device entfernen; `DiagTrack` aus |

`Recommended` ergänzt `Safe` um:

- Widgets, Copilot und Recall per Policy aus
- Telemetrie auf „Erforderlich“
- Spielaufzeichnung aus; die Xbox Game Bar bleibt installiert
- Edge: Startup-Boost und Hintergrundbetrieb aus
- Delivery Optimization ohne Peers
- ausgewählte Consumer-Apps entfernen

**Apps werden vorerst nur für den TV-Benutzer entfernt**, auch bei `Aggressive`. Das lässt sich leichter zurücknehmen
als ein globales Deprovisioning.

## Do-Not-Touch-Liste

Das Modul erzwingt diese Liste über `protected.json`. Ein Katalogeintrag, der sie berührt, wird nicht ausgeführt.

| Bereich              | Geschützt                                                                           |
| -------------------- | ----------------------------------------------------------------------------------- |
| Browser              | Microsoft Edge und WebView2                                                         |
| Store und Lizenzen   | Microsoft Store, App Installer, Lizenzdienste, `DolbyLaboratories.*`                |
| Audio                | Audio, WASAPI, HDMI-Audio der GPU                                                   |
| Bild                 | Codecs (HEVC, AV1, VP9, Dolby), HDR, `VideoSettings`, GPU-Treiber                   |
| Eingabe und Funk     | Bluetooth-Dienste, XInput, GameInput, `XboxGipSvc`                                  |
| Xbox                 | Paket der Xbox Game Bar (wegen `Win+Alt+B` für HDR), Xbox Identity, Gaming Services |
| Medienschnittstellen | PowerShell 5.1, WinRT, `NPSMSvc` (SMTC)                                             |
| Netzwerk             | LAN, WLAN, DNS, mDNS, `MpsSvc`                                                      |
| VPN und Broker       | WireGuard, NordVPN, `QouchPotatoBroker`                                             |
| System               | Aufgabenplanung, `explorer.exe`, DPAPI, `CryptSvc`                                  |
| Sicherheit           | Defender, SmartScreen, UAC, Windows Update                                          |
| Hardware             | USB und Serial (Pulse-Eight CEC, HDMI-Grabber)                                      |
| Energie              | Energie- und Standby-Einstellungen (Wake-on-LAN, CEC)                               |

## Sicherheit

- **Keine Fernauslösung:** Der `QouchPotatoBroker` erhält kein `debloat_apply`. Launcher, PWA und Home Assistant können
  kein Debloating starten. Dort gibt es später nur einen lesenden Status mit Hinweis auf Build-Drift.
- **Self-Updates** (`/VERYSILENT`) lösen nie ein Debloating aus.
- **Getrennte Scopes:** User und Machine werden getrennt angewendet, weil das UAC-Adminkonto vom TV-Benutzer abweichen
  kann. Sonst landen User-Einstellungen im falschen Profil.
- **Undo-Journal:** Es liegt geschützt unter `%ProgramData%\QouchPotato\debloat\` (nur `SYSTEM` und Administratoren)
  oder unter `%LOCALAPPDATA%\QouchPotato\debloat\`.
- **Wiederherstellungspunkt:** Vor `Apply` ist ein Systemwiederherstellungspunkt Pflicht. Nur `-SkipRestorePoint`
  überspringt ihn.

## Bedienung

### Erstinstallation

- `setup-appliance.ps1 -Debloat None|Ask|Safe|Recommended|Aggressive`
- Inno-Setup-Installer: Checkbox auf der Abschlussseite, nicht angehakt
  (`Flags: postinstall skipifsilent unchecked`)

### Nachträglich

- Eintrag im Startmenü
- `debloat.ps1 -Action Status|Plan|Apply|Undo`

### Exit-Codes

| Code   | Bedeutung             |
| ------ | --------------------- |
| `0`    | OK                    |
| `1`    | Fehler                |
| `2`    | Drift (bei `Status`)  |
| `3010` | Neustart erforderlich |

## Konsequenzen

- Katalog und Schutzliste müssen selbst gepflegt werden; neue Ideen aus Win11Debloat kommen nicht automatisch an.
- Funktionsupdates von Windows können Einstellungen zurücksetzen oder Apps neu installieren. `Status` meldet das als
  Drift; erneut angewendet wird nur von Hand.
- `Undo` stützt sich auf das Journal. Wie vollständig sich entfernte Apps wiederherstellen lassen, ist zu prüfen.
- Andere Windows-Benutzer behalten ihre Apps.

## Offene Prüfungen vor Phase 1/2

Bereits per Doku-/Web-Recherche geklärt:

- [x] Lizenz und CLI von Win11Debloat: **MIT-Lizenz**, Parameter u. a. `-RunDefaults` und `-Silent` (Schnellstart via `irm "https://win11debloat.raphi.re/"` ohne Hash-Pinning).
- [x] `Checkpoint-Computer` (PowerShell 5.1): strikte **24-Stunden-Sperre** (`SystemRestorePointCreationFrequency`), erfordert Adminrechte.
- [x] `pwsh` auf `ubuntu-latest`: vorinstalliert inkl. `Pester` und `PSScriptAnalyzer` (`actions/runner-images`).
- [x] `AllowNewsAndInterests` (Widgets-Richtlinie): nativ über Gruppenrichtlinie (`gpedit.msc`) ab **Pro/Enterprise/Education**; Home-Abweichungen über `editions` im Katalog abbilden.

Noch vor Phase 1/2 bzw. in der Win11-VM zu prüfen:

- [ ] Edition-Abhängigkeit der übrigen geplanten Policies (Copilot, Recall, Telemetrie, Delivery Optimization) auf Windows 11 Home vs. Pro.
- [ ] `[U]` Xbox Game Bar: Schaltet `Win+Alt+B` HDR auch bei deaktivierter Spielaufzeichnung zuverlässig um? (Dass `Win+Alt+B` die Game Bar voraussetzt, ist per Microsoft-Doku bestätigt.)
- [ ] `[U]` Verhalten nur pro Benutzer entfernter Appx-Pakete nach Windows-11-Funktionsupdates.
- [ ] Wiederherstellungspunkt bei reinem User-Scope-Lauf (`Safe`): Da `Checkpoint-Computer` Adminrechte braucht, wird der Wiederherstellungspunkt nur für den `Machine`-Scope erzwungen (oder `Safe` fragt optional danach).

## Roadmap

| Phase | Inhalt                                                                                 |
| ----- | -------------------------------------------------------------------------------------- |
| 0     | Dieses ADR; offene Prüfungen                                                           |
| 1     | `catalog.json`, `protected.json`, `Status` und `Plan` (nur lesend), Tests              |
| 2     | `Apply` und `Undo` mit Journal für `Safe`                                              |
| 3     | Machine-Scope, Wiederherstellungspunkt, `Recommended`                                  |
| 4     | `Aggressive`, Einbindung in `setup-appliance.ps1`, Installer und Startmenü             |
| 5     | Lesender Status mit Build-Drift in den Oberflächen und Home Assistant; Abnahme am HTPC |

## Tests und Verifikation

| Ebene       | Prüft                                                                                                 |
| ----------- | ----------------------------------------------------------------------------------------------------- |
| Linux-CI    | Schema von Katalog und Schutzliste, keine Überschneidung beider, Profillogik mit simulierten Aufrufen |
| Windows-CI  | Syntax und Tests unter Windows PowerShell 5.1, `Plan` ändert nichts                                   |
| Win11-VM    | Je Profil `Apply` → Neustart → `Status` → `Undo`; Drift nach einem Funktionsupdate                    |
| Echter HTPC | HDR (`Win+Alt+B`), Atmos, CEC, Bluetooth und Controller, SMTC, VPN, Wake-on-LAN, Edge-Kiosk           |

## Verworfene Alternativen

- **Win11Debloat zur Laufzeit laden:** führt fremden, veränderlichen Code mit Adminrechten aus.
- **Win11Debloat vendoren:** bringt mehr mit, als die Appliance braucht, und kennt ihre Schutzliste nicht.
- **Globales Deprovisioning:** schwerer zurückzunehmen.
- **Auslösung über den Broker:** würde eine tiefgreifende Systemänderung aus der Ferne erreichbar machen.
