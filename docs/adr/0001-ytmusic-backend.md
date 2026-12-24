# ADR 0001: Backend für YouTube Music

- **Status:** angenommen – Laufzeitprüfung am HTPC offen
- **Kontext:** Spike 40. Grundlage ist der Quellcode von [`pear-devs/pear-desktop`](https://github.com/pear-devs/pear-desktop)
  (früher `th-ch/youtube-music`), Version 3.12.1 vom 15.11.2026, MIT-Lizenz.

## Kontext

QouchPotato soll YouTube Music im Hintergrund abspielen und vom Launcher, vom Handy und aus Home Assistant steuern.
Die Anmeldung bei Google muss in einem offiziellen Client bleiben. `yt-dlp` und inoffizielle Zugriffe mit Cookies sind
ausgeschlossen.

## Entscheidung

1. Die Musik spielt die Desktop-App **Pear Desktop** (im Startmenü: „YouTube Music“). Der Daemon steuert sie über ihr
   mitgeliefertes Plugin **„API Server“**.
2. Der Daemon spricht nur mit einem `MusicBackend`-Interface. Fällt die App weg, lässt sich ein eigener WebView2-Helfer
   (Plan B) einsetzen, ohne Launcher, PWA oder Home Assistant zu ändern.
3. Die App wird **nicht** mit QouchPotato ausgeliefert. Wer Musik möchte, installiert sie selbst.
4. Der Daemon akzeptiert als Adresse der API nur Loopback.

## Was die API kann

| Bedarf                                      | Weg                                                 | Befund                                                                  |
| ------------------------------------------- | --------------------------------------------------- | ----------------------------------------------------------------------- |
| Wiedergabe, Pause, Weiter, Zurück, Springen | `POST play`, `pause`, `next`, `previous`, `seek-to` | vorhanden                                                               |
| Lautstärke 0–100                            | `POST volume`; Zustand über `GET volume`            | vorhanden                                                               |
| Stumm                                       | `POST toggle-mute`                                  | nur Umschalten: vorher den Zustand lesen                                |
| Zufall                                      | `POST shuffle`, `GET shuffle`                       | nur Umschalten                                                          |
| Wiederholen                                 | `POST switch-repeat {iteration}`                    | nur weiterschalten: aus → alle → eins → aus                             |
| Aktueller Titel                             | `GET song`                                          | Titel, Interpret, Album, Cover, Dauer, Position                         |
| Änderungen in Echtzeit                      | WebSocket `/api/v1/ws?token=…`                      | vorhanden; meldet die Position jede Sekunde                             |
| Suche                                       | `POST search`                                       | liefert die Rohantwort von YouTube Music; der Daemon muss sie auswerten |
| Einzelnen Titel starten                     | `POST queue {videoId}`, dann `next`                 | vorhanden                                                               |
| **Playlist, Album oder Mix starten**        | –                                                   | **fehlt**                                                               |
| Bibliothek, Startseite, Verlauf             | –                                                   | fehlt                                                                   |

### Playlists, Alben und Mixe

Die App öffnet beim Start die Adresse aus `url` in ihrer `config.json`, wenn „Beim Start fortsetzen“ aktiv ist. Dort
merkt sie sich selbst den zuletzt gespielten Titel. Der Daemon nutzt denselben Weg: App beenden, `url` auf
`https://music.youtube.com/watch?list=<ID>` setzen, App wieder starten. Das dauert einige Sekunden, braucht aber keinen
zusätzlichen Zugang.

Verworfen wurde der Weg über `--remote-debugging-port`: Jedes Programm auf dem Rechner könnte darüber die
Google-Sitzung übernehmen.

## Anmeldung und Sicherheit

- `POST /auth/<id>` öffnet am Fernseher einen Dialog. Nach „Zulassen“ gibt es ein dauerhaftes Token (JWT, HS256). Es
  liegt im Secret-Store als `ytmusic.api_token`. Voreingestellt ist im Dialog „Ablehnen“.
- Das Plugin lauscht ab Werk auf **`0.0.0.0:26538`** und erlaubt CORS für alle Seiten. Es muss auf `127.0.0.1` umgestellt
  werden. Die Anleitung weist darauf hin.
- Ist die Anmeldung im Plugin abgeschaltet („No authorization“), kann jedes Programm die Musik steuern. Der Daemon
  funktioniert auch damit, empfohlen wird es nicht.

## Einbindung in Windows

- **SMTC-Kennung:** `com.github.th-ch.youtube-music`. Der Daemon ordnet diese Sitzung der Musik zu, damit sie weder den
  Bildschirmschoner sperrt noch das Ambilight umschaltet.
- **Start ohne Fenster:** `options.tray: true` und `options.appVisible: false`. Ein zweiter Start ohne Argument holt das
  Fenster nach vorn. Der Daemon darf die App deshalb nicht doppelt starten.
- **Update-Hinweis:** Die App meldet Updates in einem eigenen Dialog. Am Fernseher stört er; `options.autoUpdates: false`
  schaltet ihn ab.
- **Werbung:** Ein eingebauter Werbeblocker gehört nicht zum Funktionsumfang von QouchPotato und wird nicht eingerichtet.

## Konsequenzen

- Umfang der ersten Version: Steuerung, laufender Titel, Lautstärke, Zufall, Wiederholen, Suche, vom Nutzer gepflegte
  Favoriten und „Zuletzt gestartet“. Bibliothek und Verlauf bleiben der App selbst vorbehalten.
- Die Suche hängt vom Aufbau einer fremden Antwort ab. Unbekannte Einträge überspringt der Daemon, statt einen Fehler zu
  melden.
- Beim Start einer Playlist ist die Musik kurz weg.

## Offene Messpunkte (HTPC)

Unter Linux ließ sich die App nicht prüfen, weil die Chromium-Sandbox auf dem Entwicklungsrechner gesperrt ist.

- [ ] Startet `watch?list=<ID>` nach dem Neustart von selbst, auch bei Alben (`OLAK5uy_…`), Mixen (`RD…`) und „Mag ich“ (`LM`)?
- [ ] Wie lange dauert dieser Neustart?
- [ ] Startet die App mit `tray` und `appVisible: false`, ohne den Fokus zu ziehen?
- [ ] Meldet SMTC genau die Kennung `com.github.th-ch.youtube-music`?
- [ ] RAM- und CPU-Bedarf im Leerlauf und bei Wiedergabe.
- [ ] Wie schnell gibt die App das HDMI-Gerät nach `pause` frei?
