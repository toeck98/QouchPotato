# ADR 0003: Multi-Account-Umschaltung (Jellyfin, Steam)

- **Status:** vorgeschlagen – HTPC-Verifikation offen
- **Kontext:** Spike 07 (manuelles Issue). Diese Datei ist die Baseline, die der HTPC-Spike bestätigt oder korrigiert.
- **Diagnose:** `scripts/htpc-checks/check-steam-jmp-accounts.ps1`

## Kontext

Mehrere Personen nutzen denselben HTPC. Der Launcher soll pro Person das passende Jellyfin- und Steam-Konto
verwenden, ohne dass Passwörter durch QouchPotato verarbeitet oder gespeichert werden.

## Entscheidung (Baseline)

### Jellyfin

1. **3 Jellyfin-Accounts parallel:** Jeder Account ist ein eigener Jellyfin-Benutzer auf dem Server. Die Auswahl
   erfolgt im Launcher (Profil), nicht über Abmelden/Anmelden im Player.
2. **`AccountResolver`:** Eine zentrale Komponente im Daemon bildet das aktive Profil auf Jellyfin-User-ID und
   Steam-Konto ab. Sie ist die einzige Stelle, die diese Zuordnung kennt; Services (Media-Bridge, Trailer, Launcher)
   fragen den Resolver.
3. **Player-Isolation `QP-mpv` / `JMP`:** Pro Profil läuft ein eigener Player-Kontext
   (`QP-mpv` = von QouchPotato gestartetes mpv mit eigenem Konfigurationsverzeichnis,
   `JMP` = Jellyfin Media Player mit eigenem Datenverzeichnis), damit Sessions, Watch-Status und Tokens
   nicht vermischt werden.
4. Tokens/API-Keys stehen nie in der Repo-Konfiguration; sie kommen aus Umgebungsvariablen bzw. dem lokalen
   Credential-Speicher des HTPC.

### Steam

1. **Steam Multi-Account:** Alle Konten sind in Steam auf dem HTPC einmal angemeldet und mit „Passwort merken“
   gespeichert (`loginusers.vdf`).
2. **Geführter Wechsel per `AutoLoginUser`:** Ein Wechsel erfolgt kontrolliert in dieser Reihenfolge:
   1. laufendes Steam sauber beenden (`steam.exe -shutdown`) und auf Prozessende warten,
   2. Registry-Wert `HKCU\Software\Valve\Steam\AutoLoginUser` auf den Ziel-Account setzen,
   3. in `loginusers.vdf` `MostRecent` auf das Zielkonto setzen (vorher Sicherung als `loginusers.vdf.qp-backup`),
   4. Steam neu starten (`-silent`) und auf die Anmeldung warten; nach 60 s wird das Steam-Fenster für eine Anmeldung
      von Hand (Steam Guard, abgelaufenes Token) nach vorn geholt, höchstens 5 min.
      Keine Passwörter, kein Erzwingen eines Prozess-Kills: Beendet sich Steam nicht in 30 s, bleibt alles unverändert.
3. Ein Wechsel ist nur bei geschlossenem Spiel zulässig; läuft ein Spiel, lehnt der Daemon ihn ab.
4. **Umsetzung:** `SteamAccountSwitcher` im Daemon. `apps.steam.library.account_switch`: `guided` (Rückfrage im Launcher,
   Standard), `auto` oder `off`. Fortschritt in `state.steam_switch`; Auslöser sind Spiele eines anderen Kontos,
   `POST /api/v1/steam/switch-account` und die Home-Assistant-Aktion `qouchpotato.switch_steam_account`.

## Konsequenzen

- Der Steam-Wechsel dauert einige Sekunden (Shutdown + Neustart) und ist nicht „live“.
- Die Zuordnung Profil → Konten liegt in der lokalen Konfiguration; sie enthält nur Namen/IDs, keine Geheimnisse.
- Zusätzliche Player-Kontexte erhöhen den Wartungsaufwand, vermeiden aber Profil-Vermischung.

## Offene Prüfpunkte (HTPC-Verifikation)

- [ ] Steam-Pfad, `loginusers.vdf`: Alle gewünschten Konten vorhanden, `RememberPassword` gesetzt, `MostRecent`-Verhalten?
- [ ] `userdata/<id>/config/localconfig.vdf` pro Konto vorhanden (Konto wurde mindestens einmal benutzt)?
- [ ] Aktueller Wert von `ActiveUser` / `AutoLoginUser` in der Registry vor und nach einem Wechsel.
- [ ] Setzt `-shutdown` zuverlässig alle Steam-Prozesse (inkl. Hintergrunddienste) zurück? Wie lange dauert das?
- [ ] Startet Steam nach dem Wechsel im Big-Picture-Modus mit dem richtigen Konto (ohne Login-Dialog)?
- [ ] Jellyfin Media Player: Installationspfad, Konfigurationsverzeichnis; lässt sich pro Profil ein eigenes
      Datenverzeichnis nutzen (Umgebungsvariable/Startparameter)?
- [ ] `QP-mpv`: eigener Konfigurationspfad pro Profil, Verhalten der Remote-Steuerung (Jellyfin-Session pro User).
- [ ] Verhalten von SMTC (`MediaBridgeService`), wenn zwei Player-Kontexte nacheinander laufen.
- [ ] Steam Family Sharing / Offline-Modus: Auswirkungen auf den Wechsel.

## Verworfene Alternativen (vorläufig)

- **Windows-Benutzerwechsel pro Person:** zu schwergewichtig, bricht Appliance-Autologin.
- **Passwörter in der Konfiguration:** nicht akzeptabel; Steam- und Jellyfin-Anmeldungen bleiben beim Dienst selbst.
- **Ein gemeinsames Jellyfin-Konto:** keine getrennten Watch-Status und Empfehlungen.
