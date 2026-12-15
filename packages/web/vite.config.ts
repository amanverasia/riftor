import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/** Where `bun run dev` starts the control plane. */
const controlPlane = `127.0.0.1:${process.env.RIFTOR_PORT || 4777}`;

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    rollupOptions: {
      output: {
        // Dependencies rarely change, so browsers keep these files across updates.
        // One file for all icons also replaces a tiny file for nearly each one.
        manualChunks(id) {
          if (/\/node_modules\/(?:react|react-dom|scheduler)\//.test(id)) return "react";
          if (id.includes("/node_modules/lucide-react/")) return "icons";
        },
      },
    },
  },
  server: {
    proxy: {
      "/api": `http://${controlPlane}`,
      "/mcp": `http://${controlPlane}`,
      "/ws": {
        target: `ws://${controlPlane}`,
        ws: true,
      },
    },
  },
});
