import { resolve } from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  // `pnpm dev` serves the page with hot reload and passes API calls on to `pnpm start`.
  build: { chunkSizeWarningLimit: 900 }, // one page, one bundle: the chart library is most of it
  server: { proxy: { "/api": "http://127.0.0.1:8787" } },
  resolve: {
    alias: {
      "@": resolve(import.meta.dirname, "./src"),
    },
  },
})
