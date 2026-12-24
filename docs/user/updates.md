# Updates / Self-Update

> 🇩🇪 Deutsch zuerst – [English below](#english).

## Deutsch

> ⚠️ **Derzeit nur von Hand:** Die Releases sind noch nicht signiert, und QouchPotato installiert ausschließlich signierte
> Versionen. Neue Versionen werden gemeldet, die automatische Installation bricht aber mit „Authenticode check failed“ ab, ohne
> etwas zu ändern. Lade so lange den neuen Installer von den
> [Releases](https://github.com/toeck98/QouchPotato/releases) und starte ihn; Daten und Einstellungen bleiben erhalten. Stand:
> [#103](https://github.com/toeck98/QouchPotato/issues/103).

### Wie QouchPotato nach Updates sucht

- Etwa **2 Minuten nach dem Start** (± 30 s) und danach alle **`updates.check_interval_hours`** Stunden (Standard 24,
  erlaubt 1–720) fragt der Daemon die neueste Veröffentlichung von GitHub ab:
  `https://api.github.com/repos/<owner>/<name>/releases/latest` – nur lesend, **ohne Cookies, ohne Tokens, ohne
  Geräte-Kennungen**. Gesendet werden nur `User-Agent: QouchPotato/<Version>`, `Accept` und ein ETag.
- Nur saubere Versionen `vMAJOR.MINOR.PATCH` zählen. Entwürfe, Vorabversionen (`-beta`, `-rc`) und andere Tags werden
  nie angeboten. Ist nichts bekannt, meldet der Daemon `latest_version: null` – Home Assistant zeigt dann
  „unbekannt“, nie fälschlich „aktuell“.
- Änderungen an `updates.*` in den Einstellungen (z. B. Prüfintervall) wirken **sofort**, ohne Neustart.
- Administratoren steuern das Verhalten in der Konfiguration (`config.yaml`):

  ```yaml
  updates:
    policy: enabled      # enabled | check_only (nur prüfen) | disabled (aus)
    repo: toeck98/QouchPotato   # nur "owner/name", niemals eine URL
  ```

  Entwicklungs-Checkouts (`dev`) und `--simulate` zeigen „nicht unterstützt“ und installieren nie.

### Automatische Installation & IdleGate

Mit **`updates.auto_install: true`** installiert QouchPotato neue Versionen selbst – aber nur, wenn **alles** zutrifft:

| Bedingung                                                                            | Meldung, solange sie nicht erfüllt ist          |
| ------------------------------------------------------------------------------------ | ----------------------------------------------- |
| Keine Wiedergabe, keine App, kein Spiel, keine Gerätekopplung, keine aktive Vorschau | z. B. „Wiedergabe läuft“, „Spiel läuft“         |
| Mindestens `updates.idle_minutes` (Standard 30) ohne Bedienung                       | „Nicht lange genug im Leerlauf“                 |
| Daemon läuft seit mindestens 10 Minuten                                              | „Mindestlaufzeit nicht erreicht“                |
| Freier Speicher ≥ 3 × Installer-Größe + 1 GiB                                        | „Zu wenig freier Speicherplatz“                 |
| Version steht nicht auf der Sperrliste                                               | „Version nach fehlgeschlagenem Update gesperrt“ |

Solange etwas blockiert, steht das Update auf **„wartet auf Leerlauf“** und wird alle 5 Minuten neu geprüft.
Eine laufende Wiedergabe wird **nie** unterbrochen. Mit `updates.deferred_version` lässt sich eine Version
überspringen (sie wird dann nicht automatisch installiert).

### Manuelle Updates

- **Am Fernseher (Launcher):** startet sofort – der Launcher fragt vorher selbst nach.
- **Handy-Fernbedienung / Home Assistant:** läuft gerade etwas (Film, App, Spiel, Kopplung), wird das Update
  **zurückgestellt** („deferred“) und startet automatisch, sobald diese Aktivität endet – ohne die volle
  Leerlaufzeit abzuwarten. Ein zurückgestelltes oder wartendes Update lässt sich **abbrechen**, solange der
  Installer noch nicht gestartet wurde.

Während der Installation trennt QouchPotato alle Verbindungen („BYE: update“), beendet sich sauber und wird vom
Updater wieder gestartet. Die Installation selbst übernimmt das Programm `qp-updater`:
Download nur über HTTPS von GitHub, Prüfung gegen `SHA256SUMS.txt` und die Authenticode-Signatur, dann die stille
Installation (System-Installationen bleiben System-Installationen, das Datenverzeichnis bleibt erhalten).

### Rollback & Sperrliste

Schlägt die Installation fehl, spielt `qp-updater` die zuletzt funktionierende Version wieder ein
(`<Datenverzeichnis>\updates\last-good\`). Die fehlerhafte Version landet in
`<Datenverzeichnis>\updates\blocklist.json` und wird **nie wieder automatisch** installiert – so entsteht keine
Update-Schleife. Das Ergebnis des letzten Updates steht in `updates\last-result.json` und wird nach dem Neustart
in den Einstellungen bzw. in Home Assistant angezeigt.

Wenn etwas kaputt wirkt (fehlende Ordner, falsche Rechte, kaputte Einstellungen):

```powershell
# im Programmordner; --json gibt das Ergebnis für den Support aus
.\node.exe packages\daemon\dist\main.js repair
```

### Home Assistant

Die Integration kommt über HACS und aktualisiert sich dort getrennt vom HTPC. Die Reihenfolge ist egal. Die
`update`-Entität zeigt und startet Updates des HTPC, siehe [Home Assistant](home-assistant.md).

### Bitte nicht …

- … Protokolldateien (`logs\*.log`, `update-installer.log`) per **Doppelklick** „ausführen“ oder mit Programmen öffnen,
  die sie verändern. Zum Lesen einen Texteditor nutzen; zum Teilen eine **Kopie** verschicken.
- … `qp-updater.exe` **von Hand** aus dem Programmordner (`{app}\bin`) starten. Der Updater läuft immer aus einer
  eigenen Kopie unter `updates\run\<id>\` und wird nur vom Daemon bzw. dem QouchPotatoBroker gestartet. Ein
  manueller Aufruf aus `{app}` kann sich beim Installieren selbst im Weg stehen.
- … Dateien in `updates\` (Sperrliste, Ergebnisse) von Hand bearbeiten – lieber `repair` verwenden oder eine Version
  bewusst überspringen.

---

## English

> ⚠️ **Manual for now:** releases are not signed yet, and QouchPotato only installs signed versions. New versions are
> reported, but the installation stops with "Authenticode check failed" and changes nothing. Until then download and run the
> new installer from the [releases](https://github.com/toeck98/QouchPotato/releases); data and settings are kept. Status:
> [#103](https://github.com/toeck98/QouchPotato/issues/103).

### How QouchPotato checks for updates

- About **2 minutes after start** (± 30 s jitter) and then every **`updates.check_interval_hours`** hours (default 24,
  1–720 allowed) the daemon asks GitHub for the latest release:
  `https://api.github.com/repos/<owner>/<name>/releases/latest` – read-only, **no cookies, no tokens, no machine
  identifiers**. Only `User-Agent: QouchPotato/<version>`, `Accept` and an ETag are sent.
- Only clean `vMAJOR.MINOR.PATCH` tags count. Drafts, pre-releases (`-beta`, `-rc`) and other tags are never offered.
  When nothing is known, the daemon reports `latest_version: null`, so Home Assistant shows "unknown" – never a false
  "up to date".
- Changes to `updates.*` in the settings (e.g. the check interval) apply **immediately**, no restart required.
- Administrators control the behaviour in the config (`config.yaml`): `updates.policy` = `enabled` | `check_only` |
  `disabled`, `updates.repo` = `owner/name` (never a URL). `dev` checkouts and `--simulate` runs report "unsupported"
  and never install.

### Automatic installation & IdleGate

With **`updates.auto_install: true`** QouchPotato installs new releases by itself, but only when **all** of these hold:
no playback, app, game, pairing or active preview; idle for at least `updates.idle_minutes` (default 30); the daemon
has been running for 10+ minutes; free disk space ≥ 3 × installer size + 1 GiB; the version is not on the blocklist.
Otherwise the update is **"waiting for idle"** and re-evaluated every 5 minutes. Playback is **never** interrupted.
`updates.deferred_version` skips a version for automatic installs.

### Manual updates

- **On the TV (launcher):** starts right away (the launcher asks for confirmation itself).
- **Phone remote / Home Assistant:** if something is going on (movie, app, game, pairing) the update is
  **deferred** and starts automatically as soon as that activity ends, without waiting for the full idle time.
  A deferred or waiting update can be **cancelled** until the installer has been started.

During the update QouchPotato closes all connections ("BYE: update"), stops cleanly and is restarted by the updater.
`qp-updater` downloads only over HTTPS from GitHub, verifies `SHA256SUMS.txt` and the Authenticode
signature and runs the silent installer (system installs stay system installs, the data directory is kept).

### Rollback & blocklist

If the installation fails, `qp-updater` reinstalls the last working version (`<dataDir>\updates\last-good\`). The
failed version is added to `<dataDir>\updates\blocklist.json` and is **never installed automatically again** – no
update loops. The outcome is stored in `updates\last-result.json` and shown after the restart. If something looks
broken, run `.\node.exe packages\daemon\dist\main.js repair` in the program folder (add `--json` for support).

### Please don't …

- … "run" log files (`logs\*.log`, `update-installer.log`) by **double-clicking** them or open them with tools that
  modify them. Use a text editor; share a **copy**.
- … start `qp-updater.exe` **manually** from the program folder (`{app}\bin`). The updater always runs from its own copy
  under `updates\run\<id>\` and is only started by the daemon or the QouchPotatoBroker.
- … edit files in `updates\` (blocklist, results) by hand – use `repair` or skip a version instead.
