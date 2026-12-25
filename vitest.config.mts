import { defineConfig } from "vitest/config";

// The local store and nothing else: screens are checked on the emulator
export default defineConfig({
  test: {
    include: ["local/**/*.test.ts"],
    // The store contract of daex-core uses the runner's globals
    globals: true,
    // node:sqlite needs it before Node 23.4
    execArgv: ["--experimental-sqlite"],
  },
});
