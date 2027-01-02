# Sicherheitsrichtlinie / Security Policy

## Sicherheitslücken melden

Bitte melde Sicherheitslücken **nicht** über öffentliche Issues oder Pull Requests, sondern über
**GitHub Private Vulnerability Reporting**:

1. Öffne <https://github.com/toeck98/QouchPotato/security/advisories/new>
   (Repository → _Security_ → _Report a vulnerability_).
2. Beschreibe das Problem, die betroffene Version und – wenn möglich – Schritte zur Reproduktion.
3. Du erhältst eine Rückmeldung im Advisory; Details bleiben bis zum Fix privat.

Wir folgen dem Prinzip der **verantwortlichen Offenlegung (Coordinated Disclosure)**: Bitte gib uns
angemessen Zeit für einen Fix, bevor du Details veröffentlichst. Nach Veröffentlichung des Fixes wird ein
Security Advisory (inkl. Danksagung, sofern gewünscht) publiziert.

Unterstützt wird jeweils die **neueste Release-Version** (siehe [CHANGELOG.md](CHANGELOG.md)).

## Sicherheitsmodell

QouchPotato ist eine **LAN-Appliance** für ein Heimnetz – kein Internet-Dienst.

- **Nur im LAN betreiben.** Der Daemon lauscht standardmäßig auf `0.0.0.0:8080`, damit Smartphone-PWA und
  Home Assistant ihn erreichen. Den Port niemals per Port-Forwarding, UPnP oder Reverse-Proxy ins Internet
  stellen. Das Setup-Skript legt eine Windows-Firewall-Regel nur für das lokale Subnetz (bzw. RFC1918) an.
- **Firewall nur auf Wunsch.** Der Installer fragt (Haken standardmäßig aus), sonst bietet es „Handy koppeln“ am TV an.
  Regelnamen, Programm, Profile (Privat/Domäne, nie Öffentlich) und `LocalSubnet` stehen fest; der Dienst
  `QouchPotatoBroker` nimmt nur Portnummern an, die API gar keine Parameter und nur Anfragen vom TV selbst.
- **Token-Authentifizierung (immer aktiv).** `/api/v1/*` und `/ws` erfordern einen Token
  (`Authorization: Bearer …`, `X-API-Token` bzw. `/ws?token=…`). Vorrang: `QOUCHPOTATO_API_TOKEN` >
  `server.auth_token` > Token-Datei, die der Daemon beim Erststart mit einem zufälligen 256-Bit-Token anlegt
  (`0600`; Windows `%LOCALAPPDATA%\QouchPotato\secrets\api-token`, sonst
  `$XDG_CONFIG_HOME/qouchpotato/secrets/api-token`). Abschalten nur explizit per
  `server.allow_insecure_no_auth: true`. `/health` und die statischen UIs bleiben bewusst offen.
- **Secret-Store.** Secrets liegen in `<Daten>/secrets/` (Windows: DPAPI-verschlüsselt, sonst `0600`-Dateien in
  einem `0700`-Verzeichnis); Vorrang: Umgebungsvariable > Secret-Store > YAML (Warnung im Log). Die Token-Datei
  `api-token` wird nach `api.master_token` migriert und bleibt für Home Assistant/Skripte erhalten.
  `GET /api/v1/diagnostics` nennt nur die _Namen_ konfigurierter Secrets; Logs schwärzen Tokens, Keys,
  Passwörter, `Authorization`/`Cookie`-Header und `?token=`-Parameter (`[REDACTED]`).
- **Geräte-Kopplung & Rollen.** Der Master-Token verlässt den TV nicht: „Handy koppeln“ zeigt einen einmaligen
  6-stelligen Code (genau ein aktiver Code, gültig `settings.pairing.pin_ttl_s`, nach
  `settings.pairing.max_attempts` Fehlversuchen ungültig, `POST /api/v1/pairing/complete` max. 10/min pro IP).
  Gekoppelte Geräte erhalten eigene 256-Bit-Tokens mit Rolle `device` (Handy) bzw. `ha` (Home Assistant);
  Pairing-Verwaltung und Settings-Änderungen bleiben `master` vorbehalten. `<Daten>/state/devices.json` (`0600`)
  speichert nur Salt + SHA-256-Hash, nie den Token. Widerrufen (`DELETE /api/v1/pairing/devices/:id`) trennt
  offene WebSockets des Geräts sofort (`BYE token_revoked`).
- **Signierte Medien-URLs.** `/img/v1/*` braucht keinen Bearer-Token, aber eine kurzlebige HMAC-Signatur
  (`media.url_signing_key` im Secret-Store). Der Bild-Proxy lädt nur von registrierten Providern und deren
  Host-Allowlist, blockiert private/Loopback/Link-Local/Metadata-Adressen (auch nach Redirects und DNS) und liefert
  nur JPEG/PNG/WebP/AVIF/GIF (kein SVG/HTML, max. 10 MiB).
- **CORS same-origin.** Ohne Einträge in `server.cors_origins` werden keine CORS-Header gesendet; nur die
  tatsächlich benötigten Origins eintragen.
- **DNS-Rebinding-Schutz.** Unbekannte `Host`-Header werden mit `400` abgewiesen; zusätzliche Hostnamen unter
  `server.allowed_hosts`.
- **Härtung.** Rate-Limits auf Power-/Input-/Bluetooth-Routen, WebSocket-Limits (64 KiB, Heartbeat,
  Verbindungen pro IP), `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy` und eine CSP für die UIs.
- **Keine Secrets in Git.** API-Token, Jellyfin-API-Key, MQTT-Passwort, Hyperion-Token, Windows-AutoLogon-Passwort
  und WireGuard-/NordLynx-Profile gehören nicht ins Repository. Nutze Umgebungsvariablen
  (`QOUCHPOTATO_API_TOKEN`, `QOUCHPOTATO_JELLYFIN_API_KEY`) bzw. eine lokale Override-Datei
  (`QOUCHPOTATO_CONFIG`) außerhalb des Repos. Der Jellyfin-API-Key wird nicht geloggt.
- **VPN-Profile** liegen unter `C:\ProgramData\QouchPotato\vpn` (nur SYSTEM/Administratoren).
- **Abhängigkeiten** werden über Dependabot und einen CI-Audit (`pnpm audit`) beobachtet.

## Out of Scope

- Angriffe, die bereits Zugriff auf den HTPC (lokales Konto/Admin) oder ein kompromittiertes LAN voraussetzen,
  wenn der Betreiber die Authentifizierung bewusst per `allow_insecure_no_auth` abgeschaltet hat.
- Schwachstellen in Drittsoftware (Windows, Edge, Jellyfin, Steam, Hyperion, NordVPN …) – bitte direkt dort melden.

---

## English

**Reporting a vulnerability:** please use GitHub Private Vulnerability Reporting at
<https://github.com/toeck98/QouchPotato/security/advisories/new>. Do not open public issues for security
problems. We practice coordinated disclosure; only the latest release is supported.

**Security model:** QouchPotato is a LAN-only appliance. Never expose it to the internet. `/api/v1/*` and `/ws`
always require a token (`QOUCHPOTATO_API_TOKEN` > `server.auth_token` > a token file generated on first start);
only `server.allow_insecure_no_auth: true` disables authentication. CORS is same-origin by default and unknown
`Host` headers are rejected (DNS rebinding). Keep secrets (tokens, API keys, passwords, VPN profiles) out of Git — use environment
variables or a local override file.
