import { Data, Effect, Option, Result, type Context, type Layer } from "effect";
import { SqlClient } from "effect/sql";
import {
  agentContract,
  legacyAdapter,
  type Binding,
  type ContractRef,
  type SavedOperation,
} from "../core/binding.ts";
import { jsonDigest } from "../digest.ts";
import type { DecisionAdapter } from "./decisions.ts";
import {
  RuntimeFailure,
  type AgentRuntime,
  type Cancellation,
  type Dispatch,
  type Observation,
  type Reconciliation,
  type Sessions,
  type SubmissionGuard,
  type Target,
} from "./runtime.ts";

export { agentContract } from "../core/binding.ts";

/** Locate the assigned work, which may be unknown until the host allocates it. */
export type Place = {
  /** Supply the project directory assigned to the work. */
  readonly directory: string;

  /** Supply the workspace lease identity that scopes access. */
  readonly workspace: string;
};

/**
 * Declare an adapter's support without contacting its service. It never grants permission.
 *
 * Recall checks the capabilities that a saved binding requires against the current declaration.
 * Dropping one, or leaving its proof to unsafe preparation, therefore refuses every such binding,
 * even when the run only has to drain a running prompt. Finish those runs before narrowing it.
 * Losing a capability that a binding recorded as optional refuses no recall.
 */
export type Support = {
  /** List the capabilities the adapter always provides. */
  readonly capabilities: readonly string[];

  /** List the capabilities only a live session can prove. A probe must confirm them before dispatch. */
  readonly unverified: readonly string[];

  /** Declare whether creating a session for that proof can run untrusted project code. */
  readonly preparation:
    /** Session creation keeps project code, plugins and automatic connections inactive. */
    | "isolated"
    /** Session creation can activate project code, or nothing proves that it cannot. */
    | "unsafe";
};

/** Describe one trusted implementation. Building or registering it performs no external work. */
export type Registration<I> = {
  /** Name the adapter, uniquely within its contract. */
  readonly adapter: string;

  /** Identify the exact contract the implementation satisfies. */
  readonly contract: typeof ContractRef.Type;

  /** Declare support that selection can check before allocation. */
  readonly support: Support;

  /**
   * List the values that identify the configured service, in a stable order.
   * Exclude secrets: bindings persist a digest of this list. Omit the place while it is unknown.
   * Listing an assigned place is optional, because the binding covers it by itself.
   */
  readonly identity: (place?: Place) => readonly string[];

  /** Supply the implementation that a resolved or recalled binding selects. */
  readonly implementation: I;
};

/** Explain why a choice cannot be used. No other adapter replaces the refused one. */
export class BindingFailure extends Data.TaggedError("BindingFailure")<{
  /** Receive a stable refusal category without service details. */
  readonly reason:
    /** Two registrations share one contract identifier and adapter name. */
    | "Duplicate"
    /** The contract has no such adapter, or the request names none. */
    | "Unknown"
    /** The adapter implements another version of the contract. */
    | "Incompatible"
    /** The adapter does not declare a required capability. */
    | "Unsupported"
    /** Proving a required capability would need preparation that is not isolated. */
    | "Unsafe"
    /** The adapter's identity differs from the one the binding recorded. */
    | "Changed";

  /** Receive the refused adapter name, or "none" when nothing selected an adapter. */
  readonly adapter: string;

  /** Receive the identifier of the requested contract. */
  readonly contract: string;
}> {}

/** Hold the implementations a host trusts. Registration order carries no meaning. */
export type Registry<I> = {
  /** Look up each registration by its contract identifier and adapter name. */
  readonly entries: ReadonlyMap<string, Registration<I>>;
};

/**
 * Build a lookup key that no other pair of names can produce.
 * @param contractId Contract identifier without its version.
 * @param adapter Adapter name within that contract.
 * @returns JSON text of the ordered pair.
 */
function registryKey(contractId: string, adapter: string) {
  return JSON.stringify([contractId, adapter]);
}

/** Refuse a choice with its typed reason and the names the caller already knows. */
function refuse(
  reason: BindingFailure["reason"],
  adapter: string,
  contract: typeof ContractRef.Type,
) {
  return Result.fail(
    new BindingFailure({
      reason,
      adapter,
      contract: contract.id,
    }),
  );
}

/** Index trusted registrations, or refuse a repeated contract and adapter pair. */
export function createRegistry<I>(
  entries: readonly Registration<I>[],
): Result.Result<Registry<I>, BindingFailure> {
  const registered = new Map<string, Registration<I>>();

  for (const registration of entries) {
    const { adapter, contract } = registration;

    const key = registryKey(contract.id, adapter);

    // Keeping either duplicate would let registration order choose the implementation.
    if (registered.has(key)) {
      return refuse("Duplicate", adapter, contract);
    }

    registered.set(key, registration);
  }

  return Result.succeed({
    entries: registered,
  });
}

/** Pair an adapter name with the settings that supplied it. */
export type Named = {
  /** Name the chosen adapter. */
  readonly adapter: string;

  /** List at least one settings location that supplied the name. */
  readonly from: readonly [string, ...string[]];
};

/** Supply everything that may influence selection. Clients and workspace owners have no place here. */
export type BindingRequest = {
  /** Name the stage that needs an implementation. */
  readonly stage: string;

  /** Identify the exact contract the stage depends on. */
  readonly contract: typeof ContractRef.Type;

  /** Supply the stage's own choice. An invalid one fails instead of yielding to the default. */
  readonly explicit?: Named;

  /** Supply the configured default, used only when the stage makes no choice. */
  readonly fallback?: Named;

  /** Allow the legacy adapter when nothing names one. Only the agent contract honors it. */
  readonly legacy?: typeof legacyAdapter;

  /** List the capabilities the stage cannot run without. */
  readonly required: readonly string[];

  /** List the capabilities whose absence becomes a recorded gap. */
  readonly optional: readonly string[];
};

/** Pair the winning adapter with the reason it won. */
type Choice = {
  /** Name the winning adapter before checking that it exists. */
  readonly adapter: string;

  /** Record which input named the adapter. */
  readonly origin: Binding["origin"];
};

/** Record that the stage itself named the adapter. */
function stageChoice({ adapter, from }: Named): Choice {
  return {
    adapter,
    origin: {
      _tag: "stage",
      from,
    },
  };
}

/** Record that the configured default named the adapter. */
function defaultChoice({ adapter, from }: Named): Choice {
  return {
    adapter,
    origin: {
      _tag: "default",
      from,
    },
  };
}

/** Record that only compatibility with earlier runs named the adapter. */
function legacyChoice(): Choice {
  return {
    adapter: legacyAdapter,
    origin: {
      _tag: "legacy",
    },
  };
}

/** Limit the legacy adapter to agent work, the only contract that predates bindings. */
function allowsLegacy({ legacy, contract }: BindingRequest) {
  return legacy === legacyAdapter && contract.id === agentContract.id;
}

/**
 * Select by precedence alone, before checking whether the winner is usable.
 * No registry is read, so the winner may not exist.
 */
export function chooseAdapter(request: BindingRequest): Result.Result<Choice, BindingFailure> {
  if (request.explicit) {
    return Result.succeed(stageChoice(request.explicit));
  }

  if (request.fallback) {
    return Result.succeed(defaultChoice(request.fallback));
  }

  if (allowsLegacy(request)) {
    return Result.succeed(legacyChoice());
  }

  return refuse("Unknown", "none", request.contract);
}

/** Find the named adapter under the exact contract version. */
function findRegistration<I>(
  registry: Registry<I>,
  contract: typeof ContractRef.Type,
  adapter: string,
): Result.Result<Registration<I>, BindingFailure> {
  const registration = registry.entries.get(registryKey(contract.id, adapter));

  if (!registration) {
    return refuse("Unknown", adapter, contract);
  }

  if (registration.contract.version !== contract.version) {
    return refuse("Incompatible", adapter, contract);
  }

  return Result.succeed(registration);
}

/** List the names the adapter declares neither as provided nor as provable by a live session. */
function undeclaredCapabilities({ capabilities, unverified }: Support, names: readonly string[]) {
  const declared = new Set([...capabilities, ...unverified]);

  /** The adapter's declaration omits this capability. */
  function isUndeclared(name: string) {
    return !declared.has(name);
  }

  return names.filter(isUndeclared);
}

/** Report whether proving a requirement would create a session without isolation. */
function requiresUnsafePreparation(
  { unverified, preparation }: Support,
  required: readonly string[],
) {
  /** Only a live session can prove this requirement. */
  function needsLiveProof(name: string) {
    return unverified.includes(name);
  }

  return preparation === "unsafe" && required.some(needsLiveProof);
}

/** Return a compatible adapter whose declared support covers every requirement. */
function admitAdapter<I>(
  registry: Registry<I>,
  contract: typeof ContractRef.Type,
  adapter: string,
  required: readonly string[],
): Result.Result<Registration<I>, BindingFailure> {
  /** Check identity before support, because support has meaning only within one contract version. */
  return Result.gen(function* () {
    const registration = yield* findRegistration(registry, contract, adapter);

    const { support } = registration;

    if (undeclaredCapabilities(support, required).length > 0) {
      return yield* refuse("Unsupported", adapter, contract);
    }

    // The live probe that would prove the requirement could never run, so refuse before allocation.
    if (requiresUnsafePreparation(support, required)) {
      return yield* refuse("Unsafe", adapter, contract);
    }

    return registration;
  });
}

/**
 * Fingerprint the configured service so that a changed target cannot pass as the original.
 * @param registration Adapter whose ordered, non-secret identity is hashed.
 * @param place Assigned directory and workspace, when the binding covers them.
 * @returns Lowercase SHA-256 hex of the identity list as JSON text, paired with any assigned place.
 */
function settingsFingerprint<I>(registration: Registration<I>, place?: Place) {
  const identity = registration.identity(place);

  if (!place) {
    return jsonDigest(identity);
  }

  // Cover the place here, so an adapter that leaves it out of its identity cannot move a saved run
  // to another workspace.
  return jsonDigest([identity, [place.directory, place.workspace]]);
}

/**
 * Drop repeated names, which a saved binding rejects.
 * @param names Capability names in request order.
 * @returns A new array that keeps the first occurrence of each name.
 */
function withoutRepeats(names: readonly string[]) {
  return [...new Set(names)];
}

/** Record the choice with its requirements and gaps, so that recall never consults the settings. */
function recordBinding<I>(
  request: BindingRequest,
  origin: Choice["origin"],
  registration: Registration<I>,
  place?: Place,
): Binding {
  const optional = withoutRepeats(request.optional);

  return {
    stage: request.stage,
    contract: {
      id: request.contract.id,
      version: request.contract.version,
    },
    adapter: registration.adapter,
    origin,
    required: withoutRepeats(request.required),
    optional,
    gaps: undeclaredCapabilities(registration.support, optional),
    settings: settingsFingerprint(registration, place),
  };
}

/**
 * Bind a stage to one adapter: its own choice, then the default, then the permitted legacy adapter.
 * An unusable choice fails without trying the next one. No service is contacted.
 * A binding that requires an unverified capability still needs a live probe before dispatch.
 */
export function resolveBinding<I>(
  registry: Registry<I>,
  request: BindingRequest,
  place?: Place,
): Result.Result<Binding, BindingFailure> {
  /** Fix the choice before checking it, so a refusal always names the adapter that won. */
  return Result.gen(function* () {
    const { contract, required } = request;

    const { adapter, origin } = yield* chooseAdapter(request);

    const registration = yield* admitAdapter(registry, contract, adapter, required);

    return recordBinding(request, origin, registration, place);
  });
}

/**
 * Return the implementation a saved binding names, without consulting current settings.
 * Supply the same place as at selection. A missing or changed adapter fails without a substitute.
 */
export function recallBinding<I>(
  registry: Registry<I>,
  saved: Binding,
  place?: Place,
): Result.Result<Registration<I>, BindingFailure> {
  /** Admit the saved adapter again, then require the service it originally identified. */
  return Result.gen(function* () {
    const { adapter, contract, required, settings } = saved;

    const registration = yield* admitAdapter(registry, contract, adapter, required);

    // The same adapter name can point at another service, which never saw the original operation.
    if (settingsFingerprint(registration, place) !== settings) {
      return yield* refuse("Changed", adapter, contract);
    }

    return registration;
  });
}

/** List the services an executor must supply for the whole life of an operation. */
export type Lifecycle =
  /** Probe live support without creating a session. */
  | AgentRuntime
  /** Create and locate external sessions. */
  | Sessions
  /** Submit authorized work. */
  | Dispatch
  /** Read work status without taking ownership. */
  | Observation
  /** Request cancellation without claiming termination. */
  | Cancellation
  /** Resolve an uncertain outcome from an authoritative lookup. */
  | Reconciliation;

/** Identify the execution whose saved operations a store should return. */
export type ExecutionKey = Pick<
  Target,
  /** Specify the project that scopes the run. */
  | "projectId"
  /** Specify the run that contains the execution. */
  | "runId"
  /** Select one execution within the run. */
  | "executionId"
>;

/** Expose an adapter's own records without revealing their provider-specific form. */
export type OperationStore = {
  /** Name the adapter that owns these records. */
  readonly adapter: string;

  /** List the tables the adapter owns, so installation can check for them. */
  readonly tables: readonly string[];

  /** Create or extend the adapter's tables. Repeating it leaves existing rows unchanged. */
  readonly migrate: Effect.Effect<void, unknown, SqlClient.SqlClient>;

  /** Confirm the installed schema without writing. It fails when the store is unusable. */
  readonly check: Effect.Effect<void, RuntimeFailure, SqlClient.SqlClient>;

  /** Read one execution's operations. A failed read never means that none exist. */
  readonly read: (
    key: ExecutionKey,
  ) => Effect.Effect<readonly SavedOperation[], RuntimeFailure, SqlClient.SqlClient>;
};

/** Implement the agent contract for a place that is known only after allocation. */
export type Executor = {
  /**
   * Bind the lifecycle services to one place.
   * The permit must hold through the commit of each submission claim.
   */
  readonly bind: (
    place: Place,
    permit: SubmissionGuard,
  ) => Layer.Layer<Lifecycle, never, SqlClient.SqlClient>;

  /** Supply the adapter's operation records. Omit it when the adapter keeps none. */
  readonly store?: OperationStore;

  /**
   * Bind the pending decisions of one operation to its place and its session. Omit it when the
   * adapter offers none. The declared support does not list it, so saved bindings stay valid.
   */
  readonly decisions?: (
    place: Place,
    target: Target,
  ) => Effect.Effect<DecisionAdapter, never, SqlClient.SqlClient>;
};

/**
 * Confirm that a selected executor's store is usable, so launch can refuse before recording anything.
 * An executor that keeps no store passes.
 */
export const checkStore = Effect.fn(function* ({ implementation }: Registration<Executor>) {
  const operationStore = implementation.store;

  if (!operationStore) {
    return;
  }

  const sql = yield* SqlClient.SqlClient;

  // A failed statement would otherwise abort the caller's transaction along with the launch.
  yield* sql.withTransaction(operationStore.check);
});

/** Read the execution's operations from every registered store, keyed by the registered adapter name. */
export const savedOperations = Effect.fn(function* (
  executors: Registry<Executor>,
  key: ExecutionKey,
) {
  const records = new Map<string, readonly SavedOperation[]>();

  for (const { adapter, implementation } of executors.entries.values()) {
    const operationStore = implementation.store;

    if (operationStore) {
      // Two executors may share a store name, and the later one would hide the other's records.
      records.set(adapter, yield* operationStore.read(key));
    }
  }

  return records;
});

/** Offer a feature outside the shared contract under a capability that negotiation must enable. */
export type NativeExtension<Id, Shape> = {
  /** Name the capability with its owner first, such as controlled/usage-report. */
  readonly capability: `${string}/${string}`;

  /** Identify the typed service that provides the feature. */
  readonly service: Context.Key<Id, Shape>;
};

/**
 * Return an adapter-specific service only when negotiation enabled its capability.
 * None means that it was not enabled, even if the service exists. An enabled capability
 * without a service fails with InvalidReport.
 */
export function useExtension<Id, Shape>(
  extension: NativeExtension<Id, Shape>,
  enabled: readonly string[],
): Effect.Effect<Option.Option<Shape>, RuntimeFailure> {
  // Looking up the service first would let its mere presence stand in for permission.
  if (!enabled.includes(extension.capability)) {
    return Effect.succeed(Option.none());
  }

  /** Reject an enabled extension whose adapter supplied no service for it. */
  return Effect.gen(function* () {
    const service = yield* Effect.serviceOption(extension.service);

    if (Option.isNone(service)) {
      return yield* new RuntimeFailure({
        reason: "InvalidReport",
      });
    }

    return service;
  });
}
