import { expect, it } from "vitest";
import { commandDigest, jsonDigest, sha256 } from "./digest.ts";
import { thrownBy } from "./failure-fixture.ts";

it.each<[string, Parameters<typeof sha256>[0], string]>([
  ["empty text", "", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
  ["ASCII text", "abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
  [
    "a view into a larger buffer",
    new Uint8Array([0x00, 0x61, 0x62, 0x63, 0x00]).subarray(1, 4),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  ],
  // NIST CAVP SHA256ShortMsg, Len = 8. A lone 0xd3 byte is not valid UTF-8.
  [
    "a byte that is not valid UTF-8",
    new Uint8Array([0xd3]),
    "28969cdfa74a12c82f3bad960b0b000aca2ac329deea5c2328ebc6f2ba9802c1",
  ],
])(
  "matches the known SHA-256 vector for %s",
  /** Hash one published input and compare the lowercase hex text. */
  function verifyKnownVector(_label, input, expected) {
    const digest = sha256(input);

    expectDigest(digest, expected);
  },
);

/** The digest equals the expected lowercase hex text. */
function expectDigest(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

it(
  "hashes non-ASCII text as its UTF-8 bytes",
  /** Text outside ASCII and its hand-encoded bytes share one digest. */
  function verifyUtf8Encoding() {
    const fromText = sha256("\u00e9\u5951");

    const fromBytes = sha256(new Uint8Array([0xc3, 0xa9, 0xe5, 0xa5, 0x91]));

    expectDigest(fromText, fromBytes);
  },
);

it(
  "hashes text without normalizing or trimming it",
  /** A decomposed character and the spaces around it keep their original bytes. */
  function verifyUnchangedText() {
    const fromText = sha256(" e\u0301 ");

    const fromBytes = sha256(new Uint8Array([0x20, 0x65, 0xcc, 0x81, 0x20]));

    expectDigest(fromText, fromBytes);
  },
);

it(
  "keeps the existing property order in JSON digests",
  /** Two property orders hash as two different JSON texts. */
  function verifyPropertyOrder() {
    const forward = jsonDigest({
      b: 1,
      a: 2,
    });

    const reversed = jsonDigest({
      a: 2,
      b: 1,
    });

    expectDigests([forward, reversed], [sha256('{"b":1,"a":2}'), sha256('{"a":2,"b":1}')]);
  },
);

/** Every digest matches the expected digest at the same position. */
function expectDigests(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toEqual(expected);
}

it(
  "propagates a JSON serialization failure",
  /** A serialization error reaches the caller unchanged. */
  function verifySerializationFailure() {
    const failure = new Error("serialization failed");

    /** Fail serialization with one identifiable error. */
    function refuseSerialization(): never {
      throw failure;
    }

    /** Hash the value that refuses serialization. */
    function hashRefusingValue() {
      return jsonDigest({
        toJSON: refuseSerialization,
      });
    }

    const thrown = thrownBy(hashRefusingValue);

    expectSameFailure(thrown, failure);
  },
);

/** The serialization error escapes as the same object. */
function expectSameFailure(observed: unknown, expected: Error) {
  expect(observed).toBe(expected);
}

it(
  "keeps the stored v1 command format across property orders",
  /** Reordered commands share the sorted-key digest, while a changed value does not. */
  function verifyCommandFormat() {
    const original = commandDigest({
      requester: "operator",
      requestId: "request-1",
      attempt: 2,
    });

    const reordered = commandDigest({
      requestId: "request-1",
      attempt: 2,
      requester: "operator",
    });

    const changed = commandDigest({
      requester: "operator",
      requestId: "request-1",
      attempt: 3,
    });

    // Stored v1 rows use code unit key order: "requestId" sorts before "requester".
    const stored = sha256('{"attempt":2,"requestId":"request-1","requester":"operator"}');

    expectDigests(
      [original, reordered, changed],
      [stored, stored, sha256('{"attempt":3,"requestId":"request-1","requester":"operator"}')],
    );
  },
);

it(
  "matches a v1 command digest computed outside the module",
  /** A command with non-ASCII text keeps the digest of its sorted UTF-8 JSON. */
  function verifyIndependentDigest() {
    const digest = commandDigest({
      requester: "operator",
      note: "\u00e9\u5951",
    });

    // From shasum over the UTF-8 JSON text. A literal, since other cases use the module's sha256.
    expectDigest(digest, "a025238ac27bfa1e3c67ad96e763816bdd49e63e7cf8ea1182a7552083eb48af");
  },
);

it(
  "keeps null and falsy command values and omits undefined ones",
  /** Null, false, zero and empty text keep their keys, while an undefined value leaves none. */
  function verifyRetainedAndOmittedValues() {
    const digest = commandDigest({
      b: null,
      a: true,
      c: undefined,
      d: false,
      e: 0,
      f: "",
    });

    expectDigest(digest, sha256('{"a":true,"b":null,"d":false,"e":0,"f":""}'));
  },
);

it(
  "keeps the order and the elements of a command list",
  /** Object keys are sorted, while list elements keep their order, so two orders differ. */
  function verifyListOrder() {
    const forward = commandDigest({
      requestId: "request-1",
      inputs: ["b", "a", "b"],
    });

    const reversed = commandDigest({
      inputs: ["a", "b", "b"],
      requestId: "request-1",
    });

    expectDigests(
      [forward, reversed],
      [
        sha256('{"inputs":["b","a","b"],"requestId":"request-1"}'),
        sha256('{"inputs":["a","b","b"],"requestId":"request-1"}'),
      ],
    );
  },
);
