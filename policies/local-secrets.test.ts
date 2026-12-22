import { beforeEach, expect, it } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import { vi } from "vitest";
import { localSecrets, macKeychain } from "./local-secrets.ts";
import { SecretProvider } from "./secrets.ts";

/** Everything the reader hands to the operating system for one lookup. */
type Launch = {
  /** Absolute path of the executable. */
  file: string;

  /** Arguments passed without a shell. */
  args: readonly string[];

  /** Limits and environment of the child process. */
  options: unknown;
};

const child = vi.hoisted(
  /** Create the launch record before the hoisted module mock reads it. */
  function createChildBoundary() {
    const launches: Launch[] = [];

    return {
      launches,
    };
  },
);

vi.mock(
  "node:child_process",
  /** Replace the operating system with a recorder that always finds a password. */
  function supplyChildBoundary() {
    /** Record the launch and answer as the macOS command does, with a trailing newline. */
    function execFile(
      file: string,
      args: readonly string[],
      options: unknown,
      done: (error: null, output: object) => void,
    ) {
      child.launches.push({
        file,
        args,
        options,
      });

      done(null, {
        stdout: "found\n",
      });
    }

    return {
      execFile,
    };
  },
);

beforeEach(
  /** Forget the launches of the previous test. */
  function resetChildBoundary() {
    child.launches.length = 0;
  },
);

const entry = {
  source: "keychain",
  service: "tessera",
  account: "review",
} as const;

it(
  "looks up a password with no inherited environment and with bounded time and output",
  /** The child process gets only its arguments, its limits and the caller's cancellation. */
  async function launchBoundedLookup() {
    const { signal } = new AbortController();

    await macKeychain()(entry, signal);

    expectLaunches(child.launches, [
      {
        file: "/usr/bin/security",
        args: ["find-generic-password", "-s", "tessera", "-a", "review", "-w"],
        options: {
          signal,
          timeout: 10000,
          env: {},
          maxBuffer: 65536,
        },
      },
    ]);
  },
);

/** The reader starts exactly these child processes with exactly these options. */
function expectLaunches(observed: readonly Launch[], expected: readonly Launch[]) {
  expect(observed).toStrictEqual(expected);
}

it.each([
  ["surrounding spaces", "  secret \n", "  secret "],
  ["its own final newline", "secret\n\n", "secret\n"],
])(
  "keeps %s in a password",
  /** Only the newline added by the command is removed. */
  async function keepPasswordWhitespace(_label, output, expected) {
    /** Answer with the raw output of the command. */
    async function answer() {
      return output;
    }

    const password = await macKeychain(answer)(entry, new AbortController().signal);

    expectPassword(password, expected);
  },
);

/** The password matches exactly; undefined means that no entry exists. */
function expectPassword(observed: string | undefined, expected: string | undefined) {
  expect(observed).toBe(expected);
}

/** Build the error Node reports when the keychain command exits with a status. */
function exitError(code: number) {
  return Object.assign(new Error("security failed"), {
    code,
  });
}

it(
  "reads a missing keychain entry as an absent password",
  /** Exit status 44 is how the command reports an unknown entry. */
  async function readMissingEntry() {
    /** Exit as the command does for an unknown entry. */
    async function reportMissing(): Promise<string> {
      throw exitError(44);
    }

    const password = await macKeychain(reportMissing)(entry, new AbortController().signal);

    expectPassword(password, undefined);
  },
);

it(
  "rethrows any other keychain failure",
  /** A locked keychain must not look like a missing entry. */
  async function rethrowLockedKeychain() {
    const failure = exitError(51);

    /** Exit with a status other than the missing entry. */
    async function reportLocked(): Promise<string> {
      throw failure;
    }

    const lookup = macKeychain(reportLocked)(entry, new AbortController().signal);

    await expectLookupFailure(lookup, failure);
  },
);

/** The lookup rejects with the original error object. */
async function expectLookupFailure(observed: Promise<unknown>, expected: Error) {
  await expect(observed).rejects.toBe(expected);
}

const reference = {
  owner: "harness",
  id: "build",
};

/** The parts of the provider that one scenario controls. */
type Setup = Pick<Parameters<typeof localSecrets>[0], "authorize" | "environment">;

/** Use the build secret once and record every delivered value. */
function useBuildSecret({ authorize, environment }: Setup) {
  const delivered: string[] = [];

  const layer = localSecrets({
    bindings: new Map([
      [
        "build",
        {
          source: "environment",
          name: "BUILD_TOKEN",
        },
      ],
    ]),
    environment,
    keychain: macKeychain(),
    authorize,

    /** Record what the trusted adapter receives. */
    consume: async (_, value) => {
      delivered.push(Redacted.value(value));
    },
  });

  const used = Effect.gen(
    /** Request the build secret from the configured provider. */
    function* requestBuildSecret() {
      const provider = yield* SecretProvider;

      return yield* provider.use(reference);
    },
  ).pipe(Effect.provide(layer));

  return {
    used,
    delivered,
  };
}

/** Allow every reference. */
async function allowAll() {
  return true;
}

/** Answer with a truthy value that is not a grant, as an untyped policy might. */
async function answerTruthy() {
  return JSON.parse('"yes"');
}

/** Fail before reaching a decision. */
async function failPolicy(): Promise<boolean> {
  throw new Error("private policy detail");
}

it.effect.each<[string, Setup["authorize"]]>([
  ["answers with a truthy value other than true", answerTruthy],
  ["fails", failPolicy],
])(
  "withholds a secret when the policy %s",
  /** Only an explicit true grants access, and a failure stays a plain denial. */
  function denyWithoutExplicitGrant([, authorize]) {
    return Effect.gen(
      /** Request an available secret under the unusual policy. */
      function* requestUnderPolicy() {
        const { used, delivered } = useBuildSecret({
          authorize,
          environment: {
            BUILD_TOKEN: "token",
          },
        });

        const failure = yield* Effect.flip(used);

        expectFailure(failure, "denied");

        expectDelivered(delivered, []);
      },
    );
  },
);

/** The failure carries only its stable tag and reason. */
function expectFailure(observed: object, expected: string) {
  expect({
    ...observed,
  }).toEqual({
    _tag: "SecretFailure",
    reason: expected,
  });
}

/** The adapter receives exactly these values. */
function expectDelivered(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toEqual(expected);
}

it.effect(
  "treats an inherited variable as missing",
  /** A name found only on the prototype was never configured. */
  function ignoreInheritedVariable() {
    return Effect.gen(
      /** Place the token on the prototype of an empty environment. */
      function* requestInheritedVariable() {
        const { used, delivered } = useBuildSecret({
          authorize: allowAll,
          environment: Object.create({
            BUILD_TOKEN: "token",
          }),
        });

        const failure = yield* Effect.flip(used);

        expectFailure(failure, "missing");

        expectDelivered(delivered, []);
      },
    );
  },
);

it.effect(
  "returns a reference that its caller cannot change",
  /** A later edit cannot redirect a reference that was already authorized. */
  function returnFrozenReference() {
    return Effect.gen(
      /** Use an available secret and inspect the returned reference. */
      function* inspectReturnedReference() {
        const { used, delivered } = useBuildSecret({
          authorize: allowAll,
          environment: {
            BUILD_TOKEN: "token",
          },
        });

        expectFrozen(Object.isFrozen(yield* used), true);

        expectDelivered(delivered, ["token"]);
      },
    );
  },
);

/** The returned reference rejects changes. */
function expectFrozen(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}
