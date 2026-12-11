import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const daemon = process.env.VITE_DAEMON_URL ?? "http://127.0.0.1:8080";

export default defineConfig({
  base: "/remote/",
  plugins: [react(), tailwindcss()],
  server: {
    host: true,
    port: 5174,
    proxy: {
      "/api": daemon,
      "/ws": { target: daemon, ws: true },
    },
  },
  build: { target: "es2022", outDir: "dist" },
});
