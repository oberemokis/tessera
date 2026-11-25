import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/{src,test}/**/*.test.ts"],
    // The skeleton has no tests yet; remove once the first package gets one.
    passWithNoTests: true,
  },
});
