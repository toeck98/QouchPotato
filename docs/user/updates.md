# Updates / Self-Update

> 🇩🇪 Deutsch zuerst – [English below](#english).

## Deutsch

> ⚠️ **Einmal von Hand:** Installiere die erste Version mit signierter Selbstaktualisierung selbst: Installer von den
> [Releases](https://github.com/toeck98/QouchPotato/releases) laden und starten, Daten und Einstellungen bleiben erhalten.
> Ältere Versionen verlangen eine Authenticode-Signatur und können sich nicht selbst aktualisieren
> ([#103](https://github.com/toeck98/QouchPotato/issues/103)). Danach installiert QouchPotato nur Releases, die
> `SHA256SUMS.sig` mitbringen.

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

Die Installation übernimmt das Programm `qp-updater`: Download nur über HTTPS von GitHub, Prüfung der
**ECDSA-P-256-Signatur** von `SHA256SUMS.txt` (`SHA256SUMS.sig`, öffentlicher Schlüssel fest eingebaut) und der
Prüfsumme des Installers. Eine Authenticode-Signatur ist zusätzlich möglich, aber nicht nötig.

QouchPotato läuft währenddessen weiter. Schlägt Download oder Prüfung fehl, zeigen die Einstellungen den Grund und
nichts wird verändert. Erst wenn alles geprüft ist, trennt QouchPotato die Verbindungen („BYE: update“), beendet sich
und wird nach der stillen Installation wieder gestartet (System-Installationen bleiben System-Installationen, das
Datenverzeichnis bleibt erhalten). Hat inzwischen eine Wiedergabe, App oder ein Spiel begonnen, werden
zurückgestellte und automatische Updates verschoben. Nach einem abgebrochenen Versuch nimmt der System-Dienst
10 Minuten lang keinen neuen an.

### Update-Bildschirm

Am Fernseher zeigt ein Vollbild mit Logo, Statustext und Fortschrittsbalken den ganzen Ablauf: „Update wird
heruntergeladen…“, „Signatur wird geprüft…“, „QouchPotato wird aktualisiert…“, „Wird neu gestartet…“. Er bleibt über
das Beenden des Dienstes, die stille Installation und den Neustart hinweg stehen, bis der neue Launcher zu sehen ist.

- Kommt das Update nicht vom Fernseher und beginnt während des Downloads eine Wiedergabe, App oder ein Spiel, weicht
  der Bildschirm sofort.
- Bei einem Fehler zeigt er kurz den Grund und schließt sich.
- Geht 3 Minuten lang nichts voran (während der Installation 6 Minuten), schließt er sich von selbst.
- Das erste Update **auf** eine Version mit Update-Bildschirm läuft noch ohne ihn, weil die bisherige Version ihn
  nicht startet.

### Rollback & Sperrliste

Schlägt die Installation fehl, spielt `qp-updater` die zuletzt funktionierende Version wieder ein
(`<Datenverzeichnis>\updates\last-good\`), aber nur, wenn diese Datei zur signierten Prüfsumme der bisher
installierten Version passt. Sonst wird nichts ausgeführt; installiere dann von Hand. Die fehlerhafte Version landet in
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

### Release-Signatur einrichten (einmalig, nur Repository-Owner)

Solange der öffentliche Schlüssel nicht eingetragen ist, installiert der Updater **nichts**. Die Reihenfolge ist
wichtig: alles vor dem Release erledigen, das du von Hand installierst.

1. **GitHub-Environment anlegen:** Repository → Settings → Environments → **New environment** `release-signing`.
   - **Required reviewers:** dich selbst (**Prevent self-review** ausgeschaltet lassen, wenn du allein freigibst).
   - **Deployment branches and tags:** „Selected branches and tags“ → `main`.
2. **Schlüsselpaar erzeugen** (im Repository-Ordner, auf einem eigenen Branch, Node 22 oder neuer):

   ```sh
   node scripts/gen-release-signing-key.mjs
   ```

   Das schreibt den öffentlichen Schlüssel nach `native/src/Qp.Common/Security/release-signing-key.pub.pem` und den
   privaten nach `~/qouchpotato-release-signing.key.pem` (außerhalb des Repositorys).
3. **Secret hinterlegen:** im Environment `release-signing` → **Add environment secret** `RELEASE_SIGNING_KEY`, Inhalt
   ist die ganze private Datei einschließlich der `BEGIN`/`END`-Zeilen. Als **Environment**-Secret, nicht als
   Repository-Secret, sonst gilt die Freigabe nicht. Oder:

   ```sh
   gh secret set RELEASE_SIGNING_KEY --env release-signing < ~/qouchpotato-release-signing.key.pem
   ```

4. **Privaten Schlüssel sichern** (Passwortmanager), dann die Datei löschen. Er gehört nie ins Repository.
5. **Öffentlichen Schlüssel** per Pull Request nach `main` bringen.
6. Beim nächsten Release wartet der Job **Sign checksums** auf deine Freigabe (Actions → Lauf → **Review deployments**).
   Erst danach wird veröffentlicht. Ohne Freigabe bleibt das Release ein Entwurf. Gib **innerhalb von 7 Tagen** frei,
   danach sind die Build-Artefakte gelöscht. Solange ein Lauf wartet, warten auch weitere Release-Läufe auf `main`.
7. Diese Version **einmal von Hand installieren**. Ab der nächsten klappt das Update von selbst.

Prüfen lässt sich eine Signatur auch ohne QouchPotato:

```sh
openssl dgst -sha256 -verify native/src/Qp.Common/Security/release-signing-key.pub.pem -signature SHA256SUMS.sig SHA256SUMS.txt
```

**Schlüssel verloren oder kompromittiert:** neues Paar mit `--force` erzeugen, Secret ersetzen, veröffentlichen und
jeden PC einmal von Hand aktualisieren.

---

## English

> ⚠️ **Manual once:** install the first version with the signed self-updater yourself: download and run the installer
> from the [releases](https://github.com/toeck98/QouchPotato/releases); data and settings are kept. Older versions
> require an Authenticode signature and cannot update themselves
> ([#103](https://github.com/toeck98/QouchPotato/issues/103)). Afterwards QouchPotato only installs releases that ship
> `SHA256SUMS.sig`.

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

`qp-updater` downloads only over HTTPS from GitHub, verifies the **ECDSA P-256 signature** of `SHA256SUMS.txt`
(`SHA256SUMS.sig`, public key built in) and the installer's checksum. Authenticode is optional. QouchPotato keeps
running meanwhile; if the download or a check fails, the settings show why and nothing changes. Only when everything is
verified it closes all connections ("BYE: update"), stops, and is restarted after the silent install (system installs
stay system installs, the data directory is kept). If playback, an app or a game started in the meantime, deferred and
automatic updates are postponed. After an abandoned attempt the system service accepts no new one for 10 minutes.

### Update screen

On the TV a full screen view with logo, status text and progress bar covers the whole process (download, signature
check, install, restart). It stays up while the daemon stops, the silent installer runs and the daemon starts again,
until the new launcher is visible.

- If the update was not started on the TV and playback, an app or a game starts during the download, the screen gets
  out of the way.
- On an error it briefly shows the reason and closes.
- Without progress for 3 minutes (6 minutes while installing) it closes by itself.
- The first update **to** a version with the update screen runs without it, because the old version does not start it.

### Rollback & blocklist

If the installation fails, `qp-updater` reinstalls the last working version (`<dataDir>\updates\last-good\`), but only
if that file matches the signed checksum of the previously installed version; otherwise install by hand. The
failed version is added to `<dataDir>\updates\blocklist.json` and is **never installed automatically again** – no
update loops. The outcome is stored in `updates\last-result.json` and shown after the restart. If something looks
broken, run `.\node.exe packages\daemon\dist\main.js repair` in the program folder (add `--json` for support).

### Please don't …

- … "run" log files (`logs\*.log`, `update-installer.log`) by **double-clicking** them or open them with tools that
  modify them. Use a text editor; share a **copy**.
- … start `qp-updater.exe` **manually** from the program folder (`{app}\bin`). The updater always runs from its own copy
  under `updates\run\<id>\` and is only started by the daemon or the QouchPotatoBroker.
- … edit files in `updates\` (blocklist, results) by hand – use `repair` or skip a version instead.

### Release signing (repository owner, once)

Create the environment `release-signing` (required reviewer, branch `main`), run
`node scripts/gen-release-signing-key.mjs`, store the private key file as the environment secret
`RELEASE_SIGNING_KEY`, and merge the public key. The detailed steps are in the
[German section](#release-signatur-einrichten-einmalig-nur-repository-owner).
