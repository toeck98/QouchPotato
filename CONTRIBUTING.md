# Mitwirken / Contributing

Danke für dein Interesse an QouchPotato! Beiträge (Issues, Pull Requests, Doku) sind willkommen.

## Entwicklungsumgebung

- Node.js ≥ 24 (LTS empfohlen; CI prüft zusätzlich Node 22) und pnpm 10 (`packageManager` in `package.json`)
- `pnpm install --frozen-lockfile`

Der Daemon enthält Plattform-Adapter für Windows (Win32/WinRT/CEC) und simulierte Adapter für alle anderen
Systeme. Auf **Linux/macOS** läuft er daher mit `--simulate` (oder `QOUCHPOTATO_SIMULATE=1`), ohne echte Prozesse,
Fenster, CEC-Hardware oder VPN-Eingriffe:

```bash
pnpm build
node packages/daemon/dist/main.js --simulate
```

Neue Funktionen mit Windows-Bezug müssen daher hinter einem Adapter-Interface liegen und einen simulierten
Gegenpart haben, damit Tests und CI auch unter Linux laufen.

## Lokale Prüfungen

Vor jedem Pull Request müssen alle drei Kommandos fehlerfrei durchlaufen:

```bash
pnpm typecheck
pnpm test
pnpm build
```

Die Browsertests in `e2e/` bedienen Launcher, Handy-App und Twitch-Seite in Chromium gegen einen simulierten Daemon.
Sie brauchen einen aktuellen Build und einmalig den Browser:

```bash
pnpm --filter @qouchpotato/e2e exec playwright install --with-deps chromium-headless-shell
pnpm build && pnpm e2e
```

Hat sich die Oberfläche sichtbar geändert, nimmt `pnpm docs:screenshots` die Bilder für das README neu auf.

## Commits & Pull Requests

- **[Conventional Commits](https://www.conventionalcommits.org/)** – z. B. `feat(cec): add colour-key mapping`,
  `fix(vpn): keep LAN bypass after reconnect`, `docs: …`, `chore(ci): …`. Die Commit-Typen steuern Versionierung und
  `CHANGELOG.md` über release-please.
- Pull Requests werden per **Squash-Merge** nach `main` übernommen; der **PR-Titel** muss daher selbst ein gültiger
  Conventional Commit sein.
- Kleine, fokussierte PRs; Tests für neues Verhalten ergänzen; Doku (README, `config/default.yaml`) mitpflegen.
- Keine Secrets, Tokens, Passwörter oder private IP-Adressen committen (Beispiele: `192.168.1.x`, `homeassistant.local`).
- Binaries Dritter (z. B. `ffmpeg`, `mpv`) werden nicht ins Repository oder Release-Bundle aufgenommen.

Sicherheitslücken bitte **nicht** öffentlich melden, sondern gemäß [SECURITY.md](SECURITY.md).

Mit deinem Beitrag stimmst du zu, dass er unter der [MIT-Lizenz](LICENSE) veröffentlicht wird.

---

## English

- Requirements: Node.js ≥ 24, pnpm 10. Install with `pnpm install --frozen-lockfile`.
- Before opening a PR run `pnpm typecheck && pnpm test && pnpm build`.
- Use Conventional Commits; PRs are squash-merged, so the PR title must be a valid Conventional Commit.
- On Linux/macOS the daemon runs with simulated platform adapters: `node packages/daemon/dist/main.js --simulate`.
  New Windows-specific code needs an adapter interface plus a simulated implementation.
- Never commit secrets or private IPs. Report vulnerabilities privately (see [SECURITY.md](SECURITY.md)).
- Contributions are licensed under the [MIT License](LICENSE).
