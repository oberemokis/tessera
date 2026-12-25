import { type ClientRequest, type IncomingMessage, request } from "node:http";
import { crc32, deflateSync } from "node:zlib";
import { Effect, Schedule, type Scope } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import { bearer } from "./api/local-fixture.ts";
import type { LocalServer } from "./api/local-server.ts";
import { sha256 } from "./digest.ts";
import { initial, listen, owner, sessionGrant, setup, start } from "./local-api-fixture.ts";
import type { ClientSession } from "./local-api.ts";
import { collectArtifacts, setReader, storeArtifact } from "./state/postgres-artifacts.ts";
import { type DatabaseFixture, postgresSuite } from "./state/postgres-fixture.ts";

const imageLimit = 3_932_160;

const documentLimit = 10_485_760;

const commandLimit = 65_536;

const png = "image/png";

const jpeg = "image/jpeg";

const pdf = "application/pdf";

/** Encode an unsigned number in four big-endian bytes. */
function uint32(value: number) {
  const bytes = Buffer.alloc(4);

  bytes.writeUInt32BE(value);

  return bytes;
}

/** Frame PNG chunk data with its length, name and CRC. */
function chunk(name: string, data: Uint8Array) {
  const body = Buffer.concat([Buffer.from(name), data]);

  return Buffer.concat([uint32(data.length), body, uint32(crc32(body))]);
}

/** Build a complete 8-bit grayscale PNG, with an optional private chunk. */
function picture(width = 4, height = 3, padding: Buffer[] = []) {
  const header = Buffer.concat([uint32(width), uint32(height), Buffer.from([8, 0, 0, 0, 0])]);

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    ...padding,
    chunk("IDAT", deflateSync(Buffer.alloc((width + 1) * height))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Build a PNG of an exact size. A chunk adds 12 bytes of framing to its data. */
function pictureOfSize(size: number) {
  const padding = chunk("paDd", Buffer.alloc(size - picture().length - 12));

  return picture(4, 3, [padding]);
}

/** Build a complete 4 by 3 JPEG: start, frame, scan and end. */
function photo() {
  return Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x03, 0x00, 0x04, 0x01, 0x01, 0x11, 0x00, 0xff,
    0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x12, 0x34, 0xff, 0xd9,
  ]);
}

/** Build a complete one-page PDF. The extra text lands before the trailer. */
function document(extra = "") {
  return Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Type /Page >>\nendobj\n${extra}startxref\n9\n%%EOF\n`);
}

/** Pad a PDF with one comment line up to an exact size. */
function documentOfSize(size: number) {
  // The comment sign and its line break take two bytes.
  const padding = "x".repeat(size - document().length - 2);

  return document(`%${padding}\n`);
}

/** Select what one HTTP request sends. */
type Sent = {
  /** Supply the route relative to the listener origin. */
  readonly target: string;

  /** Supply the body. A request without one is a GET. */
  readonly body?: Uint8Array<ArrayBuffer> | string;

  /** Declare the media type of the body. */
  readonly type?: string;

  /** Send no credential at all. */
  readonly anonymous?: boolean;
};

/** Capture the exact HTTP status and body of one request. */
function send(server: LocalServer, { target, body, type, anonymous }: Sent) {
  /** Read the unparsed reply exactly once. */
  async function exchange() {
    const headers = new Headers({
      "content-type": type ?? "application/json",
    });

    if (!anonymous) {
      headers.set("authorization", bearer(server));
    }

    const response = await fetch(server.origin + target, {
      method: body === undefined ? "GET" : "POST",
      headers,
      body: body ?? null,
    });

    return {
      status: response.status,
      text: await response.text(),
    };
  }

  return Effect.promise(exchange);
}

/** The unparsed reply of one request. */
type Reply = Effect.Success<ReturnType<typeof send>>;

/** Name the import route of one project and claimed type. */
function importTarget(type: string, projectId: string = owner.projectId) {
  return `/v1/projects/${projectId}/inputs?type=${encodeURIComponent(type)}`;
}

/** Describe one import. The bytes are copied into a buffer that `fetch` accepts. */
function importRequest(bytes: Buffer, type: string, projectId?: string) {
  return {
    target: importTarget(type, projectId),
    body: new Uint8Array(bytes),
    type: "application/octet-stream",
  };
}

/** Import bytes as the session actor. */
function upload(server: LocalServer, bytes: Buffer, type: string) {
  return send(server, importRequest(bytes, type));
}

/** Name one stored artifact with its content. */
type Stored = {
  /** Name the project that scopes the artifact. */
  readonly projectId: string;

  /** Name the actor who owns it. */
  readonly ownerId: string;

  /** Identify the content. */
  readonly digest: string;

  /** Carry the stored bytes. */
  readonly content: Uint8Array;
};

/** Read every stored artifact in a stable order. */
const storedArtifacts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql<Stored>`select project_id as "projectId",owner_id as "ownerId",digest,content
    from tessera_artifacts order by project_id,owner_id,digest`;
});

/** Count the stored artifacts without loading their bytes. */
const artifactCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* sql<{
    /** Count the rows of every owner and project. */
    total: number;
  }>`select count(*)::int as total from tessera_artifacts`;

  return row?.total;
});

/** Name the reference that an accepted import of these bytes returns. */
function imported(bytes: Buffer, type: string) {
  return {
    ownerId: owner.actorId,
    digest: sha256(bytes),
    type,
    size: bytes.length,
  };
}

/** The import answered with exactly the reference of these bytes. */
function expectImported(reply: Reply, bytes: Buffer, type: string) {
  expect(reply.status).toBe(200);

  expect(JSON.parse(reply.text)).toStrictEqual(imported(bytes, type));
}

/** The number of stored artifacts is exactly this one. */
function expectCount(observed: number | undefined, expected: number) {
  expect(observed).toBe(expected);
}

/** One row holds exactly these bytes for the session actor in the session project. */
function expectStored(rows: readonly Stored[], bytes: Buffer) {
  const digest = sha256(bytes);

  /** Select the row of these bytes. */
  function holdsDigest(row: Stored) {
    return row.digest === digest;
  }

  const matching = rows.filter(holdsDigest);

  expect(matching).toHaveLength(1);

  expect(matching[0]?.ownerId).toBe(owner.actorId);

  expect(matching[0]?.projectId).toBe(owner.projectId);

  expect(Buffer.from(matching[0]?.content ?? []).equals(bytes)).toBe(true);
}

/** Import each media type once, then the same PNG again. */
function* importAcceptedFiles() {
  const api = yield* listen(yield* setup);

  const samples = [
    {
      bytes: picture(),
      type: png,
    },
    {
      bytes: photo(),
      type: jpeg,
    },
    {
      bytes: document(),
      type: pdf,
    },
  ];

  for (const { bytes, type } of samples) {
    const reply = yield* upload(api.server, bytes, type);

    expectImported(reply, bytes, type);

    expectStored(yield* storedArtifacts, bytes);
  }

  const repeated = yield* upload(api.server, picture(), png);

  expectImported(repeated, picture(), png);

  expectCount(yield* artifactCount, samples.length);
}

/** One refused import next to the closest accepted one. */
type Refusal = {
  /** Supply the refused bytes. */
  readonly bytes: Buffer;

  /** Claim this type for the refused bytes. */
  readonly type: string;

  /** Expect this problem name and nothing else. */
  readonly problem: string;

  /** Supply the accepted neighbour. */
  readonly accepted: Buffer;

  /** Claim this type for the neighbour. */
  readonly acceptedType: string;
};

/** Name every refused form of a file. */
function refusals(): readonly Refusal[] {
  const damaged = picture(5, 3);

  damaged.writeUInt8(damaged.readUInt8(damaged.length - 1) ^ 0xff, damaged.length - 1);

  return [
    {
      bytes: picture(),
      type: jpeg,
      problem: "Type",
      accepted: photo(),
      acceptedType: jpeg,
    },
    {
      bytes: Buffer.alloc(0),
      type: png,
      problem: "Type",
      accepted: picture(),
      acceptedType: png,
    },
    {
      bytes: damaged,
      type: png,
      problem: "Damaged",
      accepted: picture(5, 3),
      acceptedType: png,
    },
    {
      bytes: picture(2001, 1),
      type: png,
      problem: "Pixels",
      accepted: picture(2000, 1),
      acceptedType: png,
    },
    {
      bytes: document("trailer\n<< /Encrypt 9 0 R >>\n"),
      type: pdf,
      problem: "Encrypted",
      accepted: document("trailer\n<< /Info 9 0 R >>\n"),
      acceptedType: pdf,
    },
    {
      bytes: pictureOfSize(imageLimit + 1),
      type: png,
      problem: "Size",
      accepted: pictureOfSize(imageLimit),
      acceptedType: png,
    },
  ];
}

/** The import was refused with the problem name alone. */
function expectProblem(reply: Reply, problem: string) {
  expect(reply.status).toBe(422);

  expect(JSON.parse(reply.text)).toStrictEqual({
    input: problem,
  });
}

/** The request was refused by its schema, without a body. */
function expectRejected(reply: Reply) {
  expect(reply).toStrictEqual({
    status: 400,
    text: "",
  });
}

/** Refuse each form, confirm that it stored nothing and accept its neighbour. */
function* refuseUnusableFiles() {
  const api = yield* listen(yield* setup);

  let stored = 0;

  for (const { bytes, type, problem, accepted, acceptedType } of refusals()) {
    const refused = yield* upload(api.server, bytes, type);

    expectProblem(refused, problem);

    expectCount(yield* artifactCount, stored);

    const neighbour = yield* upload(api.server, accepted, acceptedType);

    expectImported(neighbour, accepted, acceptedType);

    stored += 1;
  }

  // A type outside the list never reaches the inspection.
  const unlisted = yield* upload(api.server, picture(7, 7), "image/gif");

  expectRejected(unlisted);

  expectCount(yield* artifactCount, stored);

  const listed = yield* upload(api.server, picture(7, 7), png);

  expectImported(listed, picture(7, 7), png);
}

/** The request was refused for its size, without a body. */
function expectTooLarge(reply: Reply) {
  expect(reply).toStrictEqual({
    status: 413,
    text: "",
  });
}

/** Refuse a body over 10 MiB, accept one at the limit and keep 64 KiB everywhere else. */
function* boundBodySizes() {
  const api = yield* listen(yield* setup);

  const oversized = yield* upload(api.server, documentOfSize(documentLimit + 1), pdf);

  expectTooLarge(oversized);

  expectCount(yield* artifactCount, 0);

  const aboveCommandLimit = documentOfSize(commandLimit + 1);

  const above = yield* upload(api.server, aboveCommandLimit, pdf);

  expectImported(above, aboveCommandLimit, pdf);

  const largest = documentOfSize(documentLimit);

  const atLimit = yield* upload(api.server, largest, pdf);

  expectImported(atLimit, largest, pdf);

  for (const target of ["/v1/start", "/v1/control", "/v1/decisions", "/v1/ci/preview", "/v1/ci"]) {
    const refused = yield* send(api.server, {
      target,
      body: JSON.stringify({
        padding: "x".repeat(commandLimit),
      }),
    });

    expectTooLarge(refused);

    const small = yield* send(api.server, {
      target,
      body: JSON.stringify({
        padding: "x",
      }),
    });

    expectRejected(small);
  }
}

/** Ask the session for every resource as before, except for the import. */
function withImportRight(binding: ClientSession, granted: () => boolean): ClientSession {
  /** Answer the import from the scenario and every other resource from the session. */
  function decide(resource: Parameters<ClientSession["allow"]>[0]) {
    return resource.operation === "importInput" ? granted() : binding.allow(resource);
  }

  return {
    ...binding,
    allow: decide,
  };
}

/** Collect the whole reply of a request that is still being written. */
function replyOf(outgoing: ClientRequest) {
  return new Promise<Reply>(
    /** Settle with the status and body once the response has ended. */
    function collectReply(resolve, reject) {
      outgoing.on("error", reject);

      outgoing.on(
        "response",
        /** Read the body of the response. */
        function readResponse(response: IncomingMessage) {
          const parts: Buffer[] = [];

          response.on(
            "data",
            /** Keep one part of the body. */
            function keepPart(part: Buffer) {
              parts.push(part);
            },
          );

          response.on(
            "end",
            /** Report the whole reply. */
            function reportReply() {
              resolve({
                status: response.statusCode ?? 0,
                text: Buffer.concat(parts).toString(),
              });
            },
          );
        },
      );
    },
  );
}

/** Stop polling once the observation is true. */
function isObserved(observed: boolean) {
  return observed;
}

/**
 * Send half of an import, run the change, then send the rest. The wait for the first question about
 * the right is bounded, because a host can also be asked only after the whole body arrived.
 */
const uploadInTwoParts = Effect.fn(function* (
  server: LocalServer,
  bytes: Buffer,
  asked: () => boolean,
  change: () => void,
) {
  const half = Math.floor(bytes.length / 2);

  const outgoing = request(server.origin + importTarget(pdf), {
    method: "POST",
    headers: {
      authorization: bearer(server),
      "content-type": "application/octet-stream",
      "content-length": bytes.length,
    },
  });

  const pending = replyOf(outgoing);

  /** Join the reply that was listened for before the first byte left. */
  function awaitReply() {
    return pending;
  }

  outgoing.write(bytes.subarray(0, half));

  yield* Effect.sync(asked).pipe(
    Effect.repeat({
      until: isObserved,
      schedule: Schedule.spaced(10),
      times: 100,
    }),
  );

  change();

  outgoing.end(bytes.subarray(half));

  return yield* Effect.promise(awaitReply);
});

/** The refusal is exactly the reply of another operation under the same circumstances. */
function expectSameReply(observed: Reply, expected: Reply) {
  expect(observed).toStrictEqual(expected);
}

/** The host denied the request without a body. */
function expectForbidden(reply: Reply) {
  expect(reply).toStrictEqual({
    status: 403,
    text: "",
  });
}

/** The credential was missing, and the reply says nothing else. */
function expectUnauthorized(reply: Reply) {
  expect(reply).toStrictEqual({
    status: 401,
    text: "",
  });
}

/** Deny an import without the right, the project or a credential, whatever the file holds. */
function* denyImports() {
  const binding = yield* setup;

  const right = sessionGrant();

  const api = yield* listen(withImportRight(binding, right.allow));

  const valid = picture();

  const invalid = Buffer.from("not an input");

  const accepted = yield* upload(api.server, valid, png);

  expectImported(accepted, valid, png);

  right.revoke();

  const other = "PROJECT-b";

  const configuration = `/v1/projects/${other}/tasks/${start.taskId}/configuration`;

  const foreignRead = yield* send(api.server, {
    target: configuration,
  });

  const anonymousRead = yield* send(api.server, {
    target: configuration,
    anonymous: true,
  });

  expectUnauthorized(anonymousRead);

  for (const bytes of [picture(6, 6), invalid]) {
    expectForbidden(yield* upload(api.server, bytes, png));

    const foreign = yield* send(api.server, importRequest(bytes, png, other));

    expectSameReply(foreign, foreignRead);

    const anonymous = yield* send(api.server, {
      ...importRequest(bytes, png),
      anonymous: true,
    });

    expectSameReply(anonymous, anonymousRead);
  }

  expectCount(yield* artifactCount, 1);

  const arriving = sessionGrant();

  let questions = 0;

  /** Count the questions, so that the change follows the first one. */
  function grantAndCount() {
    questions += 1;

    return arriving.allow();
  }

  /** The host was asked about the right since the last reset. */
  function wasAsked() {
    return questions > 0;
  }

  /** Leave the right as it is while the body arrives. */
  function keepRight() {}

  const slow = yield* listen(withImportRight(binding, grantAndCount));

  const kept = documentOfSize(200_000);

  const completed = yield* uploadInTwoParts(slow.server, kept, wasAsked, keepRight);

  expectImported(completed, kept, pdf);

  const late = documentOfSize(200_001);

  // The wait below must see a question about this import, not about the previous one.
  questions = 0;

  const ended = yield* uploadInTwoParts(slow.server, late, wasAsked, arriving.revoke);

  expectForbidden(ended);

  expectCount(yield* artifactCount, 2);
}

/** Name one input reference of a start. */
function reference(bytes: Buffer, mode = "required", ownerId: string = owner.actorId) {
  return `${ownerId}/${sha256(bytes)}:${mode}`;
}

/** Choose what differs from the fixture start. */
type Changes = {
  /** Name the input references. An absent or undefined list stays off the wire. */
  readonly inputs?: readonly string[] | undefined;

  /** Replace the request key. */
  readonly requestId?: string;
};

/** Send the fixture start with these changes. */
function sendStart(server: LocalServer, changes: Changes = {}) {
  return send(server, {
    target: "/v1/start",
    body: JSON.stringify({
      ...start,
      ...changes,
    }),
  });
}

/** Read the plan of the fixture execution. */
function readPlan(server: LocalServer) {
  return send(server, {
    target: `/v1/projects/${start.projectId}/runs/${start.runId}/executions/${start.executionId}/plan`,
  });
}

/** Read the only stored launch definition and its digest. */
const storedLaunch = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* sql<{
    /** Carry the exact JSON of the approved proposal. */
    definition: string;
    /** Carry the digest that the approval names. */
    digest: string;
  }>`select definition,digest from tessera_guided`;

  return {
    definition: row?.definition ?? "{}",
    digest: row?.digest,
  };
});

/** Count the executions and the guided runs. */
const runCounts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* sql<{
    /** Count the started executions. */
    executions: number;
    /** Count the stored launches. */
    launches: number;
  }>`select (select count(*)::int from tessera_executions) executions,
    (select count(*)::int from tessera_guided) launches`;

  return row;
});

/** Neither an execution nor a launch was stored. */
function expectNoRun(observed: unknown) {
  expect(observed).toStrictEqual({
    executions: 0,
    launches: 0,
  });
}

/** The command was accepted. */
function expectAccepted(reply: Reply) {
  expect(reply.status).toBe(200);
}

/** One input of the frozen start, with what the manifest must say about it. */
type Sample = {
  /** Supply the imported bytes. */
  readonly bytes: Buffer;
  /** Name their media type. */
  readonly type: string;
  /** Require them or leave them out when they cannot be sent. */
  readonly required: boolean;
  /** Expect these facts besides type and size. */
  readonly facts: {
    /** Pixels across a picture. */
    readonly width?: number;
    /** Pixels down a picture. */
    readonly height?: number;
    /** Readable pages of a PDF. */
    readonly pages?: number;
  };
};

/** Describe an imported grayscale picture of this width. */
function pictureSample(width: number): Sample {
  return {
    bytes: picture(width, 3),
    type: png,
    required: width % 2 === 0,
    facts: {
      width,
      height: 3,
    },
  };
}

/** Eight inputs, the most that a start takes, in an order that no sorting produces by chance. */
function eightSamples(): readonly Sample[] {
  return [
    {
      bytes: document(),
      type: pdf,
      required: false,
      facts: {
        pages: 1,
      },
    },
    {
      bytes: photo(),
      type: jpeg,
      required: true,
      facts: {
        width: 4,
        height: 3,
      },
    },
    ...[9, 4, 8, 5, 7, 6].map(pictureSample),
  ];
}

/** Name the reference of one sample. */
function sampleReference({ bytes, required }: Sample) {
  return reference(bytes, required ? "required" : "optional");
}

/** Name the frozen entry of one sample. */
function manifestEntry({ bytes, type, required, facts }: Sample) {
  return {
    ...imported(bytes, type),
    required,
    ...facts,
  };
}

/** Name what a reviewer sees of one sample. */
function planEntry({ bytes, type, required }: Sample) {
  return {
    digest: sha256(bytes),
    type,
    required,
  };
}

/** The stored proposal and the plan list the inputs in the given order. */
function expectFrozen(definition: string, plan: Reply, samples: readonly Sample[]) {
  expect(JSON.parse(definition).inputs).toStrictEqual(samples.map(manifestEntry));

  expect(plan.status).toBe(200);

  expect(JSON.parse(plan.text).inputs).toStrictEqual(samples.map(planEntry));
}

/** Import the samples and start with their references. */
function* freezeInputs() {
  const api = yield* listen(yield* setup);

  const samples = eightSamples();

  for (const { bytes, type } of samples) {
    expectImported(yield* upload(api.server, bytes, type), bytes, type);
  }

  const started = yield* sendStart(api.server, {
    inputs: samples.map(sampleReference),
  });

  expectAccepted(started);

  const { definition } = yield* storedLaunch;

  expectFrozen(definition, yield* readPlan(api.server), samples);
}

/** Name the lists that the schema of a start refuses. */
function refusedLists(): readonly (readonly string[])[] {
  const nine = ["1", "2", "3", "4", "5", "6", "7", "8", "9"];

  /** Name distinct content by one repeated digit. */
  function referenceOf(digit: string) {
    return `${owner.actorId}/${digit.repeat(64)}:required`;
  }

  return [
    [],
    nine.map(referenceOf),
    [reference(picture()), reference(picture(), "optional", initial.approverId)],
    [reference(picture(), "maybe")],
  ];
}

/** Neither the stored launch nor the plan has an input list, and the digest covers the bytes. */
function expectNoInputs(launch: Effect.Success<typeof storedLaunch>, plan: Reply) {
  expect(launch.definition).not.toContain('"inputs":');

  expect(launch.digest).toBe(sha256(launch.definition));

  expect(plan.status).toBe(200);

  expect(plan.text).not.toContain('"inputs":');

  expect(JSON.parse(plan.text).ticket.digest).toBe(launch.digest);
}

/** Refuse the malformed lists, then start under the same identifiers without a list. */
function* startWithoutInputs() {
  const api = yield* listen(yield* setup);

  for (const inputs of refusedLists()) {
    const refused = yield* sendStart(api.server, {
      inputs,
    });

    expectRejected(refused);

    expectNoRun(yield* runCounts);
  }

  const started = yield* sendStart(api.server);

  expectAccepted(started);

  expectNoInputs(yield* storedLaunch, yield* readPlan(api.server));
}

/** Every unavailable input is refused like a missing resource, without a body. */
function expectUnavailable(replies: readonly Reply[]) {
  for (const reply of replies) {
    expect(reply).toStrictEqual({
      status: 404,
      text: "",
    });
  }
}

/** Refuse what the actor cannot read or use, then accept the same start with a reader grant. */
function* refuseUnavailableInputs() {
  const api = yield* listen(yield* setup);

  const approver = {
    actorId: initial.approverId,
    projectId: owner.projectId,
  };

  const foreignProject = {
    actorId: owner.actorId,
    projectId: "PROJECT-b",
  };

  const shared = yield* storeArtifact(approver, picture(10, 3), 60);

  const elsewhere = picture(11, 3);

  yield* storeArtifact(foreignProject, elsewhere, 60);

  const text = Buffer.from("plain text");

  yield* storeArtifact(owner, text, 60);

  const unavailable = [
    reference(picture(12, 3)),
    reference(elsewhere),
    reference(picture(10, 3), "required", approver.actorId),
    reference(text),
  ];

  const replies: Reply[] = [];

  for (const [index, input] of unavailable.entries()) {
    const refused = yield* sendStart(api.server, {
      requestId: `REQUEST-refused-${index}`,
      inputs: [input],
    });

    replies.push(refused);
  }

  expectUnavailable(replies);

  expectNoRun(yield* runCounts);

  yield* setReader(approver, shared.digest, owner.actorId, true);

  const granted = yield* sendStart(api.server, {
    inputs: [reference(picture(10, 3), "required", approver.actorId)],
  });

  expectAccepted(granted);
}

/** The request key already belongs to a different command. */
function expectRequestConflict(reply: Reply) {
  expect(reply.status).toBe(409);

  expect(JSON.parse(reply.text)).toStrictEqual({
    _tag: "Conflict",
    reason: "request",
  });
}

/** The repeated request returned the first receipt unchanged. */
function expectReceipt(observed: Reply, first: Reply) {
  expect(first.status).toBe(200);

  expect(observed).toStrictEqual(first);
}

/** Repeat one start with the same list, with other lists and after its content is gone. */
function* repeatStart() {
  const api = yield* listen(yield* setup);

  // A retention of zero lets the collection remove the content right after the start.
  yield* storeArtifact(owner, picture(), 0);

  yield* storeArtifact(owner, photo(), 0);

  const first = reference(picture());

  const second = reference(photo());

  const inputs = [first, second];

  const receipt = yield* sendStart(api.server, {
    inputs,
  });

  const repeated = yield* sendStart(api.server, {
    inputs,
  });

  expectReceipt(repeated, receipt);

  const others = [[second, first], [first, reference(photo(), "optional")], [first], undefined];

  for (const changed of others) {
    const conflicting = yield* sendStart(api.server, {
      inputs: changed,
    });

    expectRequestConflict(conflicting);
  }

  yield* collectArtifacts(owner);

  expectCount(yield* artifactCount, 0);

  const afterCollection = yield* sendStart(api.server, {
    inputs,
  });

  expectReceipt(afterCollection, receipt);
}

/** The references together exceed the limit of a manifest, and the reply says which part. */
function expectInputsConflict(reply: Reply) {
  expect(reply.status).toBe(409);

  expect(JSON.parse(reply.text)).toStrictEqual({
    _tag: "Conflict",
    reason: "inputs",
  });
}

/** Count the receipts of client commands. */
const receiptCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* sql<{
    /** Count every recorded command. */
    total: number;
  }>`select count(*)::int as total from tessera_client_commands`;

  return row?.total;
});

/** Refuse three documents of 7 MiB, then start with two of them under the same request ID. */
function* refuseOversizedManifest() {
  const api = yield* listen(yield* setup);

  const inputs: string[] = [];

  for (const offset of [0, 1, 2]) {
    const bytes = documentOfSize(7 * 1024 * 1024 - offset);

    yield* storeArtifact(owner, bytes, 60);

    inputs.push(reference(bytes));
  }

  const refused = yield* sendStart(api.server, {
    inputs,
  });

  expectInputsConflict(refused);

  expectNoRun(yield* runCounts);

  expectCount(yield* receiptCount, 0);

  const started = yield* sendStart(api.server, {
    inputs: inputs.slice(0, 2),
  });

  expectAccepted(started);
}

/** Register each scenario against the fresh database of its own test. */
function localInputs({ database }: DatabaseFixture) {
  /** Defer one scenario until Vitest has connected the database of its test. */
  function inDatabase<E>(
    program: Effect.Effect<
      void,
      E,
      /** Access to the active test database. */
      | SqlClient.SqlClient
      /** Lifetime of the listeners and temporary workspaces. */
      | Scope.Scope
    >,
  ) {
    /** Run the scenario and close what it opened. */
    return function runScenario() {
      return database().runPromise(Effect.scoped(program));
    };
  }

  test(
    "imports each accepted type once under the digest of its bytes",
    inDatabase(Effect.gen(importAcceptedFiles)),
  );

  test(
    "refuses an unusable file with its problem and stores nothing",
    inDatabase(Effect.gen(refuseUnusableFiles)),
  );

  test(
    "limits the import body to 10 MiB and every other body to 64 KiB",
    inDatabase(Effect.gen(boundBodySizes)),
  );

  test(
    "denies an import without the right, the project or a credential",
    inDatabase(Effect.gen(denyImports)),
  );

  test("freezes the inputs of a start in the given order", inDatabase(Effect.gen(freezeInputs)));

  test(
    "refuses a malformed list and keeps a start without inputs unchanged",
    inDatabase(Effect.gen(startWithoutInputs)),
  );

  test(
    "refuses every unavailable input alike and accepts a granted one",
    inDatabase(Effect.gen(refuseUnavailableInputs)),
  );

  test(
    "answers a repeated start from its first receipt and refuses another list",
    inDatabase(Effect.gen(repeatStart)),
  );

  test(
    "refuses inputs over 20 MiB together as a conflict that leaves no trace",
    inDatabase(Effect.gen(refuseOversizedManifest)),
  );
}

postgresSuite("Local stage inputs", localInputs);
