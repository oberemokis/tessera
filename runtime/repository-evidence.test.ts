import type { ReadableStream } from "node:stream/web";
import { inspect } from "node:util";
import { expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Queue, Result } from "effect";
import { TestClock } from "effect/testing";
import { inspectHostBudget } from "../orchestration/preflight.ts";
import { AccessDenied } from "../policies/access.ts";
import { createRegistry } from "./adapters.ts";
import {
  changeReference,
  changeRoutes,
  changeServers,
  commits,
  failedJobId,
  failedLog,
  refusal,
  signatureMarker,
  signedLogAddress,
  storedLogRoute,
  tokenMarker,
  type ChangeServers,
} from "./change-inspection-fixture.ts";
import { github } from "./github.ts";
import { firstSite, redirect, success, type Answer } from "./repository-host-fixture.ts";
import {
  lookupRepository,
  readWithLookup,
  readWithSaved,
  registerProvider,
  repositoryMeasures,
  type ReadRefusal,
  type RepositoryHost,
  type RepositoryLookup,
  type RepositoryRead,
  type SecretBoundary,
  type VerifiedRead,
} from "./repository-host.ts";

const stage = "STAGE-review";

const proxyAddress = "http://proxy.example.test:8080";

const storageHost = "https://logs.blob.storage.test/stored?part=1";

const logSegments = ["repos", "acme", "widgets", "actions", "jobs", String(failedJobId), "logs"];

/** Turn a scenario into a test body with fresh servers that close when it ends. */
function onServers<E>(scenario: (servers: ChangeServers) => Effect.Effect<void, E>) {
  /** Open the servers for this run only. */
  return function run() {
    return Effect.scoped(Effect.flatMap(changeServers(), scenario));
  };
}

/** Grant one actor of one project the read of the sample repository. */
function grantedFacts() {
  const context = {
    actorId: "ACTOR-owner",
    projectId: "PROJECT-a",
    stageId: stage,
    environment: "preview",
  };

  return {
    ...context,
    resource: {
      projectId: "PROJECT-a",
      target: firstSite.alias,
    },
    action: "repository.read",
    lineage: [
      {
        ...context,
        target: firstSite.alias,
        role: "reviewer",
      },
    ],
    tools: ["repository.read"],
  };
}

/** Ask for the change of the sample repository. */
function lookup(): RepositoryLookup {
  return {
    actorId: "ACTOR-owner",
    projectId: "PROJECT-a",
    facts: Effect.succeed(grantedFacts()),
    stage,
    reference: changeReference,
    required: [],
    optional: [],
  };
}

/** Limit the requests of one lookup and its work. */
function limitedLookup(calls: number): RepositoryLookup {
  const limits = {
    calls,
  };

  return {
    ...lookup(),
    budget: {
      limits,
      problem: inspectHostBudget(limits, stage, repositoryMeasures),
    },
  };
}

/** Hold a grant that a test can withdraw. */
function revocableGrant() {
  let granted = true;

  /** Read the current grant. */
  function currentFacts() {
    return granted
      ? Effect.succeed(grantedFacts())
      : Effect.fail(
          new AccessDenied({
            reason: "grant",
          }),
        );
  }

  /** Withdraw the grant for every later check. */
  function revoke() {
    granted = false;
  }

  return {
    request: {
      ...lookup(),
      facts: Effect.suspend(currentFacts),
    },
    revoke,
  };
}

/** Wrap a read as work of the GitHub reader. */
function workOf<A>(read: RepositoryRead<A>["read"], provider = "github"): RepositoryRead<A> {
  return {
    provider,
    downloadHosts: [".blob.storage.test"],
    read,
  };
}

/** Collect a stream as text. */
async function textOf(stream: ReadableStream<Uint8Array>) {
  const chunks: Uint8Array[] = [];

  for await (const chunk of stream) {
    chunks.push(chunk);
  }

  return Buffer.concat(chunks).toString("utf8");
}

/** Download the log of the failed job. */
function readLog({ api }: VerifiedRead) {
  return api.download(logSegments, textOf);
}

/** Read the account route once. */
function readAccount({ api }: VerifiedRead) {
  return Effect.asVoid(api.get(["user"]));
}

/** Name the category of a refusal. */
function categoryOf(failure: ReadRefusal) {
  return failure.reason;
}

/** Read one route and report the category of its outcome. */
function outcomeOf(verified: VerifiedRead, segments: readonly string[]) {
  /** Report a successful read. */
  function accepted() {
    return "accepted";
  }

  return verified.api.get(segments).pipe(
    Effect.match({
      onSuccess: accepted,
      onFailure: categoryOf,
    }),
  );
}

/** Require a successful operation and return its value. */
function expectAccepted<A, E>(observed: Result.Result<A, E>) {
  expect(observed).toMatchObject({
    _tag: "Success",
  });

  return Result.getOrThrow(observed);
}

/** Require a typed refusal with the given fields. */
function expectRefusal(observed: Result.Result<unknown, unknown>, expected: object) {
  expect(observed).toMatchObject({
    _tag: "Failure",
    failure: expected,
  });
}

/** Run an operation that must succeed. */
function accepted<A, E>(operation: Effect.Effect<A, E>) {
  return Effect.map(Effect.result(operation), expectAccepted<A, E>);
}

/** Require an exact value. */
function expectEqual(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Require the log, and a credential on the API request only. */
function expectLogDownload({ api, storage }: ChangeServers, log: unknown) {
  expect(log).toContain(failedLog.failure);

  const [stored] = storage.requests();

  expectEqual(storage.requests().length, 1);

  expect(stored?.headerNames).not.toContain("authorization");

  expect(api.requests().at(-1)?.headerNames).toContain("authorization");
}

/** Require that a failure quotes neither the token nor the signature. */
function expectHidden(observed: unknown) {
  const text =
    JSON.stringify(observed) +
    inspect(observed, {
      depth: Infinity,
    });

  expect(text).not.toContain(tokenMarker);

  expect(text).not.toContain(signatureMarker);
}

/** Run an operation that must be refused without quoting a credential. */
function refused<A, E>(operation: Effect.Effect<A, E>, expected: object) {
  /** Compare the outcome with the expected refusal. */
  function compare(result: Result.Result<A, E>) {
    expectRefusal(result, expected);

    expectHidden(result);
  }

  return Effect.map(Effect.result(operation), compare);
}

/** Require that no server received anything but a GET. */
function expectReadOnly({ api, storage }: ChangeServers) {
  expect([api.mutations(), storage.mutations()]).toEqual([0, 0]);
}

/** Record every address and option that the host sends, and optionally answer one address. */
function recorded(host: RepositoryHost, answered?: string) {
  const sent: [address: string, init: RequestInit | undefined][] = [];

  const fetch = new Proxy(host.fetch, {
    /** Record the request before it is sent or answered. */
    apply(target, self, parameters: Parameters<typeof globalThis.fetch>) {
      const [address, init] = parameters;

      sent.push([String(address), init]);

      return String(address) === answered
        ? Promise.resolve(new Response("Synthetic stored text"))
        : Reflect.apply(target, self, parameters);
    },
  });

  return {
    host: {
      ...host,
      fetch,
    },
    sent,
  };
}

/** Leave every request for a silent route pending and report its abort signal. */
function silenced(host: RepositoryHost, calls: Queue.Queue<RequestInit["signal"]>): RepositoryHost {
  const fetch = new Proxy(host.fetch, {
    /** Answer everything except the silent route. */
    apply(target, self, parameters: Parameters<typeof globalThis.fetch>) {
      const [address, init] = parameters;

      if (!String(address).endsWith("/silent")) {
        return Reflect.apply(target, self, parameters);
      }

      Effect.runSync(Queue.offer(calls, init?.signal));

      return new Promise<Response>(
        /** Neither resolve nor reject. */
        function keepPending() {},
      );
    },
  });

  return {
    ...host,
    fetch,
  };
}

/** Wait for the next silent request, or fail when the operation ends before it. */
function nextCall<A, E>(calls: Queue.Queue<RequestInit["signal"]>, reading: Fiber.Fiber<A, E>) {
  const endedEarly = Effect.andThen(
    Fiber.join(reading),
    Effect.die(Error("The operation ended without the expected request")),
  );

  return Effect.raceFirst(Queue.take(calls), endedEarly);
}

it.live(
  "verify like a lookup, then run the work with the verified target",
  onServers(
    Effect.fn(
      /** The requests of the lookup come first and in the same order. */
      function* verifyThenRead(servers) {
        const binding = yield* accepted(lookupRepository(servers.host(), lookup()));

        const verification = servers.api.requests();

        /** Return what the work receives, after one read of its own. */
        function describeTarget(verified: VerifiedRead) {
          return Effect.as(readAccount(verified), {
            binding: verified.binding,
            path: verified.path,
          });
        }

        const reading = yield* accepted(
          readWithLookup(servers.host(), lookup(), workOf(describeTarget)),
        );

        expectEqual(reading, {
          binding,
          value: {
            binding,
            path: ["acme", "widgets"],
          },
        });

        const later = servers.api.requests().slice(verification.length);

        expectEqual(later.slice(0, -1), verification);

        expectEqual(later.at(-1)?.route, changeRoutes.principal);

        expectReadOnly(servers);
      },
    ),
  ),
);

it.live.each<[string, string, Answer, object]>([
  [
    "another account",
    changeRoutes.principal,
    success(
      {
        id: 99,
      },
      {
        "x-github-enterprise-version": "3.19.0",
      },
    ),
    {
      _tag: "RepositoryDenied",
    },
  ],
  [
    "another repository",
    changeRoutes.repository,
    success({
      id: 999,
    }),
    {
      _tag: "RepositoryDenied",
    },
  ],
  [
    "a hidden change",
    changeRoutes.change,
    refusal(404),
    {
      reason: "Refused",
    },
  ],
])(
  "never run the work after %s",
  /** The same call without the fault runs the work once. */
  function skipRefusedWork([, route, answer, expected]) {
    return onServers(
      Effect.fn(
        /** Count the runs of the work before and after the fault. */
        function* refuseVerification(servers) {
          let runs = 0;

          /** Count one run of the work. */
          function countRun() {
            return Effect.sync(
              /** Add the run. */
              function addRun() {
                runs += 1;
              },
            );
          }

          yield* accepted(readWithLookup(servers.host(), lookup(), workOf(countRun)));

          servers.api.answer(route, answer);

          yield* refused(readWithLookup(servers.host(), lookup(), workOf(countRun)), expected);

          expectEqual(runs, 1);
        },
      ),
    )();
  },
);

it.live(
  "encode query names and values, and send no query without one",
  onServers(
    Effect.fn(
      /** Reserved characters arrive as they were given. */
      function* encodeQuery(servers) {
        const { host, sent } = recorded(servers.host());

        const query = {
          "name&=# /é": "value&=# /é",
          head_sha: commits.head,
        };

        /** Read the same route with and without a query. */
        function readRuns({ api }: VerifiedRead) {
          const segments = ["repos", "acme", "widgets", "actions", "runs"];

          return Effect.andThen(api.get(segments, query), api.get(segments));
        }

        yield* accepted(readWithLookup(host, lookup(), workOf(readRuns)));

        expectEqual(servers.api.requests().at(-2)?.query, query);

        expectEqual(sent.at(-1)?.[0], servers.api.root + changeRoutes.runs);
      },
    ),
  ),
);

it.live(
  "refuse work of another provider before a secret or a request",
  onServers(
    Effect.fn(
      /** The provider of the binding is accepted, and another one sends nothing. */
      function* refuseProvider(servers) {
        yield* accepted(readWithLookup(servers.host(), lookup(), workOf(readAccount)));

        const before = [servers.api.requests().length, servers.secretReads()];

        yield* refused(readWithLookup(servers.host(), lookup(), workOf(readAccount, "gitlab")), {
          reason: "Misconfigured",
        });

        expectEqual([servers.api.requests().length, servers.secretReads()], before);
      },
    ),
  ),
);

it.live(
  "share the call limit between verification and work",
  onServers(
    Effect.fn(
      /** The fifth request is the last one, and the work may handle the refusal. */
      function* exhaustCalls(servers) {
        /** Read twice and report both outcomes. */
        function readTwice(verified: VerifiedRead) {
          return Effect.all([outcomeOf(verified, ["user"]), outcomeOf(verified, ["user"])]);
        }

        const reading = yield* accepted(
          readWithLookup(servers.host(), limitedLookup(5), workOf(readTwice)),
        );

        expectEqual(reading.value, ["accepted", "Exhausted"]);

        expectEqual(servers.api.requests().length, 5);
      },
    ),
  ),
);

it.effect(
  "end one silent request of the work after 30 seconds",
  onServers(
    Effect.fn(
      /** The request stays open for 29 seconds and is aborted at 30. */
      function* expireRequest(servers) {
        const calls = yield* Queue.unbounded<RequestInit["signal"]>();

        /** Report the outcome of the silent route. */
        function readSilent(verified: VerifiedRead) {
          return outcomeOf(verified, ["silent"]);
        }

        const host = silenced(servers.host(), calls);

        const reading = yield* accepted(readWithLookup(host, lookup(), workOf(readSilent))).pipe(
          Effect.forkChild,
        );

        const signal = yield* nextCall(calls, reading);

        yield* TestClock.adjust("29 seconds");

        expectEqual([reading.pollUnsafe(), signal?.aborted], [undefined, false]);

        yield* TestClock.adjust("1 second");

        const { value } = yield* Fiber.join(reading);

        expectEqual([value, signal?.aborted], ["Unavailable", true]);
      },
    ),
  ),
);

it.effect(
  "end the whole work after 120 seconds although it handles every failure",
  onServers(
    Effect.fn(
      /** Requests start at 10, 40, 70 and 100 seconds, and the last one is aborted at 120. */
      function* expireWork(servers) {
        const calls = yield* Queue.unbounded<RequestInit["signal"]>();

        const started = yield* Deferred.make<void>();

        /** Ask again after every failure. */
        const retryForever = Effect.fn(
          /** Pause once, so that no request deadline ends with the whole one. */
          function* (verified: VerifiedRead) {
            yield* Deferred.succeed(started, undefined);

            yield* Effect.sleep("10 seconds");

            return yield* Effect.forever(outcomeOf(verified, ["silent"]));
          },
        );

        const host = silenced(servers.host(), calls);

        const reading = yield* refused(readWithLookup(host, lookup(), workOf(retryForever)), {
          reason: "Unavailable",
        }).pipe(Effect.forkChild);

        yield* Effect.raceFirst(Deferred.await(started), Fiber.join(reading));

        yield* TestClock.adjust("10 seconds");

        yield* nextCall(calls, reading);

        yield* TestClock.adjust("30 seconds");

        yield* nextCall(calls, reading);

        yield* TestClock.adjust("30 seconds");

        yield* nextCall(calls, reading);

        yield* TestClock.adjust("30 seconds");

        const signal = yield* nextCall(calls, reading);

        yield* TestClock.adjust("19 seconds");

        expectEqual([reading.pollUnsafe(), signal?.aborted], [undefined, false]);

        yield* TestClock.adjust("1 second");

        yield* Fiber.join(reading);

        expectEqual(signal?.aborted, true);
      },
    ),
  ),
);

it.live(
  "deny the work when access is withdrawn during it, and send nothing further",
  onServers(
    Effect.fn(
      /** A handled failure and a returned value do not restore access. */
      function* revokeDuringWork(servers) {
        const grant = revocableGrant();

        servers.api.runStepAt(changeRoutes.runs, 2, grant.revoke);

        /** Keep asking and return a value whatever happens. */
        const persist = Effect.fn(
          /** Ignore both outcomes. */
          function* (verified: VerifiedRead) {
            yield* outcomeOf(verified, ["repos", "acme", "widgets", "actions", "runs"]);

            yield* outcomeOf(verified, ["user"]);

            return "value";
          },
        );

        yield* accepted(readWithLookup(servers.host(), grant.request, workOf(persist)));

        const before = servers.api.requests().length;

        yield* refused(readWithLookup(servers.host(), grant.request, workOf(persist)), {
          _tag: "AccessDenied",
        });

        // Four requests verify the target, and only one belongs to the work.
        expectEqual(servers.api.requests().length - before, 5);
      },
    ),
  ),
);

it.live(
  "send no second read after the work withdraws access",
  onServers(
    Effect.fn(
      /** The same work sends both reads while the grant holds. */
      function* revokeBetweenReads(servers) {
        const grant = revocableGrant();

        /** Leave the grant in place. */
        function keep() {
          return undefined;
        }

        /** Build work that takes a step between its two reads. */
        function workAround(step: () => void) {
          return workOf(
            Effect.fn(
              /** Handle the outcome of both reads. */
              function* readTwice(verified: VerifiedRead) {
                yield* outcomeOf(verified, ["repos", "acme", "widgets", "actions", "runs"]);

                step();

                yield* outcomeOf(verified, ["user"]);
              },
            ),
          );
        }

        yield* accepted(readWithLookup(servers.host(), grant.request, workAround(keep)));

        const sound = servers.api.requests().length;

        yield* refused(readWithLookup(servers.host(), grant.request, workAround(grant.revoke)), {
          _tag: "AccessDenied",
        });

        // Four requests verify the target, and the others belong to the work.
        expectEqual([sound, servers.api.requests().length - sound], [6, 5]);
      },
    ),
  ),
);

it.live(
  "check the transport before every request",
  onServers(
    Effect.fn(
      /** A proxy that appears between two reads stops the second one. */
      function* addProxy(servers) {
        const environment: Record<string, string> = {};

        const host = {
          ...servers.host(),
          environment,
        };

        /** Read, set the proxy and read again. */
        const readAroundProxy = Effect.fn(
          /** Report both outcomes. */
          function* (verified: VerifiedRead) {
            const first = yield* outcomeOf(verified, ["user"]);

            environment.HTTPS_PROXY = proxyAddress;

            const second = yield* outcomeOf(verified, ["user"]);

            return [first, second];
          },
        );

        const reading = yield* accepted(readWithLookup(host, lookup(), workOf(readAroundProxy)));

        expectEqual(reading.value, ["accepted", "UnsafeTransport"]);

        expectEqual(servers.api.requests().length, 5);
      },
    ),
  ),
);

/** Read twice under a call limit of the work and count every report of a sent request. */
function countedReads(limit: number) {
  let calls = 0;

  /** Count one sent request. */
  function onCall() {
    calls += 1;
  }

  /** Read twice and report both outcomes. */
  function readTwice(verified: VerifiedRead) {
    return Effect.all([outcomeOf(verified, ["user"]), outcomeOf(verified, ["user"])]);
  }

  const work = {
    ...workOf(readTwice),
    callLimit: limit,
    onCall,
  };

  /** Count the reports so far. */
  function reported() {
    return calls;
  }

  return {
    work,
    reported,
  };
}

it.live.each<[string, number, number]>([
  ["the limit of the work", 1000, 5],
  ["the budget of the caller", 5, 1000],
])(
  "stop at %s when it is the smaller one",
  /** Verification takes four requests, so one of the two reads is sent. */
  function takeSmallerLimit([, budget, limit]) {
    return onServers(
      Effect.fn(
        /** Every sent request is reported, and the refused one is not. */
        function* limitWork(servers) {
          const counted = countedReads(limit);

          const reading = yield* accepted(
            readWithLookup(servers.host(), limitedLookup(budget), counted.work),
          );

          expectEqual(reading.value, ["accepted", "Exhausted"]);

          expectEqual([servers.api.requests().length, counted.reported()], [5, 5]);
        },
      ),
    )();
  },
);

it.live(
  "report every sent request once when no limit is reached",
  onServers(
    Effect.fn(
      /** Verification takes four requests and the work two. */
      function* reportCalls(servers) {
        const counted = countedReads(1000);

        const reading = yield* accepted(
          readWithLookup(servers.host(), limitedLookup(1000), counted.work),
        );

        expectEqual(reading.value, ["accepted", "accepted"]);

        expectEqual([servers.api.requests().length, counted.reported()], [6, 6]);
      },
    ),
  ),
);

/** Set a proxy while the caller's facts are read for one request. */
function proxiedDuringCheck(environment: Record<string, string>, isSet: boolean) {
  let armed = false;

  /** Read the present facts, and add the proxy at the first read after arming. */
  function currentFacts() {
    if (armed) {
      environment.HTTPS_PROXY = proxyAddress;
    }

    return Effect.succeed(grantedFacts());
  }

  /** Let the next read of the facts set the proxy. */
  function arm() {
    armed = isSet;
  }

  const request: RepositoryLookup = {
    ...lookup(),
    facts: Effect.suspend(currentFacts),
  };

  return {
    request,
    arm,
  };
}

it.live.each<[string, boolean, string, number]>([
  ["refuse a proxy that appears while access is checked", true, "UnsafeTransport", 5],
  ["send the second read when the same checks set no proxy", false, "accepted", 6],
])(
  "%s",
  /** The first read arms the change, so it falls into the check before the second read. */
  function checkTransportAfterAccess([, isSet, outcome, requests]) {
    return onServers(
      Effect.fn(
        /** The facts are read after the first answer and again before the second request. */
        function* addProxyDuringCheck(servers) {
          const environment: Record<string, string> = {};

          const host = {
            ...servers.host(),
            environment,
          };

          const proxy = proxiedDuringCheck(environment, isSet);

          /** Read, arm the change and read again. */
          const readAroundCheck = Effect.fn(
            /** Report both outcomes. */
            function* (verified: VerifiedRead) {
              const first = yield* outcomeOf(verified, ["user"]);

              proxy.arm();

              const second = yield* outcomeOf(verified, ["user"]);

              return [first, second];
            },
          );

          const reading = yield* accepted(
            readWithLookup(host, proxy.request, workOf(readAroundCheck)),
          );

          expectEqual(reading.value, ["accepted", outcome]);

          expectEqual(servers.api.requests().length, requests);
        },
      ),
    )();
  },
);

/** Report the category and the wait of a limited read. */
function limitOf({ api }: VerifiedRead) {
  /** Report a successful read. */
  function accepted() {
    return {
      reason: "accepted",
      wait: undefined,
    };
  }

  /** Read the wait only from a failure of the host. */
  function limited(failure: ReadRefusal) {
    return {
      reason: failure.reason,
      wait: failure._tag === "RepositoryFailure" ? failure.retryAfterSeconds : undefined,
    };
  }

  return api.get(["limited"]).pipe(
    Effect.match({
      onSuccess: accepted,
      onFailure: limited,
    }),
  );
}

// The test clock starts at the epoch, so a reset time equals the seconds until it.
it.effect.each<[string, number, Answer["headers"], string, number | undefined]>([
  [
    "a wait beside a reset",
    429,
    {
      "retry-after": "7",
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": "60",
    },
    "RateLimited",
    7,
  ],
  [
    "a forbidden wait",
    403,
    {
      "retry-after": "7",
    },
    "RateLimited",
    7,
  ],
  [
    "a reset time",
    403,
    {
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": "60",
    },
    "RateLimited",
    60,
  ],
  [
    "a wait that is not a whole number",
    429,
    {
      "retry-after": "1.5",
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": "60",
    },
    "RateLimited",
    60,
  ],
  [
    "a date as wait",
    429,
    {
      "retry-after": "Mon, 05 Jan 2026 10:00:00 GMT",
    },
    "RateLimited",
    undefined,
  ],
  [
    "a reset with calls left",
    429,
    {
      "x-ratelimit-remaining": "5",
      "x-ratelimit-reset": "60",
    },
    "RateLimited",
    undefined,
  ],
  ["no headers", 429, {}, "RateLimited", undefined],
  ["a plain refusal", 403, {}, "Refused", undefined],
  [
    "no calls left and no reset time",
    403,
    {
      "x-ratelimit-remaining": "0",
    },
    "RateLimited",
    undefined,
  ],
])(
  "classify a limit with %s",
  /** Read once with success and once with the limit. */
  function classifyLimit([, status, headers, reason, wait]) {
    return onServers(
      Effect.fn(
        /** The route answers once, then refuses. */
        function* limitReads(servers) {
          servers.api.answer("/limited", success({}));

          const first = yield* accepted(readWithLookup(servers.host(), lookup(), workOf(limitOf)));

          expectEqual(first.value.reason, "accepted");

          servers.api.answer("/limited", refusal(status, headers));

          const second = yield* accepted(readWithLookup(servers.host(), lookup(), workOf(limitOf)));

          expectEqual(second.value, {
            reason,
            wait,
          });
        },
      ),
    )();
  },
);

it.live(
  "never report a negative wait",
  onServers(
    Effect.fn(
      /** A reset in the past means no wait. */
      function* passedReset(servers) {
        servers.api.answer(
          "/limited",
          refusal(429, {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": "1",
          }),
        );

        const reading = yield* accepted(readWithLookup(servers.host(), lookup(), workOf(limitOf)));

        expectEqual(reading.value, {
          reason: "RateLimited",
          wait: 0,
        });
      },
    ),
  ),
);

it.live(
  "download through one redirect without giving the storage a credential",
  onServers(
    Effect.fn(
      /** Both requests count, so six calls suffice and five do not. */
      function* downloadLog(servers) {
        const reading = yield* accepted(
          readWithLookup(servers.host(), limitedLookup(6), workOf(readLog)),
        );

        expectLogDownload(servers, reading.value);

        yield* refused(readWithLookup(servers.host(), limitedLookup(5), workOf(readLog)), {
          reason: "Exhausted",
        });

        expectEqual(servers.storage.requests().length, 1);

        expectReadOnly(servers);
      },
    ),
  ),
);

const streamedText = "Synthetic streamed text\nSecond synthetic line";

/** Let the API serve one text resource. */
function serveText({ api }: ChangeServers) {
  api.answer("/evidence", success(streamedText));
}

/** Read the text resource as a stream. */
function streamText({ api }: VerifiedRead) {
  return api.stream(["evidence"], textOf);
}

/** Require the four requests that verify the target, one for the text and none to the storage. */
function expectOnlyEvidenceRequest(
  sent: ReturnType<typeof recorded>["sent"],
  { api, storage }: ChangeServers,
) {
  expectEqual(sent.length, 5);

  expectEqual(sent.at(-1)?.[0], `${api.root}/evidence`);

  expectEqual(storage.requests().length, 0);
}

/** Require that the request carried the credential. */
function expectCredential(
  request: ReturnType<ChangeServers["api"]["requests"]>[number] | undefined,
) {
  expect(request?.headerNames).toContain("authorization");
}

it.live(
  "stream the body of one authorized GET to the reader",
  onServers(
    Effect.fn(
      /** The credential goes to the API, and nothing goes to the storage. */
      function* streamBody(servers) {
        serveText(servers);

        const { host, sent } = recorded(servers.host());

        const reading = yield* accepted(readWithLookup(host, lookup(), workOf(streamText)));

        expectEqual(reading.value, streamedText);

        expectOnlyEvidenceRequest(sent, servers);

        const textRequest = servers.api.requests().at(-1);

        expectCredential(textRequest);

        expectReadOnly(servers);
      },
    ),
  ),
);

it.live(
  "count a stream as one call",
  onServers(
    Effect.fn(
      /** Five calls suffice for the verification and the stream, and four do not. */
      function* countStream(servers) {
        serveText(servers);

        const reading = yield* accepted(
          readWithLookup(servers.host(), limitedLookup(5), workOf(streamText)),
        );

        expectEqual(reading.value, streamedText);

        yield* refused(readWithLookup(servers.host(), limitedLookup(4), workOf(streamText)), {
          reason: "Exhausted",
        });
      },
    ),
  ),
);

it.live(
  "send nothing to the address of a redirected stream",
  onServers(
    Effect.fn(
      /** A stream refuses a redirect, even to a storage that a download may follow. */
      function* refuseStreamRedirect(servers) {
        serveText(servers);

        yield* accepted(readWithLookup(servers.host(), lookup(), workOf(streamText)));

        servers.api.answer("/evidence", redirect(storageHost));

        const { host, sent } = recorded(servers.host(), storageHost);

        yield* refused(readWithLookup(host, lookup(), workOf(streamText)), {
          reason: "Redirected",
        });

        expectOnlyEvidenceRequest(sent, servers);
      },
    ),
  ),
);

it.live.each<[string, Answer, string]>([
  ["a forbidden read", refusal(403), "Refused"],
  ["a missing resource", refusal(404), "Refused"],
  ["a rate limit", refusal(429), "RateLimited"],
  ["a server fault", refusal(500), "Unavailable"],
])(
  "fail a stream on %s",
  /** The first stream succeeds, and the later answer is classified. */
  function classifyStream([, answer, reason]) {
    return onServers(
      Effect.fn(
        /** A refused answer never passes as text. */
        function* failStream(servers) {
          serveText(servers);

          yield* accepted(readWithLookup(servers.host(), lookup(), workOf(streamText)));

          servers.api.answer("/evidence", answer);

          yield* refused(readWithLookup(servers.host(), lookup(), workOf(streamText)), {
            reason,
          });
        },
      ),
    )();
  },
);

it.live(
  "report a stream whose reader fails as invalid",
  onServers(
    Effect.fn(
      /** The same resource is accepted by a sound reader. */
      function* failReader(servers) {
        serveText(servers);

        yield* accepted(readWithLookup(servers.host(), lookup(), workOf(streamText)));

        /** Reject with a text that quotes the credential. */
        function rejectStream() {
          return Promise.reject(Error(tokenMarker));
        }

        /** Stream with the rejecting reader. */
        function streamBroken({ api }: VerifiedRead) {
          return api.stream(["evidence"], rejectStream);
        }

        yield* refused(readWithLookup(servers.host(), lookup(), workOf(streamBroken)), {
          reason: "InvalidReport",
        });
      },
    ),
  ),
);

it.live(
  "send no stream request after access ended",
  onServers(
    Effect.fn(
      /** Access is checked before the request, after the target was verified. */
      function* revokeBeforeStream(servers) {
        serveText(servers);

        yield* accepted(readWithLookup(servers.host(), lookup(), workOf(streamText)));

        const grant = revocableGrant();

        /** Withdraw the grant, then ask for the stream. */
        function streamRevoked(verified: VerifiedRead) {
          grant.revoke();

          return streamText(verified);
        }

        const { host, sent } = recorded(servers.host());

        yield* refused(readWithLookup(host, grant.request, workOf(streamRevoked)), {
          _tag: "AccessDenied",
        });

        expectEqual(sent.length, 4);
      },
    ),
  ),
);

it.live(
  "deny a stream when access ends during its request",
  onServers(
    Effect.fn(
      /** The first stream succeeds, and the grant ends at the second one. */
      function* revokeDuringStream(servers) {
        serveText(servers);

        const grant = revocableGrant();

        servers.api.runStepAt("/evidence", 2, grant.revoke);

        yield* accepted(readWithLookup(servers.host(), grant.request, workOf(streamText)));

        yield* refused(readWithLookup(servers.host(), grant.request, workOf(streamText)), {
          _tag: "AccessDenied",
        });
      },
    ),
  ),
);

it.live.each<[string, Answer]>([
  ["another host", redirect("https://logs.elsewhere.test/stored")],
  ["the suffix inside a host", redirect("https://a.blob.storage.test.elsewhere.test/stored")],
  ["the bare suffix", redirect("https://blob.storage.test/stored")],
  ["plain HTTP", redirect("http://logs.blob.storage.test/stored")],
  ["user info", redirect("https://synthetic-user@logs.blob.storage.test/stored")],
  ["another port", redirect("https://logs.blob.storage.test:8443/stored")],
  ["a relative address", redirect(storedLogRoute)],
  [
    "no location",
    {
      status: 302,
      headers: {},
      body: {},
    },
  ],
])(
  "follow no redirect to %s",
  /** The permitted address is downloaded, and this one sends nothing. */
  function refuseTarget([, answer]) {
    return onServers(
      Effect.fn(
        /** Count the attempts of the refused download. */
        function* refuseRedirect(servers) {
          yield* accepted(readWithLookup(servers.host(), lookup(), workOf(readLog)));

          servers.api.answer(changeRoutes.log(failedJobId), answer);

          const { host, sent } = recorded(servers.host());

          yield* refused(readWithLookup(host, lookup(), workOf(readLog)), {
            reason: "Redirected",
          });

          // Four requests verify the target, and one asks for the log.
          expectEqual(sent.length, 5);

          expectEqual(servers.storage.requests().length, 1);
        },
      ),
    )();
  },
);

/** Register the sample adapter as observed live, although it serves the loopback. */
function liveHost({ host, instance }: ChangeServers): RepositoryHost {
  const current = host();

  const [registration] = current.registry.entries.values();

  if (!registration) {
    throw Error("Missing fixture adapter");
  }

  const live = registerProvider(instance, {
    ...github(instance).implementation,
    verification: "live",
  });

  return {
    ...current,
    registry: Result.getOrThrow(createRegistry([live])),
  };
}

it.live(
  "follow a redirect to the loopback only for a controlled adapter",
  onServers(
    Effect.fn(
      /** The controlled adapter downloads, and the live one sends nothing to the storage. */
      function* refuseLoopback(servers) {
        yield* accepted(readWithLookup(servers.host(), lookup(), workOf(readLog)));

        yield* refused(readWithLookup(liveHost(servers), lookup(), workOf(readLog)), {
          reason: "Redirected",
        });

        expectEqual(servers.storage.requests().length, 1);
      },
    ),
  ),
);

it.live(
  "read an approved HTTPS storage with a bare GET",
  onServers(
    Effect.fn(
      /** The transport answers the storage address alone. */
      function* readStorage(servers) {
        servers.api.answer(changeRoutes.log(failedJobId), redirect(storageHost));

        const { host, sent } = recorded(servers.host(), storageHost);

        const reading = yield* accepted(readWithLookup(host, lookup(), workOf(readLog)));

        expectEqual(reading.value, "Synthetic stored text");

        const [address, init] = sent.at(-1) ?? [];

        expectEqual(
          [address, init?.method ?? "GET", init?.redirect],
          [storageHost, "GET", "manual"],
        );

        expectEqual(new Headers(init?.headers).has("authorization"), false);
      },
    ),
  ),
);

it.live.each<[string, Answer, string]>([
  ["a second redirect", redirect("https://logs.blob.storage.test/next"), "Redirected"],
  ["a refusal", refusal(403), "Refused"],
  ["a fault", refusal(500), "Unavailable"],
])(
  "fail a download when the storage answers with %s",
  /** The first download succeeds, and the later storage answer is classified. */
  function classifyStorage([, answer, reason]) {
    return onServers(
      Effect.fn(
        /** Nothing is followed beyond the storage. */
        function* failStorage(servers) {
          yield* accepted(readWithLookup(servers.host(), lookup(), workOf(readLog)));

          servers.storage.answer(storedLogRoute, answer);

          const { host, sent } = recorded(servers.host());

          yield* refused(readWithLookup(host, lookup(), workOf(readLog)), {
            reason,
          });

          expectEqual(sent.length, 6);

          expectReadOnly(servers);
        },
      ),
    )();
  },
);

it.live(
  "refuse a download without a redirect or with a failing reader",
  onServers(
    Effect.fn(
      /** Both faults are invalid reports of a download that otherwise succeeds. */
      function* invalidDownload(servers) {
        yield* accepted(readWithLookup(servers.host(), lookup(), workOf(readLog)));

        /** Reject with a text that quotes the signed address. */
        function rejectStream() {
          return Promise.reject(Error(signedLogAddress(servers.storage.origin)));
        }

        /** Download with the rejecting reader. */
        function readBroken({ api }: VerifiedRead) {
          return api.download(logSegments, rejectStream);
        }

        yield* refused(readWithLookup(servers.host(), lookup(), workOf(readBroken)), {
          reason: "InvalidReport",
        });

        servers.api.answer(changeRoutes.log(failedJobId), success({}));

        yield* refused(readWithLookup(servers.host(), lookup(), workOf(readLog)), {
          reason: "InvalidReport",
        });
      },
    ),
  ),
);

it.live.each<[string, "api" | "storage", number]>([
  ["the first answer", "api", 1],
  ["the storage answer", "storage", 2],
])(
  "deny a download when access ends during %s",
  /** The storage receives nothing after a withdrawal at the API. */
  function revokeDownload([, server, storageRequests]) {
    return onServers(
      Effect.fn(
        /** Withdraw the grant at the second download. */
        function* revokeDuringDownload(servers) {
          const grant = revocableGrant();

          const route = server === "api" ? changeRoutes.log(failedJobId) : storedLogRoute;

          servers[server].runStepAt(route, 2, grant.revoke);

          yield* accepted(readWithLookup(servers.host(), grant.request, workOf(readLog)));

          yield* refused(readWithLookup(servers.host(), grant.request, workOf(readLog)), {
            _tag: "AccessDenied",
          });

          expectEqual(servers.storage.requests().length, storageRequests);
        },
      ),
    )();
  },
);

/** Change the configured repository identifier of the sample mapping. */
function remapped(host: RepositoryHost): RepositoryHost {
  const mapping = host.directory.mappings.get(firstSite.alias);

  if (!mapping) {
    throw Error("Missing fixture mapping");
  }

  const mappings = new Map(host.directory.mappings).set(firstSite.alias, {
    ...mapping,
    repositoryId: "999",
  });

  return {
    ...host,
    directory: {
      ...host.directory,
      mappings,
    },
  };
}

it.live(
  "read a saved target only for its project and its unchanged repository",
  onServers(
    Effect.fn(
      /** The saved record is read, and both refusals send nothing and never run the work. */
      function* readSaved(servers) {
        const saved = yield* accepted(lookupRepository(servers.host(), lookup()));

        let runs = 0;

        /** Count one run of the work. */
        function countRun() {
          return Effect.sync(
            /** Return the number of the run. */
            function addRun() {
              runs += 1;

              return runs;
            },
          );
        }

        const reading = yield* accepted(
          readWithSaved(servers.host(), saved, lookup(), workOf(countRun)),
        );

        expectEqual(reading, {
          binding: saved,
          value: 1,
        });

        const before = servers.api.requests().length;

        const stranger = {
          ...lookup(),
          projectId: "PROJECT-b",
        };

        yield* refused(readWithSaved(servers.host(), saved, stranger, workOf(countRun)), {
          _tag: "AccessDenied",
        });

        yield* refused(readWithSaved(remapped(servers.host()), saved, lookup(), workOf(countRun)), {
          reason: "Changed",
        });

        expectEqual([servers.api.requests().length, runs], [before, 1]);
      },
    ),
  ),
);

/** Size one chunk of a large answer. */
const mebibyte = 1024 * 1024;

/** Record what the reader of a served body takes from it. */
type BodyUse = {
  /** Count the chunks that the reader asked for. */
  pulls: number;

  /** Tell whether the reader cancelled the rest. */
  cancelled: boolean;
};

/** Serve one chunk for each request of the reader and record its use. */
function observedBody(chunks: readonly Uint8Array[]) {
  const use: BodyUse = {
    pulls: 0,
    cancelled: false,
  };

  const body = new globalThis.ReadableStream<Uint8Array>(
    {
      /** Supply the next chunk, or end the body. */
      pull(controller) {
        const chunk = chunks[use.pulls];

        if (!chunk) {
          controller.close();

          return;
        }

        use.pulls += 1;

        controller.enqueue(chunk);
      },

      /** Record that the rest is not wanted. */
      cancel() {
        use.cancelled = true;
      },
    },
    {
      // Without a queue, a chunk is pulled only when the reader waits for it.
      highWaterMark: 0,
    },
  );

  return {
    body,
    use,
  };
}

/** Pad an empty JSON object with spaces to exactly 5 MiB, in five chunks. */
function largestAnswer() {
  const first = Buffer.from("{}".padEnd(mebibyte, " "));

  const space = Buffer.alloc(mebibyte, " ");

  return [first, space, space, space, space];
}

/** Exceed the limit by one byte and leave two more chunks behind it. */
function oversizedAnswer() {
  const space = Buffer.alloc(mebibyte, " ");

  return [...largestAnswer(), Buffer.from(" "), space, space];
}

/** Answer the large resource with a served body and send every other request. */
function serving(
  host: RepositoryHost,
  body: globalThis.ReadableStream<Uint8Array>,
): RepositoryHost {
  const fetch = new Proxy(host.fetch, {
    /** Replace the answer of one route. */
    apply(target, self, parameters: Parameters<typeof globalThis.fetch>) {
      const [address] = parameters;

      return String(address).endsWith("/large")
        ? Promise.resolve(new Response(body))
        : Reflect.apply(target, self, parameters);
    },
  });

  return {
    ...host,
    fetch,
  };
}

/** Read the large resource once. */
function readLarge({ api }: VerifiedRead) {
  return Effect.asVoid(api.get(["large"]));
}

it.live(
  "refuse an answer above 5 MiB and read no further",
  onServers(
    Effect.fn(
      /** An answer of exactly 5 MiB is accepted. */
      function* limitAnswer(servers) {
        const largest = observedBody(largestAnswer());

        const oversized = observedBody(oversizedAnswer());

        const sound = serving(servers.host(), largest.body);

        const excessive = serving(servers.host(), oversized.body);

        yield* accepted(readWithLookup(sound, lookup(), workOf(readLarge)));

        yield* refused(readWithLookup(excessive, lookup(), workOf(readLarge)), {
          reason: "InvalidReport",
        });

        expectEqual(largest.use, {
          pulls: 5,
          cancelled: false,
        });

        expectEqual(oversized.use, {
          pulls: 6,
          cancelled: true,
        });
      },
    ),
  ),
);

/** Read the account route, then a resource that one segment names. */
function readSegment(segment: string) {
  /** Report both outcomes. */
  return function read(verified: VerifiedRead) {
    return Effect.all([outcomeOf(verified, ["user"]), outcomeOf(verified, ["repos", segment])]);
  };
}

it.live.each<[string, string]>([
  ["an empty segment", ""],
  ["one dot", "."],
  ["two dots", ".."],
  ["a lone surrogate", "\uD800"],
])(
  "send no request for %s in a path",
  /** The account route beside it is read. */
  function refuseSegment([, segment]) {
    return onServers(
      Effect.fn(
        /** Only the verification and the account route are sent. */
        function* sendNothing(servers) {
          const { host, sent } = recorded(servers.host());

          const reading = yield* accepted(
            readWithLookup(host, lookup(), workOf(readSegment(segment))),
          );

          expectEqual(reading.value, ["accepted", "InvalidReport"]);

          expectEqual(sent.length, 5);
        },
      ),
    )();
  },
);

it.live.each<[string, string, string]>([
  ["a slash", "a/b", "a%2Fb"],
  ["slashes between dots", "../..", "..%2F.."],
  ["a backslash", "a\\b", "a%5Cb"],
  ["backslashes between dots", "..\\..", "..%5C.."],
  ["encoded dots", "%2e%2e", "%252e%252e"],
  ["encoded slashes", "..%2F..", "..%252F.."],
  ["a space and a number sign", "a b#c", "a%20b%23c"],
])(
  "keep %s in one encoded segment below the API root",
  /** The server knows no such resource, so it refuses the request that reaches it. */
  function encodePathSegment([, segment, encoded]) {
    return onServers(
      Effect.fn(
        /** The request follows the verification and the account route. */
        function* sendEncoded(servers) {
          const { host, sent } = recorded(servers.host());

          const reading = yield* accepted(
            readWithLookup(host, lookup(), workOf(readSegment(segment))),
          );

          expectEqual(reading.value, ["accepted", "Refused"]);

          expectEqual(sent.length, 6);

          expectEqual(sent.at(-1)?.[0], `${servers.api.root}/repos/${encoded}`);
        },
      ),
    )();
  },
);

/** Withdraw the grant after the store's first authorization, while it still reads the token. */
function revokedDuringDelivery(host: RepositoryHost, revoke: () => void): RepositoryHost {
  /** Build the same store with an authorization that withdraws the grant after it answers. */
  function secrets({ authorize, consume }: SecretBoundary) {
    /** Answer with the current access, then end it. */
    async function authorizeThenRevoke(reference: Parameters<SecretBoundary["authorize"]>[0]) {
      const allowed = await authorize(reference);

      revoke();

      return allowed;
    }

    return host.secrets({
      authorize: authorizeThenRevoke,
      consume,
    });
  }

  return {
    ...host,
    secrets,
  };
}

it.live(
  "send nothing when access ends while the store delivers the token",
  onServers(
    Effect.fn(
      /** The store reads the token in both runs. */
      function* revokeDuringDelivery(servers) {
        const grant = revocableGrant();

        yield* accepted(readWithLookup(servers.host(), grant.request, workOf(readAccount)));

        const requests = servers.api.requests().length;

        const reads = servers.secretReads();

        const host = revokedDuringDelivery(servers.host(), grant.revoke);

        yield* refused(readWithLookup(host, grant.request, workOf(readAccount)), {
          _tag: "AccessDenied",
        });

        expectEqual(servers.api.requests().length, requests);

        expectEqual(servers.secretReads(), reads + 1);
      },
    ),
  ),
);
