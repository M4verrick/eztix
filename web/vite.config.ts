import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// `npm run dev` proxies API and login calls to the running gateway.
export default defineConfig({
  plugins: [react()],
  server: { proxy: { "/api": "http://localhost:8088", "/auth": "http://localhost:8088" } },
});
