# Third-Party Notices

QouchPotato selbst steht unter der [MIT-Lizenz](LICENSE) (Copyright (c) 2026 toeck98).

**Wichtig / Important:**

- Das Projekt und das Release-Bundle enthalten **keine GPL-/LGPL-Binaries**. Insbesondere werden
  **`ffmpeg`** und **`mpv`** weder im Repository noch im Release-Bundle mitgeliefert. Sie werden – soweit
  benötigt – vom Anwender separat installiert (z. B. über _Jellyfin Media Player_, das mpv enthält) und stehen
  unter ihren eigenen Lizenzen. QouchPotato startet diese Programme lediglich als externe Prozesse.
- Für Trailer lädt QouchPotato unter Windows **`ffmpeg`/`ffprobe`** (GPL, Build von gyan.dev), **`yt-dlp`**
  (Unlicense; die Windows-EXE enthält GPL-Bestandteile) und **`deno`** (MIT) direkt aus den GitHub-Releases dieser
  Projekte in das Datenverzeichnis. Sie sind nicht Teil des Release-Bundles und laufen als externe Prozesse.
  Abschaltbar mit `trailers.tools.auto_install: false`.
- Dasselbe wie für `mpv` gilt für Microsoft Edge, Steam, ES-DE, Jellyfin Media Player, NordVPN, WireGuard, libCEC/`cec-client`,
  Hyperion.NG, HyperHDR und Pear Desktop: Sie werden nicht verteilt, sondern vom Anwender installiert.
- Die Weboberflächen (`ui-launcher`, `ui-remote`) werden mit Vite gebündelt; die Laufzeit-Bibliotheken sind unten
  aufgeführt. Entwicklungswerkzeuge (TypeScript, Vitest, Vite, …) gehören nicht zum Release-Bundle.

## Produktionsabhängigkeiten

Stand: Lockfile `pnpm-lock.yaml` (Release 0.2.9 + PR 16), erzeugt mit `pnpm licenses list --prod`
(156 Pakete inkl. transitiver Abhängigkeiten). Alle Lizenzen sind permissiv; es sind keine Copyleft-Lizenzen enthalten.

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

## Optionale Laufzeit-Abhängigkeit (nicht im Lockfile)

- **koffi** (MIT) – FFI für die Win32-Anbindung (Hotkeys, Fenster, Eingabe). Wird unter Windows durch
  `deploy/windows/setup-appliance.ps1 -InstallWin32Koffi` bzw. `pnpm --filter @qouchpotato/daemon add koffi`
  nachinstalliert. Ohne koffi sind unter Windows Tastatureingabe, globale Hotkeys und Fenstersteuerung nicht verfügbar.

## Aktualisieren

```bash
pnpm licenses list --prod          # Übersicht
pnpm licenses list --prod --json   # maschinenlesbar
```

Die vollständigen Lizenztexte liegen in den jeweiligen Paketen (`node_modules/<paket>/LICENSE`).

---

## English

QouchPotato is MIT-licensed (see [LICENSE](LICENSE)). All 156 production dependencies (incl. transitive ones) use
permissive licenses (MIT, ISC, BlueOak-1.0.0, BSD-3-Clause, 0BSD); the per-license list above is generated from
`pnpm licenses list --prod`. The release bundle ships **no GPL binaries** — in particular no `ffmpeg` and no `mpv`.
Third-party applications (Edge, Steam, ES-DE, Jellyfin Media Player, NordVPN, WireGuard, libCEC, Hyperion/HyperHDR)
are installed separately by the user and remain under their own licenses. `koffi` (MIT) is an optional,
Windows-only runtime add-on installed by the setup script.
