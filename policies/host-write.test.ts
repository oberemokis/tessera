import { expect, it } from "@effect/vitest";
import { Result } from "effect";
import { decodeHostIntent, type HostEvidence, type HostState } from "../core/host-operation.ts";
import {
  attribute,
  boundRepositories,
  coversTarget,
  hostInputDigest,
  mayDispatch,
  readsOriginal,
  savedInProject,
  type ReadAuthority,
  type RouteTarget,
} from "./host-write.ts";

const destination = {
  version: 1,
  binding: {
    stage: "STAGE-publish",
    contract: {
      id: "repository-host",
      version: "1",
    },
    adapter: "forge",
    origin: {
      _tag: "stage",
      from: ["default.jsonc"],
    },
    required: [],
    optional: [],
    gaps: [],
    settings: "c".repeat(64),
  },
  projectId: "PROJECT-a",
  action: "repository.read",
  alias: "widgets",
  webOrigin: "https://git.example.test",
  apiRoot: "https://git.example.test/api/v4",
  apiVersion: "v4",
  release: "18.6.0",
  repositoryId: "101",
  principalId: "11",
};

const source = {
  ...destination,
  alias: "gadgets",
  repositoryId: "103",
};

const description = {
  projectId: "PROJECT-a",
  actorId: "ACTOR-owner",
  requestId: "REQUEST-1",
  runId: "RUN-a",
  action: "ref.update",
  source,
  sourceRevision: "rev-source",
  destination,
  locator: "refs/heads/main",
  expected: "rev-old",
  candidate: "rev-new",
  payloadDigest: "a".repeat(64),
};

/** Decode the default write with some fields replaced, as a caller of the policy receives it. */
function intentWith(changes: object = {}) {
  return Result.getOrThrow(
    decodeHostIntent({
      ...description,
      ...changes,
    }),
  );
}

const intent = intentWith();

const operationId = "OP-1";

const exact: HostEvidence = {
  operationId,
  effectId: "effect-1",
  principalId: destination.principalId,
  repositoryId: destination.repositoryId,
  locator: intent.locator,
  revision: "rev-new",
  payloadDigest: intent.payloadDigest,
};

const receipt = {
  effectId: "effect-1",
  revision: "rev-new",
};

const hour = 3_600_000;

/** Name one row of the retry table with its neighbour that may send. */
type DispatchCase = {
  /** Name the refused situation in the case title. */
  readonly name: string;

  /** Supply the state, the guarantee and the elapsed time that forbid a request. */
  readonly refused: readonly [HostState, number | null, number];

  /** Supply the nearest inputs that allow a request. */
  readonly allowed: readonly [HostState, number | null, number];
};

it.each<[string, HostState, number | null, number]>([
  ["a recorded operation without idempotency", "recorded", null, 0],
  ["a recorded operation with idempotency", "recorded", hour, 2 * hour],
  ["an absent effect without idempotency", "absent", null, 2 * hour],
  ["an absent effect with idempotency", "absent", hour, 2 * hour],
  ["a dispatched request at once", "dispatched", hour, 0],
  ["a dispatched request just inside the lifetime", "dispatched", hour, hour - 1],
])(
  "allow a request for %s",
  /** The state or the host's guarantee rules out a second effect. */
  function allowRequest(_name, state, idempotencyMs, elapsedMs) {
    expectDispatch(mayDispatch(state, idempotencyMs, elapsedMs), true);
  },
);

it.each<DispatchCase>([
  {
    name: "a dispatched request at the end of the lifetime",
    refused: ["dispatched", hour, hour],
    allowed: ["dispatched", hour, hour - 1],
  },
  {
    name: "a dispatched request after the lifetime",
    refused: ["dispatched", hour, hour + 1],
    allowed: ["dispatched", hour, hour - 1],
  },
  {
    name: "a dispatched request with a negative age",
    refused: ["dispatched", hour, -1],
    allowed: ["dispatched", hour, 0],
  },
  {
    name: "a dispatched request without idempotency",
    refused: ["dispatched", null, 0],
    allowed: ["dispatched", hour, 0],
  },
  {
    name: "an observed effect without idempotency",
    refused: ["observed", null, 0],
    allowed: ["absent", null, 0],
  },
  {
    name: "an observed effect with idempotency",
    refused: ["observed", hour, 0],
    allowed: ["dispatched", hour, 0],
  },
])(
  "forbid a request for $name",
  /** The neighbour may send, and the one difference forbids it. */
  function forbidRequest({ refused, allowed }) {
    expectDispatch(mayDispatch(...allowed), true);

    expectDispatch(mayDispatch(...refused), false);
  },
);

/** The retry rule answers exactly this. */
function expectDispatch(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** Say whether the default write decodes with this locator. */
function decodesLocator(locator: string) {
  const decoded = decodeHostIntent({
    ...description,
    locator,
  });

  return Result.isSuccess(decoded);
}

it.each<[string, string]>([
  ["a leading parent segment", "../other"],
  ["an inner parent segment", "a/../b"],
  ["a trailing parent segment", "a/.."],
  ["a leading current segment", "./a"],
  ["an inner current segment", "a/./b"],
  ["only a current segment", "."],
  ["only a parent segment", ".."],
  ["a leading slash", "/refs/heads/main"],
  ["an empty segment", "refs//main"],
  ["a trailing slash", "refs/heads/"],
  ["257 characters", "a".repeat(257)],
])(
  "refuse a locator with %s",
  /** A plain ref decodes, and this locator does not. */
  function refuseLocator(_name, locator) {
    expectDecoding(decodesLocator(intent.locator), true);

    expectDecoding(decodesLocator(locator), false);
  },
);

it.each<[string, string]>([
  ["a ref", "refs/heads/main"],
  ["a comment thread", "changes/7/comments"],
  ["two dots inside a segment", "refs/heads/v1.2..x"],
  ["a leading dot", ".github"],
  ["three dots", "..."],
  ["256 characters", "a".repeat(256)],
])(
  "accept a locator with %s",
  /** Only whole segments of one or two dots and empty segments are special. */
  function acceptLocator(_name, locator) {
    expectDecoding(decodesLocator(locator), true);
  },
);

/** Name a field of the intent that holds a revision. */
type RevisionField =
  /** The object must still have this revision. */
  | "expected"
  /** The content comes from this revision. */
  | "sourceRevision";

/** Say whether the default write decodes with this revision in one field. */
function decodesRevision(field: RevisionField, revision: string) {
  const decoded = decodeHostIntent({
    ...description,
    [field]: revision,
  });

  return Result.isSuccess(decoded);
}

it.each<[RevisionField, string, string]>([
  ["expected", "only a current segment", "."],
  ["expected", "only a parent segment", ".."],
  ["sourceRevision", "only a current segment", "."],
  ["sourceRevision", "only a parent segment", ".."],
])(
  "refuse %s with %s",
  /** A plain revision decodes, and this path segment does not. */
  function refuseRevision(field, _name, revision) {
    expectDecoding(decodesRevision(field, "rev-plain"), true);

    expectDecoding(decodesRevision(field, revision), false);
  },
);

it.each<[RevisionField, string, string]>([
  ["expected", "three dots", "..."],
  ["expected", "a dot inside", "v1.2"],
  ["expected", "a leading dot", ".a"],
  ["expected", "256 characters", "a".repeat(256)],
  ["sourceRevision", "three dots", "..."],
  ["sourceRevision", "a dot inside", "v1.2"],
  ["sourceRevision", "a leading dot", ".a"],
  ["sourceRevision", "256 characters", "a".repeat(256)],
])(
  "accept %s with %s",
  /** Only a revision of exactly one or two dots is special. */
  function acceptRevision(field, _name, revision) {
    expectDecoding(decodesRevision(field, revision), true);
  },
);

/** The decoder accepts or refuses exactly as stated. */
function expectDecoding(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

it.each<[string, object]>([
  [
    "the project",
    {
      projectId: "PROJECT-b",
    },
  ],
  [
    "the actor",
    {
      actorId: "ACTOR-other",
    },
  ],
  [
    "the request",
    {
      requestId: "REQUEST-2",
    },
  ],
  [
    "the run",
    {
      runId: "RUN-b",
    },
  ],
  [
    "the action",
    {
      action: "comment.create",
    },
  ],
  [
    "the source revision",
    {
      sourceRevision: "rev-other",
    },
  ],
  [
    "a missing source revision",
    {
      sourceRevision: null,
    },
  ],
  [
    "the locator",
    {
      locator: "refs/heads/other",
    },
  ],
  [
    "the expected revision",
    {
      expected: "rev-other",
    },
  ],
  [
    "a missing expected revision",
    {
      expected: null,
    },
  ],
  [
    "the candidate",
    {
      candidate: "rev-other",
    },
  ],
  [
    "the payload",
    {
      payloadDigest: "b".repeat(64),
    },
  ],
])(
  "change the input digest with %s",
  /** The same intent keeps its digest, and one changed field gives another one. */
  function noticeChangedInput(_name, change) {
    const digest = hostInputDigest(intent);

    expectSameDigest(hostInputDigest(intentWith()), digest);

    expectOtherDigest(hostInputDigest(intentWith(change)), digest);
  },
);

/** List the changes of a binding that move a write to another target. */
const targetChanges: readonly [string, object][] = [
  [
    "adapter",
    {
      binding: {
        ...destination.binding,
        adapter: "other-forge",
      },
    },
  ],
  [
    "adapter settings",
    {
      binding: {
        ...destination.binding,
        settings: "d".repeat(64),
      },
    },
  ],
  [
    "project",
    {
      projectId: "PROJECT-b",
    },
  ],
  [
    "alias",
    {
      alias: "sprockets",
    },
  ],
  [
    "web origin",
    {
      webOrigin: "https://other.example.test",
    },
  ],
  [
    "API root",
    {
      apiRoot: "https://git.example.test/api/v5",
    },
  ],
  [
    "API version",
    {
      apiVersion: "v5",
    },
  ],
  [
    "repository",
    {
      repositoryId: "999",
    },
  ],
  [
    "principal",
    {
      principalId: "99",
    },
  ],
  [
    "change object",
    {
      object: {
        kind: "change",
        number: 7,
        sourceRepositoryId: "103",
        targetRepositoryId: "101",
      },
    },
  ],
];

it.each(targetChanges)(
  "change the input digest with the %s of either binding",
  /** The source and the destination each decide about the effect. */
  function noticeChangedBinding(_name, change) {
    const digest = hostInputDigest(intent);

    const movedSource = intentWith({
      source: {
        ...source,
        ...change,
      },
    });

    const movedDestination = intentWith({
      destination: {
        ...destination,
        ...change,
      },
    });

    expectOtherDigest(hostInputDigest(movedSource), digest);

    expectOtherDigest(hostInputDigest(movedDestination), digest);
  },
);

it.each<[string, object]>([
  [
    "release",
    {
      release: "19.0.0",
    },
  ],
  [
    "missing release",
    {
      release: null,
    },
  ],
  [
    "origin of the adapter choice",
    {
      binding: {
        ...destination.binding,
        origin: {
          _tag: "default",
          from: ["project.jsonc"],
        },
      },
    },
  ],
])(
  "keep the input digest when only the %s of a binding differs",
  /** Such a change leaves the target as it is, unlike a change of the principal. */
  function ignoreUnrelatedDifference(_name, change) {
    const digest = hostInputDigest(intent);

    const changed = intentWith({
      source: {
        ...source,
        ...change,
      },
      destination: {
        ...destination,
        ...change,
      },
    });

    const moved = intentWith({
      source: changed.source,
      destination: {
        ...changed.destination,
        principalId: "99",
      },
    });

    expectSameDigest(hostInputDigest(changed), digest);

    expectOtherDigest(hostInputDigest(moved), digest);
  },
);

/** Equal inputs keep one lowercase hexadecimal SHA-256 digest. */
function expectSameDigest(observed: string, expected: string) {
  expect(observed).toMatch(/^[a-f0-9]{64}$/u);

  expect(observed).toBe(expected);
}

/** A changed input gives another digest. */
function expectOtherDigest(observed: string, original: string) {
  expect(observed).not.toBe(original);
}

it(
  "attribute the receipt of exact evidence",
  /** One item carries the operation ID and matches the whole write. */
  function attributeExactEvidence() {
    expectAttribution(attribute(intent, operationId, [exact]), receipt);
  },
);

it.each<[string, readonly HostEvidence[]]>([
  ["there is no evidence", []],
  [
    "the evidence has no operation ID",
    [
      {
        ...exact,
        operationId: null,
      },
    ],
  ],
  [
    "the evidence has another operation ID",
    [
      {
        ...exact,
        operationId: "OP-2",
      },
    ],
  ],
])(
  "attribute nothing when %s",
  /** The exact item alone gives a receipt, and no effect of this evidence claims the operation. */
  function leaveOutcomeOpen(_name, evidence) {
    expectAttribution(attribute(intent, operationId, [exact]), receipt);

    expectAttribution(attribute(intent, operationId, evidence), undefined);
  },
);

it.each<[string, readonly HostEvidence[]]>([
  [
    "two items carry the operation ID",
    [
      exact,
      {
        ...exact,
        effectId: "effect-2",
      },
    ],
  ],
  [
    "another item with the operation ID does not match",
    [
      exact,
      {
        ...exact,
        effectId: "effect-2",
        payloadDigest: "b".repeat(64),
      },
    ],
  ],
  [
    "another principal acted",
    [
      {
        ...exact,
        principalId: "99",
      },
    ],
  ],
  [
    "another repository changed",
    [
      {
        ...exact,
        repositoryId: source.repositoryId,
      },
    ],
  ],
  [
    "another locator changed",
    [
      {
        ...exact,
        locator: "refs/heads/other",
      },
    ],
  ],
  [
    "the content differs",
    [
      {
        ...exact,
        payloadDigest: "b".repeat(64),
      },
    ],
  ],
])(
  "contest the attribution when %s",
  /** The exact item alone gives a receipt, and this evidence claims the operation without proof. */
  function contestAttribution(_name, evidence) {
    expectAttribution(attribute(intent, operationId, [exact]), receipt);

    expectAttribution(attribute(intent, operationId, evidence), "contested");
  },
);

it(
  "attribute the exact item beside a lookalike",
  /** A lookalike without the operation ID does not disturb the attribution. */
  function ignoreLookalike() {
    const lookalike = {
      ...exact,
      operationId: null,
      effectId: "effect-2",
    };

    expectAttribution(attribute(intent, operationId, [lookalike, exact]), receipt);

    expectAttribution(attribute(intent, operationId, [lookalike]), undefined);
  },
);

/** The authority of the original caller for the repository of the destination. */
const originalRead: ReadAuthority = {
  actorId: intent.actorId,
  projectId: intent.projectId,
  repository: {
    apiRoot: destination.apiRoot,
    repositoryId: destination.repositoryId,
  },
};

it.each<[string, Partial<ReadAuthority>]>([
  [
    "another actor",
    {
      actorId: "ACTOR-other",
    },
  ],
  [
    "another project",
    {
      projectId: "PROJECT-b",
    },
  ],
  [
    "another API address",
    {
      repository: {
        ...originalRead.repository,
        apiRoot: "https://git.example.test/api/v5",
      },
    },
  ],
  [
    "another repository ID",
    {
      repository: {
        ...originalRead.repository,
        repositoryId: "999",
      },
    },
  ],
])(
  "refuse a read that answers for %s",
  /** The original caller and repository pass, and the one difference refuses. */
  function refuseOtherRead(_name, change) {
    expectOriginal(readsOriginal(intent, intent.destination, originalRead), true);

    const changed = {
      ...originalRead,
      ...change,
    };

    expectOriginal(readsOriginal(intent, intent.destination, changed), false);
  },
);

it(
  "bind the source and then the destination of a write",
  /** The order follows the roles of the repositories. */
  function listBothRepositories() {
    expectRepositories(boundRepositories(intent), [intent.source, intent.destination]);
  },
);

it(
  "bind one repository twice if it is the source and the destination",
  /** Each role keeps its own entry. */
  function keepEqualRepositories() {
    const shared = intentWith({
      source: destination,
    });

    expectRepositories(boundRepositories(shared), [shared.destination, shared.destination]);
  },
);

it(
  "accept repositories that were saved under the project of the write",
  /** The source and the destination both name that project. */
  function acceptOwnProject() {
    const saved = boundRepositories(intent);

    expectSavedInProject(savedInProject(intent.projectId, saved), true);
  },
);

it.each<[string, object]>([
  [
    "source",
    {
      source: {
        ...source,
        projectId: "PROJECT-b",
      },
    },
  ],
  [
    "destination",
    {
      destination: {
        ...destination,
        projectId: "PROJECT-b",
      },
    },
  ],
])(
  "refuse a %s that was saved under another project",
  /** The unchanged repositories pass, and the one saved project refuses them. */
  function refuseOtherSavedProject(_name, change) {
    const own = boundRepositories(intent);

    const moved = boundRepositories(intentWith(change));

    expectSavedInProject(savedInProject(intent.projectId, own), true);

    expectSavedInProject(savedInProject(intent.projectId, moved), false);
  },
);

it(
  "accept an empty list, which names no other project",
  /** The rule speaks about every listed repository only. */
  function acceptEmptyList() {
    expectSavedInProject(savedInProject(intent.projectId, []), true);
  },
);

/** The repositories belong to the project of the write exactly as stated. */
function expectSavedInProject(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** The decision for exactly the project, the repository and the account of the destination. */
const enabledTarget: RouteTarget = {
  projectId: intent.projectId,
  adapter: destination.binding.adapter,
  apiRoot: destination.apiRoot,
  repositoryId: destination.repositoryId,
  principalId: destination.principalId,
};

/** Name one difference between a decision and the write that it is compared with. */
type CoverCase = {
  /** Name the difference in the case title. */
  readonly name: string;

  /** Replace fields of the decision. */
  readonly route: Partial<RouteTarget>;

  /** Replace fields of the saved destination before it is decoded. */
  readonly saved: object;
};

it.each<CoverCase>([
  {
    name: "another project of the route",
    route: {
      projectId: "PROJECT-b",
    },
    saved: {},
  },
  {
    name: "another project of the saved binding",
    route: {},
    saved: {
      projectId: "PROJECT-b",
    },
  },
  {
    name: "another installation",
    route: {
      adapter: "other-forge",
    },
    saved: {},
  },
  {
    name: "another API root",
    route: {
      apiRoot: "https://git.example.test/api/v5",
    },
    saved: {},
  },
  {
    name: "another repository",
    route: {
      repositoryId: "999",
    },
    saved: {},
  },
  {
    name: "another account",
    route: {
      principalId: "99",
    },
    saved: {},
  },
])(
  "not cover a write with $name",
  /** The exact target is covered, and the one difference is not. */
  function refuseOtherTarget({ route, saved }) {
    expectCovered(coversTarget(enabledTarget, intent.projectId, intent.destination), true);

    const otherRoute = {
      ...enabledTarget,
      ...route,
    };

    const moved = intentWith({
      destination: {
        ...destination,
        ...saved,
      },
    });

    expectCovered(coversTarget(otherRoute, intent.projectId, moved.destination), false);
  },
);

/** The decision covers the write exactly as stated. */
function expectCovered(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** The read check answers for the original caller and repository exactly this. */
function expectOriginal(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** The write binds exactly these repositories in this order. */
function expectRepositories(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** The attribution gives exactly this receipt, "contested" or nothing. */
function expectAttribution(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}
