import { Result } from "effect";
import { expect, test } from "vitest";
import {
  decodeRepositoryBinding,
  ReferenceRejected,
  type RepositoryInstance,
  type RepositoryMapping,
} from "../core/repository.ts";
import {
  destinationRefusal,
  hasRoute,
  publicationAddress,
  publicationPayload,
  remoteState,
  updateRefusal,
  type PublicationBasis,
  type PublicationReason,
  type PublicationRoute,
  type PushTarget,
  type RefUpdate,
  type RemoteState,
} from "./branch-publication.ts";

const oldId = "1111111111111111111111111111111111111111";

const newId = "2222222222222222222222222222222222222222";

const otherId = "3333333333333333333333333333333333333333";

const oldLongId = "4444444444444444444444444444444444444444444444444444444444444444";

const newLongId = "5555555555555555555555555555555555555555555555555555555555555555";

const zeroId = "0000000000000000000000000000000000000000";

const zeroLongId = "0000000000000000000000000000000000000000000000000000000000000000";

/** Describe one update and the reason against its form. */
type UpdateCase = {
  /** Name the difference from an approved update. */
  readonly change: string;

  /** Supply the update to judge. */
  readonly update: RefUpdate;

  /** Supply the expected reason. */
  readonly reason:
    /** The update is refused. */
    | PublicationReason
    /** The update is acceptable. */
    | undefined;
};

/** Build an approved update of an existing branch with the given differences. */
function updateWith(differences: Partial<RefUpdate> = {}): RefUpdate {
  return {
    ref: "refs/heads/feature/one",
    expected: oldId,
    revision: newId,
    ...differences,
  };
}

/** Describe an approved update that differs only in the branch name. */
function refCase(change: string, ref: string): UpdateCase {
  return {
    change,
    update: updateWith({
      ref,
    }),
    reason: "ref",
  };
}

/** Describe an update by its differences from the approved one. */
function updateCase(
  change: string,
  differences: Partial<RefUpdate>,
  reason: UpdateCase["reason"],
): UpdateCase {
  return {
    change,
    update: updateWith(differences),
    reason,
  };
}

const updateCases: readonly UpdateCase[] = [
  updateCase("an approved update", {}, undefined),
  updateCase(
    "an approved creation",
    {
      expected: null,
    },
    undefined,
  ),
  updateCase(
    "approved SHA-256 IDs",
    {
      expected: oldLongId,
      revision: newLongId,
    },
    undefined,
  ),
  updateCase(
    "a SHA-256 creation",
    {
      expected: null,
      revision: newLongId,
    },
    undefined,
  ),
  updateCase(
    "allowed punctuation",
    {
      ref: "refs/heads/A.b_c-1",
    },
    undefined,
  ),
  updateCase(
    "a name of 256 characters",
    {
      ref: "refs/heads/" + "a".repeat(245),
    },
    undefined,
  ),
  refCase("a name of 257 characters", "refs/heads/" + "a".repeat(246)),
  refCase("a tag", "refs/tags/v1"),
  refCase("no branch name", "refs/heads/"),
  refCase("a name without the prefix", "main"),
  refCase("two dots", "refs/heads/a..b"),
  refCase("a leading hyphen", "refs/heads/-x"),
  refCase("a leading hyphen in a later segment", "refs/heads/a/-x"),
  refCase("a leading dot", "refs/heads/.x"),
  refCase("a leading dot in a later segment", "refs/heads/a/.x"),
  refCase("an empty segment", "refs/heads/a//b"),
  refCase("a trailing slash", "refs/heads/a/"),
  refCase("a lock suffix", "refs/heads/x.lock"),
  refCase("a lock suffix in an earlier segment", "refs/heads/a.lock/b"),
  refCase("a trailing dot", "refs/heads/x."),
  refCase("a space", "refs/heads/a b"),
  refCase("a colon", "refs/heads/a:b"),
  refCase("a line break at the end", "refs/heads/a\n"),
  updateCase(
    "zeros as the revision",
    {
      revision: zeroId,
    },
    "deletion",
  ),
  updateCase(
    "SHA-256 zeros as the revision",
    {
      expected: oldLongId,
      revision: zeroLongId,
    },
    "deletion",
  ),
  updateCase(
    "an abbreviated revision",
    {
      revision: "a1b2c3d",
    },
    "revision",
  ),
  updateCase(
    "an upper-case revision",
    {
      revision: "A1B2C3D4A1B2C3D4A1B2C3D4A1B2C3D4A1B2C3D4",
    },
    "revision",
  ),
  updateCase(
    "an abbreviated expected ID",
    {
      expected: "a1b2c3d",
    },
    "revision",
  ),
  updateCase(
    "an upper-case expected ID",
    {
      expected: "A1B2C3D4A1B2C3D4A1B2C3D4A1B2C3D4A1B2C3D4",
    },
    "revision",
  ),
  updateCase(
    "zeros as the expected ID",
    {
      expected: zeroId,
    },
    "revision",
  ),
  updateCase(
    "a longer expected ID",
    {
      expected: oldLongId,
    },
    "revision",
  ),
  updateCase(
    "a shorter expected ID",
    {
      revision: newLongId,
    },
    "revision",
  ),
  updateCase(
    "equal values",
    {
      expected: newId,
    },
    "unchanged",
  ),
  updateCase(
    "a tag with zeros as the revision",
    {
      ref: "refs/tags/v1",
      revision: zeroId,
    },
    "ref",
  ),
  updateCase(
    "zeros as both values",
    {
      expected: zeroId,
      revision: zeroId,
    },
    "deletion",
  ),
  updateCase(
    "equal abbreviated values",
    {
      expected: "a1b2c3d",
      revision: "a1b2c3d",
    },
    "revision",
  ),
];

/** Expect the reason of one update. */
function expectUpdateRefusal({ update, reason }: UpdateCase) {
  expect(updateRefusal(update)).toBe(reason);
}

test.for(updateCases)("judges $change as $reason", expectUpdateRefusal);

/** Build a configured installation with the given web origin. */
function instanceAt(webOrigin: string): RepositoryInstance {
  return {
    id: "host-a",
    webOrigin,
    apiRoot: "https://git.example.invalid/api/v3",
    apiVersion: "2022-11-28",
    releases: [],
    sshHosts: [],
  };
}

/** Select a configured repository with the given differences. */
function target(
  differences: Partial<RepositoryMapping> = {},
  webOrigin = "https://git.example.invalid",
): PushTarget {
  return Result.succeed({
    instance: instanceAt(webOrigin),
    mapping: {
      alias: "target",
      instance: "host-a",
      path: ["acme", "widgets"],
      repositoryId: "101",
      principalId: "7",
      ...differences,
    },
  });
}

/** Describe an address or an alias that selects no repository. */
function nothing(): PushTarget {
  return Result.fail(
    new ReferenceRejected({
      reason: "Unregistered",
    }),
  );
}

const approvedDestination = Result.getOrThrow(
  decodeRepositoryBinding({
    version: 1,
    binding: {
      stage: "STAGE-publish",
      contract: {
        id: "repository-host",
        version: "1",
      },
      adapter: "host-a",
      origin: {
        _tag: "legacy",
      },
      required: [],
      optional: [],
      gaps: [],
      settings: "a".repeat(64),
    },
    projectId: "PROJECT-a",
    action: "repository.read",
    alias: "target",
    webOrigin: "https://git.example.invalid",
    apiRoot: "https://git.example.invalid/api/v3",
    apiVersion: "2022-11-28",
    release: null,
    repositoryId: "101",
    principalId: "7",
  }),
);

/** Receive everything that the destination check compares. */
type DestinationCheck = Parameters<typeof destinationRefusal>[0];

/** Describe one destination check and the reason against it. */
type DestinationCase = {
  /** Name the difference from the approved destination. */
  readonly change: string;

  /** Supply what differs from the approved check. */
  readonly differences: Partial<DestinationCheck>;

  /** Supply the expected reason. */
  readonly reason:
    /** The destination is refused. */
    | PublicationReason
    /** A push may go there. */
    | undefined;
};

/** Describe a destination check by its differences from the approved one. */
function destinationCase(
  change: string,
  differences: Partial<DestinationCheck>,
  reason: DestinationCase["reason"],
): DestinationCase {
  return {
    change,
    differences,
    reason,
  };
}

/** Name the decision that enables exactly the approved destination. */
const approvedRoute: PublicationRoute = {
  projectId: "PROJECT-a",
  adapter: "host-a",
  apiRoot: "https://git.example.invalid/api/v3",
  repositoryId: "101",
  principalId: "7",
  webOrigin: "https://git.example.invalid",
};

/** Describe a decision that differs from the approved one in the given parts. */
function routeWith(differences: Partial<PublicationRoute>): PublicationRoute {
  return {
    ...approvedRoute,
    ...differences,
  };
}

/** Describe a check whose only decision differs from the approved one. */
function routeCase(change: string, differences: Partial<PublicationRoute>): DestinationCase {
  return destinationCase(
    change,
    {
      routes: [routeWith(differences)],
    },
    "disabled",
  );
}

/** Describe a configuration and a matching push address on another web origin. */
function originCase(
  change: string,
  webOrigin: string,
  reason: DestinationCase["reason"],
): DestinationCase {
  return destinationCase(
    change,
    {
      configured: target({}, webOrigin),
      pushed: [target({}, webOrigin)],
      routes: [
        routeWith({
          webOrigin,
        }),
      ],
    },
    reason,
  );
}

const destinationCases: readonly DestinationCase[] = [
  destinationCase("the approved destination", {}, undefined),
  destinationCase(
    "no route decision",
    {
      routes: [],
    },
    "disabled",
  ),
  routeCase("a decision for another project", {
    projectId: "PROJECT-b",
  }),
  routeCase("a decision for another installation", {
    adapter: "host-b",
  }),
  routeCase("a decision for another API address", {
    apiRoot: "https://git.example.invalid/api/v4",
  }),
  routeCase("a decision for another repository", {
    repositoryId: "102",
  }),
  routeCase("a decision for another account", {
    principalId: "8",
  }),
  routeCase("a decision for another web origin", {
    webOrigin: "https://git.other.invalid",
  }),
  destinationCase(
    "a configuration that moved to another web origin",
    {
      configured: target({}, "https://git.other.invalid"),
      pushed: [target({}, "https://git.other.invalid")],
    },
    "disabled",
  ),
  destinationCase(
    "a destination saved for another project",
    {
      projectId: "PROJECT-b",
      routes: [
        routeWith({
          projectId: "PROJECT-b",
        }),
      ],
    },
    "disabled",
  ),
  destinationCase(
    "the right decision between wrong ones",
    {
      routes: [
        routeWith({
          repositoryId: "102",
        }),
        approvedRoute,
        routeWith({
          principalId: "8",
        }),
      ],
    },
    undefined,
  ),
  destinationCase(
    "an alias that selects nothing",
    {
      configured: nothing(),
    },
    "destination",
  ),
  destinationCase(
    "another repository ID",
    {
      configured: target({
        repositoryId: "102",
      }),
    },
    "destination",
  ),
  destinationCase(
    "another account",
    {
      configured: target({
        principalId: "8",
      }),
    },
    "destination",
  ),
  originCase("HTTP on another host", "http://git.example.invalid", "transport"),
  originCase("HTTP on the loopback", "http://127.0.0.1:8080", undefined),
  originCase("HTTPS with a port", "https://git.example.invalid:8443", undefined),
  destinationCase(
    "no push address",
    {
      pushed: [],
    },
    "remote",
  ),
  destinationCase(
    "two push addresses",
    {
      pushed: [
        target(),
        target({
          alias: "other",
        }),
      ],
    },
    "multiple",
  ),
  destinationCase(
    "two equal push addresses",
    {
      pushed: [target(), target()],
    },
    "multiple",
  ),
  destinationCase(
    "an address that selects nothing",
    {
      pushed: [nothing()],
    },
    "destination",
  ),
  destinationCase(
    "an address of another alias",
    {
      pushed: [
        target({
          alias: "other",
        }),
      ],
    },
    "destination",
  ),
  destinationCase(
    "no route and no push address",
    {
      routes: [],
      pushed: [],
    },
    "disabled",
  ),
  destinationCase(
    "another account on unprotected HTTP",
    {
      configured: target(
        {
          principalId: "8",
        },
        "http://git.example.invalid",
      ),
      routes: [
        routeWith({
          webOrigin: "http://git.example.invalid",
        }),
      ],
    },
    "destination",
  ),
  destinationCase(
    "unprotected HTTP and no push address",
    {
      configured: target({}, "http://git.example.invalid"),
      pushed: [],
      routes: [
        routeWith({
          webOrigin: "http://git.example.invalid",
        }),
      ],
    },
    "transport",
  ),
];

/** Expect the reason against one destination. */
function expectDestinationRefusal({ differences, reason }: DestinationCase) {
  const check: DestinationCheck = {
    destination: approvedDestination,
    projectId: "PROJECT-a",
    configured: target(),
    pushed: [target()],
    routes: [approvedRoute],
    ...differences,
  };

  expect(destinationRefusal(check)).toBe(reason);
}

test.for(destinationCases)("judges $change as $reason", expectDestinationRefusal);

/** Expect that a decision enables a push for its own web origin only. */
function expectOriginBoundRoute() {
  const routes = [approvedRoute];

  const equal = hasRoute(routes, "PROJECT-a", approvedDestination, "https://git.example.invalid");

  const moved = hasRoute(routes, "PROJECT-a", approvedDestination, "https://git.other.invalid");

  expect([equal, moved]).toEqual([true, false]);
}

test("enables a push for the web origin of its decision only", expectOriginBoundRoute);

/** Expect encoded path segments below a web origin that keeps its port. */
function expectEncodedAddress() {
  const address = publicationAddress({
    instance: instanceAt("https://git.example.invalid:8443"),
    mapping: {
      alias: "target",
      instance: "host-a",
      path: ["équipe", "tools[1]", "widgets"],
      repositoryId: "101",
      principalId: "7",
    },
  });

  expect(address).toBe("https://git.example.invalid:8443/%C3%A9quipe/tools%5B1%5D/widgets.git");
}

test("builds the push address from encoded path segments", expectEncodedAddress);

const payloadAddress = "https://git.example.invalid/acme/widgets.git";

const payloadBasis: PublicationBasis = {
  base: otherId,
  acceptance: "ACCEPTANCE-1",
};

const updatePayload =
  '{"version":1,"address":"https://git.example.invalid/acme/widgets.git",' +
  '"ref":"refs/heads/feature/one",' +
  '"expected":"1111111111111111111111111111111111111111",' +
  '"revision":"2222222222222222222222222222222222222222",' +
  '"base":"3333333333333333333333333333333333333333",' +
  '"acceptance":"ACCEPTANCE-1"}';

const creationPayload =
  '{"version":1,"address":"https://git.example.invalid/acme/widgets.git",' +
  '"ref":"refs/heads/feature/one",' +
  '"expected":null,' +
  '"revision":"2222222222222222222222222222222222222222",' +
  '"base":"3333333333333333333333333333333333333333",' +
  '"acceptance":"ACCEPTANCE-1"}';

/** Describe one payload and its exact text. */
type PayloadCase = {
  /** Name what the payload covers. */
  readonly change: string;

  /** Supply the push address. */
  readonly address: string;

  /** Supply the update. */
  readonly update: RefUpdate;

  /** Supply the accepted change. */
  readonly basis: PublicationBasis;

  /** Supply the written-out text. */
  readonly text: string;
};

/** Describe a payload that differs from the approved update in one field. */
function changedPayload(
  change: string,
  text: string,
  differences: Partial<Pick<PayloadCase, "address" | "update" | "basis">>,
): PayloadCase {
  return {
    change,
    address: payloadAddress,
    update: updateWith(),
    basis: payloadBasis,
    text,
    ...differences,
  };
}

const payloadCases: readonly PayloadCase[] = [
  changedPayload("an update", updatePayload, {}),
  changedPayload("a creation", creationPayload, {
    update: updateWith({
      expected: null,
    }),
  }),
  changedPayload("another address", updatePayload.replace("widgets.git", "gadgets.git"), {
    address: "https://git.example.invalid/acme/gadgets.git",
  }),
  changedPayload("another ref", updatePayload.replace("feature/one", "feature/two"), {
    update: updateWith({
      ref: "refs/heads/feature/two",
    }),
  }),
  changedPayload("another expected value", updatePayload.replace(oldId, otherId), {
    update: updateWith({
      expected: otherId,
    }),
  }),
  changedPayload("another revision", updatePayload.replace(newId, otherId), {
    update: updateWith({
      revision: otherId,
    }),
  }),
  changedPayload("another base", updatePayload.replace(otherId, oldId), {
    basis: {
      base: oldId,
      acceptance: "ACCEPTANCE-1",
    },
  }),
  changedPayload("another acceptance", updatePayload.replace("ACCEPTANCE-1", "ACCEPTANCE-2"), {
    basis: {
      base: otherId,
      acceptance: "ACCEPTANCE-2",
    },
  }),
];

/** Expect the exact bytes that an approval covers. */
function expectPayload({ address, update, basis, text }: PayloadCase) {
  const payload = publicationPayload(address, update, basis);

  expect(Buffer.from(payload).toString("utf8")).toBe(text);
}

test.for(payloadCases)("encodes $change in a fixed order", expectPayload);

/** Describe one observed tip and its relation to an update. */
type StateCase = {
  /** Name the observation. */
  readonly observation: string;

  /** Supply the value that the update expects. */
  readonly expected:
    /** The branch was at this commit. */
    | string
    /** The branch did not exist. */
    | null;

  /** Supply the observed tip. */
  readonly tip:
    /** The branch is at this commit. */
    | string
    /** The branch does not exist. */
    | null;

  /** Supply the expected relation. */
  readonly state: RemoteState;
};

/** Describe one observation of a branch. */
function stateCase(
  observation: string,
  expected: StateCase["expected"],
  tip: StateCase["tip"],
  state: RemoteState,
): StateCase {
  return {
    observation,
    expected,
    tip,
    state,
  };
}

const stateCases: readonly StateCase[] = [
  stateCase("the new commit after an update", oldId, newId, "matches"),
  stateCase("the new commit after a creation", null, newId, "matches"),
  stateCase("the expected commit", oldId, oldId, "unchanged"),
  stateCase("an absent branch before a creation", null, null, "unchanged"),
  stateCase("an absent branch for an update", oldId, null, "moved"),
  stateCase("another commit for an update", oldId, otherId, "moved"),
  stateCase("another commit for a creation", null, otherId, "moved"),
];

/** Expect the relation between an observed tip and an update. */
function expectRemoteState({ expected, tip, state }: StateCase) {
  const update = updateWith({
    expected,
  });

  expect(remoteState(update, tip)).toBe(state);
}

test.for(stateCases)("reports $observation as $state", expectRemoteState);
