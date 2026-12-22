import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Result } from "effect";
import { expect, test } from "vitest";
import { lockExtension, runExtension } from "./extensions.ts";

const manifest = {
  id: "summary",
  version: "1.2.0",
  sdk: 1,
  source: "project:extensions/summary.ts",
};

const source = `import type { Extension } from "./extensions.ts";

/** Return the upper-case summary from the approved script. */
const run: Extension = ({ text }) => text.toUpperCase();`;

const candidate = {
  manifest,
  source,
};

const lock = Result.getOrThrow(lockExtension(candidate));

/** Return a grant approving the supplied extension identity. */
function permit(identity: typeof lock) {
  return {
    allow: true as const,
    identity,
  };
}

test(
  "execute the exact TypeScript source approved for the locked origin",
  /** The extension runs when the grant matches the lock by value. */
  function runApprovedSource() {
    const grant = permit(structuredClone(lock));

    expectUppercaseReady(Result.getOrThrow(runExtension(lock, candidate, grant, "ready")), "READY");

    expectFrozenLock(Object.isFrozen(lock), true);
  },
);

/** The approved extension returns the word ready in uppercase. */
function expectUppercaseReady(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** Execution leaves the original extension lock frozen. */
function expectFrozenLock(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

test(
  "reject a changed implementation even under a fresh grant until the run is repinned",
  /** Changing the source requires a new lock even with fresh approval. */
  function rejectChangedSource() {
    const changed = {
      manifest,
      source: 'throw new Error("never activate");',
    };

    const grant = permit(Result.getOrThrow(lockExtension(changed)));

    expectExtensionFailure(runExtension(lock, changed, grant, ""), {
      failure: {
        reason: "LockMismatch",
        snapshot: lock,
      },
    });
  },
);

/**
 * Check why the extension cannot run with this lock and grant.
 * @param observed - Extension result.
 * @param expected - Required failure fields.
 * @returns Nothing; a mismatch fails the test.
 */
function expectExtensionFailure(observed: ReturnType<typeof runExtension>, expected: object) {
  expect(observed).toMatchObject(expected);
}

test(
  "revoking trust after success blocks reuse and preserves the original identity",
  /** Revoking approval after a successful run blocks reuse without changing the recorded identity. */
  function revokeExtensionTrust() {
    expectUppercaseFirst(
      Result.getOrThrow(runExtension(lock, candidate, permit(lock), "first")),
      "FIRST",
    );

    const revoked = runExtension(lock, candidate, undefined, "retry");

    expectUntrustedRetrySnapshot(revoked, {
      failure: {
        reason: "Untrusted",
        snapshot: {
          ...manifest,
          sha256: lock.sha256,
        },
      },
    });

    expectExtensionFailure(
      runExtension(
        lock,
        candidate,
        permit({
          ...lock,
          source: "other",
        }),
        "",
      ),
      {
        failure: {
          reason: "Untrusted",
        },
      },
    );
  },
);

/** The initial authorized call returns the word first in uppercase. */
function expectUppercaseFirst(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** The trust failure includes the original manifest and SHA-256 digest. */
function expectUntrustedRetrySnapshot(observed: Result.Result<unknown, unknown>, expected: object) {
  expect(observed).toMatchObject(expected);
}

test.each([
  {
    source: "other",
  },
  {
    version: "1.2.1",
  },
  {
    id: "other",
  },
])(
  "block provenance drift %j with unchanged bytes",

  /** Changing the origin, version, or identifier blocks execution despite identical source bytes. */
  function rejectProvenanceChanges(patch) {
    const moved = {
      ...candidate,
      manifest: {
        ...manifest,
        ...patch,
      },
    };

    expectExtensionFailure(runExtension(lock, moved, permit(lock), ""), {
      failure: {
        reason: "LockMismatch",
        snapshot: lock,
      },
    });
  },
);

test(
  "reject incompatible SDK versions even with matching trust and content",
  /** Matching content and approval cannot authorize an extension targeting SDK 2. */
  function rejectUnsupportedSdk() {
    const future = {
      ...lock,
      sdk: 2,
    };

    expectExtensionFailure(
      runExtension(
        future,
        {
          ...candidate,
          manifest: {
            ...manifest,
            sdk: 2,
          },
        },
        permit(future),
        "",
      ),
      {
        failure: {
          reason: "IncompatibleSdk",
          snapshot: future,
        },
      },
    );
  },
);

test.each([
  "const run=async()=>{throw new Error()};",
  "const run = ;",
  "const run = () => 42;",
  'throw new Error("private");',
])(
  "report invalid code without disclosing it: %s",
  /** The runner rejects invalid extensions without disclosing private error text. */
  function concealInvalidSource(source) {
    const invalid = {
      manifest,
      source,
    };

    const snapshot = Result.getOrThrow(lockExtension(invalid));

    const result = runExtension(snapshot, invalid, permit(snapshot), "");

    expectInvalidExtension(result, {
      failure: {
        reason: "InvalidExtension",
      },
    });

    expectPrivateTextOmitted(JSON.stringify(result), "private");
  },
);

/** The runner classifies all four faulty implementations as invalid extensions. */
function expectInvalidExtension(observed: Result.Result<unknown, unknown>, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** The serialized failure omits the extension's private error message. */
function expectPrivateTextOmitted(observed: string, expected: string) {
  expect(observed).not.toContain(expected);
}

test.each([
  "enum Kind { Text } const run = () => String(Kind.Text);",
  'namespace Kind { export const text = "x"; } const run = () => Kind.text;',
  "class Kind { constructor(public text: string) {} } const run = () => new Kind('x').text;",
])(
  "reject syntax that would run as code outside the approved text: %s",
  /** These constructs need generated JavaScript, so the executed script would differ from the lock. */
  function rejectGeneratedCode(source) {
    const script = {
      manifest,
      source,
    };

    const snapshot = Result.getOrThrow(lockExtension(script));

    expectInvalidExtension(runExtension(snapshot, script, permit(snapshot), ""), {
      failure: {
        reason: "InvalidExtension",
      },
    });
  },
);

test(
  "never load a second file while compiling an approved script",
  /** A Bun macro import runs its file during transpilation, before the script itself starts. */
  function refuseMacroImport() {
    const dir = mkdtempSync(join(tmpdir(), "extension-"));

    const marker = join(dir, "activated");

    const macro = join(dir, "macro.ts");

    writeFileSync(
      macro,
      `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(marker)}, "x");
export const text = () => "unapproved";`,
    );

    const script = {
      manifest,
      source: `import { text } from ${JSON.stringify(macro)} with { type: "macro" };
const run = () => text();`,
    };

    try {
      const snapshot = Result.getOrThrow(lockExtension(script));

      expectInvalidExtension(runExtension(snapshot, script, permit(snapshot), ""), {
        failure: {
          reason: "InvalidExtension",
        },
      });

      expectNoActivationMarker(existsSync(marker), false);
    } finally {
      rmSync(dir, {
        recursive: true,
        force: true,
      });
    }
  },
);

test(
  "never initialize a denied script or reuse its previous activation",
  /** Denied calls neither initialize the script nor reuse a previous activation. */
  function preventDeniedActivation() {
    const dir = mkdtempSync(join(tmpdir(), "extension-"));

    const marker = join(dir, "activated");

    const script = {
      manifest,
      source: `process.getBuiltinModule("fs").appendFileSync(${JSON.stringify(marker)}, "x");

/** Return the input unchanged; only initialization may touch the marker. */
const run = ({ text }: {
  /** Text sent to this extension by the host. */
  text: string;
}) => text;`,
    };

    try {
      const snapshot = Result.getOrThrow(lockExtension(script));

      const grant = permit(snapshot);

      runExtension(snapshot, script, undefined, "");

      runExtension(lock, script, grant, "");

      const future = {
        ...snapshot,
        sdk: 2,
      };

      runExtension(
        future,
        {
          ...script,
          manifest: {
            ...manifest,
            sdk: 2,
          },
        },
        permit(future),
        "",
      );

      expectNoActivationMarker(existsSync(marker), false);

      expectApprovedEcho(Result.getOrThrow(runExtension(snapshot, script, grant, "ok")), "ok");

      runExtension(snapshot, script, undefined, "");

      expectSingleActivation(readFileSync(marker, "utf8"), "x");
    } finally {
      rmSync(dir, {
        recursive: true,
        force: true,
      });
    }
  },
);

/** Missing approval, lock mismatch, and SDK incompatibility leave no activation file. */
function expectNoActivationMarker(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** The approved script returns its input unchanged. */
function expectApprovedEcho(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** The denied retry leaves exactly one activation mark in the file. */
function expectSingleActivation(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

test(
  "reject floating versions and ill-formed source before locking",
  /** Floating versions and malformed Unicode prevent extension locking. */
  function rejectInvalidLockInputs() {
    expectFloatingVersionRejected(
      lockExtension({
        ...candidate,
        manifest: {
          ...manifest,
          version: "latest",
        },
      }),
      {
        failure: "InvalidSource",
      },
    );

    expectUnpairedSurrogateRejected(
      lockExtension({
        manifest,
        source: "\ud800",
      }),
      {
        failure: "InvalidSource",
      },
    );
  },
);

/** The latest version tag triggers an invalid source failure. */
function expectFloatingVersionRejected(
  observed: Result.Result<unknown, unknown>,
  expected: object,
) {
  expect(observed).toMatchObject(expected);
}

/** An unpaired high surrogate triggers an invalid source failure. */
function expectUnpairedSurrogateRejected(
  observed: Result.Result<unknown, unknown>,
  expected: object,
) {
  expect(observed).toMatchObject(expected);
}
