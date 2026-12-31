import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { setupFiles } from "./setup-files.mjs";

export default defineConfig({
  plugins: [react(), setupFiles()],
  test: { environment: "jsdom", setupFiles: ["./src/test-setup.ts"], globals: true },
});
