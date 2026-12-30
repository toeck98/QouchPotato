# Third-Party Notices

QouchPotato selbst steht unter der [MIT-Lizenz](LICENSE) (Copyright (c) 2026 toeck98).

**Wichtig / Important:**

- Das Projekt und das Release-Bundle enthalten **keine GPL-/LGPL-Binaries**. Insbesondere werden
  **`ffmpeg`** und **`mpv`** weder im Repository noch im Release-Bundle mitgeliefert. Sie stehen unter ihren
  eigenen Lizenzen; QouchPotato startet sie lediglich als externe Prozesse.
- Für den eingebauten Jellyfin-Player verwendet QouchPotato ein vorhandenes **`mpv`**. Fehlt es, lädt es unter
  Windows (x64) den MinGW-Build von **`mpv`** (GPL-2.0-or-later) aus den GitHub-Releases des Projekts mit fester
  Version und SHA-256 in das Datenverzeichnis. Abschaltbar mit `player.mpv.auto_install: false`.
- Für Trailer lädt QouchPotato unter Windows **`ffmpeg`/`ffprobe`** (GPL, Build von gyan.dev), **`yt-dlp`**
  (Unlicense; die Windows-EXE enthält GPL-Bestandteile) und **`deno`** (MIT) direkt aus den GitHub-Releases dieser
  Projekte in das Datenverzeichnis. Sie sind nicht Teil des Release-Bundles und laufen als externe Prozesse.
  Abschaltbar mit `trailers.tools.auto_install: false`.
- Microsoft Edge, Steam, ES-DE, Jellyfin Media Player, NordVPN, WireGuard, libCEC/`cec-client`,
  Hyperion.NG, HyperHDR und Pear Desktop werden nicht verteilt, sondern vom Anwender installiert.
- Die Weboberflächen (`ui-launcher`, `ui-remote`) werden mit Vite gebündelt; die Laufzeit-Bibliotheken sind unten
  aufgeführt. Entwicklungswerkzeuge (TypeScript, Vitest, Vite, …) gehören nicht zum Release-Bundle.

## Produktionsabhängigkeiten

Stand: Lockfile `pnpm-lock.yaml` (Release 0.2.9 + PR 16), erzeugt mit `pnpm licenses list --prod`
(158 Pakete inkl. transitiver Abhängigkeiten). Alle Lizenzen sind permissiv; es sind keine Copyleft-Lizenzen enthalten.

| Lizenz        | Anzahl |
| ------------- | ------ |
| MIT           | 128    |
| ISC           | 15     |
| BlueOak-1.0.0 | 6      |
| BSD-3-Clause  | 6      |
| 0BSD          | 1      |

### Direkte Abhängigkeiten

| Paket                                    | Paket(e) im Workspace  | Lizenz |
| ---------------------------------------- | ---------------------- | ------ |
| fastify                                  | daemon                 | MIT    |
| @fastify/rate-limit                      | daemon                 | MIT    |
| @fastify/static                          | daemon                 | MIT    |
| @homebridge/ciao                         | daemon                 | MIT    |
| mqtt                                     | daemon                 | MIT    |
| pino                                     | daemon                 | MIT    |
| ws                                       | daemon                 | MIT    |
| yaml                                     | daemon                 | ISC    |
| zod                                      | daemon                 | MIT    |
| react, react-dom                         | ui-launcher, ui-remote | MIT    |
| lucide-react                             | ui-launcher, ui-remote | ISC    |
| @noriginmedia/norigin-spatial-navigation | ui-launcher            | MIT    |
| qrcode                                   | ui-launcher            | MIT    |
| thumbhash                                | ui-launcher            | MIT    |

### Alle Produktionspakete nach Lizenz

**MIT** — @babel/runtime, @fastify/accept-negotiator, @fastify/ajv-compiler, @fastify/deepmerge, @fastify/error,
@fastify/fast-json-stringify-compiler, @fastify/forwarded, @fastify/merge-json-schemas, @fastify/proxy-addr,
@fastify/rate-limit, @fastify/send, @fastify/static, @homebridge/ciao, @lukeed/ms,
@noriginmedia/norigin-spatial-navigation,
@noriginmedia/norigin-spatial-navigation-core, @noriginmedia/norigin-spatial-navigation-react, @pinojs/redact,
@types/node, @types/react, @types/readable-stream, @types/ws, abort-controller, abstract-logging, ajv, ajv-formats,
ansi-regex, ansi-styles, atomic-sleep, avvio, balanced-match, base64-js, bl, brace-expansion, broker-factory, buffer,
buffer-from, camelcase, color-convert, color-name, commist, concat-stream, content-disposition, cookie, csstype, debug,
decamelize, depd, dequal, dijkstrajs, emoji-regex, escape-html, event-target-shim, events, fast-decode-uri-component,
fast-deep-equal, fast-json-stringify, fast-querystring, fast-unique-numbers, fastify, fastify-plugin, find-my-way,
find-up, help-me, http-errors, ip-address, ipaddr.js, is-fullwidth-code-point, json-schema-ref-resolver,
json-schema-traverse, locate-path, lodash-es, mime, minimist, mqtt, mqtt-packet, ms, on-exit-leak-free, p-limit,
p-locate, p-try, path-exists, pino, pino-abstract-transport, pino-std-serializers, pngjs, process,
process-nextick-args, process-warning, qrcode, quick-format-unescaped, react, react-dom, readable-stream, real-require,
require-directory, require-from-string, ret, reusify, rfdc, safe-buffer, safe-regex2, safe-stable-stringify,
scheduler, set-cookie-parser, smart-buffer, socks, sonic-boom, source-map-support, statuses, string_decoder,
string-width, strip-ansi, thread-stream, thumbhash, toad-cache, toidentifier, typedarray, undici-types, util-deprecate,
worker-factory, worker-timers, worker-timers-broker, worker-timers-worker, wrap-ansi, ws, yargs, zod

**ISC** — cliui, fastq, get-caller-file, inherits, lru-cache (10.x), lucide-react, require-main-filename, semver,
set-blocking, setprototypeof, split2, which-module, y18n, yaml, yargs-parser

**BlueOak-1.0.0** — @isaacs/nonrecursive-glob-match, glob, lru-cache (11.x), minimatch, minipass, path-scurry

**BSD-3-Clause** — fast-uri, ieee754, light-my-request, secure-json-parse, source-map

**0BSD** — tslib

## Nur unter Windows genutzt

- **koffi** und **@koromix/koffi-win32-x64** (MIT, © Niels Martignène) – FFI für die Win32-Anbindung: Fenster, Eingabe,
  globale Hotkeys und DPAPI. Beide liegen dem Installer und dem ZIP bei.

## Logos und Marken

Die App-Kacheln des Launchers zeigen Logos fremder Anbieter (`packages/ui-launcher/public/apps/`). Logos und Namen
sind Marken der jeweiligen Inhaber; die Markenrechte sind **nicht** Teil der MIT-Lizenz von QouchPotato. Sie dienen
allein dazu, die App zu benennen, die eine Kachel startet. QouchPotato ist ein unabhängiges Projekt, steht in keiner
Verbindung zu den Anbietern und wird von ihnen weder unterstützt noch gesponsert.

| Datei                  | Marke / Projekt      | Herkunft der Grafik                                                                  |
| ---------------------- | -------------------- | ------------------------------------------------------------------------------------ |
| `youtube.svg`          | YouTube (Google LLC) | [Simple Icons](https://github.com/simple-icons/simple-icons) (CC0-1.0), weiß gefärbt |
| `jellyfin.svg`         | Jellyfin             | [Simple Icons](https://github.com/simple-icons/simple-icons) (CC0-1.0), Farbverlauf  |
| `steam.svg`            | Steam (Valve Corp.)  | [Simple Icons](https://github.com/simple-icons/simple-icons) (CC0-1.0), weiß gefärbt |
| `emulationstation.svg` | ES-DE                | [ES-DE](https://gitlab.com/es-de/emulationstation-de) (MIT), Titel ergänzt           |

Die CC0-Freigabe von Simple Icons betrifft nur das Urheberrecht an den SVG-Dateien, nicht die Markenrechte.

`emulationstation.svg` entspricht `es-app/assets/org.es_de.frontend.svg` aus ES-DE:

```text
Copyright (c) 2024-2027 Northwestern Software AB
Copyright (c) 2020-2024 Leon Styhre
Copyright (c) 2014 Alec Lofquist

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

## Aktualisieren

```bash
pnpm licenses list --prod          # Übersicht
pnpm licenses list --prod --json   # maschinenlesbar
```

Die vollständigen Lizenztexte liegen in den jeweiligen Paketen (`node_modules/<paket>/LICENSE`).

---

## English

QouchPotato is MIT-licensed (see [LICENSE](LICENSE)). All 158 production dependencies (incl. transitive ones) use
permissive licenses (MIT, ISC, BlueOak-1.0.0, BSD-3-Clause, 0BSD); the per-license list above is generated from
`pnpm licenses list --prod`. The release bundle ships **no GPL binaries** — in particular no `ffmpeg` and no `mpv`.
Third-party applications (Edge, Steam, ES-DE, Jellyfin Media Player, NordVPN, WireGuard, libCEC, Hyperion/HyperHDR)
are installed separately by the user and remain under their own licenses. `koffi` (MIT)
is included and only used on Windows.

The app tiles show third-party logos (see „Logos und Marken“ above). They are trademarks of their respective owners,
are not covered by QouchPotato's MIT license and are used only to identify the app a tile starts. QouchPotato is an
independent project that is not affiliated with, endorsed or sponsored by any of these providers.
