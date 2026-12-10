import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { daemonAuthProxy } from "./vite.daemon-proxy.ts";

const DAEMON_URL = "http://127.0.0.1:8780";
// The daemon rejects every /api and /ws request that does not carry its token.
const configure = daemonAuthProxy(DAEMON_URL);

export default defineConfig({
  plugins: [tailwindcss(), react()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/api": { target: DAEMON_URL, configure },
      "/health": DAEMON_URL,
      "/ws": {
        target: "ws://127.0.0.1:8780",
        ws: true,
        configure
      }
    }
  }
});
