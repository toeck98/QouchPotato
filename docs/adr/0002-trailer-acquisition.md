# ADR 0002: Trailer-Beschaffung

- **Status:** vorgeschlagen – HTPC-Kalibrierung offen
- **Kontext:** Spike 06 (manuelles Issue). Diese Datei ist die Baseline, die der HTPC-Spike bestätigt oder korrigiert.
- **Diagnose:** `scripts/htpc-checks/check-4k-dual-gpu.ps1`

## Kontext

Der Launcher soll beim Fokussieren eines Titels (Jellyfin-Bibliothek, Steam-Store-Eintrag) einen Trailer abspielen.
Der HTPC ist ein Windows-11-Gerät mit 4K-Display und zwei GPUs (siehe offene Messpunkte). Trailer-Beschaffung darf
weder Spiele noch laufende Wiedergabe beeinträchtigen.

## Entscheidung (Baseline)

1. **Quelle, Reihenfolge:**
   1. lokal vorhandene Trailer aus **Jellyfin** (Local Trailers / Extras),
   2. **Steam-Store**-Trailer für Spiele,
   3. sonst `yt-dlp`-Cache als Default für alle übrigen Titel.
2. **`yt-dlp` mit Cache:** Trailer werden einmalig geladen und im lokalen Cache abgelegt; spätere Wiedergabe erfolgt
   ausschließlich aus dem Cache (kein Streaming zur Laufzeit). Cache mit Größenlimit und LRU-Bereinigung.
3. **Qualität:** volle Länge, bis **2160p** mit **VP9/AV1**; **kein 8K**. H.264 nur als Fallback, wenn die Hardware
   VP9/AV1 nicht dekodiert.
4. **Keine Cookies, kein Login:** `yt-dlp` läuft ohne Browser-Cookies und ohne Account. Inhalte, die ein Login
   erfordern, werden übersprungen.
5. **VPN-Pause:** Downloads laufen nicht, solange das VPN verbunden ist oder wechselt (Konflikte mit Geo-Routing und
   Bandbreite). Sie werden nach dem Trennen nachgeholt.
6. **Circuit Breaker:** Nach N aufeinanderfolgenden Fehlern (Netz, Rate-Limit, Extraktor-Änderungen) wird der
   Downloader für eine Abkühlzeit abgeschaltet; die UI zeigt dann ohne Trailer an. Der Zustand
   übersteht einen Neustart des Daemons, sonst ließen sich die Grenzen damit umgehen.
7. **Ressourcen-Schonung:** Downloads und Transkodierungen laufen nur im Leerlauf (Launcher im Vordergrund, keine
   Wiedergabe, keine Gaming-App) und mit niedriger Priorität.

## Konsequenzen

- Erster Aufruf eines Titels hat evtl. keinen Trailer; er erscheint nach dem Cache-Fill.
- `yt-dlp` (und eine JS-Runtime wie `deno`) sind eine zusätzliche Laufzeitabhängigkeit auf dem HTPC und müssen
  gepflegt werden, da sich Extraktoren häufig ändern.
- Es werden keine Zugangsdaten oder Cookies gespeichert.

## Offene Messpunkte (HTPC-Spike)

- [ ] GPUs, Treiber und Zuordnung der Displays: Welche GPU treibt den 4K-Ausgang, welche rendert/dekodiert?
- [ ] HDR-Status des Displays und Verhalten von SDR-Trailern (Tone-Mapping) im HDR-Modus.
- [ ] Hardware-Dekodierung von VP9/AV1 in 2160p (CPU-/GPU-Last, Dropped Frames) mit dem eingesetzten Player.
- [ ] `ffmpeg -hwaccels`, `nvenc`, `qsv`: Was ist verfügbar, wird Transkodierung überhaupt benötigt?
- [ ] `yt-dlp`- und `deno`-Version; Metadaten-/Formatcheck ohne Account (`-RunYtDlpSample`).
- [ ] Typische Cache-Größe pro Trailer (2160p VP9/AV1, volle Länge) und sinnvolles Cache-Limit.
- [ ] Audio-Endpunkte (HDMI/AVR) und Passthrough-Verhalten bei Trailer-Wiedergabe.
- [ ] Auswirkung eines parallelen Downloads auf eine laufende Wiedergabe/ein Spiel (sollte durch Idle-Gate verhindert
      werden).
- [ ] Verhalten des Circuit Breakers bei einem erzwungenen Fehler (z. B. gesperrtes Netz).

## Auf dem Entwicklungsrechner geprüft (2026-12-24, Linux, Heimanschluss)

- `yt-dlp` 2026.12.12 mit `deno` 2.9.10 wählt ohne Cookies und ohne Konto 2160p60 AV1 (`--simulate`, ein Video). Ein
  vollständiger Download und das Verhalten bei vielen Abrufen sind weiter offen.
- Der Steam-Store liefert HLS und DASH in H.264 (DASH auch in AV1), beim geprüften Spiel bis 1080p. Der HLS-Stream
  lässt sich ohne Neukodierung in MP4 übernehmen: 107 MB für 150 s Laufzeit, zusammen mit der Lautheit in etwa 15 s.
- Für die Lautheit genügt eine Messung (`loudnorm`) und eine feste Verstärkung (`volume`). Das entspricht dem linearen
  Modus von `loudnorm`, fällt aber nie auf die dynamische Regelung zurück.

## Reihenfolge und Aufräumen

- Reihenfolge: fokussierte Karte, die ersten drei Karten jeder Zeile der Startseite, ihr Rest, die anderen Bereiche,
  zuletzt Vorrat für gerade nicht angezeigte Konten (nur wenn niemand da ist und mindestens 20 % des Budgets frei sind).
  Innerhalb einer Stufe kommen die Konten abwechselnd dran.
- Gelöscht wird, was 14 Tage auf keiner Seite mehr stand. Gezählt wird bis zur letzten Antwort des Servers: Ein lange
  ausgeschalteter Jellyfin-Server leert den Cache nicht.
- Das Budget ist eine harte Grenze. Für einen neuen Trailer weichen nur weniger wichtige, sonst würden sich gleich
  wichtige immer wieder gegenseitig verdrängen und neu geladen.
- Dateien aus früheren Einstellungen (Auflösung, Lautheit) bleiben, solange sie abspielbar sind.

## Verworfene Alternativen (vorläufig)

- **Streaming ohne Cache:** instabil bei Netzschwankungen, hoher Bandbreitenbedarf bei jedem Fokuswechsel.
- **Browser-Cookies für `yt-dlp`:** Sicherheits- und Datenschutzrisiko, kein Mehrwert für öffentliche Trailer.
- **8K:** keine Display-/Decoder-Unterstützung, unverhältnismäßiger Speicherbedarf.
