# Windows 11 Appliance Setup

`setup-appliance.ps1` richtet einen Windows-11-HTPC als QouchPotato-Appliance ein
(Windows PowerShell 5.1 oder PowerShell 7+, **als Administrator**; `-WhatIf` geht auch ohne Admin).
Das Skript ist idempotent und kann gefahrlos mehrfach ausgeführt werden.

Wer mit dem Installer „Für alle Benutzer“ installiert, kann die automatische Anmeldung auch dort einrichten (LSA-Secret
ohne Sysinternals-Tool, siehe [Installieren](../../docs/user/install.md)). Dann hier `-SkipAutoLogon` angeben, damit das
Skript die Einstellung nicht anfasst.

## Aufrufbeispiele

```powershell
# Trockenlauf: zeigt alle Änderungen, ändert nichts
.\deploy\windows\setup-appliance.ps1 -WhatIf

# Standard-Setup inkl. AutoLogon (Passwort nie im Repo ablegen!)
$pw = Read-Host 'Windows-Passwort' -AsSecureString
.\deploy\windows\setup-appliance.ps1 -AutoLogonUser htpc -AutoLogonPassword $pw

# Teil-Setup: nur Configs, VPN-Ordner, Firewall, Tasks + koffi
.\deploy\windows\setup-appliance.ps1 -SkipAutoLogon -SkipTaskbar -SkipHdr -InstallWin32Koffi

# Firewall nur für RFC1918-Netze statt LocalSubnet, anderer Port
.\deploy\windows\setup-appliance.ps1 -DaemonPort 8080 -FirewallUseRfc1918
```

## Schritte

| Schritt           | Schalter zum Überspringen             | Wirkung                                                                                                                                                                                                                                                            |
| ----------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| AutoLogon         | `-SkipAutoLogon`                      | Mit Sysinternals `Autologon64.exe` (neben dem Skript oder im PATH) wird das Passwort als LSA-Secret gespeichert. Ohne das Tool landet es **im Klartext** in `Winlogon\DefaultPassword` (Warnung). Ohne `-AutoLogonPassword` wird `AutoAdminLogon` nicht aktiviert. |
| Taskleiste/Toasts | `-SkipTaskbar`                        | Auto-Hide (`StuckRects3`), Toast-Popups und Tipps aus (HKCU). Explorer-Neustart/Reboot nötig.                                                                                                                                                                      |
| HDR               | `-SkipHdr`                            | „HDR-Video streamen“ und Auto HDR (User-Präferenz), Status pro Monitor als Info. Der HDR-Schalter je Display (Win+Alt+B) muss einmalig manuell gesetzt werden.                                                                                                     |
| Jellyfin/mpv      | `-SkipJellyfinConfig`                 | `config\mpv.conf` und `config\jellyfinMediaPlayer.conf` nach `%LOCALAPPDATA%\JellyfinMediaPlayer\` (Backup `*.bak-<Zeitstempel>`).                                                                                                                                 |
| NordVPN           | `-SkipVpn`                            | `C:\ProgramData\QouchPotato\vpn` (nur SYSTEM/Administratoren) + `README.txt`. Profile `nordlynx-<country>.conf` selbst ablegen.                                                                                                                                    |
| Firewall          | `-SkipFirewall`                       | Regel `QouchPotato Daemon LAN (TCP 8080)`, Profil Private, Remote `LocalSubnet` (oder RFC1918).                                                                                                                                                                    |
| Task Scheduler    | `-SkipTaskScheduler`, `-SkipHyperion` | `QouchPotato-Daemon` (AtLogOn, Restart bei Fehler, kein Zeitlimit, Highest/Interactive) und – falls lokal installiert – `QouchPotato-Hyperion-Ambilight`.                                                                                                          |
| koffi             | `-InstallWin32Koffi`                  | Nur für einen Quellcode-Checkout: `pnpm install` und `pnpm -r build`. Installer und ZIP enthalten koffi bereits.                                                                                                                                                   |

Am Ende gibt das Skript eine Zusammenfassung (angewendet/übersprungen/Fehler) und die
verbleibenden manuellen Schritte aus (NordLynx-Profile, WireGuard, HDR-Schalter, Neustart).
Exit-Code `1`, wenn ein Schritt fehlgeschlagen ist.
