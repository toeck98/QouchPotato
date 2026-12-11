import { defineConfig } from "vitest/config";

// Separate from vite.config.ts on purpose: tests need neither Tailwind nor the React Fast-Refresh plugin.
export default defineConfig({
  esbuild: { jsx: "automatic" },
  test: {
    environment: "jsdom",
    // Simulates the launcher being served by the daemon (DAEMON_URL falls back to window.location.origin).
    environmentOptions: { jsdom: { url: "http://htpc.local:8080/" } },
    include: ["test/**/*.test.{ts,tsx}"],
    setupFiles: ["./test/setup.ts"],
    restoreMocks: true,
    unstubGlobals: true,
    unstubEnvs: true,
  },
});
