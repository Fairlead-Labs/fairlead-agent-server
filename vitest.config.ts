import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // Real servers and a real database in each process: GitHub's machines are at times half as fast as at others.
    testTimeout: 20_000,
  },
});
