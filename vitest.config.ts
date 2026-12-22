import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Parallel tasks keep whole checkouts here. Their tests belong to their own runs.
    exclude: [...configDefaults.exclude, ".worktrees/**"],
    restoreMocks: true,
    unstubEnvs: true,
  },
});
