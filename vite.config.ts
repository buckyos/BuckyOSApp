import { resolve } from "node:path";
import { defineConfig, searchForWorkspaceRoot } from "vite";
import react from "@vitejs/plugin-react";

// @ts-expect-error process is a nodejs global
const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [react()],

  resolve: {
    // @buckyos/desktop-shared takes the WebSDK as a peer: one instance, also when either is linked from a checkout.
    dedupe: ["buckyos"],
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // Only the application entry belongs to this Vite project. Historical
  // checkouts and preview HTML under .tmp must not trigger dependency scans.
  optimizeDeps: {
    entries: ["index.html"],
  },
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    fs: { allow: [searchForWorkspaceRoot(import.meta.dirname), resolve(import.meta.dirname, "../buckyos-websdk")] },
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. Ignore native build output and historical test/checkouts.
      ignored: ["**/src-tauri/**", "**/.tmp/**", "**/auto_test/**"],
    },
  },
}));
