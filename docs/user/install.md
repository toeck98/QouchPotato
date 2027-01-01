# Installieren und einrichten

> 🇩🇪 Deutsch zuerst – [English below](#english).

## Deutsch

### Installationsart wählen

`QouchPotato-Setup-X.Y.Z-x64.exe` von den [Releases](https://github.com/toeck98/QouchPotato/releases) laden. Der Installer
bringt Node.js mit und fragt nach der Art:

|                     | Nur für mich                          | Für alle Benutzer                       |
| ------------------- | ------------------------------------- | --------------------------------------- |
| Adminrechte         | nein                                  | ja, bei Installation und Deinstallation |
| Programm            | `%LOCALAPPDATA%\Programs\QouchPotato` | `%ProgramFiles%\QouchPotato`            |
| Daten               | `%LOCALAPPDATA%\QouchPotato`          | `%ProgramData%\QouchPotato`             |
| Start               | bei deiner Anmeldung                  | bei jeder Anmeldung                     |
| Handy und HA im LAN | Freigabe beim ersten „Handy koppeln“  | ebenso, oder Haken im Installer         |
| VPN über WireGuard  | nein, nur über die NordVPN-App        | ja, über den Dienst `QouchPotatoBroker` |
| Schalter            | `/CURRENTUSER`                        | `/ALLUSERS`                             |

**Empfehlung:** „Für alle Benutzer“ für einen PC, der nur am Fernseher hängt. „Nur für mich“ zum Ausprobieren.

Der Daemon läuft in beiden Fällen ohne Adminrechte. Was auf deinem PC funktioniert und was fehlt, steht im Launcher unter
„System → Funktionen“.

**Firewall:** Damit Handy und Home Assistant den PC erreichen, braucht QouchPotato eine Regel in der Windows-Firewall. Sie
gilt nur für QouchPotato, nur für Geräte im selben Netz und nicht in öffentlichen Netzwerken; das Heimnetz muss in Windows
also als „Privat“ eingestellt sein. Der Installer legt sie nur an, wenn du bei „Für alle Benutzer“ den Haken dafür setzt
(unbeaufsichtigt: `/MERGETASKS=firewall`). Fehlt sie, bietet „Handy koppeln“ im Launcher an, sie anzulegen. Bei „Nur für
mich“ fragt Windows dabei nach Adminrechten, am besten mit Maus oder Tastatur in Reichweite.

Meldet sich beim ersten Start Windows selbst mit „Zugriff zulassen?“ für Node.js, kannst du abbrechen: Die Sperre, die
Windows dann anlegt, hebt „Handy koppeln“ mit auf.

Wer die Regeln lieber selbst anlegt, einmalig in einer PowerShell als Administrator:

```powershell
New-NetFirewallRule -DisplayName "QouchPotato" -Direction Inbound -Protocol TCP -LocalPort 8080 `
  -Profile Private -RemoteAddress LocalSubnet -Action Allow
New-NetFirewallRule -DisplayName "QouchPotato mDNS" -Direction Inbound -Protocol UDP -LocalPort 5353 `
  -Profile Private -RemoteAddress LocalSubnet -Action Allow
```

Die zweite Regel ist nur nötig, damit Home Assistant den PC von selbst findet.

**VPN über WireGuard:** [WireGuard für Windows](https://www.wireguard.com/install/) installieren und die Profile als Administrator
in den Ordner `vpn` im Datenverzeichnis legen, z. B. `nordlynx-germany.conf`. Andere WireGuard-Tunnel auf dem PC bleiben unberührt.

**Download prüfen:** Die Prüfsumme steht in `SHA256SUMS.txt` (signiert in `SHA256SUMS.sig`, siehe
[Updates](updates.md)), die Herkunft bestätigt
`gh attestation verify QouchPotato-Setup-X.Y.Z-x64.exe --repo toeck98/QouchPotato`. Der Installer hat derzeit keine
Authenticode-Signatur; Windows SmartScreen warnt deshalb beim Start.

**Unbeaufsichtigt:** `/VERYSILENT /SUPPRESSMSGBOXES /NORESTART`, dazu `/CURRENTUSER` oder `/ALLUSERS` und auf Wunsch
`/DATADIR=<Pfad>`.

**Automatische Anmeldung (nur „Für alle Benutzer“):** Der Installer bietet an, dass sich Windows nach dem Einschalten
selbst anmeldet. Der Haken ist standardmäßig aus. Er prüft Benutzername und Kennwort (nicht die PIN) und speichert das
Kennwort als LSA-Secret, das Administratoren dieses PCs auslesen können. Wer den PC einschalten kann, nutzt das Konto
ohne Kennwort. Updates und unbeaufsichtigte Läufe ändern nichts an der Anmeldung. Abschalten lässt sie sich mit
[Sysinternals Autologon](https://learn.microsoft.com/sysinternals/downloads/autologon) („Disable“); auch die
Deinstallation von QouchPotato lässt sie bestehen.

### Danach

1. **Launcher:** öffnet sich nach der Anmeldung am TV. Sonst `http://127.0.0.1:8080/` öffnen.
2. **Handy:** „Handy koppeln“ wählen und den QR-Code scannen.
3. **Apps:** Edge ist da. Steam, Hyperion und Pear Desktop (YouTube Music) kann der Einrichtungs-Assistent über
   `winget` installieren; die Windows-Abfrage (UAC) bestätigst du mit Maus oder Tastatur. Jellyfin Media Player und
   ES-DE installierst du bei Bedarf selbst. Liegen Apps nicht am üblichen Ort, trage den Pfad in der Konfiguration ein.
4. **mpv für den eingebauten Jellyfin-Player:** Ein vorhandenes mpv wird gefunden. Sonst lädt QouchPotato es selbst
   (ca. 65 MB, geprüft), sobald ein Jellyfin-Konto verbunden ist. Eigener Pfad: `player.mpv.executable`.
5. **Konten:** Beim ersten Start führt ein Assistent durch Jellyfin, Musik, Fotos, Twitch und Co.; jeder Schritt lässt
   sich überspringen. Später: „Einstellungen → System & Funktionen → Einrichtungs-Assistent“. Jellyfin und Twitch gehen
   auch am Handy.
6. **Home Assistant:** siehe [Home Assistant](home-assistant.md).

### Hintergrund des Launchers

Unter „Einstellungen → Anzeige & OLED-Schutz → Hintergrund“ wählst du, was zu sehen ist, solange kein Titel ausgewählt
ist: dunkel (Standard), ein eigenes Bild oder eine Immich-Diashow. Bild und Fotos erscheinen abgedunkelt. Eigene Bilder
(JPEG, PNG, WebP, AVIF, höchstens 10 MB) legst du in den Ordner `backgrounds` im Datenverzeichnis; die Einstellung zeigt
den vollen Pfad an.

### YouTube und Twitch verlassen

Beide laufen als Edge-Fenster im Kiosk-Modus. Dafür lädt der Daemon nur in das YouTube-Fenster eine kleine eigene
Edge-Erweiterung. Mit ihr gilt:

- `Back` bzw. `Escape` auf der YouTube-Startseite beendet YouTube. Im Video, in der Suche, auf Kanalseiten und in
  Dialogen bleibt `Back` bei YouTube. In Twitch geht `Escape` immer an die App.
- `Home` pausiert YouTube und holt den Launcher nach vorn. YouTube bleibt offen; beim nächsten Öffnen geht es an
  derselben Stelle weiter (mit Play).
- YouTube wird beendet durch `Back` auf der Startseite, langes `Back` am TV, `Alt+F4` oder den Wechsel zu einer
  anderen App.

Meldet sich die Erweiterung nicht oder bestätigt sie die Pause nicht, wird YouTube beim Verlassen beendet.

| Womit                   | So geht es zurück zum Launcher                                               |
| ----------------------- | ---------------------------------------------------------------------------- |
| Tastatur                | `Strg+Umschalt+H` oder `Alt+Pos1`; `Alt+F4` schließt die App                 |
| Bluetooth-Fernbedienung | `Home`, sofern sie die Taste „Browser Home“ sendet                           |
| TV-Fernbedienung (CEC)  | `Back` lange halten (ab ca. 0,8 s) oder `Home`, sofern der TV sie weitergibt |
| Handy                   | `Home` in der Fernbedienung                                                  |

Die Tasten gelten systemweit und lassen sich unter `keymaps.global_intercept_keys` ändern, auch mit `CTRL+`, `ALT+`,
`SHIFT+` oder `WIN+` davor. `F12` gibt Windows meist nicht frei. Ein Gamepad hat noch keine Ausstiegstaste. Welche
Tasten der Daemon belegen konnte, steht im Log unter `[hotkeys]`.

### Zum Windows-Desktop und beenden

Beides steht in den Schnelleinstellungen unter **Ein/Aus**.

- **Zum Windows-Desktop** schließt den Launcher, bis du zurückkommst: mit `Home` (TV- oder Bluetooth-Fernbedienung,
  Handy), `Strg+Umschalt+H` oder der Verknüpfung „QouchPotato“. Daemon, Handy, Home Assistant und CEC laufen weiter,
  der Bildschirmschoner von QouchPotato ruht. Steam, Jellyfin und ES-DE bleiben minimiert offen, YouTube und Twitch
  werden beendet. Den Desktop kannst du auch vom Handy oder aus Home Assistant wählen.
- **QouchPotato beenden** beendet nach einer Rückfrage alles, was QouchPotato gestartet hat, und geht nur am Gerät
  selbst. Zurück geht es über die Verknüpfung oder mit der nächsten Anmeldung. Während eines Updates ist das gesperrt.

### Windows als Appliance

Das Skript `deploy\windows\setup-appliance.ps1` stellt Windows für den Betrieb am Fernseher ein: automatische Anmeldung,
Taskleiste, HDR, Vorlagen für Jellyfin und mpv. Es braucht Adminrechte; `-WhatIf` zeigt vorher, was es ändert.

Nach dem Installer die Schritte auslassen, die er schon erledigt hat:

```powershell
.\deploy\windows\setup-appliance.ps1 -SkipTaskScheduler -SkipFirewall -WhatIf
```

Wurde die automatische Anmeldung schon im Installer eingerichtet, zusätzlich `-SkipAutoLogon` angeben.

Alle Schalter: [`deploy/windows/README.md`](../../deploy/windows/README.md).

### Fernseher einstellen (LG OLED)

Menünamen können je nach Modell abweichen.

- **SIMPLINK (HDMI-CEC) einschalten**, damit die Fernbedienung den HTPC steuert.
- **eARC einschalten**, wenn eine Soundbar oder ein Receiver Dolby TrueHD/Atmos bekommen soll.
- **HDMI-Eingang als PC benennen**, wenn das Bild beschnitten ist oder Text unscharf wirkt.
- **Schutz vor Einbrennen:** Pixel- bzw. Bildschirmverschiebung und die Anpassung der Logo-Helligkeit eingeschaltet lassen.
  QouchPotato hilft mit: Feste Elemente wandern um wenige Pixel, das Menü blendet sich über Trailern aus, und nach zehn
  Minuten startet der Bildschirmschoner.

### Bild und Ton: HDR, Dolby Vision, Dolby Atmos

Gilt für den eingebauten mpv-Player.

- **HDR10:** funktioniert, wenn in Windows HDR eingeschaltet ist.
- **Dolby Vision:** wird als **HDR10** ausgegeben, der Fernseher zeigt kein Dolby-Vision-Logo. Profil 5 und 8 werden dabei
  anhand der Dolby-Vision-Metadaten (RPU) umgerechnet, bei Profil 7 wird die Basisschicht genutzt. Für echtes Dolby Vision
  die Jellyfin-App auf dem LG-TV verwenden.
- **Dolby Atmos:** wird unverändert weitergereicht (Bitstreaming). TrueHD Atmos braucht HDMI direkt zum AV-Receiver oder
  eARC, E-AC3 Atmos geht auch über ARC. In Windows muss für den Ausgang der Exklusivmodus erlaubt sein.
- **Kein Ton bei einem Format (oft DTS):** Im Launcher unter „Einstellungen“ → „Wiedergabe & Ton“ die Durchleitung dieses
  Formats ausschalten. Es wird dann als PCM ausgegeben.

`config\mpv.conf` gilt nur für Jellyfin Media Player. Den eingebauten Player stellst du unter `player.mpv` in der
Konfiguration ein.

### Portables ZIP

`QouchPotato-X.Y.Z-win-x64.zip` entpacken und `.\node.exe packages\daemon\dist\main.js` starten. Autostart und
Dienst gibt es dabei nicht, neue Versionen entpackst du selbst.

### Reparieren und entfernen

- **Reparieren** (fehlende Ordner, defekte Einstellungen, Rechte), im Programmordner:

  ```powershell
  .\node.exe packages\daemon\dist\main.js repair
  ```

- **Entfernen:** über die Windows-Einstellungen. Programm, Dienst, Firewall-Regel und Aufgaben verschwinden, **deine Daten
  bleiben**. Mit `unins000.exe /PURGEDATA` werden auch sie gelöscht. Bei „Nur für mich“ fragt Windows für die
  Firewall-Regel nach Adminrechten; ein unbeaufsichtigtes Entfernen lässt sie deshalb stehen.
- **Installationsart wechseln:** erst deinstallieren, dann in der anderen Art installieren. Die Daten liegen je nach Art an
  einem anderen Ort und ziehen nicht mit um.

---

## English

Download `QouchPotato-Setup-X.Y.Z-x64.exe` from the [releases](https://github.com/toeck98/QouchPotato/releases); Node.js is
included.

|                   | Just me                               | All users                                    |
| ----------------- | ------------------------------------- | -------------------------------------------- |
| Admin rights      | no                                    | yes, for installing and uninstalling         |
| Program           | `%LOCALAPPDATA%\Programs\QouchPotato` | `%ProgramFiles%\QouchPotato`                 |
| Data              | `%LOCALAPPDATA%\QouchPotato`          | `%ProgramData%\QouchPotato`                  |
| Phone and HA      | allowed on first “Handy koppeln”      | the same, or a checkbox in the installer     |
| VPN via WireGuard | no, NordVPN app only                  | yes, through the `QouchPotatoBroker` service |
| Switch            | `/CURRENTUSER`                        | `/ALLUSERS`                                  |

Choose "All users" for a PC that only drives the TV. The daemon itself never runs with admin rights; the launcher lists what
works on your PC under "System → Funktionen".

- **Windows firewall:** phones and Home Assistant need a rule for TCP 8080 (and UDP 5353 for discovery). The installer only
  creates it if you tick the box ("All users", unattended: `/MERGETASKS=firewall`). Otherwise "Handy koppeln" in the
  launcher offers to create it; with "Just me" Windows asks for admin rights. It covers QouchPotato only, the local subnet
  only and never public networks, so your home network has to be set to "Private" in Windows.
- **Verify the download:** `SHA256SUMS.txt` (signed in `SHA256SUMS.sig`, see [Updates](updates.md)) and
  `gh attestation verify <file> --repo toeck98/QouchPotato`. The installer currently has no Authenticode signature, so
  Windows SmartScreen shows a warning.
- **VPN via WireGuard:** install WireGuard for Windows and, as an administrator, put the profiles into the `vpn` folder of the
  data directory, e.g. `nordlynx-germany.conf`.
- **Unattended:** `/VERYSILENT /SUPPRESSMSGBOXES /NORESTART` plus `/CURRENTUSER` or `/ALLUSERS`, optionally `/DATADIR=<path>`.
- **Automatic sign-in ("All users" only):** the installer can make Windows sign in by itself; the box is off by default.
  It checks user name and password (not the PIN) and stores the password as an LSA secret, which administrators of the PC
  can read. Anyone who can switch the PC on can use that account. Updates and unattended runs leave the sign-in alone.
  Turn it off with [Sysinternals Autologon](https://learn.microsoft.com/sysinternals/downloads/autologon) ("Disable");
  uninstalling QouchPotato keeps it.
- **Apps** such as Jellyfin Media Player, Steam, ES-DE and Pear Desktop are not included. The getting-started guide can
  install Steam, Hyperion and Pear Desktop with `winget`; confirm the Windows prompt (UAC) with mouse or keyboard. mpv
  is not part of the package either; if none is installed, QouchPotato downloads it for the built-in Jellyfin player.
- **Getting started:** on the first start the launcher walks you through the optional apps and accounts; every step can be
  skipped, and it can be opened again from the settings.
- **TV (LG OLED):** enable SIMPLINK and, for a soundbar, eARC. Keep screen shift and logo luminance adjustment switched on.
- **HDR and Dolby (built-in player):** HDR10 needs Windows HDR. Dolby Vision is output as HDR10 (profiles 5 and 8 are
  converted using their metadata, profile 7 uses the base layer); for real Dolby Vision use the Jellyfin app on the TV.
  Atmos is bitstreamed: TrueHD needs a direct HDMI connection to the receiver or eARC, E-AC3 also works over ARC, and
  Windows must allow exclusive mode. `config\mpv.conf` applies to Jellyfin Media Player only.
- **Leaving YouTube or Twitch:** `Ctrl+Shift+H`, `Alt+Home` or `Alt+F4` on a keyboard, the Browser Home key of a
  Bluetooth remote, a long press on Back (or Home, if the TV passes it on) on the TV remote, or Home on the phone. A gamepad
  has no exit button yet. The keys are set in `keymaps.global_intercept_keys`.
- **Windows desktop / quit:** both are in the quick settings under _Ein/Aus_. _Zum Windows-Desktop_ closes the launcher
  until you come back with Home, `Ctrl+Shift+H` or the QouchPotato shortcut (daemon, phone, Home Assistant and CEC keep
  running; phone and Home Assistant may choose it too). _QouchPotato beenden_ stops everything after a confirmation, only
  on the appliance itself and not during an update; the shortcut or the next sign-in starts it again.
- **Repair:** `.\node.exe packages\daemon\dist\main.js repair` in the program folder.
- **Uninstall:** keeps your data; `unins000.exe /PURGEDATA` deletes it as well.
