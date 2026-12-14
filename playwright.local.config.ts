import base from "./playwright.config";
export default {
  ...base,
  use: { ...base.use, baseURL: "http://127.0.0.1:1431" },
  webServer: {
    cwd: process.cwd(),
    command: "npx vite --host 127.0.0.1 --port 1431 --strictPort",
    url: "http://127.0.0.1:1431",
    env: { VITE_SBP_DEMO: "0" },
    reuseExistingServer: false,
  },
};
