# Changelog

## [0.3.4](https://github.com/toeck98/QouchPotato/compare/v0.3.3...v0.3.4) (2027-01-02)


### Features

* **pairing:** show LAN URL for mobile remote and make firewall rule opt-in ([#168](https://github.com/toeck98/QouchPotato/issues/168)) ([fe81840](https://github.com/toeck98/QouchPotato/commit/fe8184001048b943728bd3bb21e00bf39b859b0d))


### Bug Fixes

* **music,launcher:** show 0..10 volume steps without races & add Jellyfin backdrop launch overlay ([#169](https://github.com/toeck98/QouchPotato/issues/169)) ([15d39d5](https://github.com/toeck98/QouchPotato/commit/15d39d578af5de0ee956e39606aef6b018da4e07))

## [0.3.3](https://github.com/toeck98/QouchPotato/compare/v0.3.2...v0.3.3) (2027-01-01)


### Features

* **player:** autohide cursor, audio passthrough toggles, chapter thumbnails, accelerated seek, quality fallback ([#164](https://github.com/toeck98/QouchPotato/issues/164)) ([92f7342](https://github.com/toeck98/QouchPotato/commit/92f73424b1ce01f18e3a193ac6dab95722a8628e))
* **trailers:** add Cinemeta source, KinoCheck IMDb lookup, and yt-dlp YouTube search fallback ([#167](https://github.com/toeck98/QouchPotato/issues/167)) ([821ed00](https://github.com/toeck98/QouchPotato/commit/821ed00245f6fb0d95fc99ca8164beebcb4dfd4e))
* **youtube:** PS4 Cobalt 26 als Standard-UA & Erweiterung als Opt-in ([#163](https://github.com/toeck98/QouchPotato/issues/163)) ([a78c72b](https://github.com/toeck98/QouchPotato/commit/a78c72b86fcb1e766bf307f2eb3c084d67191d43))


### Bug Fixes

* **ui,music,twitch:** Twitch remote control, 10-step Pear volume, Jellyfin logo & opt-in dashboard bars ([#166](https://github.com/toeck98/QouchPotato/issues/166)) ([67fe77b](https://github.com/toeck98/QouchPotato/commit/67fe77be856e66b9e43866cd4ba99c23e75e0560))

## [0.3.2](https://github.com/toeck98/QouchPotato/compare/v0.3.1...v0.3.2) (2026-12-31)


### Features

* **installer:** offer optional Windows AutoLogon via LSA secret ([#160](https://github.com/toeck98/QouchPotato/issues/160)) ([4725792](https://github.com/toeck98/QouchPotato/commit/4725792a2324ffe80220c1fc9ed8ac098feb8cc2))
* **player:** polish mpv ASS HUD (Weg 1), 5-card trickplay fan & experimental HTML overlay (Weg 2) ([#161](https://github.com/toeck98/QouchPotato/issues/161)) ([34b2d6b](https://github.com/toeck98/QouchPotato/commit/34b2d6b2f2c6030fc961c5105659a942a4a5fa0a))

## [0.3.1](https://github.com/toeck98/QouchPotato/compare/v0.3.0...v0.3.1) (2026-12-31)


### Features

* **player:** implement mpv 10-foot HUD, BGRA trickplay cache, intro/outro skip, and HLS transcoding ([#155](https://github.com/toeck98/QouchPotato/issues/155)) ([7b0cbbc](https://github.com/toeck98/QouchPotato/commit/7b0cbbce012abcacedf7f80413da769051b291e4))
* **twitch:** add optional mouse-free mpv player mode ([#157](https://github.com/toeck98/QouchPotato/issues/157)) ([5b0ee6b](https://github.com/toeck98/QouchPotato/commit/5b0ee6bbc101e21f22cd3fc7748d1c703a788377))
* **youtube:** add kiosk.css to youtube-bridge extension ([#158](https://github.com/toeck98/QouchPotato/issues/158)) ([da9dfc0](https://github.com/toeck98/QouchPotato/commit/da9dfc0b144db86166965cfafe288a748017c8ec))


### Documentation

* refresh screenshots for v0.3.0 ([#156](https://github.com/toeck98/QouchPotato/issues/156)) ([f9e4245](https://github.com/toeck98/QouchPotato/commit/f9e4245d1f535e4cd9fd1264b47455d629c1ad73))

## [0.3.0](https://github.com/toeck98/QouchPotato/compare/v0.2.17...v0.3.0) (2026-12-30)


### Features

* add switch-to-desktop and quit-app actions ([#146](https://github.com/toeck98/QouchPotato/issues/146)) ([5a39ae6](https://github.com/toeck98/QouchPotato/commit/5a39ae61a8ad117b81f246c127a231fc2aacd371))
* add unified download progress tracking and retry support ([#148](https://github.com/toeck98/QouchPotato/issues/148)) ([1150532](https://github.com/toeck98/QouchPotato/commit/115053241fd7811b75366c7d97c0641673f43471))
* **cache:** add opt-in Jellyfin image cache and smart-next prefetch ([#151](https://github.com/toeck98/QouchPotato/issues/151)) ([3b3bf39](https://github.com/toeck98/QouchPotato/commit/3b3bf39fd6d25ad44c0097fe6eb5cd0e5509dfef))
* **player:** add Jellyfin Trickplay seek preview for built-in mpv player ([#152](https://github.com/toeck98/QouchPotato/issues/152)) ([b33107a](https://github.com/toeck98/QouchPotato/commit/b33107a6eb60aa421fde20b16511f0be97dc7948))
* **trailers:** improve rate limits, pace presets, 1080p default, and KinoCheck ([#147](https://github.com/toeck98/QouchPotato/issues/147)) ([157cc2e](https://github.com/toeck98/QouchPotato/commit/157cc2ea728e686b7814f2808ed02914ca410c55))
* **ui:** add Cache menu, migrate cache settings, and add downloads submenu ([#150](https://github.com/toeck98/QouchPotato/issues/150)) ([cb2c531](https://github.com/toeck98/QouchPotato/commit/cb2c5316c67413a3acfc3552d195666147f4e6a0))
* **ui:** show logo beside wordmark and replace app tiles with logos ([#145](https://github.com/toeck98/QouchPotato/issues/145)) ([b5545c9](https://github.com/toeck98/QouchPotato/commit/b5545c9cf20dc57caad1dcb53d8292495c5f6ff7))


### Miscellaneous

* prepare release 0.3.0 ([#154](https://github.com/toeck98/QouchPotato/issues/154)) ([0a0f10e](https://github.com/toeck98/QouchPotato/commit/0a0f10eb88ad3a0dcc74a2252fbc17f519da79d4))

## [0.2.17](https://github.com/toeck98/QouchPotato/compare/v0.2.16...v0.2.17) (2026-12-30)


### Features

* keep the launch screen until the launcher is visible and show an update screen ([#143](https://github.com/toeck98/QouchPotato/issues/143)) ([750117e](https://github.com/toeck98/QouchPotato/commit/750117ec3ef0a2d5ea83f27c14a3236bf99512f2))
* leave YouTube with Back and keep it paused on Home ([#142](https://github.com/toeck98/QouchPotato/issues/142)) ([d8a221c](https://github.com/toeck98/QouchPotato/commit/d8a221c1faface8b04ded2cc0f4ac4dddee5daa2))

## [0.2.16](https://github.com/toeck98/QouchPotato/compare/v0.2.15...v0.2.16) (2026-12-30)


### Features

* browse Immich photos in a TV gallery and show where they were taken ([#139](https://github.com/toeck98/QouchPotato/issues/139)) ([c62a098](https://github.com/toeck98/QouchPotato/commit/c62a0989a726ac81b4ba976a9da76e77e1c1e60d))
* configurable launcher background while no title is selected ([#140](https://github.com/toeck98/QouchPotato/issues/140)) ([b23aa33](https://github.com/toeck98/QouchPotato/commit/b23aa334504c2d463b8e74edafee5903e090dac8))
* experimental YouTube user agent setting ([#141](https://github.com/toeck98/QouchPotato/issues/141)) ([5e75b55](https://github.com/toeck98/QouchPotato/commit/5e75b5524c7a69b8e9f55f02546e5ea2b9a1142d))
* show a native launch screen the moment QouchPotato starts ([#136](https://github.com/toeck98/QouchPotato/issues/136)) ([0c8c7fe](https://github.com/toeck98/QouchPotato/commit/0c8c7fe30decb9de341c06472aacbbf5763bc6be))
* show the playlists of the linked YouTube Music account ([#138](https://github.com/toeck98/QouchPotato/issues/138)) ([8578c4f](https://github.com/toeck98/QouchPotato/commit/8578c4f78ca67051171bac35685c7ac064d48ae6))
* show the trailer queue and reload missing artwork from the settings ([#137](https://github.com/toeck98/QouchPotato/issues/137)) ([d4f322d](https://github.com/toeck98/QouchPotato/commit/d4f322d6dfa53379db568e7ce5d4cebdb6befd34))
* start trailers after 3 seconds and fade their sound in for cinema mode ([#135](https://github.com/toeck98/QouchPotato/issues/135)) ([bee42cd](https://github.com/toeck98/QouchPotato/commit/bee42cde24c972a5d1f7d3dd59ded12901fc105c))


### Bug Fixes

* **daemon:** leave YouTube with the keyboard, and do not show the restored song as playing ([#133](https://github.com/toeck98/QouchPotato/issues/133)) ([576dd01](https://github.com/toeck98/QouchPotato/commit/576dd01868389889329eb924f19af4c7af89ea35))

## [0.2.15](https://github.com/toeck98/QouchPotato/compare/v0.2.14...v0.2.15) (2026-12-30)


### Features

* add the potato-on-the-sofa logo and start menu and desktop shortcuts ([#124](https://github.com/toeck98/QouchPotato/issues/124)) ([a8f622e](https://github.com/toeck98/QouchPotato/commit/a8f622ea536ea183c80ec03e5a3fd158cc507598))
* choose Jellyfin audio and subtitle tracks before playing ([#127](https://github.com/toeck98/QouchPotato/issues/127)) ([9ab12ed](https://github.com/toeck98/QouchPotato/commit/9ab12ed0e307f6ee09529ccc910ea91b5a11778c))
* hold BACK to leave an app, and say that Dolby Vision is output as HDR10 ([#129](https://github.com/toeck98/QouchPotato/issues/129)) ([7435401](https://github.com/toeck98/QouchPotato/commit/74354019bf51dc47525693409850eaeb88858a20))
* install Steam, Hyperion and Pear Desktop from the getting-started guide ([#128](https://github.com/toeck98/QouchPotato/issues/128)) ([a2530bf](https://github.com/toeck98/QouchPotato/commit/a2530bf21220db7636d1f26d810cce83c5b293c4))
* show Jellyfin profile pictures ([#126](https://github.com/toeck98/QouchPotato/issues/126)) ([7cc0d4d](https://github.com/toeck98/QouchPotato/commit/7cc0d4d4d15bfee45caa93b188dac69757f88470))
* **trailers:** download trailers much faster and show what they wait for ([#125](https://github.com/toeck98/QouchPotato/issues/125)) ([f863e18](https://github.com/toeck98/QouchPotato/commit/f863e18c05f6728848b0ffd18e557c5a8ec85252))
* verify releases with an ECDSA P-256 signature and keep the daemon up until verified ([#123](https://github.com/toeck98/QouchPotato/issues/123)) ([9c6b29f](https://github.com/toeck98/QouchPotato/commit/9c6b29fc40f228cb2160c5a53a5879e602752e9e))


### Bug Fixes

* finish the setup guide with the remote, leave mpv and YouTube cleanly ([#122](https://github.com/toeck98/QouchPotato/issues/122)) ([f6eb843](https://github.com/toeck98/QouchPotato/commit/f6eb843ae72e2f55cfd1330233be05ac83ff9862))

## [0.2.14](https://github.com/toeck98/QouchPotato/compare/v0.2.13...v0.2.14) (2026-12-29)


### Features

* fix first-install problems, add track selection, launch screen and getting-started guide ([#120](https://github.com/toeck98/QouchPotato/issues/120)) ([9d0037d](https://github.com/toeck98/QouchPotato/commit/9d0037d874f96ab2f308d6bce734515c3a7814f3))

## [0.2.13](https://github.com/toeck98/QouchPotato/compare/v0.2.12...v0.2.13) (2026-12-29)


### Features

* **twitch:** device login, helix, live row ([#104](https://github.com/toeck98/QouchPotato/issues/104)) ([4f12f7f](https://github.com/toeck98/QouchPotato/commit/4f12f7f092fca8945bee3c5790b0592354f7fcc4))
* **twitch:** player, chat, cec keys ([#111](https://github.com/toeck98/QouchPotato/issues/111)) ([d95a646](https://github.com/toeck98/QouchPotato/commit/d95a646c2c86bc4972954f90642bec817a7ff8c0))
* **ui,ha:** mini player, music drawer, music media_player ([#102](https://github.com/toeck98/QouchPotato/issues/102)) ([0c3b455](https://github.com/toeck98/QouchPotato/commit/0c3b455fd84022f6689a023b415fdd6cd8fe0d54))
* **win:** vpn and firewall status through the broker ([#114](https://github.com/toeck98/QouchPotato/issues/114)) ([2a5b474](https://github.com/toeck98/QouchPotato/commit/2a5b47497bcbab39eab8fcd229bfdb6828b4cd2a))


### Bug Fixes

* **api:** allow PUT for configured CORS origins ([#116](https://github.com/toeck98/QouchPotato/issues/116)) ([2c602bd](https://github.com/toeck98/QouchPotato/commit/2c602bd16a00bc01fa37d508339ee80bcf2d1d04))
* **win:** ship koffi with the installer ([#113](https://github.com/toeck98/QouchPotato/issues/113)) ([ebd37fa](https://github.com/toeck98/QouchPotato/commit/ebd37fad54a8c7cb19f1472484b3f8e5fcb7a5ba))


### Tests & Quality

* **daemon:** wait for the settings before removing the test folder ([#117](https://github.com/toeck98/QouchPotato/issues/117)) ([2e1150c](https://github.com/toeck98/QouchPotato/commit/2e1150ca8dc9b2db9878a7c619b51c0d9544c4fe))
* **e2e:** playwright suite and screenshots ([#112](https://github.com/toeck98/QouchPotato/issues/112)) ([4e8357b](https://github.com/toeck98/QouchPotato/commit/4e8357b78c7c02c4d23846db406195ebfd7ffe83))


### Documentation

* add ADR 0004 for opt-in Windows 11 debloat ([#119](https://github.com/toeck98/QouchPotato/issues/119)) ([8bf2abc](https://github.com/toeck98/QouchPotato/commit/8bf2abcd0f5168935162b75a236c8a92c39c8802))
* AGENT_PLAN v2, architecture, updates, HACS, install modes ([#115](https://github.com/toeck98/QouchPotato/issues/115)) ([4b97be8](https://github.com/toeck98/QouchPotato/commit/4b97be8d8fe033e616e79557d8b7e0b0f67a563f))

## [0.2.12](https://github.com/toeck98/QouchPotato/compare/v0.2.11...v0.2.12) (2026-12-24)


### Features

* **ambient:** preview-aware handover ([#96](https://github.com/toeck98/QouchPotato/issues/96)) ([9f0228f](https://github.com/toeck98/QouchPotato/commit/9f0228f2f1678e918868a534bb94ac7554b5690c))
* **ambient:** screensaver service ([#94](https://github.com/toeck98/QouchPotato/issues/94)) ([48fb9f8](https://github.com/toeck98/QouchPotato/commit/48fb9f88bd0008fc87f8b6d1f802cfa2a6ff8a93))
* **api:** signed range streaming for trailers ([#88](https://github.com/toeck98/QouchPotato/issues/88)) ([0f613d3](https://github.com/toeck98/QouchPotato/commit/0f613d3194d4d6538efb8f9e0c5527ae366502b1))
* **audio:** audio arbiter with endpoint pinning ([#99](https://github.com/toeck98/QouchPotato/issues/99)) ([ed6f6dc](https://github.com/toeck98/QouchPotato/commit/ed6f6dc7a7aa0a0ef81017954d7f26ba0ac8161f))
* **audio:** preview audio arbitration ([#100](https://github.com/toeck98/QouchPotato/issues/100)) ([45636ad](https://github.com/toeck98/QouchPotato/commit/45636ad7c40d6e69a1153550f06419bea06ccf39))
* **immich:** albums, memories, proxy ([#93](https://github.com/toeck98/QouchPotato/issues/93)) ([81a4051](https://github.com/toeck98/QouchPotato/commit/81a40510ddfa7d02bfcac5a2d4c973cb7ac318e0))
* **launcher:** ambient screen ([#95](https://github.com/toeck98/QouchPotato/issues/95)) ([87ac5b6](https://github.com/toeck98/QouchPotato/commit/87ac5b6dbdef6672f6fc7e1283658da9807f6e77))
* **launcher:** cinema mode and input gate ([#91](https://github.com/toeck98/QouchPotato/issues/91)) ([9b21f20](https://github.com/toeck98/QouchPotato/commit/9b21f20593fce7e0bf0340edc38b2e0c1145f344))
* **launcher:** trailer layer, preview state, sound toggle ([#90](https://github.com/toeck98/QouchPotato/issues/90)) ([7c5f8e6](https://github.com/toeck98/QouchPotato/commit/7c5f8e6e4a9917c7d43ad1d01482c25242216bc8))
* **music:** backend and state ([#98](https://github.com/toeck98/QouchPotato/issues/98)) ([1887a55](https://github.com/toeck98/QouchPotato/commit/1887a5582b06b1440aaec7640536a5503dfeec45))
* **remote:** trailer status and overrides ([#92](https://github.com/toeck98/QouchPotato/issues/92)) ([6735278](https://github.com/toeck98/QouchPotato/commit/67352782e829589c311eaee5688e165374c11de2))


### Documentation

* **adr:** YouTube Music backend ([#97](https://github.com/toeck98/QouchPotato/issues/97)) ([deb9cad](https://github.com/toeck98/QouchPotato/commit/deb9cad2451b12bae3ed8cb121fdabbec00783f8))

## [0.2.11](https://github.com/toeck98/QouchPotato/compare/v0.2.10...v0.2.11) (2026-12-24)


### Features

* **ambient:** preview-aware handover ([#96](https://github.com/toeck98/QouchPotato/issues/96)) ([9f0228f](https://github.com/toeck98/QouchPotato/commit/9f0228f2f1678e918868a534bb94ac7554b5690c))
* **ambient:** screensaver service ([#94](https://github.com/toeck98/QouchPotato/issues/94)) ([48fb9f8](https://github.com/toeck98/QouchPotato/commit/48fb9f88bd0008fc87f8b6d1f802cfa2a6ff8a93))
* **api:** signed range streaming for trailers ([#88](https://github.com/toeck98/QouchPotato/issues/88)) ([0f613d3](https://github.com/toeck98/QouchPotato/commit/0f613d3194d4d6538efb8f9e0c5527ae366502b1))
* **audio:** audio arbiter with endpoint pinning ([#99](https://github.com/toeck98/QouchPotato/issues/99)) ([ed6f6dc](https://github.com/toeck98/QouchPotato/commit/ed6f6dc7a7aa0a0ef81017954d7f26ba0ac8161f))
* **immich:** albums, memories, proxy ([#93](https://github.com/toeck98/QouchPotato/issues/93)) ([81a4051](https://github.com/toeck98/QouchPotato/commit/81a40510ddfa7d02bfcac5a2d4c973cb7ac318e0))
* **launcher:** ambient screen ([#95](https://github.com/toeck98/QouchPotato/issues/95)) ([87ac5b6](https://github.com/toeck98/QouchPotato/commit/87ac5b6dbdef6672f6fc7e1283658da9807f6e77))
* **launcher:** cinema mode and input gate ([#91](https://github.com/toeck98/QouchPotato/issues/91)) ([9b21f20](https://github.com/toeck98/QouchPotato/commit/9b21f20593fce7e0bf0340edc38b2e0c1145f344))
* **launcher:** trailer layer, preview state, sound toggle ([#90](https://github.com/toeck98/QouchPotato/issues/90)) ([7c5f8e6](https://github.com/toeck98/QouchPotato/commit/7c5f8e6e4a9917c7d43ad1d01482c25242216bc8))
* **metadata:** tmdb, kinocheck, igdb clients ([#80](https://github.com/toeck98/QouchPotato/issues/80)) ([261601e](https://github.com/toeck98/QouchPotato/commit/261601ef1035464dabe6fc14898994f5165c66f7))
* **music:** backend and state ([#98](https://github.com/toeck98/QouchPotato/issues/98)) ([1887a55](https://github.com/toeck98/QouchPotato/commit/1887a5582b06b1440aaec7640536a5503dfeec45))
* **net:** optional tls listener with hot reload ([#79](https://github.com/toeck98/QouchPotato/issues/79)) ([4b29d77](https://github.com/toeck98/QouchPotato/commit/4b29d770ecd3e9404e990bca5a6f995aa09adb73))
* **remote:** library, accounts and steam switch in pwa ([#78](https://github.com/toeck98/QouchPotato/issues/78)) ([70502a4](https://github.com/toeck98/QouchPotato/commit/70502a465f15888facd9814b3c741863e9875142))
* **remote:** trailer status and overrides ([#92](https://github.com/toeck98/QouchPotato/issues/92)) ([6735278](https://github.com/toeck98/QouchPotato/commit/67352782e829589c311eaee5688e165374c11de2))
* **steam:** guided account switch ([#76](https://github.com/toeck98/QouchPotato/issues/76)) ([765632f](https://github.com/toeck98/QouchPotato/commit/765632fbaa2f2d35f6473cbccf2a968f59b506fd))
* **steam:** web api, store metadata, steamgriddb ([#75](https://github.com/toeck98/QouchPotato/issues/75)) ([a9fa5f8](https://github.com/toeck98/QouchPotato/commit/a9fa5f8678e7d70be29997adf69b06298515a4a3))
* **trailers:** store, fetchers and 4K pipeline ([#81](https://github.com/toeck98/QouchPotato/issues/81)) ([916007a](https://github.com/toeck98/QouchPotato/commit/916007a8e5d023a7e5533cc70e9cb66b457084ce))
* **trailers:** sync, priorities P0-P4, multi-account gc ([#86](https://github.com/toeck98/QouchPotato/issues/86)) ([9d23d1d](https://github.com/toeck98/QouchPotato/commit/9d23d1d172666b3a4d8029e6cfd98f904ad4dd4e))


### Documentation

* **adr:** YouTube Music backend ([#97](https://github.com/toeck98/QouchPotato/issues/97)) ([deb9cad](https://github.com/toeck98/QouchPotato/commit/deb9cad2451b12bae3ed8cb121fdabbec00783f8))

## [0.2.10](https://github.com/toeck98/QouchPotato/compare/v0.2.9...v0.2.10) (2026-12-24)


### Features

* **ha:** HACS integration – config flow, pairing, update entity ([11cbb42](https://github.com/toeck98/QouchPotato/commit/11cbb42908d9cd4792e0785c570f243d48adce19))
* **jellyfin:** app-start profile picker and JMP remote play ([#73](https://github.com/toeck98/QouchPotato/issues/73)) ([b750342](https://github.com/toeck98/QouchPotato/commit/b750342f1dcddddbe1ed60cff54792a2b006e52b))
* **jellyfin:** multi-account dashboard and account resolver ([#71](https://github.com/toeck98/QouchPotato/issues/71)) ([81d143d](https://github.com/toeck98/QouchPotato/commit/81d143d851569fae02a4947a6f0e98c911c48253))
* **launcher:** 10-foot shell v2 with OLED protection ([#70](https://github.com/toeck98/QouchPotato/issues/70)) ([27a6410](https://github.com/toeck98/QouchPotato/commit/27a6410c0e71ad896389553c62f24492848adca5))
* **media:** transport API and HA platforms ([0bbb21e](https://github.com/toeck98/QouchPotato/commit/0bbb21e26b2465272b88e2261e0c799208b00262))
* **player:** mpv host and QP jellyfin player (dual-GPU) ([#72](https://github.com/toeck98/QouchPotato/issues/72)) ([7e5cf47](https://github.com/toeck98/QouchPotato/commit/7e5cf47db21c0cf9ff489cc4528b79271c4c3c57))
* **steam:** multi-account local library ([#74](https://github.com/toeck98/QouchPotato/issues/74)) ([e7921f6](https://github.com/toeck98/QouchPotato/commit/e7921f6ca6e35aeb5dcea4439a69b85802671444))

## [0.2.9](https://github.com/toeck98/QouchPotato/compare/v0.2.8...v0.2.9) (2026-12-23)


### Features

* **ui:** update banner and settings in launcher and pwa ([1fd980a](https://github.com/toeck98/QouchPotato/commit/1fd980a80d7bcf54487b1b3e23579bea34778b54))
* **update:** self-update pipeline ([82a1b47](https://github.com/toeck98/QouchPotato/commit/82a1b473fec498c4808359ef24e2a39e6709b07e))


### Bug Fixes

* **ci:** skip windows biome lint and upload draft assets by release id ([39b0c1b](https://github.com/toeck98/QouchPotato/commit/39b0c1beb3c0314080490ba8eb640e9df4f225de))

## [0.2.8](https://github.com/toeck98/QouchPotato/compare/v0.2.7...v0.2.8) (2026-12-23)


### Tests & Quality

* **win:** assert raw ISO-8601 installed_at in test-installer.ps1 ([#58](https://github.com/toeck98/QouchPotato/issues/58)) ([bc23ed2](https://github.com/toeck98/QouchPotato/commit/bc23ed25f8205207db5ddd3fcc336900b3451a1b))

## [0.2.7](https://github.com/toeck98/QouchPotato/compare/v0.2.6...v0.2.7) (2026-12-23)


### Refactoring

* **apps:** AppManager v2, broker service, capabilities ([#55](https://github.com/toeck98/QouchPotato/issues/55)) ([770d119](https://github.com/toeck98/QouchPotato/commit/770d1194980bd1c3053dd58e241d837ff0fadae8))

## [0.2.6](https://github.com/toeck98/QouchPotato/compare/v0.2.5...v0.2.6) (2026-12-23)


### Features

* **core:** activity tracker and inhibitors ([67ca2c1](https://github.com/toeck98/QouchPotato/commit/67ca2c11032a3d40ab7672391048e86bd9fa44fc))
* **win:** native helper solution (.NET NativeAOT) ([30d58f3](https://github.com/toeck98/QouchPotato/commit/30d58f3974b4fadd0d21d0cb05883a85d598f554))

## [0.2.5](https://github.com/toeck98/QouchPotato/compare/v0.2.4...v0.2.5) (2026-12-23)


### Features

* **api:** device pairing, roles and signed media urls ([ea6ca28](https://github.com/toeck98/QouchPotato/commit/ea6ca28f9ed5a326e366b7d624a785329c49ad89))

## [0.2.4](https://github.com/toeck98/QouchPotato/compare/v0.2.3...v0.2.4) (2026-12-23)


### Refactoring

* protocol v2 and ui-core packages ([33a8ae7](https://github.com/toeck98/QouchPotato/commit/33a8ae72b86ec007c84c867e8e805e3aa284819c))

## [0.2.3](https://github.com/toeck98/QouchPotato/compare/v0.2.2...v0.2.3) (2026-12-23)


### Features

* **core:** install context, data dirs, settings, secrets, logging ([d390037](https://github.com/toeck98/QouchPotato/commit/d390037b193888629807768b18982ffda6a81674))

## [0.2.2](https://github.com/toeck98/QouchPotato/compare/v0.2.1...v0.2.2) (2026-12-23)


### Performance

* **daemon:** adaptive polling and state position interpolation ([05b084e](https://github.com/toeck98/QouchPotato/commit/05b084e5bbec43007d35ef70c23174c9e9eb01f0))

## [0.2.1](https://github.com/toeck98/QouchPotato/compare/v0.2.0...v0.2.1) (2026-12-23)


### Bug Fixes

* **daemon:** reconcile state on startup and self-heal services ([aabfcda](https://github.com/toeck98/QouchPotato/commit/aabfcdaad7494ee65f765c9ce5f166e7665292b0))

## [0.2.0](https://github.com/toeck98/QouchPotato/compare/v0.1.5...v0.2.0) (2026-12-23)


### ⚠ BREAKING CHANGES

* **api:** secure defaults with auth enabled

### Features

* **media:** add MediaBridgeService (SMTC & Jellyfin) and resolve backlog items ([d44466b](https://github.com/toeck98/QouchPotato/commit/d44466b8c71b1d1c236329b12b2a99be3c7b430b))
* **media:** MediaBridgeService (SMTC & Jellyfin) und Backlog-Fixes ([7e2da98](https://github.com/toeck98/QouchPotato/commit/7e2da98424d8ec2dfe2710cb53e85fd155cf7e5b))


### Bug Fixes

* **api:** secure defaults with auth enabled ([6023ebe](https://github.com/toeck98/QouchPotato/commit/6023ebe8752e0dd5d291c3f977f4f9d1bb5c4101))


### CI/CD

* harden workflows for a public repository ([c1215e1](https://github.com/toeck98/QouchPotato/commit/c1215e1a9864abbd20381c65ef34068aa06dd108))

## [0.1.5](https://github.com/toeck98/QouchPotato/compare/v0.1.4...v0.1.5) (2026-12-22)


### Bug Fixes

* **ci:** run setup-node before pnpm/action-setup on self-hosted runner ([a7af9b5](https://github.com/toeck98/QouchPotato/commit/a7af9b5d4c9bf0d17149635e81afb96837ffbb2c))
* **ci:** use standalone pnpm installer on self-hosted runner ([aaa8466](https://github.com/toeck98/QouchPotato/commit/aaa8466e402aa94ee8551d377b1663d2c53aca67))


### CI/CD

* fall back to ubuntu-latest for external fork PRs ([eebdf97](https://github.com/toeck98/QouchPotato/commit/eebdf97d66c647f7ae85c3acde4b296149247445))
* use self-hosted Proxmox runner for Linux CI and release bundle ([b860126](https://github.com/toeck98/QouchPotato/commit/b8601261a510bf9df2f497b45f16e3c19e788910))
* use self-hosted Proxmox runner for Linux CI and release bundle ([089ab99](https://github.com/toeck98/QouchPotato/commit/089ab996ea76c1d4fea0a94da57cd76b7da9ca59))

## [0.1.4](https://github.com/toeck98/QouchPotato/compare/v0.1.3...v0.1.4) (2026-12-15)


### Features

* **apps:** add Steam Big Picture and EmulationStation (ES-DE) support ([4b64949](https://github.com/toeck98/QouchPotato/commit/4b649493bbe44f0b30199b7f768f9bc8d5b5501a))
* **apps:** Steam Big Picture & EmulationStation (ES-DE) ([9447bb5](https://github.com/toeck98/QouchPotato/commit/9447bb52691bc810e200b7d5c295db087b2368fa))
* **bluetooth:** add controller & Bluetooth management and gamepad launcher navigation ([b737058](https://github.com/toeck98/QouchPotato/commit/b737058e38fc8385adfd96fa3ae3a92d81e5b21f))
* **bluetooth:** Controller & Bluetooth management + Gamepad launcher navigation ([399b88a](https://github.com/toeck98/QouchPotato/commit/399b88a2e69733b126d44c0525084093ae9ad922))

## [0.1.3](https://github.com/toeck98/QouchPotato/compare/v0.1.2...v0.1.3) (2026-12-11)


### Features

* launcher auto-launch, API token auth/CORS, Win32 global hotkeys & VPN overlay command ([62bf90f](https://github.com/toeck98/QouchPotato/commit/62bf90fcb237dfa84f4f028a846d04a8eeb66b04))

## [0.1.2](https://github.com/toeck98/QouchPotato/compare/v0.1.1...v0.1.2) (2026-12-11)


### CI/CD

* remove unused pnpm cache from dependency-audit job ([74f21a8](https://github.com/toeck98/QouchPotato/commit/74f21a894c32abf9ffebda77dd801cfb592cbfd4))

## [0.1.1](https://github.com/toeck98/QouchPotato/compare/v0.1.0...v0.1.1) (2026-12-11)


### Features

* **daemon:** add runtime bootstrap CLI and static UI serving for Launcher and Mobile Remote ([f815969](https://github.com/toeck98/QouchPotato/commit/f815969a0b742626ae8cc3acb40c95fe8a9a74c8))
* **phase-1:** initialize monorepo workspace, YAML config loader, and reactive state store ([f191b26](https://github.com/toeck98/QouchPotato/commit/f191b26a9104146624d54157f048d4b041008c2b))
* **phase-2:** add Win32 window controller, FocusGuard, AppManager, and Jellyfin/mpv configs ([a4d2f73](https://github.com/toeck98/QouchPotato/commit/a4d2f736175e743e2f60c5cad1e864e2edbf7e6d))
* **phase-3:** implement Win32 SendInput router and LG SIMPLINK HDMI-CEC service ([7156c6c](https://github.com/toeck98/QouchPotato/commit/7156c6cb105b2af2e4422b74beec27d6f97d9b72))
* **phase-4:** implement NordVpnService and HyperionAmbilightService ([c880b28](https://github.com/toeck98/QouchPotato/commit/c880b283594a257f84a542e02317b157455b236a))
* **phase-5:** implement Fastify REST/WebSocket API and Home Assistant MQTT Auto-Discovery ([6022283](https://github.com/toeck98/QouchPotato/commit/602228379686fee119afc09b7d2e0c2731b23b70))
* **phase-6:** build 10-foot TV launcher UI and mobile companion remote PWA ([b51cf37](https://github.com/toeck98/QouchPotato/commit/b51cf37ba8a7213219f2725370971787a7d536a2))
* **phase-7:** add Windows 11 appliance provisioning script and deployment README ([8c0dc28](https://github.com/toeck98/QouchPotato/commit/8c0dc2826a83dbd443e553649badae355f4a0d38))


### Tests & Quality

* expand daemon & UI test suites (265 -&gt; 500 tests) and fix 5 bugs ([faf3100](https://github.com/toeck98/QouchPotato/commit/faf31003b20c656f28ff3859119f40c42a696c7a))
* expand daemon integration/edge-case tests, add UI test suites, and fix 5 bugs ([fae6b92](https://github.com/toeck98/QouchPotato/commit/fae6b92638bc7c2941a1ef1cb7dc70cda94e365a))


### CI/CD

* add GitHub Actions CI, automated release-please publishing, Dependabot, and PR templates ([5c3ade4](https://github.com/toeck98/QouchPotato/commit/5c3ade45ac9b46bc1ab9c81543d0705df177d4ce))
* add GitHub Actions CI, automated releases, Dependabot, and PR templates ([c1cfefc](https://github.com/toeck98/QouchPotato/commit/c1cfefc9a2c5c8aa87484af857667a41906f33a5))
