import { defineConfig } from "vitest/config";

// The perf tests measure React's production build, which is what the app ships: no dev-only checks or JSX
// source info. Run with ZLI_PERF=1 pnpm vitest run -c apps/web/vitest.perf.config.ts.
export default defineConfig({
  oxc: { jsx: { runtime: "automatic", development: false } },
  test: {
    environment: "jsdom",
    include: ["src/**/*.perf.test.tsx"],
    env: { NODE_ENV: "production" },
  },
});
