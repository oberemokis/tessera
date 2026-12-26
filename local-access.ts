import { Effect, Schema as S } from "effect";
import type {
  Artifact,
  CiSelection,
  CiStart,
  InputSelection,
  IssueSelection,
  Selection,
  TriggerRefresh,
  TriggerSelection,
} from "./api/operations.ts";
import { Control, Decision, Start } from "./api/operations.ts";
import { Blocked, type Key, type Run } from "./core/guided.ts";
import type { HostIntent } from "./core/host-operation.ts";
import type { RepositoryBinding } from "./core/repository.ts";
import type { TriggerRule } from "./core/trigger.ts";
import type { RunKey, Snapshot } from "./events/progress.ts";
import type { GuidedHost } from "./guided.ts";
import type { CiServices } from "./orchestration/ci-control.ts";
import { permitted } from "./orchestration/guided.ts";
import type { AccessDenied } from "./policies/access.ts";
import { decodeAuthority } from "./policies/approval.ts";
import type { HostAuthority } from "./policies/host-write.ts";
import type { Subscription } from "./policies/subscription.ts";
import type { RepositoryHost } from "./runtime/repository-host.ts";
import { bindStartAccess } from "./state/postgres.ts";

/** Only public command shapes may be recovered from a receipt. */
const Command = S.Union([
  /** Launch a task with trusted settings. */
  Start,
  /** Answer the current approval. */
  Decision,
  /** Pause, resume or cancel the execution. */
  Control,
]);

/** One authenticated write, including the key used to look up a retry. */
export type Command = typeof Command.Type;

/** Reject previously stored commands with unexpected fields before authorization. */
export const decodeCommand = S.decodeUnknownEffect(Command, {
  onExcessProperty: "error",
});

/** Bind each permission check to the specific coordinates supplied by that route. */
type Resource =
  /** Writes and their original receipts. */
  | {
      /** Recheck command access even if the request was already committed. */
      operation: "command";
      /** The full payload, including any task or plan selection. */
      input: Command;
    }
  /** Snapshot and event subscriptions over the entire run. */
  | {
      /** Check the run before authorizing its individual executions. */
      operation: "progress";
      /** A project-scoped run, independent of the current attempt. */
      input: RunKey;
    }
  /** Reads requiring a second grant from the guided host. */
  | {
      /** Choose the frozen plan, the current execution status or the captured issue. */
      operation:
        /** Review the approved inputs. */
        | "plan"
        /** Read the latest published state. */
        | "status"
        /** Read the issue that the execution started from. */
        | "runSource";
      /** A single execution in this project. */
      input: Key;
    }
  /** Lookup under the owner of the requested bytes. */
  | {
      /** Read the exact artifact rather than its parent run. */
      operation: "artifact";
      /** The project, owning actor and content digest. */
      input: typeof Artifact.Type;
    }
  /** Preview a task before launch. */
  | {
      /** Read settings without starting work. */
      operation: "configuration";
      /** The task and optional requested profile. */
      input: typeof Selection.Type;
    }
  /** Find the runs of one issue. Each listed run also needs the grant to read its status. */
  | {
      /** List runs across the whole project. */
      operation: "issueRuns";
      /** The project and the reference of the issue. */
      input: typeof IssueSelection.Type;
    }
  /** Check a workflow start. The execution also needs a grant from the guided host. */
  | {
      /** Ask what a start would meet, without starting it. */
      operation: "ciPreview";
      /** The complete request, including the repository and the workflow. */
      input: typeof CiStart.Type;
    }
  /** Start a workflow. The execution also needs a grant from the guided host. */
  | {
      /** Start it with the approval of the owner, or return its earlier receipt. */
      operation: "ciStart";
      /** The complete request, including the repository and the workflow. */
      input: typeof CiStart.Type;
    }
  /** Read the CI operations of a run. The execution also needs a grant from the guided host. */
  | {
      /** List the operations and the actions of one repository. */
      operation: "ciState";
      /** The execution and the alias of the repository. */
      input: typeof CiSelection.Type;
    }
  /** Read what the triggers did. Each named run also needs the grant to read its status. */
  | {
      /** List the decisions and the evidence of the whole project. */
      operation: "triggerState";
      /** The project alone. */
      input: typeof TriggerSelection.Type;
    }
  /** Judge one object now. A start that follows also needs the grant for its command. */
  | {
      /** Ask the host for the object and apply the present rules. */
      operation: "triggerRefresh";
      /** The complete request, including the repository and the object. */
      input: typeof TriggerRefresh.Type;
    }
  /** List pending decisions. The execution also needs a grant from the guided host. */
  | {
      /** Read what the native side of the execution holds open. This permits no reply. */
      operation: "pending";
      /** A single execution in this project. */
      input: Key;
    }
  /** Reply to one pending decision. The execution also needs a grant from the guided host. */
  | {
      /** Choose the right by the kind of the request. Neither right follows from another one. */
      operation:
        /** Answer or dismiss a question. */
        | "answerQuestion"
        /** Decide about one tool call. This is no approval of Tessera. */
        | "answerPermission";
      /** The execution and the decision, without the reply. */
      input: Key & {
        /** The decision that the reply belongs to. */
        readonly decisionId: string;
      };
    }
  /** Import a file as an input for later starts. The session grant alone decides about it. */
  | {
      /** Store the file under the actor of the session. */
      operation: "importInput";
      /** The project alone, because the grant must not depend on what the file holds. */
      input: Pick<
        typeof InputSelection.Type,
        /** The project that receives the file. */
        "projectId"
      >;
    }
  /** Remove a captured issue text. The execution also needs a grant from the guided host. */
  | {
      /** Remove it for good. No other right includes this one. */
      operation: "removeSource";
      /** A single execution in this project. The grant does not depend on the stated reason. */
      input: Key;
    };

/** A single read whose grant and audit precede the release of its result. */
export type Query = Exclude<
  Resource,
  {
    /** Operations that are no reads or have checks of their own. */
    operation:
      /** Check permission to submit or replay a write. */
      | "command"
      /** Check permission to subscribe to changes in the run. */
      | "progress"
      /** Check permission to start a workflow, which has its own audit entry. */
      | "ciStart"
      /** Check permission to answer a question, which has its own audit entry. */
      | "answerQuestion"
      /** Check permission to decide about a tool call, which has its own audit entry. */
      | "answerPermission"
      /** Check permission to import a file, which has its own audit entry. */
      | "importInput"
      /** Check permission to remove a captured text, which has its own audit entry. */
      | "removeSource";
  }
>;

/** Every resource whose answer needs a current grant, including the receipt of a write. */
type Disclosure =
  /** A read. */
  | Query
  /** A write whose receipt reveals the execution like a read does. */
  | Extract<
      Resource,
      {
        /** Select the writes that check the execution like a read. */
        operation:
          /** Select the start of a workflow. */
          | "ciStart"
          /** Select the answer to a question. */
          | "answerQuestion"
          /** Select the decision about a tool call. */
          | "answerPermission"
          /** Select the removal of a captured text. */
          | "removeSource";
      }
    >;

/** Supply the approval of the owner for one action together with its current facts. */
type CiAuthority = Pick<
  HostAuthority,
  /** Supply the terms of the approval. */
  | "scope"
  /** Supply the operation ID that the consumed approval created. */
  | "grant"
> &
  Pick<
    CiServices,
    /** Resolve the current facts for the approval. */
    "write"
  >;

/** Everything that a session needs for CI actions. No part of it comes from a request. */
export type CiAccess = {
  /** Find the saved repository behind a configured alias, or nothing for any other alias. */
  readonly binding: (alias: string) => RepositoryBinding | undefined;

  /** Everything except the facts of an approval, which exist only for one action. */
  readonly services: Omit<CiServices, "write">;

  /** Supply the approval of the owner for exactly this action. */
  readonly authority: (intent: HostIntent) => Effect.Effect<CiAuthority, AccessDenied>;
};

/** Describe one repository whose events may start or refresh runs. */
export type TriggerSite = {
  /** Supply the saved repository and account. Its alias is the name that a rule uses. */
  readonly destination: RepositoryBinding;

  /** Supply the host that reads the objects of the repository. */
  readonly host: RepositoryHost;

  /**
   * Resolve the current access facts of the actor for this repository. Facts name one target, so
   * each repository has its own. Every read of the host or the inbox asks again.
   */
  readonly facts: Effect.Effect<unknown, AccessDenied>;

  /** State that a test controls the host, so that its reads count as proven. */
  readonly controlled?: true;
};

/** Everything that a session needs for its triggers. No part of it comes from a request. */
export type TriggerAccess = {
  /** Read the rules that are active now. They are read again for every object. */
  readonly rules: () => readonly TriggerRule[];

  /** List the configured repositories. */
  readonly sites: readonly TriggerSite[];

  /** Read the subscriptions whose inbox a worker empties. They are read again for every drain. */
  readonly subscriptions: () => readonly Subscription[];

  /** Name the stage under which a host is read. */
  readonly stage: string;
};

/** Trusted bindings for one credential. Check live grants even for an identical retry. */
export type ClientSession = {
  /** Authenticated identity used for journal keys and audit attribution. */
  readonly actorId: string;
  /** Only this project's resources are visible to the session. */
  readonly projectId: string;
  /** Host that owns live approval and task permissions. */
  readonly guided: GuidedHost;
  /** Require an explicit grant on the current invocation. */
  readonly allow: (resource: Resource) => boolean;
  /** Resolve trusted launch settings for this task, or undefined for an unknown selection. */
  readonly prepare: (input: typeof Selection.Type) => Effect.Effect<unknown>;
  /** Supply the CI actions that the owner adopted. A session without it adopts none. */
  readonly ci?: CiAccess;
  /** Supply the triggers of the project. A session without it has none, and no worker for them. */
  readonly triggers?: TriggerAccess;
  /** Offer the pending decisions of native requests. A session without it has no such operation. */
  readonly decisions?: {
    /** Supply the seconds to reply, from 60 to 86400. They start when a request is stored. */
    readonly windowSeconds: number;
  };
};

/** Principal to compare against the authenticated session, never against a body alone. */
type Caller = Pick<
  ClientSession,
  /** Identity bound to the authenticated session. */
  | "actorId"
  /** Project containing the protected resource. */
  | "projectId"
>;

/** Frozen settings used to check whether a formerly valid launch can still run. */
type Profile = Run["definition"]["snapshot"];

/** Compare the identity pair before accepting any caller-supplied scope. */
export function sameCaller(session: ClientSession, caller: Caller) {
  return caller.actorId === session.actorId && caller.projectId === session.projectId;
}

/** Start has no action field but still needs a distinct command grant. */
export function actionOf(input: Command) {
  return "action" in input ? input.action : "start";
}

/** Name every operation on one execution. The guided host decides about its read as well. */
const executionOperations: ReadonlySet<Disclosure["operation"]> = new Set([
  "plan",
  "status",
  "runSource",
  "ciPreview",
  "ciStart",
  "ciState",
  "pending",
  "answerQuestion",
  "answerPermission",
  "removeSource",
]);

/** Only per-execution operations need a second check from the guided host. */
function targetsExecution(query: Disclosure): query is Extract<
  Disclosure,
  {
    /** Grant on an execution. */
    input: Key;
  }
> {
  return executionOperations.has(query.operation);
}

/** A policy change can invalidate the saved profile while the client waits for a lock. */
export function profileRevoked(session: ClientSession, snapshot?: Profile) {
  return snapshot !== undefined && !permitted(snapshot, session.guided.policy(), 0);
}

/** Bind the credential, never the answers: grants can change during one request. */
export function createSessionAccess(session: ClientSession) {
  /** Reject a foreign project without consulting the local grant resolver. */
  function allowed(resource: Resource) {
    return resource.input.projectId === session.projectId && session.allow(resource) === true;
  }

  /** Require both session and host access to disclose an execution. */
  function canRead(query: Disclosure) {
    if (!allowed(query)) {
      return false;
    }

    if (targetsExecution(query)) {
      return canReadExecution(query.input);
    }

    return true;
  }

  /** Ask the guided host alone about one execution. The session grant is a separate check. */
  function canReadExecution(key: Key) {
    return session.guided.allow(key, "read") === true;
  }

  /** Permit the mention of one execution to a caller who may read its status. */
  function canSeeRun(key: Key) {
    return canRead({
      operation: "status",
      input: key,
    });
  }

  /** A run-wide position must not reveal that a hidden execution advanced. */
  function canFollow(run: RunKey, view?: Snapshot) {
    if (
      !allowed({
        operation: "progress",
        input: run,
      })
    ) {
      return false;
    }

    if (!view) {
      return true;
    }

    /** Recheck every execution in this exact snapshot before revealing its position. */
    function visible({ executionId }: Snapshot["executions"][number]) {
      return canSeeRun({
        ...run,
        executionId,
      });
    }

    return view.executions.every(visible);
  }

  /** Check identity before calling either live permission source. */
  function canSubmit(input: Command) {
    return (
      sameCaller(session, input) &&
      allowed({
        operation: "command",
        input,
      }) &&
      session.guided.allow(input, actionOf(input)) === true
    );
  }

  /** Resolve approval facts under the lock without letting a mismatched caller supply an audit ID. */
  function bindAuthority(command: Command) {
    /** Reject invalid facts before consulting permissions for the submitted command. */
    const resolve = Effect.fn(function* (...[scope, event]: Parameters<GuidedHost["authority"]>) {
      const input = yield* session.guided.authority(scope, event);

      const facts = yield* decodeAuthority(input).pipe(Effect.option);
      if (facts._tag === "None") {
        return yield* deniedAuthority();
      }

      // The resolver can change principal or lose access during its own lookup.
      if (!sameCaller(session, facts.value.caller)) {
        return yield* deniedAuthority();
      }

      if (!canSubmit(command)) {
        return yield* deniedAuthority();
      }

      return facts.value;
    });

    return resolve;
  }

  /** Apply task, session and frozen-profile limits in the host's denial order. */
  function bindHost(input: Command, snapshot?: Profile): GuidedHost {
    const authorize = bindStartAccess(session, session.guided.authorize);

    /** A task denial takes precedence over a later policy change. */
    const checkLaunch: GuidedHost["authorize"] = Effect.fn(function* (command) {
      const access = yield* authorize(command);
      if (access.reason !== "allow") {
        return access;
      }

      if (!canSubmit(input)) {
        return rejectedStart(access, "grant");
      }

      if (profileRevoked(session, snapshot)) {
        return rejectedStart(access, "profile");
      }

      return access;
    });

    return {
      ...session.guided,
      authorize: checkLaunch,
      authority: bindAuthority(input),
    };
  }

  return {
    session,
    allowed,
    canRead,
    canReadExecution,
    canSeeRun,
    canFollow,
    canSubmit,
    bindAuthority,
    bindHost,
  };
}

/** Keep all untrusted approval outcomes indistinguishable to the client. */
function deniedAuthority() {
  return new Blocked({
    reason: "Denied",
  });
}

/** Preserve the trusted caller and task when recording a late denial. */
function rejectedStart(
  access: Effect.Success<ReturnType<ReturnType<typeof bindStartAccess>>>,
  reason:
    /** The caller lacks the required permission. */
    | "grant"
    /** The requested profile does not match the authorized one. */
    | "profile",
) {
  return {
    ...access,
    reason,
  };
}

/** Operations bound to a single credential, shared across independent requests. */
export type SessionAccess = ReturnType<typeof createSessionAccess>;
