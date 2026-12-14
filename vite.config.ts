import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { devEntryRecovery } from "./scripts/dev-entry-recovery.ts";

export default defineConfig({
  plugins: [devEntryRecovery(), react()],
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ["**/target/**", "**/artifacts/**", "**/release/**"],
    },
  },
  clearScreen: false,
  build: { target: "es2022" },
});
