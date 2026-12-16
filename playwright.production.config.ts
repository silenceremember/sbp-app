import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

const url = "http://127.0.0.1:14328";
export default defineConfig({
  ...base,
  // The dev entry recovery plugin only exists on the hot reload server.
  testIgnore: "**/bootstrap.spec.ts",
  outputDir: "./artifacts/ui-production",
  use: { ...base.use, baseURL: url },
  webServer: {
    cwd: process.cwd(),
    command: "node node_modules/vite/bin/vite.js preview --host 127.0.0.1 --port 14328 --strictPort",
    url,
    reuseExistingServer: false,
  },
});
