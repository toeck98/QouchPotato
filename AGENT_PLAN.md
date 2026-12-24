# Entwicklungsplan

Stand und offene Punkte von QouchPotato, für Menschen und Coding-Agenten. Maschinenlesbar: [`AGENT_PLAN.yaml`](AGENT_PLAN.yaml).

Diese Datei wiederholt nichts, was anderswo gepflegt wird: Aufbau in [`docs/architecture.md`](docs/architecture.md), API in
[`docs/api.md`](docs/api.md), Entscheidungen in [`docs/adr`](docs/adr), Änderungen im [`CHANGELOG.md`](CHANGELOG.md).

## Loslegen

1. [Architektur](docs/architecture.md) lesen, dann `packages/daemon/src/bootstrap.ts` öffnen: Dort hängt alles zusammen.
2. `pnpm install --frozen-lockfile && pnpm build && node packages/daemon/dist/main.js --simulate` starten und
   <http://127.0.0.1:8080/> öffnen. Das geht auch unter Linux.
3. Vor jedem Push: `pnpm run build && pnpm run typecheck && pnpm run lint && pnpm test`. Für `native/` und
   `custom_components/` kommen eigene Prüfungen dazu, siehe `commands` in [`AGENT_PLAN.yaml`](AGENT_PLAN.yaml).

Die verbindlichen Regeln stehen dort unter `rules`, der Ablauf für Beiträge in [`CONTRIBUTING.md`](CONTRIBUTING.md).

## Meilensteine

| Meilenstein | Inhalt                                                                   | Code   | Abnahme am Gerät |
| ----------- | ------------------------------------------------------------------------ | ------ | ---------------- |
| M0          | Öffentliches Repository, sichere Standardwerte                           | fertig | offen            |
| M1          | Installer, Broker, Self-Update, Home-Assistant-Integration               | fertig | offen            |
| M2          | Dashboard, mehrere Jellyfin- und Steam-Konten, eingebauter Player, HTTPS | fertig | offen            |
| M2c         | Trailer und Kinomodus                                                    | fertig | offen            |
| M3          | Fotos aus Immich, Bildschirmschoner                                      | fertig | offen            |
| M4          | Musik im Hintergrund, Tonverteilung                                      | fertig | offen            |
| M5          | Twitch                                                                   | fertig | offen            |
| M6          | Browsertests, Dokumentation                                              | fertig | offen            |

„Fertig“ heißt: automatisch getestet, mit simulierter Hardware und nachgestellten Servern. Am echten HTPC ist noch kein
Meilenstein abgenommen. Die Prüflisten sind die offenen
[Issues mit „[Manual]“ im Titel](https://github.com/toeck98/QouchPotato/issues?q=is%3Aissue%20state%3Aopen%20in%3Atitle%20Manual).

## Vor 1.0.0

- [ ] Abnahme am HTPC (Issues oben)
- [ ] Releases signieren, sonst installiert das Self-Update nichts ([#103](https://github.com/toeck98/QouchPotato/issues/103))
- [ ] Spikes am Gerät: 4K-Trailer und beide Grafikkarten ([#42](https://github.com/toeck98/QouchPotato/issues/42)), Steam- und
      Jellyfin-Konten ([#43](https://github.com/toeck98/QouchPotato/issues/43)); danach ADR 0002 und 0003 bestätigen

## Offene Ideen

- Let's-Encrypt-Zertifikate direkt im Daemon (ACME DNS-01); bis dahin [Zertifikatsdateien oder Proxy](docs/user/https.md)
- Tray-Icon unter Windows
- Twitch: Streamlink als zweiter Player, Qualitätswahl, Kanalsuche
- Node 22 aus CI und `engines` streichen; der Installer liefert Node 24
