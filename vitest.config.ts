import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    // The OCR flow tests do real sharp preprocessing; 15s avoids flakes under load.
    testTimeout: 15_000,
    include: [
      "tests/unit/**/*.test.{ts,tsx}",
      "scripts/ocr/tests/**/*.test.{ts,tsx}",
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary"],
      include: ["scripts/**/*.mjs"],
      // These scripts run real LM Studio extraction workflows and are integration entrypoints.
      exclude: [
        "scripts/**/tests/**",
        "scripts/llm/run-llm-real-test.mjs",
        "scripts/llm/run-clan-folder.mjs",
        "scripts/llm/run-enemies-folder.mjs",
      ],
      thresholds: {
        statements: 100,
        branches: 100,
        functions: 100,
        lines: 100,
      },
    },
  },
});
