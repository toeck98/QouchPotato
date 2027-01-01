# HTTPS

> 🇩🇪 Deutsch zuerst – [English below](#english).

## Deutsch

QouchPotato läuft im Heimnetz standardmäßig über **HTTP** auf Port 8080. HTTPS ist optional und lohnt sich vor allem für
die Handy-App: Browser installieren sie nur über HTTPS als „echte“ App (Service Worker). HTTP bleibt immer zusätzlich an.

### Zertifikat besorgen

Ein öffentlich gültiges Zertifikat gibt es im LAN über eine **eigene Domain** und die **DNS-01-Prüfung** von
Let's Encrypt, z. B. mit certbot, acme.sh, Caddy oder dem Home-Assistant-Add-on. Dafür muss kein Port zum Internet offen
sein. Namen auf `.local` gehen nicht.

Der Name (z. B. `qp.home.example.de`) muss im Heimnetz auf den HTPC zeigen: über den DNS-Server im Router, Pi-hole oder
AdGuard. Zeigt ein öffentlicher DNS-Eintrag auf die private Adresse, braucht der Router dafür meist eine Ausnahme vom
DNS-Rebind-Schutz.

### Variante A: Zertifikatsdateien (eingebaut)

```yaml
server:
  tls:
    enabled: true
    port: 8443
    cert_file: 'C:\ProgramData\QouchPotato\tls\fullchain.pem'
    key_file: 'C:\ProgramData\QouchPotato\tls\privkey.pem'
    hostnames: ["qp.home.example.de"]
```

- `cert_file` muss die Zwischenzertifikate enthalten (`fullchain.pem`, nicht `cert.pem`), `key_file` unverschlüsselt sein.
  Nur das Konto, unter dem QouchPotato läuft, sollte den Schlüssel lesen dürfen.
- **Erneuerung ohne Neustart:** Der Daemon liest die Dateien alle 30 Sekunden und übernimmt ein neues Zertifikat sofort.
  Passt etwas nicht (Schlüssel gehört nicht dazu, Name fehlt, abgelaufen), bleibt das bisherige aktiv, und der Grund steht
  im Log. Mit `reload: off` werden die Dateien nur beim Start gelesen.
- **Ablauf:** Ab 21 Tagen vorher warnt der Daemon täglich im Log. Home Assistant zeigt den Sensor „Ablauf des
  Zertifikats“; er erscheint innerhalb von fünf Minuten, nachdem HTTPS eingeschaltet wurde.
- **Firewall:** Windows muss den Port im privaten Netz durchlassen. „Handy koppeln“ im Launcher bietet das an, sobald HTTPS
  eingeschaltet ist. Oder einmalig in einer PowerShell als Administrator:

  ```powershell
  New-NetFirewallRule -DisplayName "QouchPotato HTTPS" -Direction Inbound -Protocol TCP -LocalPort 8443 `
    -Profile Private -RemoteAddress LocalSubnet -Action Allow
  ```

Danach auf dem Handy `https://qp.home.example.de:8443/remote/` öffnen, mit dem Code vom TV koppeln („Handy koppeln“) und
zum Startbildschirm hinzufügen. Der QR-Code am TV führt zu dieser Adresse, wenn `hostnames` gesetzt ist. In Home Assistant lässt sich der
Eintrag über _Neu konfigurieren_ auf den Namen, Port 8443 und TLS umstellen.

### Variante B: vorhandener Reverse-Proxy

Läuft schon ein Proxy mit Zertifikat, reicht das hier in QouchPotato:

```yaml
server:
  allowed_hosts: ["qp.home.example.de"]
  trusted_proxies: ["192.168.1.10"] # Adresse des Proxys
```

`trusted_proxies` sorgt dafür, dass Limits pro Gerät zählen und nicht für alle Geräte hinter dem Proxy zusammen. Nur
eigene Proxys eintragen: Ihnen wird die Adresse des Clients geglaubt. Der Proxy muss den `Host`-Header unverändert
weitergeben und WebSockets (`/ws`) erlauben.

**Caddy** (macht beides von selbst):

```caddyfile
qp.home.example.de {
  reverse_proxy 192.168.1.20:8080
}
```

**Traefik:** Router mit `Host(...)` auf den Dienst `http://192.168.1.20:8080`; mehr ist nicht nötig.

**nginx:**

```nginx
location / {
  proxy_pass http://192.168.1.20:8080;
  proxy_http_version 1.1;
  proxy_set_header Host $http_host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_read_timeout 1h;
}
```

**Nginx Proxy Manager:** „Websockets Support“ einschalten.

QouchPotato gehört auch mit HTTPS **nicht ins Internet**. Für unterwegs ein VPN verwenden.

## English

QouchPotato uses plain **HTTP** on port 8080 in your home network. HTTPS is optional and mainly useful for the phone app,
which browsers only install as a real app over HTTPS. HTTP always stays available.

You need a certificate for **your own domain**, issued through Let's Encrypt's **DNS-01** challenge (certbot, acme.sh,
Caddy, …; no open ports), and a local DNS entry that points the name to the HTPC.

- **Certificate files (built in):** set `server.tls.enabled`, `cert_file` (`fullchain.pem`), `key_file` and `hostnames` as
  shown above, and allow TCP port 8443 in the Windows firewall (“Handy koppeln” offers to). The QR code on the TV then
  uses the first of the `hostnames`. The files are read every 30 seconds, and a renewed
  certificate is used without a restart. Broken files never replace a working certificate; the log says why. Warnings
  start 21 days before expiry, and Home Assistant gets a “Certificate expiry” sensor.
- **Existing reverse proxy:** add the name to `server.allowed_hosts` and the proxy's address to `server.trusted_proxies`.
  The proxy must pass the `Host` header unchanged and support WebSockets (`/ws`). See the examples above.

Do **not** expose QouchPotato to the internet, not even over HTTPS. Use a VPN instead.
