# Architektur

QouchPotato besteht aus einem Daemon (Node.js) auf dem HTPC, drei Oberflächen im Browser, einigen kleinen
Windows-Programmen und einer Integration für Home Assistant.

```mermaid
flowchart LR
  subgraph UI[Oberflächen]
    L[Launcher am TV]
    R[Handy-App]
    T[Twitch-Seite]
  end
  HA[Home Assistant]
  subgraph D[Daemon]
    API[REST + WebSocket]
    ST[Zustand + Einstellungen]
    SV[Dienste]
  end
  subgraph N[Windows-Programme]
    WH[qp-winhelper]
    BR[QouchPotatoBroker]
    UP[qp-updater]
  end
  APPS[Edge · mpv · Jellyfin · Steam · ES-DE · Pear Desktop]
  NET[Jellyfin · Immich · Twitch · Hyperion · CEC]
  L & R & HA <--> API
  T <--> SV
  API <--> ST <--> SV
  SV <--> WH
  SV <--> BR
  BR --> UP
  SV --> APPS
  SV <--> NET
```

## Pakete

| Ordner                          | Inhalt                                                                                       |
| ------------------------------- | -------------------------------------------------------------------------------------------- |
| `packages/protocol`             | Datentypen für alle Seiten als Zod-Schemas, daraus erzeugte JSON-Schemas                     |
| `packages/daemon`               | Daemon: API, Zustand, Dienste, Windows-Anbindung                                             |
| `packages/ui-core`              | Gemeinsamer Client der Oberflächen: WebSocket, REST, React-Hooks                             |
| `packages/ui-launcher`          | Oberfläche am TV und die Twitch-Seite                                                        |
| `packages/ui-remote`            | Handy-App unter `/remote/`                                                                   |
| `native`                        | .NET-Programme (NativeAOT): `qp-winhelper`, `QouchPotatoBroker`, `qp-updater`                |
| `custom_components/qouchpotato` | Integration für Home Assistant                                                               |
| `packaging/windows`             | Installer (Inno Setup) und portables ZIP                                                     |
| `e2e`                           | Browsertests und Screenshots                                                                 |

## Daemon

`src/bootstrap.ts` baut alle Dienste zusammen und ist der beste Einstieg in den Code.

| Bereich          | Aufgabe                                                                                                 |
| ---------------- | ------------------------------------------------------------------------------------------------------- |
| `core/`          | Installationsart und Pfade, Einstellungen, Secrets, Log, Diagnose, Reparatur                            |
| `config/`        | Schema und Laden von `config/default.yaml` plus eigener Datei                                           |
| `state/`         | `StateStore`: der eine Zustand, den alle Oberflächen sehen                                              |
| `api/`           | REST, WebSocket, Auslieferung der Oberflächen                                                           |
| `security/`      | Token, Koppeln, Rollen, signierte Medien-Links, erlaubte Hostnamen                                      |
| `platform/`      | Fenster, Tasten, Verbindung zu `qp-winhelper` und Broker                                                |
| `services/`      | Apps, CEC, VPN, Ambilight, Bluetooth, Player, Updates, Ton, Bildschirmschoner                           |
| `services/<name>` | `catalog` (Jellyfin, Steam, Twitch-Reihen), `metadata`, `trailers`, `photos`, `music`, `twitch`        |

**Echt oder simuliert:** Alles, was Windows anfasst, steckt hinter einem Interface mit simuliertem Gegenstück. Mit
`--simulate` und auf jedem Nicht-Windows-System laufen die Attrappen. Neue Windows-Funktionen brauchen beides.

### Zustand und Einstellungen

- **Zustand** (`StateStore`): flüchtig, gehört dem Daemon. Jede Änderung geht als Patch an alle Clients
  ([WebSocket](api.md#websocket)). Neue Felder sind optional, damit ältere Clients weiterlaufen.
- **Einstellungen** (`state/settings.json`): was sich in den Oberflächen ändern lässt. Gilt sofort.
- **Konfiguration** (YAML): was zur Installation gehört, etwa Pfade, Adressen und Richtlinien. Gilt nach einem Neustart.

### Tasten

```mermaid
flowchart LR
  CEC[TV-Fernbedienung] & BT[Bluetooth, Tastatur] & NET[Handy, Home Assistant] --> IR[InputRouter]
  IR -->|globale Taste| ACT[Aktion, z. B. App starten]
  IR -->|Medientaste| MK{Wer spielt?}
  MK --> TW[Twitch] & MU[Musik] & APP[App im Vordergrund]
  IR -->|sonst| APP
```

Welche Taste was auslöst, steht unter `keymaps` in der Konfiguration. Ist im Launcher das Menü ausgeblendet, holt der
erste Tastendruck es nur zurück (`InputGate`).

### Wer den Ton bekommt

`AudioArbiter` hält die Hintergrundmusik an, bevor eine App startet, und lässt sie danach je nach Einstellung
weiterlaufen. Der eingebaute Player braucht den Ausgang allein, sonst funktioniert Dolby TrueHD nicht. Im Launcher gilt:
Was zuletzt eingeschaltet wurde, ist zu hören. Vor jedem App-Start wird der Ausgang am TV zum Standardgerät von Windows.

### Leerlauf

`ActivityTracker` ist die eine Quelle dafür, wie lange niemand etwas bedient hat und was nicht gestört werden darf.
Bildschirmschoner und automatische Updates fragen beide dort. Spiele, Wiedergabe, Koppeln und die Sperre aus Home
Assistant blockieren, solange sie dauern; ein laufender Trailer verschiebt höchstens um fünf Minuten.

### Mediathek und Konten

Jede Quelle ist ein Provider des `CatalogService` und liefert Reihen in derselben Form. Mehrere Jellyfin- und
Steam-Konten sind gleichzeitig sichtbar. Welches Konto einen Titel abspielt, entscheidet `resolveAccount()`: das Konto der
Karte, der gewählte Filter, der letzte Fortschritt, sonst das Standardkonto. Hintergrund:
[ADR 0003](adr/0003-multi-account-switching.md).

### Trailer

Der `TrailerSync` vergleicht die Mediathek mit dem Cache, sucht fehlende Trailer, lädt sie nach Priorität und räumt alte
weg. Jede Quelle hat ihre eigene Warteschlange, die nach Fehlern pausiert. Der Launcher bekommt nur signierte Links auf fertige Dateien.
Hintergrund: [ADR 0002](adr/0002-trailer-acquisition.md).

### Musik

Den Ton erzeugt Pear Desktop, der Daemon steuert die App über ihre lokale API. Der Rest kennt nur das Interface
`MusicBackend`. Hintergrund: [ADR 0001](adr/0001-ytmusic-backend.md).

## Windows-Programme

| Programm            | Läuft als                         | Aufgabe                                                                                            |
| ------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------- |
| `qp-winhelper`      | angemeldeter Benutzer             | Leerlauf, Mediensitzungen (SMTC), Tonausgänge, Bildschirme, laufendes Steam-Spiel, Prozesse        |
| `QouchPotatoBroker` | Dienst mit Systemrechten          | VPN verbinden/trennen, Firewall- und Dienststatus, Update starten                                  |
| `qp-updater`        | vom Daemon oder Broker gestartet  | Installer laden, prüfen, ausführen; bei Fehlern zurück zur letzten Version                         |

Der Daemon selbst hat **nie** Administratorrechte. Den Broker gibt es nur bei der Installation für alle Benutzer. Er kennt
genau sechs feste Befehle und nimmt weder Programme noch Befehlszeilen entgegen. Was auf einem Rechner wirklich geht,
ermittelt `CapabilityProbe`; Launcher und Handy zeigen es unter „System“ mit Begründung an.

## Sicherheit

- Jede Anfrage braucht ein Token. Handys und Home Assistant bekommen eigene, einzeln widerrufbare Token mit weniger
  Rechten ([Tabelle](api.md)). Gespeichert wird davon nur ein Hash.
- API-Schlüssel und Passwörter liegen im Secret-Store, unter Windows mit DPAPI verschlüsselt. Oberflächen, Logs und Diagnose
  sehen höchstens ihre Namen.
- Bilder holt der Daemon selbst und nur von eingerichteten Servern. Die Links sind signiert und laufen ab.
- Der Launcher öffnet keine Adressen und Programmargumente, die nicht ausdrücklich erlaubt sind.
- Werkzeuge anderer Projekte (ffmpeg, yt-dlp, deno, mpv) liegen nicht im Paket. Nachgeladene Werkzeuge werden vor dem ersten
  Start gegen Prüfsummen geprüft.

Meldewege: [SECURITY.md](../SECURITY.md).

## Vom Commit zum Release

1. Jeder Pull Request läuft durch CI unter Linux und Windows, samt Installer-Test und Browsertests.
2. `release-please` sammelt die Änderungen in einem Release-PR. Wird er gemergt, entsteht ein Entwurf.
3. `release.yml` baut und testet den Installer unter Windows, erzeugt Prüfsummen, SBOM und Herkunftsnachweis und
   veröffentlicht erst dann. Ein unfertiges Release ist deshalb nie sichtbar.
4. HTPC und HACS finden die neue Version selbst. Zur Installation: [Updates](user/updates.md).
