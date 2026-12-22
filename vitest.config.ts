import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Parallel tasks keep whole checkouts here. Their tests belong to their own runs.
    exclude: [...configDefaults.exclude, ".worktrees/**"],
    // Files run in parallel. Starting Git or removing a PostgreSQL container can exceed the defaults.
    hookTimeout: 30_000,
    testTimeout: 30_000,
    restoreMocks: true,
    unstubEnvs: true,
  },
});
