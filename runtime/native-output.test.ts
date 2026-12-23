import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, openSync } from "node:fs";
import {
  link,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { inspect } from "node:util";
import { Effect, Result } from "effect";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  createRegistry,
  recallBinding,
  resolveBinding,
  type Place,
  type Registration,
} from "./adapters.ts";
import {
  isOutsideRoot,
  openCodeOutputs,
  orcaOutputs,
  outputContract,
  OutputRefused,
  readRootedFile,
  type NativeBytes,
  type OutputClaim,
  type OutputReader,
  type OutputType,
} from "./native-output.ts";

/** Hold one complete image of a single pixel, ending with its IEND chunk. */
const image = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

/** Hold one complete JSON document. */
const json = Buffer.from('{"status":"passed"}\n');

/** Hold the plain text that most cases claim. */
const text = Buffer.from("two tests passed\n");

/** Hold other text of exactly the same length. */
const otherText = Buffer.from("two tests failed\n");

/** Contain the root and everything a case places beside it. */
let base = "";

/** Name the canonical directory that claims are read below. */
let root = "";

/** Remember the named pipes of the current case. */
const pipes: string[] = [];

beforeEach(
  /** Give each case its own canonical directory, because macOS links the temporary directory. */
  async function createRoot() {
    base = await realpath(await mkdtemp(join(tmpdir(), "tessera-output-")));

    root = join(base, "root");

    await mkdir(root);
  },
);

afterEach(
  /** Free any reader still waiting on a pipe, then remove the case's files. */
  async function removeRoot() {
    for (const pipe of pipes.splice(0)) {
      releasePipe(pipe);
    }

    await rm(base, {
      recursive: true,
      force: true,
    });
  },
);

/** Give a reader blocked on the pipe its end of file, so that a faulty read cannot hang the run. */
function releasePipe(path: string) {
  /** Open and close the writing end without waiting for a reader. */
  function openWriter() {
    closeSync(openSync(path, constants.O_WRONLY | constants.O_NONBLOCK));
  }

  // Opening fails when no reader waits, which is the expected case.
  Result.try(openWriter);
}

/** Compute the lowercase SHA-256 hex digest of the content. */
function sha256(content: Uint8Array) {
  return createHash("sha256").update(content).digest("hex");
}

/** Build the truthful claim for a file with this content. */
function claimFor(path: string, content: Uint8Array, type: OutputType): OutputClaim {
  return {
    path,
    size: content.byteLength,
    digest: sha256(content),
    type,
  };
}

/** Write a file below the root and return its truthful claim. */
async function writeClaimed(path: string, content: Uint8Array, type: OutputType) {
  const target = join(root, path);

  await mkdir(dirname(target), {
    recursive: true,
  });

  await writeFile(target, content);

  return claimFor(path, content, type);
}

/** Run one read at the test's edge and keep its typed outcome. */
function attempt(read: Effect.Effect<NativeBytes, OutputRefused>) {
  return Effect.runPromise(Effect.result(read));
}

/** Reduce an outcome to the delivered bytes and facts, or to the refusal reason alone. */
function summarize(outcome: Result.Result<NativeBytes, OutputRefused>) {
  if (Result.isFailure(outcome)) {
    return {
      refused: outcome.failure.reason,
    };
  }

  const { bytes, size, digest, type } = outcome.success;

  return {
    bytes: Buffer.from(bytes),
    size,
    digest,
    type,
  };
}

/** Read one claim below the directory and summarize what came back. */
async function outcomeOf(
  directory: string,
  claim: unknown,
  options?: Parameters<typeof readRootedFile>[2],
) {
  return summarize(await attempt(readRootedFile(directory, claim, options)));
}

/** Describe the summary of a successful read of this content. */
function delivered(content: Uint8Array, type: OutputType) {
  return {
    bytes: Buffer.from(content),
    size: content.byteLength,
    digest: sha256(content),
    type,
  };
}

/** Describe the summary of a refusal, which carries no bytes. */
function refused(reason: OutputRefused["reason"]) {
  return {
    refused: reason,
  };
}

/** A read returns exactly the described bytes and facts, or exactly the described refusal. */
function expectOutcome(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

test.each<{
  /** Name the file's kind in the case title. */
  readonly kind: string;
  /** Place the file at this path below the root. */
  readonly path: string;
  /** Fill the file with these bytes. */
  readonly content: Buffer;
  /** Claim this media type. */
  readonly type: OutputType;
}>([
  {
    kind: "a PNG",
    path: "screen.png",
    content: image,
    type: "image/png",
  },
  {
    kind: "a JSON file",
    path: "report.json",
    content: json,
    type: "application/json",
  },
  {
    kind: "a text file",
    path: "report.txt",
    content: text,
    type: "text/plain",
  },
  {
    kind: "a nested file",
    path: "logs/unit/report.txt",
    content: text,
    type: "text/plain",
  },
  {
    kind: "HTML claimed as text",
    path: "report.html",
    content: Buffer.from("<!doctype html><p>passed</p>\n"),
    type: "text/plain",
  },
  {
    kind: "a diff claimed as text",
    path: "change.diff",
    content: Buffer.from("--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+new\n"),
    type: "text/plain",
  },
])(
  "returns the exact bytes and facts of $kind",
  /** A truthful claim yields the file's bytes, size, digest and type. */
  async function returnClaimedFile({ path, content, type }) {
    const claim = await writeClaimed(path, content, type);

    expectOutcome(await outcomeOf(root, claim), delivered(content, type));
  },
);

/** Stand for a producer that made no claim. */
function omitClaim() {
  return undefined;
}

/** Extend the claim with a field its shape does not declare. */
function addUnknownField(claim: OutputClaim) {
  return {
    ...claim,
    verified: true,
  };
}

/** Claim an impossible length. */
function claimNegativeSize(claim: OutputClaim) {
  return {
    ...claim,
    size: -1,
  };
}

/** Write the correct digest in upper case. */
function capitalizeDigest(claim: OutputClaim) {
  return {
    ...claim,
    digest: claim.digest.toUpperCase(),
  };
}

test.each<{
  /** Name the fault in the case title. */
  readonly fault: string;
  /** Turn the truthful claim into the faulty one. */
  readonly spoil: (claim: OutputClaim) => unknown;
}>([
  {
    fault: "a missing claim",
    spoil: omitClaim,
  },
  {
    fault: "an unknown field",
    spoil: addUnknownField,
  },
  {
    fault: "a negative size",
    spoil: claimNegativeSize,
  },
  {
    fault: "an upper-case digest",
    spoil: capitalizeDigest,
  },
])(
  "refuses $fault as Unclaimed",
  /** Only a well-formed claim opens the file that the same facts otherwise read. */
  async function refuseMalformedClaim({ spoil }) {
    const claim = await writeClaimed("report.txt", text, "text/plain");

    expectOutcome(await outcomeOf(root, claim), delivered(text, "text/plain"));

    expectOutcome(await outcomeOf(root, spoil(claim)), refused("Unclaimed"));
  },
);

/** Pair the directory and claimed path of one read. */
type Address = {
  /** Read below this directory. */
  readonly directory: string;

  /** Claim the file at this path. */
  readonly path: string;
};

/** Name the readable file by its absolute path. */
async function byAbsolutePath(): Promise<Address> {
  return {
    directory: root,
    path: join(root, "report.txt"),
  };
}

/** Reach the readable file through a parent segment that stays inside the root. */
async function throughParentSegment(): Promise<Address> {
  await mkdir(join(root, "logs"));

  // Joining would remove the segment that the case is about.
  return {
    directory: root,
    path: "logs/../report.txt",
  };
}

/** Claim no path at all. */
async function byEmptyPath(): Promise<Address> {
  return {
    directory: root,
    path: "",
  };
}

/** Read below a symbolic link that points at the root. */
async function throughLinkedRoot(): Promise<Address> {
  const alias = join(base, "alias");

  await symlink(root, alias);

  return {
    directory: alias,
    path: "report.txt",
  };
}

test.each<{
  /** Name the fault in the case title. */
  readonly fault: string;
  /** Arrange the faulty way to reach the same readable file. */
  readonly address: () => Promise<Address>;
}>([
  {
    fault: "an absolute path",
    address: byAbsolutePath,
  },
  {
    fault: "a parent segment in the path",
    address: throughParentSegment,
  },
  {
    fault: "an empty path",
    address: byEmptyPath,
  },
  {
    fault: "a root that is a symbolic link",
    address: throughLinkedRoot,
  },
])(
  "refuses $fault as Outside",
  /** The file is readable through its canonical address, so only the address rule can refuse it. */
  async function refuseNonCanonicalAddress({ address }) {
    const claim = await writeClaimed("report.txt", text, "text/plain");

    expectOutcome(await outcomeOf(root, claim), delivered(text, "text/plain"));

    const { directory, path } = await address();

    const redirected = {
      ...claim,
      path,
    };

    expectOutcome(await outcomeOf(directory, redirected), refused("Outside"));
  },
);

/** Decide each claimed path below the Windows root `C:\work` by Windows rules. */
function judgeWindowsPaths(paths: readonly string[]) {
  /** Keep the path beside its decision, so that a failure names it. */
  function judgeWindowsPath(path: string) {
    return {
      path,
      outside: isOutsideRoot("C:\\work", path, win32),
    };
  }

  return paths.map(judgeWindowsPath);
}

/** Describe the same decision for each path. */
function decidedAs(paths: readonly string[], outside: boolean) {
  /** Pair the path with the shared decision. */
  function decidePath(path: string) {
    return {
      path,
      outside,
    };
  }

  return paths.map(decidePath);
}

/** Each path is decided as stated. */
function expectDecisions(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

test(
  "keeps a Windows path that leaves the root outside",
  /** Separators, drive letters and the root itself are judged by the rules of Windows. */
  function judgeByWindowsRules() {
    const leaving = [
      "..\\other\\report.json",
      "logs\\..\\..\\report.json",
      "D:report.json",
      "D:\\other\\report.json",
      "\\other\\report.json",
      ".",
    ];

    const inside = ["logs\\report.json", "logs/report.json"];

    expectDecisions(judgeWindowsPaths(leaving), decidedAs(leaving, true));

    expectDecisions(judgeWindowsPaths(inside), decidedAs(inside, false));
  },
);

/** Move the file aside and leave a symbolic link under its name. */
async function linkFile() {
  const target = join(root, "logs", "report.txt");

  const moved = join(root, "logs", "original.txt");

  await rename(target, moved);

  await symlink(moved, target);
}

/** Move the parent directory out of the root and leave a symbolic link to it. */
async function linkParentOutside() {
  const parent = join(root, "logs");

  const outside = join(base, "outside");

  await rename(parent, outside);

  await symlink(outside, parent);
}

/** Give the file a second name outside the root. */
async function addHardLink() {
  await link(join(root, "logs", "report.txt"), join(base, "second.txt"));
}

test.each<{
  /** Name the fault in the case title. */
  readonly fault: string;
  /** Introduce the link after the plain file was read. */
  readonly introduce: () => Promise<void>;
}>([
  {
    fault: "a symbolic link as the file",
    introduce: linkFile,
  },
  {
    fault: "a symbolic link as a parent that leads out of the root",
    introduce: linkParentOutside,
  },
  {
    fault: "a file with a second hard link",
    introduce: addHardLink,
  },
])(
  "refuses $fault as Link",
  /** The same claim reads the plain file and is refused once a link is involved. */
  async function refuseLinkedFile({ introduce }) {
    const claim = await writeClaimed("logs/report.txt", text, "text/plain");

    expectOutcome(await outcomeOf(root, claim), delivered(text, "text/plain"));

    await introduce();

    expectOutcome(await outcomeOf(root, claim), refused("Link"));
  },
);

test(
  "refuses a missing file as Unavailable",
  /** The claim reads the file while it exists and names nothing after its removal. */
  async function refuseMissingFile() {
    const claim = await writeClaimed("report.txt", text, "text/plain");

    expectOutcome(await outcomeOf(root, claim), delivered(text, "text/plain"));

    await rm(join(root, "report.txt"));

    expectOutcome(await outcomeOf(root, claim), refused("Unavailable"));
  },
);

/** Put a directory where the file was. */
async function replaceWithDirectory(path: string) {
  await rm(path);

  await mkdir(path);
}

/** Put a named pipe without a writer where the file was. */
async function replaceWithPipe(path: string) {
  await rm(path);

  execFileSync("mkfifo", [path]);

  pipes.push(path);
}

test.each<{
  /** Name the fault in the case title. */
  readonly fault: string;
  /** Replace the file at this path. */
  readonly replace: (path: string) => Promise<void>;
}>([
  {
    fault: "a directory",
    replace: replaceWithDirectory,
  },
  {
    fault: "a named pipe, without blocking,",
    replace: replaceWithPipe,
  },
])(
  "refuses $fault as Unsupported",
  /** Only a regular file is read, and opening anything else returns at once. */
  async function refuseIrregularFile({ replace }) {
    const claim = await writeClaimed("report.txt", text, "text/plain");

    expectOutcome(await outcomeOf(root, claim), delivered(text, "text/plain"));

    await replace(join(root, "report.txt"));

    expectOutcome(await outcomeOf(root, claim), refused("Unsupported"));
  },
);

/** Pair file content with the type claimed for it. */
type Sample = {
  /** Fill the file with these bytes. */
  readonly content: Buffer;

  /** Claim this media type. */
  readonly type: OutputType;
};

test.each<{
  /** Name the fault in the case title. */
  readonly fault: string;
  /** Read this sample successfully first. */
  readonly sound: Sample;
  /** Require a refusal for this sample. */
  readonly faulty: Sample;
}>([
  {
    fault: "text claimed as PNG",
    sound: {
      content: text,
      type: "text/plain",
    },
    faulty: {
      content: text,
      type: "image/png",
    },
  },
  {
    fault: "broken JSON",
    sound: {
      content: json,
      type: "application/json",
    },
    faulty: {
      content: json.subarray(0, 10),
      type: "application/json",
    },
  },
  {
    fault: "a PNG without its IEND chunk",
    sound: {
      content: image,
      type: "image/png",
    },
    faulty: {
      // The end chunk always takes the last twelve bytes.
      content: image.subarray(0, -12),
      type: "image/png",
    },
  },
  {
    fault: "text with a NUL byte",
    sound: {
      content: text,
      type: "text/plain",
    },
    faulty: {
      content: Buffer.from("two\0tests\n"),
      type: "text/plain",
    },
  },
  {
    fault: "text with invalid UTF-8",
    sound: {
      content: text,
      type: "text/plain",
    },
    faulty: {
      content: Buffer.from([0x74, 0xff, 0xfe, 0x0a]),
      type: "text/plain",
    },
  },
])(
  "refuses $fault as Unsupported",
  /** Size and digest are truthful for both samples, so only the content can refuse the second. */
  async function refuseContentOfAnotherType({ sound, faulty }) {
    const soundClaim = await writeClaimed("output", sound.content, sound.type);

    expectOutcome(await outcomeOf(root, soundClaim), delivered(sound.content, sound.type));

    const faultyClaim = await writeClaimed("output", faulty.content, faulty.type);

    expectOutcome(await outcomeOf(root, faultyClaim), refused("Unsupported"));
  },
);

test(
  "accepts a file of exactly the limit and refuses a larger one as TooLarge",
  /** The limit includes its own value and rejects one byte more. */
  async function enforceSizeLimit() {
    const options = {
      limit: text.byteLength,
    };

    const exact = await writeClaimed("exact.txt", text, "text/plain");

    expectOutcome(await outcomeOf(root, exact, options), delivered(text, "text/plain"));

    const longer = Buffer.concat([text, Buffer.from("!")]);

    const above = await writeClaimed("above.txt", longer, "text/plain");

    expectOutcome(await outcomeOf(root, above, options), refused("TooLarge"));
  },
);

test(
  "reads a file of exactly 5 MiB and refuses a claim of one byte more as TooLarge by default",
  /** Without a limit of its own, a caller gets the default limit of 5 MiB. */
  async function enforceDefaultSizeLimit() {
    const largest = Buffer.alloc(5 * 2 ** 20, "a");

    const exact = await writeClaimed("exact.txt", largest, "text/plain");

    expectOutcome(await outcomeOf(root, exact), delivered(largest, "text/plain"));

    const above = {
      ...exact,
      size: largest.byteLength + 1,
    };

    expectOutcome(await outcomeOf(root, above), refused("TooLarge"));
  },
);

test.each<{
  /** Name the fault in the case title. */
  readonly fault: string;
  /** Leave these bytes on disk under the unchanged claim. */
  readonly onDisk: Buffer;
  /** Require this refusal. */
  readonly reason: OutputRefused["reason"];
}>([
  {
    fault: "a file shorter than claimed",
    onDisk: text.subarray(0, 4),
    reason: "Incomplete",
  },
  {
    fault: "other bytes of the claimed size",
    onDisk: otherText,
    reason: "Changed",
  },
  {
    fault: "a file longer than claimed",
    onDisk: Buffer.concat([text, text]),
    reason: "Changed",
  },
])(
  "refuses $fault as $reason",
  /** The claim reads the file it describes and no other content under that name. */
  async function refuseUnclaimedContent({ onDisk, reason }) {
    const claim = await writeClaimed("report.txt", text, "text/plain");

    expectOutcome(await outcomeOf(root, claim), delivered(text, "text/plain"));

    await writeFile(join(root, "report.txt"), onDisk);

    expectOutcome(await outcomeOf(root, claim), refused(reason));
  },
);

/** Exchange the path for another file with identical content, so that only its identity differs. */
async function exchangeFile(path: string) {
  const other = join(base, "other.txt");

  await writeFile(other, text);

  await rename(other, path);
}

/** Shorten the open file. */
async function cutFile(path: string) {
  await truncate(path, 4);
}

/** Rewrite the open file in place without changing its length. */
async function overwriteFile(path: string) {
  await writeFile(path, otherText, {
    flag: "r+",
  });
}

test.each<{
  /** Name the fault in the case title. */
  readonly fault: string;
  /** Disturb the file at this path once it is open. */
  readonly disturb: (path: string) => Promise<void>;
  /** Require this refusal. */
  readonly reason: OutputRefused["reason"];
}>([
  {
    fault: "a path exchanged for another file",
    disturb: exchangeFile,
    reason: "Replaced",
  },
  {
    fault: "an open file cut short",
    disturb: cutFile,
    reason: "Incomplete",
  },
  {
    fault: "an open file overwritten in place",
    disturb: overwriteFile,
    reason: "Changed",
  },
])(
  "refuses $fault during the read as $reason",
  /** The undisturbed read succeeds, and the same read is refused when the file moves under it. */
  async function refuseDisturbedRead({ disturb, reason }) {
    const claim = await writeClaimed("report.txt", text, "text/plain");

    expectOutcome(await outcomeOf(root, claim), delivered(text, "text/plain"));

    /** Apply the case's disturbance between opening and reading. */
    function afterOpen() {
      return disturb(join(root, "report.txt"));
    }

    const options = {
      afterOpen,
    };

    expectOutcome(await outcomeOf(root, claim, options), refused(reason));
  },
);

test(
  "refuses a file whose parent directory becomes a link during the read as Link",
  /** The path still reaches the opened file, so only its parent shows the exchange. */
  async function refuseExchangedParent() {
    const claim = await writeClaimed("logs/report.txt", text, "text/plain");

    expectOutcome(await outcomeOf(root, claim), delivered(text, "text/plain"));

    const options = {
      afterOpen: linkParentOutside,
    };

    expectOutcome(await outcomeOf(root, claim, options), refused("Link"));
  },
);

test(
  "reads only the file of the given root when two roots share a file name",
  /** A claim from one root cannot obtain or accept the other root's file. */
  async function separateRoots() {
    const first = Buffer.from("first work\n");

    const second = Buffer.from("other work\n");

    const secondRoot = join(base, "second");

    await mkdir(secondRoot);

    await writeFile(join(secondRoot, "report.txt"), second);

    const firstClaim = await writeClaimed("report.txt", first, "text/plain");

    const secondClaim = claimFor("report.txt", second, "text/plain");

    expectOutcome(await outcomeOf(root, firstClaim), delivered(first, "text/plain"));

    expectOutcome(await outcomeOf(secondRoot, secondClaim), delivered(second, "text/plain"));

    expectOutcome(await outcomeOf(secondRoot, firstClaim), refused("Changed"));

    expectOutcome(await outcomeOf(root, secondClaim), refused("Changed"));
  },
);

/** Hold JSON whose value and file name must never appear in a refusal. */
const secret = Buffer.from('{"note":"private-content"}');

/** Name the file that holds the secret. */
const secretPath = "secret-report.json";

/** Remove the file that holds the secret. */
async function removeSecret(): Promise<OutputClaim> {
  await rm(join(root, secretPath));

  return claimFor(secretPath, secret, "application/json");
}

/** Leave the secret incomplete, with a truthful claim for the broken bytes. */
function breakSecret() {
  return writeClaimed(secretPath, secret.subarray(0, -1), "application/json");
}

/** Change the secret's bytes under the original claim. */
async function alterSecret(): Promise<OutputClaim> {
  await writeFile(join(root, secretPath), Buffer.from('{"note":"private-CONTENT"}'));

  return claimFor(secretPath, secret, "application/json");
}

/** Move the secret aside and leave a symbolic link under its name. */
async function linkSecret(): Promise<OutputClaim> {
  const target = join(root, secretPath);

  const moved = join(root, "moved.json");

  await rename(target, moved);

  await symlink(moved, target);

  return claimFor(secretPath, secret, "application/json");
}

/** The read is refused, and neither form of its error mentions any of the private values. */
function expectPrivateRefusal(
  observed: Result.Result<NativeBytes, OutputRefused>,
  hidden: readonly string[],
) {
  expect(Result.isFailure(observed)).toBe(true);

  const error = Result.isFailure(observed) ? observed.failure : undefined;

  const serialized = [
    JSON.stringify(error),
    inspect(error, {
      depth: Infinity,
    }),
  ].join("\n");

  for (const value of hidden) {
    expect(serialized).not.toContain(value);
  }
}

test.each<{
  /** Name the fault in the case title. */
  readonly fault: string;
  /** Introduce the fault and return the claim to read with. */
  readonly introduce: () => Promise<OutputClaim>;
}>([
  {
    fault: "a missing file",
    introduce: removeSecret,
  },
  {
    fault: "broken content",
    introduce: breakSecret,
  },
  {
    fault: "changed bytes",
    introduce: alterSecret,
  },
  {
    fault: "a symbolic link",
    introduce: linkSecret,
  },
])(
  "keeps the path, root and content out of the refusal for $fault",
  /** A refusal exposes its category without any detail of the file. */
  async function hideDetails({ introduce }) {
    const claim = await writeClaimed(secretPath, secret, "application/json");

    expectOutcome(await outcomeOf(root, claim), delivered(secret, "application/json"));

    const faulty = await introduce();

    expectPrivateRefusal(await attempt(readRootedFile(root, faulty)), [
      base,
      "secret-report",
      "private-",
    ]);
  },
);

/** Register a test reader that declares the same support as the shipped ones. */
function testReader(adapter: string, read: OutputReader["read"]): Registration<OutputReader> {
  return {
    adapter,
    contract: outputContract,
    support: {
      capabilities: ["readOutput"],
      unverified: [],
      preparation: "unsafe",
    },

    /** List nothing, because no service is configured. */
    identity: () => [],

    implementation: {
      read,
    },
  };
}

/** Read below the assigned directory, as a third adapter would. */
function readControlled({ directory }: Place, claim: unknown) {
  return readRootedFile(directory, claim);
}

/** Refuse every claim, as a reader whose source broke off would. */
function readNothing() {
  return Effect.fail(
    new OutputRefused({
      reason: "Incomplete",
    }),
  );
}

/** List the readers that must give equal results. */
const readers = [openCodeOutputs, orcaOutputs, testReader("controlled", readControlled)];

/** Read the claim through the reader that a binding selects under this adapter name. */
async function readThrough(adapter: string, claim: OutputClaim) {
  const registry = Result.getOrThrow(
    createRegistry([...readers, testReader("failing", readNothing)]),
  );

  const place = {
    directory: root,
    workspace: "lease-1",
  };

  const binding = Result.getOrThrow(
    resolveBinding(
      registry,
      {
        stage: "collect",
        contract: outputContract,
        explicit: {
          adapter,
          from: ["stages.collect.adapter"],
        },
        required: ["readOutput"],
        optional: [],
      },
      place,
    ),
  );

  const registration = Result.getOrThrow(recallBinding(registry, binding, place));

  return {
    adapter: registration.adapter,
    outcome: summarize(await attempt(registration.implementation.read(place, claim))),
  };
}

/** Read the claim through each reader that must agree. */
function readThroughEvery(claim: OutputClaim) {
  /** Select this reader by its adapter name and read. */
  function readSelected({ adapter }: Registration<OutputReader>) {
    return readThrough(adapter, claim);
  }

  return Promise.all(readers.map(readSelected));
}

/** Describe one identical outcome under each reader's own name. */
function fromEveryReader(outcome: object) {
  /** Pair the reader's name with the shared outcome. */
  function fromReader({ adapter }: Registration<OutputReader>) {
    return {
      adapter,
      outcome,
    };
  }

  return readers.map(fromReader);
}

/** Leave the claimed file as it is. */
async function keepFile() {}

/** Remove the claimed file. */
async function removeReport() {
  await rm(join(root, "report.txt"));
}

/** Leave only the start of the claimed file. */
async function shortenReport() {
  await truncate(join(root, "report.txt"), 4);
}

test.each<{
  /** Name the file's state in the case title. */
  readonly state: string;
  /** Bring the file into that state. */
  readonly arrange: () => Promise<void>;
  /** Require this outcome from every reader. */
  readonly expected: object;
}>([
  {
    state: "a whole file",
    arrange: keepFile,
    expected: delivered(text, "text/plain"),
  },
  {
    state: "a missing file",
    arrange: removeReport,
    expected: refused("Unavailable"),
  },
  {
    state: "a shortened file",
    arrange: shortenReport,
    expected: refused("Incomplete"),
  },
])(
  "gives the same outcome through every selected reader for $state",
  /** Adapters differ only in name, both before and after the file changes. */
  async function agreeAcrossReaders({ arrange, expected }) {
    const claim = await writeClaimed("report.txt", text, "text/plain");

    expectOutcome(await readThroughEvery(claim), fromEveryReader(delivered(text, "text/plain")));

    await arrange();

    expectOutcome(await readThroughEvery(claim), fromEveryReader(expected));
  },
);

test(
  "returns the selected reader's refusal and no bytes after the producer reported success",
  /** A working reader for the same file never substitutes for the failing one. */
  async function keepSelectedRefusal() {
    const claim = await writeClaimed("report.txt", text, "text/plain");

    expectOutcome(await readThrough("opencode", claim), {
      adapter: "opencode",
      outcome: delivered(text, "text/plain"),
    });

    expectOutcome(await readThrough("failing", claim), {
      adapter: "failing",
      outcome: refused("Incomplete"),
    });
  },
);
