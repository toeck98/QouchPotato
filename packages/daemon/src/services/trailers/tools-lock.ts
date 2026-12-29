import type { ToolName } from "../../platform/tool-runner.js";

/**
 * Versions of the media tools this release was built for (Windows x64). They are not part of the installer, for
 * licence reasons: the daemon loads them from the projects' own GitHub releases and checks size and SHA-256.
 *
 * To update: take version, size and `digest` from `https://api.github.com/repos/<repo>/releases/latest`.
 */

export interface LockedDownload {
  version: string;
  url: string;
  bytes: number;
  sha256: string;
  /** Tool → path inside the ZIP archive; without it the download is the tool. */
  tools: Partial<Record<ToolName, string | null>>;
}

export const TOOLS_LOCK: readonly LockedDownload[] = [
  {
    // Build with NVENC and Quick Sync (GPL).
    version: "9.1",
    url: "https://github.com/GyanD/codexffmpeg/releases/download/9.1/ffmpeg-9.1-essentials_build.zip",
    bytes: 119467219,
    sha256: "b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd",
    tools: {
      ffmpeg: "ffmpeg-9.1-essentials_build/bin/ffmpeg.exe",
      ffprobe: "ffmpeg-9.1-essentials_build/bin/ffprobe.exe",
    },
  },
  {
    version: "2.9.10",
    url: "https://github.com/denoland/deno/releases/download/v2.9.10/deno-x86_64-pc-windows-msvc.zip",
    bytes: 44231544,
    sha256: "a450f28de01bcad49005eb4a1963883e871c19a0a1f642292882e5d079f3482d",
    tools: { deno: "deno.exe" },
  },
  {
    version: "2026.12.12",
    url: "https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.12/yt-dlp.exe",
    bytes: 23676803,
    sha256: "4ecf269cf8d492df9a1e5c8b52658a2b531bb18cb7739045229707fa3d8c76b6",
    tools: { "yt-dlp": null },
  },
];

/**
 * mpv for the built-in Jellyfin player (GPL, the project's own build). The MinGW build is a single file that needs
 * nothing but Windows itself; the MSVC build would require the Visual C++ redistributable.
 */
export const MPV_LOCK: readonly LockedDownload[] = [
  {
    version: "0.42.0",
    url: "https://github.com/mpv-player/mpv/releases/download/v0.42.0/mpv-v0.42.0-x86_64-w64-mingw32-full.zip",
    bytes: 65699428,
    sha256: "c7d4ff6a67dd33659f71d81efa56335fea2213c7522fd67235f3abf0d9ea1dbd",
    tools: { mpv: "mpv.exe" },
  },
];

/**
 * Signs the checksums of every yt-dlp release: RSA 4096, OpenPGP fingerprint
 * AC0C BBE6 848D 6A87 3464 AF4E 57CF 6593 3B5A 7581 (`public.key` in the yt-dlp repository).
 */
export const YT_DLP_SIGNING_KEY = `-----BEGIN PUBLIC KEY-----
MIICIjANBgkqhkiG9w0BAQEFAAOCAg8AMIICCgKCAgEA9Kxfc4xjwLdLYZbeQtXm
83HAFV+zW9b/nqkI5PlhGXUxE1QoN1gDOZ4AK5R3Zv32as1IDvqQGKwetBinoO33
1A3/ktFxShGXXkS2HgGqqioUom1WpQ47zgTs7bt1utOxyxE0AKgO8Ez7iLdlqpqS
+tDSHMq9uy8apoHTd5jb2doizvmz9Jykfwvj4BPR+MrcsA2tdszMej5mQp1Tjjru
l2RBZnVMcXUPXxQ6nfS3ASmNiwznEmKNbGmNGFomVh7c1aGbtZDs450uRY6v8gRy
SyJgx+6TcR5u7Pz52rq6ZkBbQxa7pLftpYQ56SlJhq/yP9yB6h/1/vZz6EuLoqkO
R6W5QfASvuFn6WohIO+S577jj32SDymMl2v9AO0KIzMIDqw/PKM0/lQpCpJCfoo1
2e4BzY5nAWlHSiu3wyBDmCOty8nOkFpBkE4oBX30lF1hwwjvWlzYT93o6hVoBjLQ
lLK25HCZFrlmO6uQEcv9OR20jNyuA1PXqrZ8ZoldVkPJ17iPSYCUEb4eT05J8uS7
cas3Jqr1jvU4xwW67NeATxDvX3F8Si/whQW81w0r7wIAK3aqpTKJ3EP8onE5Xy+q
syfBChYqlteEDE3QJ+krrmU6HVwk4iJ8KE+1o47hTyinb3x9Rj+G56nc058y8Qkg
yBLX8nz7CF/vRiOyZJP82Y0CAwEAAQ==
-----END PUBLIC KEY-----
`;
