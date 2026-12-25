import { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import { createAccessPolicy } from "./access-policy.ts";
import type { Place } from "./adapters.ts";
import { claudeOperations } from "./claude-store.ts";
import { RuntimeFailure, type Target } from "./runtime.ts";

/** Name one tool that a session may have. None of them starts another process. */
export type ClaudeTool =
  /** Read files. */
  | "Read"
  /** Change parts of existing files. */
  | "Edit"
  /** Create or replace whole files. */
  | "Write";

/** Configure Claude Code, which works with the login of the present account. */
export type ClaudeOptions = {
  /** Supply the absolute path of the program. */
  readonly executable: string;

  /** Supply the alias or the full name of the model. */
  readonly model: string;

  /** List the only tools of a session. An empty list allows none. */
  readonly tools: readonly ClaudeTool[];

  /**
   * Supply the absolute path of a directory outside of every worktree. It has to exist and to be
   * private (mode 0700), because the adapter only creates files in it, with prompts and answers.
   */
  readonly stateDirectory: string;

  /** Allow or deny one action on a target. Every step asks again. */
  readonly allow: (target: Target, action: string) => boolean;
};

/** Refuse a caller without access and a request beyond the declared support. */
export const denied = new RuntimeFailure({
  reason: "Denied",
});

/** Ask the access policy of one workspace around every step. */
function createGuard(workspace: string, allow: ClaudeOptions["allow"]) {
  const { canAccess } = createAccessPolicy(workspace, allow);

  /** Go on only while the caller has access. */
  function confirm(target: Target, action: string): Effect.Effect<void, RuntimeFailure> {
    return canAccess(target, action) ? Effect.void : Effect.fail(denied);
  }

  /** Run a step with access and show its answer only if access still holds. */
  function guarded<Answer>(
    target: Target,
    action: string,
    step: Effect.Effect<Answer, RuntimeFailure>,
  ) {
    return Effect.gen(
      /** Ask before the step and again after it. */
      function* runGuarded() {
        yield* confirm(target, action);

        const outcome = yield* Effect.exit(step);

        // A failure also reveals a state, so it stays private once access has ended.
        yield* confirm(target, action);

        return yield* outcome;
      },
    );
  }

  return guarded;
}

/**
 * Bind the configuration to one place, so that all services name the same rows and children.
 * @param options The configured program with its access rule.
 * @param place The leased directory and the workspace that it belongs to.
 * @param sql Client of the database that holds the operations.
 * @returns The guard, and the row and the child that belong to a target or a session.
 */
export function assignPlace(
  options: ClaudeOptions,
  { directory, workspace }: Place,
  sql: SqlClient.SqlClient,
) {
  const { executable, model, tools, stateDirectory, allow } = options;

  const bindOperation = claudeOperations(sql);

  const settings = {
    executable,
    model,
    tools,
    directory,
  };

  /** Reach the row of one operation. */
  function operationOf(target: Target) {
    return bindOperation(target, settings);
  }

  /** Describe the child of one session without its prompt. */
  function childOf(session: string) {
    return {
      ...settings,
      stateDirectory,
      session,
    };
  }

  return {
    options,
    guarded: createGuard(workspace, allow),
    operationOf,
    childOf,
  };
}

/** Receive the configuration of one place with its guard. */
export type Assignment = ReturnType<typeof assignPlace>;

/** Receive the saved state of an operation that has a row. */
export type SavedSession = NonNullable<
  Effect.Success<ReturnType<Assignment["operationOf"]>["lookup"]>
>;
