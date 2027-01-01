# API

Alle Pfade gelten für `http://<htpc>:8080`. Anfragen und Antworten sind JSON, Fehler haben die Form
`{ "ok": false, "error": "<code>", "message": "…" }`. Die genauen Felder stehen als Zod-Schemas in
[`packages/protocol/src`](../packages/protocol/src), der Zustand und die WebSocket-Nachrichten zusätzlich als JSON-Schema in
[`packages/protocol/schema`](../packages/protocol/schema).

## Anmeldung

Token als `Authorization: Bearer <token>` oder `X-API-Token: <token>` senden, am WebSocket auch als `/ws?token=<token>`.

| Rolle    | Wer                      | Token                                      |
| -------- | ------------------------ | ------------------------------------------ |
| `master` | Launcher, eigene Skripte | API-Token des HTPC, darf alles             |
| `device` | Handy                    | entsteht beim Koppeln, einzeln widerrufbar |
| `ha`     | Home Assistant           | entsteht beim Koppeln, einzeln widerrufbar |

Die Spalten **Handy** und **HA** zeigen, was diese Rollen dürfen; `master` darf immer. Fehlt das Recht, antwortet der
Daemon mit 403.

Ohne Token erreichbar sind nur:

- `GET /health`
- `POST /api/v1/pairing/complete`: tauscht den 6-stelligen Code gegen ein Geräte-Token
- `GET /img/v1/:provider/:ref` und `GET /video/v1/trailer/:key`: Bilder und Trailer, nur mit gültiger, ablaufender Signatur
- die Oberflächen unter `/`, `/remote/` und `/twitch.html`; die Verbindung der Twitch-Seite zum Daemon braucht einen Zufallsschlüssel
- `GET /api/v1/player/overlay`: die leere Seite des HTML-Player-Overlays; Zustand und Aktionen brauchen ein Token

## Zustand und System

| Methode | Pfad                                | Zweck                                                                       | Handy | HA  |
| ------- | ----------------------------------- | --------------------------------------------------------------------------- | :---: | :-: |
| GET     | `/api/v1/state`                     | Gesamter Zustand                                                            |   ✓   |  ✓  |
| GET     | `/api/v1/capabilities`              | Version, Installationsart, `instance_id` und was hier wirklich funktioniert |   ✓   |  ✓  |
| GET     | `/api/v1/diagnostics`               | Diagnose ohne Secrets                                                       |   –   |  ✓  |
| GET     | `/api/v1/settings`                  | Einstellungen lesen                                                         |   ✓   |  ✓  |
| PATCH   | `/api/v1/settings`                  | Einstellungen ändern, nur die genannten Felder                              |   –   |  –  |
| POST    | `/api/v1/system/app`                | `desktop`: zum Windows-Desktop; `quit`: beenden (nur Launcher am Gerät)     |   ✓   |  ✓  |
| POST    | `/api/v1/system/power`              | TV an/Standby, Energiesparen, Neustart, Herunterfahren                      |   ✓   |  ✓  |
| POST    | `/api/v1/activity/manual-inhibitor` | Bildschirmschoner und automatische Updates sperren oder freigeben           |   ✓   |  ✓  |

`POST /api/v1/system/app` `{ "action": "desktop" | "quit" }`:

- `desktop` schließt den Launcher und zeigt den Windows-Desktop (`state.active_app: "desktop"`). Daemon, Handy,
  Home Assistant und CEC laufen weiter; bis etwas gestartet wird, startet der Launcher nicht neu und der
  Bildschirmschoner ruht. Dasselbe macht `apps.launch` mit `app: "desktop"`, zurück geht es mit `app: "launcher"`.
- `quit` beendet den Daemon samt den von ihm gestarteten Apps (Exit-Code 0). Erlaubt ist das nur dem Launcher auf dem
  Gerät selbst (Master-Token, Anfrage von diesem PC), sonst 403; während ein Update läuft 409 `update_in_progress`.
  Über den WebSocket gibt es die Aktion nicht.

## Apps, Eingaben, Wiedergabe

| Methode | Pfad                            | Zweck                                       | Handy | HA  |
| ------- | ------------------------------- | ------------------------------------------- | :---: | :-: |
| POST    | `/api/v1/apps/launch`           | App starten oder nach vorn holen            |   ✓   |  ✓  |
| POST    | `/api/v1/input/key`             | Taste senden                                |   ✓   |  ✓  |
| POST    | `/api/v1/input/text`            | Text tippen                                 |   ✓   |  ✓  |
| POST    | `/api/v1/media/transport`       | Wiedergabe steuern                          |   ✓   |  ✓  |
| GET     | `/api/v1/player/tracks`         | Video-, Ton- und Untertitelspuren (Player)  |   ✓   |  ✓  |
| POST    | `/api/v1/player/tracks`         | Spur wählen: `{kind, id}`, `id: "no"` = aus |   ✓   |  ✓  |
| GET     | `/api/v1/player/overlay/state`  | Zustand für das HTML-Player-Overlay         |   ✓   |  ✓  |
| POST    | `/api/v1/player/overlay/action` | Aktion des Overlays: `{type, …}`            |   ✓   |  ✓  |

Solange der eingebaute Player läuft, stehen die Spuren auch in `state.media.tracks`. `kind` ist `video`,
`audio` oder `sub`; das Bild lässt sich nicht abschalten. Am Fernseher öffnet die OK-Taste während der
Wiedergabe das Spurmenü über dem Video (Pfeile wählen, Zurück schließt).

| Methode | Pfad                             | Zweck                                             | Handy | HA  |
| ------- | -------------------------------- | ------------------------------------------------- | :---: | :-: |
| GET     | `/api/v1/player/mpv`             | Ist mpv da, wird es geladen, warum scheiterte es? |   –   |  –  |
| POST    | `/api/v1/player/mpv/install`     | mpv laden (antwortet sofort)                      |   –   |  –  |
| GET     | `/api/v1/setup/apps`             | Steam, Hyperion, Pear Desktop: installiert?       |   –   |  –  |
| POST    | `/api/v1/setup/apps/:id/install` | App per winget installieren (antwortet sofort)    |   –   |  –  |

`:id` ist `steam`, `hyperion` oder `pear`, andere Werte gibt es nicht; welches winget-Paket dahintersteht, legt der
Daemon fest. Installieren darf nur der Launcher auf dem HTPC selbst (Master-Token, Anfrage von diesem PC). Eine
Windows-Abfrage (UAC) wird dort mit Maus oder Tastatur bestätigt.

Der Stand des Einrichtungs-Assistenten steht in den Einstellungen unter `setup` (`finished`, `completed`,
`skipped`).

### Erweiterung im YouTube-Fenster

Zwei Routen gehören allein der Edge-Erweiterung im YouTube-Kiosk. Sie nehmen keine API-Token an, sondern nur
Anfragen von diesem PC mit dem Token des laufenden YouTube im Header `X-QP-Bridge-Token`. Das Token entsteht bei
jedem YouTube-Start und endet mit YouTube; es gilt für nichts anderes.

- `POST /api/v1/youtube-bridge/heartbeat` `{ "seq": <zahl|null> }`: wartet, bis sich etwas ändert (höchstens 20 s),
  und antwortet `{ ok, seq, foreground }`. Die nächste Anfrage mit derselben `seq` bestätigt, dass pausiert ist.
- `POST /api/v1/youtube-bridge/exit` `{}`: beendet YouTube, wenn es im Vordergrund ist.

## Mediathek und Konten

| Methode | Pfad                                                | Zweck                                                                  | Handy | HA  |
| ------- | --------------------------------------------------- | ---------------------------------------------------------------------- | :---: | :-: |
| GET     | `/api/v1/catalog/:section`                          | Reihen eines Bereichs                                                  |   ✓   |  ✓  |
| GET     | `/api/v1/catalog/item/:id`                          | Details eines Eintrags                                                 |   ✓   |  ✓  |
| POST    | `/api/v1/catalog/play`                              | Eintrag abspielen; das Konto wählt der Daemon, wenn keines genannt ist |   ✓   |  ✓  |
| POST    | `/api/v1/images/reload`                             | Bild-Zwischenspeicher leeren, Bildadressen erneuern                    |   –   |  –  |
| GET     | `/api/v1/jellyfin/profiles`                         | Jellyfin-Konten                                                        |   ✓   |  ✓  |
| POST    | `/api/v1/jellyfin/profiles/quickconnect`            | Konto per Quick Connect hinzufügen                                     |   ✓   |  –  |
| GET     | `/api/v1/jellyfin/profiles/quickconnect/:sessionId` | Stand der Quick-Connect-Anmeldung                                      |   ✓   |  –  |
| POST    | `/api/v1/jellyfin/profiles/login`                   | Konto mit Passwort hinzufügen                                          |   ✓   |  –  |
| POST    | `/api/v1/jellyfin/profiles/active`                  | Zuschauer wechseln                                                     |   ✓   |  ✓  |
| PATCH   | `/api/v1/jellyfin/profiles/:id`                     | Konto ändern                                                           |   –   |  –  |
| DELETE  | `/api/v1/jellyfin/profiles/:id`                     | Konto entfernen                                                        |   –   |  –  |
| POST    | `/api/v1/jellyfin/app-launch`                       | Jellyfin-App mit einem Konto starten                                   |   ✓   |  ✓  |
| POST    | `/api/v1/steam/switch-account`                      | Steam-Konto wechseln                                                   |   ✓   |  ✓  |
| POST    | `/api/v1/steam/switch-account/cancel`               | Wechsel abbrechen                                                      |   ✓   |  ✓  |

`POST /api/v1/catalog/play` nimmt für Jellyfin optional `audio_track_index` und `subtitle_track_index` (`-1`: keine
Untertitel) an. Die Werte sind `index` aus `media_streams` der Details, ohne Angabe gelten die Vorgaben des Kontos.
Nennen die Details eine `media_item_id` (nächste Folge einer Serie), gehört sie mit in die Anfrage.

## Trailer

| Methode | Pfad                        | Zweck                                        | Handy | HA  |
| ------- | --------------------------- | -------------------------------------------- | :---: | :-: |
| GET     | `/api/v1/trailers/item/:id` | Gefundene Trailer eines Titels               |   ✓   |  ✓  |
| GET     | `/api/v1/trailers/queue`    | Ausstehende Downloads (höchstens 50)         |   ✓   |  ✓  |
| POST    | `/api/v1/trailers/override` | Anderen Trailer festlegen                    |   ✓   |  ✓  |
| POST    | `/api/v1/trailers/sync`     | Downloads anhalten, fortsetzen, Cache leeren |   ✓   |  ✓  |
| POST    | `/api/v1/trailers/preview`  | Trailer der ausgewählten Karte anfordern     |   –   |  –  |
| POST    | `/api/v1/trailers/state`    | Der Launcher meldet, was läuft               |   –   |  –  |
| POST    | `/api/v1/trailers/error`    | Der Launcher meldet eine defekte Datei       |   –   |  –  |

Einstellungen unter `trailers` (`PATCH /api/v1/settings`):

- `pace`: `gentle` (60 YouTube-Downloads pro Stunde, 300 pro Tag), `normal` (120/600, Standard) oder `fast` (200/1000).
  Nach einer Bot-Prüfung oder „zu viele Anfragen“ setzt der Daemon `gentle`.
- `max_height`: `1080` (Standard) oder `2160` für 4K.
- `load_scope`: `visible` (Standard) lädt vorab, was Startseite und Bereiche zeigen; `all` auch ganze
  Spielebibliotheken und ausgeblendete Konten.
- `kinocheck`: Trailer-Suche bei KinoCheck, Standard `true`.

Der Zustand `trailers.youtube_stats` zählt auf diesem PC `bot_checks`, `rate_limits` und `unsuitable` (gelöschte,
gesperrte oder ungeeignete Videos); `slowed_down_at` nennt, wann das Tempo automatisch gesenkt wurde. Ungeeignete
Videos zählen nicht zum Stunden- und Tageslimit, sondern getrennt mit gleich hohen Grenzen.

## Zwischenspeicher

| Methode | Pfad                                 | Zweck                                             | Handy | HA  |
| ------- | ------------------------------------ | ------------------------------------------------- | :---: | :-: |
| GET     | `/api/v1/cache`                      | Anzahl und Größe je Kategorie                     |   ✓   |  ✓  |
| GET     | `/api/v1/cache/:category/items`      | Einträge einer Kategorie, seitenweise             |   –   |  –  |
| POST    | `/api/v1/cache/:category/items/:key` | Eintrag löschen, neu laden oder dauerhaft sperren |   –   |  –  |
| POST    | `/api/v1/cache/:category/clear`      | Kategorie leeren                                  |   –   |  –  |

`:category` ist `trailers`, `jellyfin_images`, `other_images`, `immich_photos` oder `tools`. Die Liste nimmt `offset`,
`limit` (höchstens 200), `search`, `sort` (`size`, `date`, `last_accessed`, jeweils absteigend) und `filter` (`all`,
`failed`) an. Eine Aktion ist `{ "action": "delete" | "refresh" | "block" }`; was bei einem Eintrag geht, steht in
seinem Feld `actions`.

- `delete` löscht die Datei. Was noch gebraucht wird, wird später wieder geladen.
- `refresh` lädt neu (`refreshed`: fertig, `refreshing`: läuft im Hintergrund).
- `block` gibt es nur für Trailer: Der Titel bekommt in `trailers.overrides` „kein Trailer“ und wird nicht mehr
  geladen. Rückgängig macht das `POST /api/v1/trailers/override` ohne `video`.
- `tools` (`ffmpeg`, `yt-dlp`, `deno`, `mpv`) lassen sich nur neu laden, und nur die vom Daemon geladenen.

Einträge, die nur Konten mit PIN gehören, fehlen in der Liste (`hidden` zählt sie) und lassen sich nicht einzeln
ansprechen, außer `cache.show_protected_in_cache` ist eingeschaltet. Solange irgendein Konto eine PIN hat, gilt das
auch für Jellyfin-Bilder und -Trailer unbekannter Herkunft. Übersicht und `clear` zählen und löschen alles.

### Jellyfin-Bildcache (Opt-In)

Ohne ihn teilen sich die Jellyfin-Bilder den Bild-Zwischenspeicher (256 MiB) mit allen anderen. Die Einstellungen
unter `cache`:

- `jellyfin_image_cache_enabled` (Standard `false`): eigener Speicher in `<dataDir>/cache/jellyfin-images`. Die Bilder
  der Startseite und der Bereiche werden vorab geladen, solange niemand den Rechner benutzt.
- `jellyfin_image_cache_max_gb` (Standard `2`, 0,5 bis 50): sein Limit.
- `jellyfin_image_cache_smart_next` (Standard `false`): lädt auch die Bilder der zwei folgenden Episoden und des
  nächsten Films einer Collection.

Das Vorabladen erscheint als Auftrag `jellyfin-images` unter den Downloads. `POST /api/v1/images/reload` leert auch
diesen Speicher. Nach dem Abschalten bleiben die Dateien liegen, bis sie im Cache-Menü gelöscht werden.

## Fotos und Bildschirmschoner

| Methode | Pfad                              | Zweck                                               | Handy | HA  |
| ------- | --------------------------------- | --------------------------------------------------- | :---: | :-: |
| POST    | `/api/v1/ambient`                 | Bildschirmschoner starten oder beenden              |   ✓   |  ✓  |
| POST    | `/api/v1/ambient/color`           | Farbe des aktuellen Fotos für das Ambilight         |   –   |  –  |
| GET     | `/api/v1/apps/youtube/user-agent` | User-Agent aus der Konfiguration (nur Master-Token) |   –   |  –  |
| GET     | `/api/v1/backgrounds`             | Eigene Hintergrundbilder                            |   –   |  –  |
| GET     | `/api/v1/photos/playlist`         | Nächste Fotos                                       |   –   |  –  |
| GET     | `/api/v1/photos/gallery`          | Eine Seite der Galerie am TV                        |   –   |  –  |
| GET     | `/api/v1/immich/status`           | Verbindung zu Immich                                |   ✓   |  –  |
| POST    | `/api/v1/immich/connect`          | Immich verbinden                                    |   –   |  –  |
| DELETE  | `/api/v1/immich/connect`          | Verbindung trennen                                  |   –   |  –  |
| GET     | `/api/v1/immich/albums`           | Alben                                               |   ✓   |  –  |
| POST    | `/api/v1/immich/selection`        | Alben auswählen                                     |   ✓   |  –  |

## Musik

| Methode | Pfad                      | Zweck                                      | Handy | HA  |
| ------- | ------------------------- | ------------------------------------------ | :---: | :-: |
| GET     | `/api/v1/music/library`   | Favoriten und zuletzt Gehörtes             |   ✓   |  ✓  |
| GET     | `/api/v1/music/search`    | Suche                                      |   ✓   |  ✓  |
| GET     | `/api/v1/music/playlists` | Playlists aus der eigenen Mediathek        |   ✓   |  ✓  |
| POST    | `/api/v1/music/play`      | Titel, Playlist, Album oder Link abspielen |   ✓   |  ✓  |
| POST    | `/api/v1/music/transport` | Wiedergabe steuern                         |   ✓   |  ✓  |
| POST    | `/api/v1/music/volume`    | Lautstärke                                 |   ✓   |  ✓  |
| POST    | `/api/v1/music/mode`      | Zufall und Wiederholen                     |   ✓   |  ✓  |
| PUT     | `/api/v1/music/favorites` | Favoriten ändern                           |   ✓   |  ✓  |
| POST    | `/api/v1/music/setup`     | Pear Desktop verbinden                     |   –   |  –  |

## Twitch

| Methode | Pfad                         | Zweck                             | Handy | HA  |
| ------- | ---------------------------- | --------------------------------- | :---: | :-: |
| GET     | `/api/v1/twitch/auth`        | Stand der Anmeldung               |   ✓   |  –  |
| POST    | `/api/v1/twitch/auth/device` | Anmeldung mit Gerätecode beginnen |   ✓   |  –  |
| DELETE  | `/api/v1/twitch/auth/device` | Laufende Anmeldung abbrechen      |   ✓   |  –  |
| DELETE  | `/api/v1/twitch/auth`        | Abmelden                          |   –   |  –  |
| POST    | `/api/v1/twitch/chat`        | Chat ein- oder ausblenden         |   ✓   |  ✓  |
| POST    | `/api/v1/twitch/player`      | Player wählen (`embed` / `mpv`)   |   ✓   |  ✓  |

## Ambilight, VPN, Bluetooth

| Methode | Pfad                           | Zweck                                                | Handy | HA  |
| ------- | ------------------------------ | ---------------------------------------------------- | :---: | :-: |
| POST    | `/api/v1/ambilight/state`      | Ambilight schalten, Helligkeit, Modus, Effekt        |   ✓   |  ✓  |
| POST    | `/api/v1/vpn/connect`          | VPN mit einem Land verbinden                         |   ✓   |  ✓  |
| POST    | `/api/v1/vpn/disconnect`       | VPN trennen                                          |   ✓   |  ✓  |
| GET     | `/api/v1/bluetooth/devices`    | Geräte                                               |   ✓   |  –  |
| POST    | `/api/v1/bluetooth/observe`    | Geräteliste aktuell halten, solange sie sichtbar ist |   ✓   |  –  |
| POST    | `/api/v1/bluetooth/scan`       | Geräte suchen                                        |   ✓   |  –  |
| POST    | `/api/v1/bluetooth/pair`       | Koppeln                                              |   ✓   |  –  |
| POST    | `/api/v1/bluetooth/connect`    | Verbinden                                            |   ✓   |  –  |
| POST    | `/api/v1/bluetooth/disconnect` | Trennen                                              |   ✓   |  –  |
| POST    | `/api/v1/bluetooth/remove`     | Entfernen                                            |   ✓   |  –  |

## Updates

| Methode | Pfad                      | Zweck                                                                  | Handy | HA  |
| ------- | ------------------------- | ---------------------------------------------------------------------- | :---: | :-: |
| GET     | `/api/v1/updates/status`  | Stand                                                                  |   ✓   |  ✓  |
| POST    | `/api/v1/updates/check`   | Jetzt suchen, höchstens einmal pro Minute                              |   ✓   |  ✓  |
| POST    | `/api/v1/updates/install` | Installieren; vom Handy und aus Home Assistant erst, wenn nichts läuft |   ✓   |  ✓  |
| POST    | `/api/v1/updates/cancel`  | Wartendes Update abbrechen                                             |   ✓   |  ✓  |

## Downloads

Trailer, Werkzeuge, Apps per winget, das Update von QouchPotato und das Vorabladen der Jellyfin-Bilder als eine Liste
von Aufträgen. Sie liegt nur im
Arbeitsspeicher und ist nicht Teil des Zustands.

| Methode | Pfad                          | Zweck                                                      | Handy | HA  |
| ------- | ----------------------------- | ---------------------------------------------------------- | :---: | :-: |
| GET     | `/api/v1/downloads`           | Laufende und wartende Aufträge zuerst, dann die beendeten  |   ✓   |  ✓  |
| POST    | `/api/v1/downloads/:id/retry` | Fehlgeschlagenen Auftrag mit `retryable: true` wiederholen |   ✓   |  ✓  |

Ein Auftrag hat `id`, `kind` (`trailer_youtube`, `trailer_jellyfin`, `trailer_steam`, `tool`, `winget`, `app_update`,
`jellyfin_images`),
`title`, `status` (`queued`, `downloading`, `completed`, `failed`, `cancelled`), `progressPct`, `bytesDownloaded`,
`bytesTotal` (jeweils `null`, wenn unbekannt), `error`, `retryable` und `updatedAt`.

Zum Wiederholen gelten zusätzlich die Rechte der jeweiligen Aktion: Werkzeuge nur mit Master-Token, Apps per winget nur
vom Launcher am TV (sonst `403 forbidden`). Unbekannte Aufträge ergeben `404 not_found`, nicht wiederholbare
`409 not_retryable`. Ein gesperrtes Update ist nicht wiederholbar.
Das Vorabladen der Jellyfin-Bilder darf wiederholen, wer Einstellungen ändern darf.

Änderungen kommen als `EVENT download.progress` mit `{ "jobs": [...] }` (nur die geänderten), höchstens eines pro
Sekunde. Entfernte Aufträge werden nicht gemeldet, dafür die Liste neu lesen.

## Geräte koppeln

| Methode | Pfad                          | Zweck                                           | Handy | HA  |
| ------- | ----------------------------- | ----------------------------------------------- | :---: | :-: |
| POST    | `/api/v1/pairing/start`       | Code erzeugen                                   |   –   |  –  |
| GET     | `/api/v1/pairing/devices`     | Gekoppelte Geräte                               |   –   |  –  |
| DELETE  | `/api/v1/pairing/devices/:id` | Gerät entfernen, sein Token ist sofort ungültig |   –   |  –  |
| GET     | `/api/v1/pairing/firewall`    | Lässt die Windows-Firewall andere Geräte zu?    |   –   |  –  |
| POST    | `/api/v1/pairing/firewall`    | Firewall für das eigene Netz öffnen             |   –   |  –  |

`pairing/start` nennt neben dem Code, wo Handys die Fernbedienung erreichen: `remote_url`, z. B.
`http://192.168.1.20:8080/remote`, und mit `remote_urls` alle Kandidaten, der beste zuerst (HTTPS mit den Namen aus
`server.tls.hostnames`, Netzwerkadressen ohne VPN- und virtuelle Adapter, Rechnername). `remote_url` ist `null`, wenn
der Daemon nur auf dem PC selbst lauscht.

`pairing/firewall` antwortet mit `status` (`active`, `missing`, `unknown`, `unsupported`) und `method`: `broker` (Dienst
der Installation für alle Benutzer) oder `uac` (Windows fragt am TV nach Adminrechten). `POST` nimmt keine Parameter und
geht nur vom Launcher am TV (sonst `403 forbidden`). Die Regeln gelten nur für QouchPotato, die eingestellten Ports,
private Netzwerke und das lokale Subnetz. Fehler: `409` mit `firewall_declined` (Abfrage abgelehnt), `firewall_blocked`
(eine andere Regel blockiert), `firewall_failed` oder `firewall_unsupported`.

## WebSocket

`/ws` kennt zwei Versionen. Wer nichts sagt, bekommt Version 1: `STATE_UPDATED` mit dem ganzen Zustand nach jeder Änderung.
Neue Clients nutzen Version 2:

```text
Client  HELLO { protocol_version: 2 }      Daemon  HELLO_ACK { protocol_version, instance_id, … }
Client  SUBSCRIBE { topics: ["state"] }    Daemon  SNAPSHOT { seq, state }, danach PATCH { seq, base_seq, ops }
Client  REQUEST { id, method, params }     Daemon  RESPONSE { id, ok, result | error }
                                           Daemon  EVENT { name, payload, ts } und zum Abschied BYE { reason }
```

- `ops` sind JSON-Patches nach RFC 6902. Passt `base_seq` nicht zum letzten `seq`, ging eine Nachricht verloren: erneut
  `SUBSCRIBE` senden.
- Themen: `state`, `events`, `diagnostics`. Ohne Angabe gelten `state` und `events`.
- Für `REQUEST` gelten dieselben Rechte wie für die REST-Pfade.

**Methoden:** `state.get`, `capabilities.get`, `apps.launch`, `input.key`, `input.text`, `vpn.connect`, `vpn.disconnect`, `ambilight.set`, `media.transport`, `activity.set_manual_inhibitor`, `ambient.start`, `ambient.stop`, `system.power`, `updates.check`, `updates.install`, `updates.cancel`, `jellyfin.set_active_profile`, `steam.switch_account`, `music.transport`, `music.volume`, `music.mode`, `music.play`

## Grenzen

- Pro Minute und Client: Power und `system/app` zusammen 10, Koppeln 10, Bluetooth 60, Einstellungen 120, Tasten 600, Bilder 600, Videos 600. Darüber
  antwortet der Daemon mit 429.
- WebSocket: 64 KiB pro Nachricht, höchstens `server.max_ws_per_ip` Verbindungen pro Adresse.
- Unbekannte `Host`-Namen weist der Daemon mit 400 `invalid_host` ab (`server.allowed_hosts`).
- Webseiten anderer Herkunft dürfen weder lesen noch `/ws` öffnen (`server.cors_origins`).
