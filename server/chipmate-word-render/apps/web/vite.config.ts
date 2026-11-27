import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      "/api": {
        target: process.env.MARKET_API_ORIGIN ?? "http://127.0.0.1:6001",
        changeOrigin: false,
        configure(proxy) {
          proxy.on("proxyRes", (upstream, _request, response) => {
            upstream.once("aborted", () => { response.destroy() })
          })
        },
      },
    },
  },
  build: {
    manifest: true,
    sourcemap: false,
  },
})
