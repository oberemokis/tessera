import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Data, Effect, Predicate, Result, Schema as S, type Context, type Scope } from "effect";
import { SqlClient } from "effect/sql";
import { BrowserCheck, BrowserResult } from "./core/browser.ts";
import { sha256 } from "./digest.ts";
import {
  external,
  type AttemptOperation,
  type Bound,
  type Contract,
} from "./orchestration/tools.ts";
import type { Registration } from "./runtime/adapters.ts";
import { openGate, type Gate } from "./runtime/browser-gate.ts";
import {
  BrowserFailure,
  runCheck,
  type BrowserAdapter,
  type CheckOutcome,
  type HostIdentity,
  type PageCapture,
  type PageTarget,
} from "./runtime/browser.ts";
import type { NativeBytes, OutputReader } from "./runtime/native-output.ts";
import type { StoreStep } from "./state/host-receipts.ts";
import {
  importArtifact,
  type ImportPermit,
  type ImportRecord,
  type LoadedOutput,
} from "./state/postgres-artifacts.ts";
import {
  beginCheck,
  saveIntent,
  saveTarget,
  settleCheck,
  type CheckBeginning,
} from "./state/postgres-browser.ts";

/** Supply what a trusted host checks. Neither part comes from an agent. */
export type CandidateSite = {
  /** Read the project, the revision and the inputs. It is asked before the page opens and again after the last reading. */
  readonly candidate: Effect.Effect<BrowserResult["candidate"], unknown>;

  /** Serve this candidate on a loopback origin until the scope ends. */
  readonly serve: Effect.Effect<
    {
      /** Receive the origin, for example `http://127.0.0.1:4100`. */
      readonly origin: string;
    },
    unknown,
    Scope.Scope
  >;
};

/** Bind both tools to one browser, one site and one owner of the evidence. */
export type BrowserToolOptions = {
  /** Name both registrations. A stage selects this browser by the name. */
  readonly name: string;

  /** Supply the browser. */
  readonly adapter: BrowserAdapter;

  /** Supply what is checked. */
  readonly site: CandidateSite;

  /** Read the picture that the adapter claims. */
  readonly outputs: OutputReader;

  /** Identify the owner of both imports. The trusted host names it. */
  readonly ownerId: string;

  /** Answer at this moment whether an import may be stored. */
  readonly permit: ImportPermit;

  /** Keep both imports at least this long, in seconds. */
  readonly retentionSeconds: number;
};

/** Receive both tools of one browser. */
export type BrowserTools = {
  /** Look at a page. The input has no steps. */
  readonly view: Registration<Bound>;

  /** Click and fill in fields, then look at the page. */
  readonly check: Registration<Bound>;
};

/** Supply a result with a plain string in place of the branded owner of its files. */
type PlainResult = typeof BrowserResult.Encoded;

/** Describe one of the two tools. */
type BrowserContract = Contract<BrowserCheck, PlainResult>;

/** Name the version of both contracts. Every digest of a check contains it. */
const contractVersion = "1";

/** Everything that both contracts have in common. */
const sharedContract = {
  version: contractVersion,
  output: BrowserResult,
  timeoutMs: 120_000,
  // A click is not pure, but a repeated call is harmless: the table `tessera_browser_checks` gives
  // it the saved result or lets it only clean up. It never repeats an action.
  cache: "pure",
} as const;

/** The check only looks at the page. */
function hasNoSteps({ steps }: BrowserCheck) {
  return steps.length === 0;
}

/** Look at a page. The right to look never includes an action. */
const viewContract: BrowserContract = {
  ...sharedContract,
  id: "browser-view",
  description: "Open one page of the candidate and check what it shows",
  capability: "browser.view",
  input: BrowserCheck.check(S.makeFilter(hasNoSteps)),
};

/** Act on a page before looking at it. */
const checkContract: BrowserContract = {
  ...sharedContract,
  id: "browser-check",
  description: "Click and fill in fields on one page of the candidate and check what it shows",
  capability: "browser.act",
  input: BrowserCheck,
};

/** End a call without a result. The tool reports it as a failure and hides the reason. */
class CheckRefused extends Data.TaggedError("CheckRefused")<{
  /** Receive the cause. */
  readonly reason:
    /** No attempt of a run makes the call, so nothing could prevent a repetition. */
    | "unbound"
    /** Another caller works on the check. */
    | "running"
    /** The operation belongs to another check, candidate, run or execution. */
    | "conflict"
    /** Another caller took the check over in the meantime. */
    | "lost";
}> {}

/** One call of a tool on behalf of an attempt. */
type ToolRequest = {
  /** Supply the browser, the site and the owner of the evidence. */
  readonly options: BrowserToolOptions;

  /** Supply the contract that was called. */
  readonly contract: BrowserContract;

  /** Supply what to do and what to expect. */
  readonly check: BrowserCheck;

  /** Supply the attempt that the call serves. */
  readonly operation: AttemptOperation;
};

/** A check that belongs to this call. */
type OwnedCheck = ToolRequest & {
  /** Supply the digest of the contract and the input. */
  readonly definition: string;

  /** Supply the candidate as it was before the page opened. */
  readonly candidate: BrowserResult["candidate"];

  /** Supply the ID that every write to the row has to name. */
  readonly owner: string;
};

/** Order two fields of an object by the code units of their keys. */
function compareFields([left]: [string, unknown], [right]: [string, unknown]) {
  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
}

/** Give an object sorted keys while it is written as JSON. Any other value stays. */
function withSortedKeys(_key: string, value: unknown) {
  if (!Predicate.isObject(value)) {
    return value;
  }

  return Object.fromEntries(Object.entries(value).toSorted(compareFields));
}

/**
 * Compute the digest that identifies one check. It names the check in its row and in both imports.
 * @param toolId The ID of the contract, `browser-view` or `browser-check`.
 * @param input The decoded input of the tool. The order of its keys does not matter.
 * @returns The lowercase SHA-256 digest of the ID, the version of the contract and the input.
 */
export function checkDefinition(toolId: string, input: unknown): string {
  return sha256(JSON.stringify([toolId, contractVersion, input], withSortedKeys));
}

/**
 * Ask whether a browser can take a check now. It is asked once for its identity and opens nothing.
 * @param adapter The browser to ask.
 * @returns False if the browser does not answer or cannot guarantee an isolated profile.
 */
export function isBrowserReady(adapter: BrowserAdapter): Effect.Effect<boolean> {
  /** A browser that does not identify itself cannot take a check. */
  function refuseUnknown() {
    return false;
  }

  /** Any other profile could carry the login of somebody into the check. */
  function hasIsolatedProfile() {
    return adapter.capabilities.has("isolated-profile");
  }

  return adapter.identify.pipe(
    Effect.match({
      onFailure: refuseUnknown,
      onSuccess: hasIsolatedProfile,
    }),
  );
}

/**
 * Name the tools without a ready browser, so that a preflight can refuse them.
 * @param tools The browser of each tool by the ID of the tool.
 * @returns The IDs of the tools whose browser cannot take a check now.
 */
export function unavailableTools(
  tools: ReadonlyMap<string, BrowserAdapter>,
): Effect.Effect<ReadonlySet<string>> {
  return Effect.gen(
    /** Ask one browser after the other. */
    function* askBrowsers() {
      const unavailable = new Set<string>();

      for (const [id, adapter] of tools) {
        const isReady = yield* isBrowserReady(adapter);

        if (!isReady) {
          unavailable.add(id);
        }
      }

      return unavailable;
    },
  );
}

/** Stop unless a write reached the row of the check. Otherwise the check has another owner. */
const requireHeld = Effect.fn(
  /** Fail before anything else happens in the name of the lost check. */
  function* stopIfLost(write: StoreStep<boolean>) {
    const isHeld = yield* write;

    if (!isHeld) {
      return yield* new CheckRefused({
        reason: "lost",
      });
    }
  },
);

/** Save the one result of a check and return it. */
const settle = Effect.fn(
  /** A result that was not saved is not returned either. */
  function* saveResult({ operation, owner }: OwnedCheck, result: PlainResult) {
    yield* requireHeld(settleCheck(operation, owner, result));

    return result;
  },
);

/** Serve the candidate and open a gate before it. The surrounding scope closes both. */
const openSite = Effect.fn(
  /** Only the origin of the trusted host gets behind the gate. */
  function* serveBehindGate({ serve }: CandidateSite) {
    const { origin } = yield* serve;

    return yield* openGate(origin);
  },
);

/** Save the address before the page opens, so that the next owner can find a lost page. */
function recordIntent({ check, operation, owner }: OwnedCheck, { shell }: Gate) {
  // `runCheck` opens exactly this address.
  return requireHeld(saveIntent(operation, owner, shell + check.path));
}

/** Run the check once. Its page is saved before the first action and closed in the end. */
const runPage = Effect.fn(
  /** Connect the run with the row of the check. */
  function* runWithLedger({ options, check, operation, owner }: OwnedCheck, gate: Gate) {
    const sql = yield* SqlClient.SqlClient;

    /** Save the opened page. */
    function saveOpened(target: PageTarget) {
      return requireHeld(saveTarget(operation, owner, target)).pipe(
        // The run accepts no failure here. A defect ends it too, and the page is closed before.
        Effect.orDie,
        Effect.provideService(SqlClient.SqlClient, sql),
      );
    }

    return yield* runCheck(options.adapter, gate, check, {
      operationId: operation.operationId,
      opened: saveOpened,
    });
  },
);

/** Read the candidate again and tell whether it is another one than before the page opened. */
const hasOtherCandidate = Effect.fn(
  /** Compare every field, also one that is added later. */
  function* compareCandidates({ options, candidate }: OwnedCheck) {
    const current = yield* options.site.candidate;

    return !isDeepStrictEqual(current, candidate);
  },
);

/** Name the browser without its process and its profile, which stay private. */
function nameHost(name: string, host: HostIdentity | null): PlainResult["host"] {
  return {
    adapter: host?.adapter ?? name,
    build: host?.build ?? "unknown",
  };
}

/** Remove the file of a picture that was read. A failure is a value, as it changes no result. */
function removePicture({ place, claim }: PageCapture) {
  /** Remove exactly the claimed file, because others can lie beside it. */
  function removeFile() {
    return unlink(join(place.directory, claim.path));
  }

  return Effect.result(Effect.tryPromise(removeFile));
}

/**
 * Read the claimed picture, or give null when there is none or the reader refuses its file. The
 * file of an accepted picture is removed, and a refused one stays.
 */
function readPicture(
  outputs: OutputReader,
  capture: PageCapture | null,
): Effect.Effect<Uint8Array | null> {
  if (capture === null) {
    return Effect.succeed(null);
  }

  /** Drop the cause. The result only says that the picture was refused. */
  function refuseFile() {
    return null;
  }

  /** Take an image only, because the reader confirms whatever type the claim states. */
  function takeImage({ bytes, type }: NativeBytes) {
    return type === "image/png" ? bytes : null;
  }

  const reading = outputs.read(capture.place, capture.claim).pipe(
    Effect.match({
      onFailure: refuseFile,
      onSuccess: takeImage,
    }),
  );

  return Effect.gen(
    /** Remove the file only once its bytes are accepted. */
    function* readAndRemove() {
      const picture = yield* reading;

      if (picture !== null) {
        yield* removePicture(capture);
      }

      return picture;
    },
  );
}

/** Leave a check open. The verdicts stay as they were judged. */
function leaveOpen(
  outcome: CheckOutcome,
  reason:
    /** The candidate changed during the check. */
    | "candidate"
    /** The reader refused the file of the picture. */
    | "refused",
): CheckOutcome {
  return {
    ...outcome,
    status: "inconclusive",
    reason,
  };
}

/** Everything that is known once the page is closed. */
type Findings = {
  /** Supply what the run learned. */
  readonly outcome: CheckOutcome;

  /** Say whether the second reading named another candidate. */
  readonly hasChanged: boolean;

  /** Supply the bytes of the picture, or null when there is none to store. */
  readonly picture: Uint8Array | null;
};

/** Decide what the outcome is worth. A refused picture never hides a failed assertion. */
function judgeFindings({ outcome, hasChanged, picture }: Findings): CheckOutcome {
  // Nobody knows which of the two candidates the page showed, so no verdict counts.
  if (hasChanged) {
    return leaveOpen(outcome, "candidate");
  }

  const isPictureRefused = outcome.capture !== null && picture === null;

  const losesPass = isPictureRefused && outcome.status === "passed";

  return losesPass ? leaveOpen(outcome, "refused") : outcome;
}

/** One file of evidence and its place among the imports. */
type EvidenceFile = LoadedOutput & {
  /** Identify the import. Each operation has only one. */
  readonly operationId: string;

  /** Say whether the file is the report or only accompanies it. */
  readonly kind: ImportRecord["kind"];
};

/** Store one file with the record of its origin. This must not run inside a transaction. */
function storeFile(
  { options, contract, operation, definition, candidate }: OwnedCheck,
  host: PlainResult["host"],
  file: EvidenceFile,
) {
  const owner = {
    actorId: options.ownerId,
    projectId: operation.projectId,
  };

  const record: ImportRecord = {
    operationId: file.operationId,
    runId: operation.runId,
    executionId: operation.executionId,
    attemptId: operation.attemptId,
    candidate,
    tool: contract.id,
    definition,
    kind: file.kind,
    producer: host.adapter,
    host: host.build,
    type: file.type,
    size: file.bytes.byteLength,
    digest: sha256(file.bytes),
  };

  return importArtifact(
    owner,
    record,
    Effect.succeed(file),
    options.retentionSeconds,
    options.permit,
  );
}

/** Store the picture beside the report and name it, or give null when there is none. */
const storePicture = Effect.fn(
  /** The report has the ID of the operation, so the picture needs one of its own. */
  function* importPicture(
    owned: OwnedCheck,
    host: PlainResult["host"],
    picture: Uint8Array | null,
  ) {
    if (picture === null) {
      return null;
    }

    const { ownerId, digest } = yield* storeFile(owned, host, {
      operationId: `${owned.operation.operationId}-capture`,
      kind: "attachment",
      type: "image/png",
      bytes: picture,
    });

    return {
      ownerId,
      digest,
      size: picture.byteLength,
    };
  },
);

/** A result that does not name its own report yet. */
type UnreportedResult = Omit<
  PlainResult,
  /** The report contains the rest of the result, so it cannot contain its own digest. */
  "report"
>;

/** Store the report under the ID of the operation and complete the result with it. */
const storeReport = Effect.fn(
  /** Add the definition, so that the report says which check it answers. */
  function* importReport(owned: OwnedCheck, unreported: UnreportedResult) {
    const text = JSON.stringify({
      ...unreported,
      definition: owned.definition,
    });

    const report = yield* storeFile(owned, unreported.host, {
      operationId: owned.operation.operationId,
      kind: "report",
      type: "application/json",
      bytes: Buffer.from(text),
    });

    const result: PlainResult = {
      ...unreported,
      report,
    };

    return result;
  },
);

/** Judge the check and store its evidence, the picture first and then the report that names it. */
const storeEvidence = Effect.fn(
  /** Read the picture before the judgment, because a refused one takes a pass away. */
  function* judgeAndImport(owned: OwnedCheck, outcome: CheckOutcome, hasChanged: boolean) {
    const { options, candidate } = owned;

    const picture = yield* readPicture(options.outputs, outcome.capture);

    const judged = judgeFindings({
      outcome,
      hasChanged,
      picture,
    });

    const host = nameHost(options.name, judged.host);

    const capture = yield* storePicture(owned, host, picture);

    // The private identity and the local file of the outcome are both replaced here.
    return yield* storeReport(owned, {
      ...judged,
      candidate,
      host,
      capture,
    });
  },
);

/** Run a new check from the serving of its candidate to its saved result. */
const runNewCheck = Effect.fn(
  /** The candidate was read and the check has begun. Every later step needs the one before it. */
  function* runInOrder(owned: OwnedCheck) {
    const gate = yield* openSite(owned.options.site);

    yield* recordIntent(owned, gate);

    const outcome = yield* runPage(owned, gate);

    const hasChanged = yield* hasOtherCandidate(owned);

    const result = yield* storeEvidence(owned, outcome, hasChanged);

    return yield* settle(owned, result);
  },
);

/** A check whose last owner left no result. */
type AbandonedCheck = Extract<
  CheckBeginning,
  {
    /** Select the beginning that only allows to clean up. */
    readonly _tag: "abandoned";
  }
>;

/** Describe a saved page. A new field of its identity has to be added here to compile. */
const SavedPage: S.Codec<PageTarget> = S.Struct({
  /** Receive the browser that the page belongs to. */
  identity: S.Struct({
    /** Receive the name of the adapter. */
    adapter: S.String,

    /** Receive the build of the host. */
    build: S.String,

    /** Receive the process of the host. */
    instance: S.String,

    /** Receive the profile of the check. */
    profile: S.String,
  }),

  /** Receive the ID of the page. */
  page: S.String,

  /** Receive the address of the shell. */
  address: S.String,
});

/** Read a saved page without trusting its shape. */
const decodePage = S.decodeUnknownResult(SavedPage);

/** Name the browser of a saved page, or give null when no page was saved. */
function savedHost(target: unknown) {
  const page = decodePage(target);

  return Result.isSuccess(page) ? page.success.identity : null;
}

/** Close a page unless its browser has changed. The same ID could name another page there. */
const closeOwnPage = Effect.fn(
  /** Compare the whole identity, so that a field that is added later counts too. */
  function* compareAndClose(adapter: BrowserAdapter, target: PageTarget) {
    const identity = yield* adapter.identify;

    const isSameBrowser = isDeepStrictEqual(identity, target.identity);

    if (!isSameBrowser) {
      return yield* new BrowserFailure({
        reason: "stale",
      });
    }

    yield* adapter.close(target);
  },
);

/** Close the page of the last owner. Any failure means that the page may still be open. */
const closeLastPage = Effect.fn(
  /** Ask the browser for the page of the operation when the last owner could not save it. */
  function* findAndClose({ options, operation }: OwnedCheck, { intent, target }: AbandonedCheck) {
    // The address is saved before the page opens, so without one there is no page.
    if (intent === null) {
      return;
    }

    const page =
      target === null
        ? yield* options.adapter.find({
            operationId: operation.operationId,
            address: intent.address,
          })
        : yield* Effect.fromResult(decodePage(target));

    if (page !== null) {
      yield* closeOwnPage(options.adapter, page);
    }
  },
);

/** Clean up after the last owner and say whether its page is closed. */
function cleanUp(
  owned: OwnedCheck,
  abandoned: AbandonedCheck,
): Effect.Effect<PlainResult["cleanup"]> {
  /** The page may still be open. */
  function reportLeft(): PlainResult["cleanup"] {
    return "left";
  }

  /** The page is closed, or there never was one. */
  function reportClosed(): PlainResult["cleanup"] {
    return "closed";
  }

  return closeLastPage(owned, abandoned).pipe(
    Effect.match({
      onFailure: reportLeft,
      onSuccess: reportClosed,
    }),
  );
}

/** End a check whose last owner left no result. Nothing is opened, repeated or imported. */
const settleAbandoned = Effect.fn(
  /** Nobody knows which actions took effect, so the check stays open for good. */
  function* cleanUpAndSettle(owned: OwnedCheck, abandoned: AbandonedCheck) {
    const cleanup = yield* cleanUp(owned, abandoned);

    return yield* settle(owned, {
      status: "inconclusive",
      reason: "uncertain",
      assertions: [],
      candidate: owned.candidate,
      host: nameHost(owned.options.name, savedHost(abandoned.target)),
      gate: {
        refused: 0,
      },
      capture: null,
      report: null,
      cleanup,
    });
  },
);

/** Read a saved result, and refuse every field that it does not declare. */
const decodeResult = S.decodeUnknownEffect(BrowserResult, {
  onExcessProperty: "error",
});

/** Answer one call. Only a new check opens a page. */
const answerRequest = Effect.fn(
  /** Read the candidate first, because the row of the check is compared with it. */
  function* beginAndAnswer(request: ToolRequest) {
    const { options, contract, check, operation } = request;

    const definition = checkDefinition(contract.id, check);

    const candidate = yield* options.site.candidate;

    const beginning = yield* beginCheck(operation, {
      digest: definition,
      candidate,
    });

    /** Continue under the ID that the beginning gave to this call. */
    function ownedBy(owner: string): OwnedCheck {
      return {
        ...request,
        definition,
        candidate,
        owner,
      };
    }

    switch (beginning._tag) {
      case "new":
        return yield* Effect.scoped(runNewCheck(ownedBy(beginning.owner)));
      case "abandoned":
        return yield* settleAbandoned(ownedBy(beginning.owner), beginning);
      case "settled":
        return yield* decodeResult(beginning.result);
      // Neither of these is a result, so the tool fails and the row stays as it is.
      case "running":
      case "conflict":
        return yield* new CheckRefused({
          reason: beginning._tag,
        });
    }
  },
);

/** Refuse a call that no attempt makes, because nothing would keep it from being repeated. */
function refuseUnbound() {
  return Effect.fail(
    new CheckRefused({
      reason: "unbound",
    }),
  );
}

/** Register one tool under the name of its browser. */
function registerTool(
  options: BrowserToolOptions,
  contract: BrowserContract,
  context: Context.Context<SqlClient.SqlClient>,
): Registration<Bound> {
  /** Run one call to its end. The signal interrupts it, and its finalizers still run. */
  function run(check: BrowserCheck, signal: AbortSignal, operation?: AttemptOperation) {
    const answer: Effect.Effect<PlainResult, unknown, SqlClient.SqlClient> =
      operation === undefined
        ? refuseUnbound()
        : answerRequest({
            options,
            contract,
            check,
            operation,
          });

    return Effect.runPromiseWith(context)(answer, {
      signal,
    });
  }

  /** Only the name is known without asking the browser. Each result states the build. */
  function identity() {
    return [options.name];
  }

  return {
    adapter: options.name,
    contract: {
      id: contract.id,
      version: contract.version,
    },
    support: {
      capabilities: [contract.capability],
      unverified: [],
      preparation: "isolated",
    },
    identity,
    implementation: external(contract, run),
  };
}

/**
 * Build both tools of one browser from one implementation. Each call makes at most one check for
 * its operation, and a repeated call gets the saved result or only cleans up.
 * @param options The browser, the site of the candidate and the owner of the evidence.
 * @returns Both registrations. They use the database of the context in which this Effect runs.
 */
export function browserTools(
  options: BrowserToolOptions,
): Effect.Effect<BrowserTools, never, SqlClient.SqlClient> {
  /** Bind both contracts to the same database. */
  function registerTools(context: Context.Context<SqlClient.SqlClient>): BrowserTools {
    return {
      view: registerTool(options, viewContract, context),
      check: registerTool(options, checkContract, context),
    };
  }

  return Effect.context<SqlClient.SqlClient>().pipe(Effect.map(registerTools));
}
