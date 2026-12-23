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
- **Token-Authentifizierung.** Mit `server.auth_token` (oder `QOUCHPOTATO_API_TOKEN`) erfordern `/api/v1/*`
  und `/ws` einen Token (`Authorization: Bearer …`, `X-API-Token` bzw. `/ws?token=…`). Ist der Token leer,
  ist die Authentifizierung **deaktiviert** – setze ihn in jedem Netz, dem du nicht vollständig vertraust.
  `/health` und die statischen UIs bleiben bewusst offen.
- **CORS.** `server.cors_origins` auf die tatsächlich benötigten Origins beschränken.
- **Keine Secrets in Git.** API-Token, Jellyfin-API-Key, MQTT-Passwort, Hyperion-Token, Windows-AutoLogon-Passwort
  und WireGuard-/NordLynx-Profile gehören nicht ins Repository. Nutze Umgebungsvariablen
  (`QOUCHPOTATO_API_TOKEN`, `QOUCHPOTATO_JELLYFIN_API_KEY`) bzw. eine lokale Override-Datei
  (`QOUCHPOTATO_CONFIG`) außerhalb des Repos. Der Jellyfin-API-Key wird nicht geloggt.
- **VPN-Profile** liegen unter `C:\ProgramData\QouchPotato\vpn` (nur SYSTEM/Administratoren).
- **Abhängigkeiten** werden über Dependabot und einen CI-Audit (`pnpm audit`) beobachtet.

## Out of Scope

- Angriffe, die bereits Zugriff auf den HTPC (lokales Konto/Admin) oder ein kompromittiertes LAN voraussetzen,
  wenn der Betreiber bewusst keinen Token gesetzt hat.
- Schwachstellen in Drittsoftware (Windows, Edge, Jellyfin, Steam, Hyperion, NordVPN …) – bitte direkt dort melden.

---

## English

**Reporting a vulnerability:** please use GitHub Private Vulnerability Reporting at
<https://github.com/toeck98/QouchPotato/security/advisories/new>. Do not open public issues for security
problems. We practice coordinated disclosure; only the latest release is supported.

**Security model:** QouchPotato is a LAN-only appliance. Never expose it to the internet. Set
`server.auth_token` / `QOUCHPOTATO_API_TOKEN` to protect `/api/v1/*` and `/ws` (an empty token disables
authentication). Keep secrets (tokens, API keys, passwords, VPN profiles) out of Git — use environment
variables or a local override file.
