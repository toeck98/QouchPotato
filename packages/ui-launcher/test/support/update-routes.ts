import type { UpdateStatusDto } from "@qouchpotato/ui-core";
import { vi } from "vitest";
import type { installDaemonFakes } from "./daemon-fakes";

export function makeStatus(patch: Partial<UpdateStatusDto> = {}): UpdateStatusDto {
  return {
    state: "available",
    current_version: "0.2.8",
    latest_version: "0.3.0",
    release_url: "https://github.com/toeck98/QouchPotato/releases/tag/v0.3.0",
    release_notes: "## Neu\n- Schnellerer Start\n- **Fix** für `VPN`\n\n<script>alert(1)</script>",
    published_at: "2026-12-20T10:00:00Z",
    installer_asset: "QouchPotato-Setup-0.3.0-x64.exe",
    installer_size: 1000,
    progress_pct: null,
    can_install: true,
    install_mode: "system",
    reason: null,
    last_check_at: null,
    last_result: null,
    blocked_versions: [],
    deferred_source: null,
    install_pending: false,
    ...patch,
  };
}

export interface UpdateRoutes {
  status: UpdateStatusDto;
  settings: { auto_check: boolean; auto_install: boolean; idle_minutes: number };
  /** Next reply of POST /api/v1/updates/install (default 200). */
  installReply: { status: number; body: unknown } | null;
  /** Every call to the update / settings routes (url path, method, raw body string). */
  calls: { path: string; method: string; body: string | undefined }[];
}

/** Layers the update + settings REST routes over `installDaemonFakes` (everything else is delegated). */
export function installUpdateRoutes(
  fakes: ReturnType<typeof installDaemonFakes>,
  status: UpdateStatusDto = makeStatus(),
): UpdateRoutes {
  const ctx: UpdateRoutes = {
    status,
    settings: { auto_check: true, auto_install: false, idle_minutes: 30 },
    installReply: null,
    calls: [],
  };
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const base = fakes.fetchMock;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      const method = init?.method ?? "GET";
      if (!path.startsWith("/api/v1/updates/") && path !== "/api/v1/settings") return base(input, init);
      ctx.calls.push({ path, method, body: init?.body as string | undefined });
      fakes.calls.push({ url: String(input), method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (path === "/api/v1/updates/status") return json(200, { ok: true, updates: ctx.status });
      if (path === "/api/v1/updates/check") return json(200, { ok: true, updates: ctx.status });
      if (path === "/api/v1/updates/cancel") {
        ctx.status = { ...ctx.status, state: "available", install_pending: false, deferred_source: null };
        return json(200, { ok: true, cancelled: true, updates: ctx.status });
      }
      if (path === "/api/v1/updates/install") {
        if (ctx.installReply) return json(ctx.installReply.status, ctx.installReply.body);
        ctx.status = { ...ctx.status, state: "deferred", install_pending: true, deferred_source: "remote" };
        return json(202, { ok: true, status: "deferred", updates: ctx.status });
      }
      if (path === "/api/v1/settings" && method === "PATCH") {
        const patch = JSON.parse(String(init?.body)) as { updates: Partial<UpdateRoutes["settings"]> };
        ctx.settings = { ...ctx.settings, ...patch.updates };
      }
      return json(200, { ok: true, settings: { updates: ctx.settings, experimental: { dashboard_bars: true } } });
    }),
  );
  return ctx;
}
