import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { setupFiles } from "./setup-files.mjs";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss(), setupFiles()],
  server: { proxy: { "/api": "http://localhost:8000" } },
});
