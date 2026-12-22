import { Effect } from "effect";

/** Only these fields identify the grant checked before a test execution starts. */
type StartSubject = {
  /** The actor presenting the task. */
  readonly actorId: string;

  /** The project in which the actor requests access. */
  readonly projectId: string;

  /** The task named by the start command. */
  readonly taskId: string;
};

/** Use the same policy revision and task identity for either authorization outcome. */
function startGrant(command: StartSubject) {
  return {
    actorId: command.actorId,
    projectId: command.projectId,
    target: command.taskId,
    policy: "v1",
  };
}

/**
 * Authorize a fixture start for the presented identity.
 * @param command The actor, project and task to authorize.
 * @returns A fresh allow decision for this authorization check.
 */
export function allowTestStart(command: StartSubject) {
  return Effect.succeed({
    ...startGrant(command),
    reason: "allow",
  });
}

/**
 * Deny a fixture start without changing the caller or task.
 * @param command The actor, project and task whose grant is missing.
 * @returns A grant denial for this authorization check.
 */
export function denyTestStart(command: StartSubject) {
  return Effect.succeed({
    ...startGrant(command),
    reason: "grant",
  });
}
