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
  build: {
    target: process.env.TAURI_ANDROID_PROJECT_PATH ? "chrome83" : "es2022",
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [{ name: "react", test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/ }],
        },
      },
    },
  },
});
