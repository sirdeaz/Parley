import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { setupFiles } from "./setup-files.mjs";

export default defineConfig({
  plugins: [react(), setupFiles()],
  // a test compares a screen's command with the one docs/ gives
  server: { fs: { allow: [".."] } },
  test: { environment: "jsdom", setupFiles: ["./src/test-setup.ts"], globals: true },
});
