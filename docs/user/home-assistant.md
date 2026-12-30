# Home Assistant

> 🇩🇪 Deutsch zuerst – [English below](#english).

## Deutsch

Die Integration steuert den HTPC direkt im Heimnetz, ohne Cloud und ohne MQTT. Sie braucht Home Assistant 2026.3 oder neuer
und [HACS](https://hacs.xyz/).

### Einrichten

1. _Installieren:_ In HACS `https://github.com/toeck98/QouchPotato` als benutzerdefiniertes Repository (Typ „Integration“)
   hinzufügen, **QouchPotato** herunterladen und Home Assistant neu starten.
2. _Koppeln:_ Der HTPC erscheint per mDNS (`_qouchpotato._tcp`) unter _Einstellungen → Geräte & Dienste_; sonst
   _Integration hinzufügen → QouchPotato_ wählen und Adresse und Port (`8080`) eingeben. Danach im
   Launcher „Handy koppeln“ wählen und den 6-stelligen Code eingeben (alternativ ein vorhandenes API-Token).
3. _Entfernen:_ Den Eintrag unter _Geräte & Dienste_ löschen, danach QouchPotato in HACS entfernen und Home Assistant neu
   starten. Das Gerät zusätzlich im Launcher unter „Handy koppeln“ entfernen, damit das Token ungültig wird.

### Entitäten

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

### Optionen

Unter _Geräte & Dienste → QouchPotato → Konfigurieren_:

- **Aktion beim Ausschalten:** Fernseher in Standby (Standard), HTPC in den Energiesparmodus, beides oder herunterfahren.
- **Lautstärkeregelung:** Lautstärke des HTPC (Standard), des Fernsehers/Receivers per HDMI-CEC oder keine.
- **MAC-Adresse für Wake-on-LAN:** leer lassen, um die vom HTPC gemeldete Adresse zu verwenden. Wake-on-LAN muss im BIOS
  und in Windows aktiviert sein; Home Assistant muss im selben Netz stehen.

### Aktionen

`qouchpotato.send_text` (`text`, optional `submit`) tippt einen Text, `qouchpotato.launch_app` (`app`: `launcher`,
`youtube`, `jellyfin`, `twitch`, `steam`, `emulationstation`, `desktop` = Windows-Desktop) startet eine App, `qouchpotato.switch_steam_account` (`account`: Profilname oder SteamID64) wechselt das
Steam-Konto. Bei mehreren HTPCs zusätzlich `config_entry_id` angeben.

### Medienbrowser

Er zeigt jedes Jellyfin- und Steam-Konto als eigenen Ordner; ein Eintrag startet mit dem Konto, unter dem
er gefunden wurde. Der Ordner „Twitch“ enthält die Live-Streams. Bei Steam-Spielen meldet QouchPotato dafür bei Bedarf das andere Konto an und startet Steam neu.
`media_player.play_media` nimmt auch eine reine Eintrags-ID (`jf:…`, `steam:…`, `tw:<Kanal>`) an, dann wählt der HTPC das Konto.
Die Entität für die Musik zeigt Favoriten und zuletzt Gehörtes und spielt auch Links von YouTube Music.

### Updates

HACS meldet neue Versionen der Integration, die `update`-Entität neue Versionen auf dem HTPC. Die Reihenfolge ist egal: Beide
Seiten verstehen auch die vorherige Protokollversion. Passen sie nicht mehr zusammen, erscheint ein Hinweis unter
_Reparaturen_. Mehr dazu: [Updates](updates.md).

### MQTT (eingefroren)

In der Konfiguration `mqtt.enabled: true` setzen; die Entitäten erscheinen per Auto-Discovery unter dem
Präfix `homeassistant`. Dieser Weg bleibt funktionsfähig, bekommt aber keine neuen Funktionen und enthält keinen
`media_player` mehr. Sind MQTT und die Integration gleichzeitig aktiv, weist Home Assistant unter _Reparaturen_ darauf hin.

---

## English

The integration controls the appliance locally: media player (playback, volume, apps, power with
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
