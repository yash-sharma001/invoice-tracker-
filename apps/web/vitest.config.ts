import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

// Unit tests cover the pure logic in lib/ and server/ (no React, no Next).
export default defineConfig({
  resolve: {
    alias: { "@": fileURLToPath(new URL(".", import.meta.url)) },
  },
  test: {
    environment: "node",
    include: ["{lib,server,mock}/**/*.test.ts"],
    // Tests that mint/verify sessions shouldn't rely on the dev default secret.
    env: { SESSION_SECRET: "test-session-signing-key-32chars-minimum" },
  },
});
