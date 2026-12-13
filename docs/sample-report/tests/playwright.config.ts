import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: ".",
  workers: 1, // tests share one app; run them against a fresh copy (e.g. a new Archil branch) for clean state
  timeout: 15_000,
  expect: { timeout: 3_000 },
  use: { baseURL: process.env.BASE_URL ?? "http://localhost:3000" },
});
