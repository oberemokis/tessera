import { Result } from "effect";
import { describe, expect, test } from "vitest";
import { decodeRepositoryBinding, type RepositoryBinding } from "../core/repository.ts";
import {
  adoptionFor,
  enforcementRefusal,
  type MergeAdoption,
  type MergeMethod,
  type MergeReason,
  type MergeSupport,
  supportOf,
  type TargetRules,
} from "./change-merge.ts";

/** Decode a verified lookup of the target repository. */
function targetRepository(): RepositoryBinding {
  return Result.getOrThrow(
    decodeRepositoryBinding({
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
      apiRoot: "https://git.example.test/api/v3",
      apiVersion: "2022-11-28",
      release: null,
      repositoryId: "101",
      principalId: "11",
    }),
  );
}

const destination = targetRepository();

const adopted: MergeAdoption = {
  projectId: "PROJECT-a",
  adapter: "forge",
  apiRoot: "https://git.example.test/api/v3",
  repositoryId: "101",
  principalId: "11",
  method: "merge",
  targetBranch: "main",
  checks: {
    candidate: {
      kind: "head",
    },
    checks: [
      {
        kind: "check",
        appId: "15368",
        name: "test",
      },
      {
        kind: "check",
        appId: "41",
        name: "lint",
      },
    ],
  },
  approvals: 2,
  resolvedDiscussions: true,
};

const enforced: TargetRules = {
  upToDate: true,
  checks: [
    {
      name: "test",
      producerId: "15368",
    },
    {
      name: "lint",
      producerId: "41",
    },
  ],
  approvals: 2,
  resolvedDiscussions: true,
  methods: ["merge", "squash"],
  queue: false,
  bypass: "never",
  digest: "d".repeat(64),
};

const listed = {
  projectId: "PROJECT-a",
  destination,
  targetBranch: "main",
};

const wanted: Parameters<typeof adoptionFor>[0] = {
  ...listed,
  method: "merge",
};

/** Build the adopted decision with some fields replaced. */
function adoptionWith(changes: Partial<MergeAdoption> = {}): MergeAdoption {
  return {
    ...adopted,
    ...changes,
  };
}

/** Build the enforced rules with some fields replaced. */
function rulesWith(changes: Partial<TargetRules> = {}): TargetRules {
  return {
    ...enforced,
    ...changes,
  };
}

/** The decision returns exactly this value. */
function expectValue(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Read a found decision or its reason as a plain value. */
function outcomeOf(result: Result.Result<MergeAdoption, MergeReason>) {
  if (Result.isSuccess(result)) {
    return {
      decision: result.success,
    };
  }

  return {
    reason: result.failure,
  };
}

/** Name one difference between a recorded decision and the wanted target. */
type OtherTargetCase = {
  /** Name the difference in the case title. */
  readonly name: string;

  /** Supply the difference in the decision. */
  readonly changes: Partial<MergeAdoption>;
};

describe(
  "adoptionFor",
  /** Find the recorded decision. */ function describeAdoptionFor() {
    test(
      "give the decision of the exact target",
      /** Nothing differs between the decision and the wanted target. */
      function findExactDecision() {
        expectValue(outcomeOf(adoptionFor(wanted, [adopted])), {
          decision: adopted,
        });
      },
    );

    test(
      "find the exact decision behind one of another branch",
      /** The first entry of the record does not decide alone. */
      function skipOtherDecision() {
        const release = adoptionWith({
          targetBranch: "release",
        });

        expectValue(outcomeOf(adoptionFor(wanted, [release, adopted])), {
          decision: adopted,
        });
      },
    );

    test.each<OtherTargetCase>([
      {
        name: "project",
        changes: {
          projectId: "PROJECT-b",
        },
      },
      {
        name: "installation",
        changes: {
          adapter: "other-forge",
        },
      },
      {
        name: "API root",
        changes: {
          apiRoot: "https://other.example.test/api/v3",
        },
      },
      {
        name: "repository",
        changes: {
          repositoryId: "102",
        },
      },
      {
        name: "account",
        changes: {
          principalId: "12",
        },
      },
      {
        name: "target branch",
        changes: {
          targetBranch: "release",
        },
      },
      {
        name: "branch that only begins like the wanted one",
        changes: {
          targetBranch: "main-2",
        },
      },
      {
        name: "branch that the wanted one only begins with",
        changes: {
          targetBranch: "mai",
        },
      },
    ])(
      "does not adopt a decision of another $name",
      /** One difference removes the adoption. */
      function refuseOtherTarget({ changes }) {
        expectValue(outcomeOf(adoptionFor(wanted, [adoptionWith(changes)])), {
          reason: "notAdopted",
        });
      },
    );

    test.each<MergeMethod>(["squash", "rebase", "fastForward", "queue"])(
      "does not adopt the method %s by a decision of a merge commit",
      /** Only the requested method differs from the decision. */
      function refuseOtherMethod(method) {
        const request = {
          ...wanted,
          method,
        };

        expectValue(outcomeOf(adoptionFor(request, [adopted])), {
          reason: "notAdopted",
        });
      },
    );

    test(
      "adopt nothing from an empty list",
      /** No method is enabled by default. */
      function refuseEmptyList() {
        expectValue(outcomeOf(adoptionFor(wanted, [])), {
          reason: "notAdopted",
        });
      },
    );
  },
);

/** Name one change of the rules that leaves a condition unenforced. */
type UnenforcedCase = {
  /** Name the change in the case title. */
  readonly name: string;

  /** Name the expected reason. */
  readonly reason: MergeReason;

  /** Supply the change. */
  readonly changes: Partial<TargetRules>;
};

/** Replace the first required check, and keep the second one. */
function withTestCheck(name: string, producerId: string | null): Partial<TargetRules> {
  return {
    checks: [
      {
        name,
        producerId,
      },
      {
        name: "lint",
        producerId: "41",
      },
    ],
  };
}

/** Replace the producer of the second required check, and keep the first one. */
function withLintCheck(producerId: string | null): Partial<TargetRules> {
  return {
    checks: [
      {
        name: "test",
        producerId: "15368",
      },
      {
        name: "lint",
        producerId,
      },
    ],
  };
}

describe(
  "enforcementRefusal",
  /** Compare the rules with the decision. */ function describeEnforcementRefusal() {
    test(
      "accept rules that enforce everything",
      /** The rules require exactly what the decision asks for. */
      function acceptEnforced() {
        expectValue(enforcementRefusal(adopted, enforced), undefined);
      },
    );

    test.each<UnenforcedCase>([
      {
        name: "a possible bypass",
        reason: "bypass",
        changes: {
          bypass: "possible",
        },
      },
      {
        name: "an unknown bypass",
        reason: "bypass",
        changes: {
          bypass: "unknown",
        },
      },
      {
        name: "a queue",
        reason: "queue",
        changes: {
          queue: true,
        },
      },
      {
        name: "a rule that accepts an outdated head",
        reason: "targetUnpinned",
        changes: {
          upToDate: false,
        },
      },
      {
        name: "a method that is not allowed",
        reason: "rules",
        changes: {
          methods: ["squash", "rebase"],
        },
      },
      {
        name: "a missing check",
        reason: "rules",
        changes: {
          checks: [
            {
              name: "lint",
              producerId: "41",
            },
          ],
        },
      },
      {
        name: "a check of another name",
        reason: "rules",
        changes: withTestCheck("test-2", "15368"),
      },
      {
        name: "a check of another producer",
        reason: "rules",
        changes: withTestCheck("test", "999"),
      },
      {
        name: "a check without a producer",
        reason: "rules",
        changes: withTestCheck("test", null),
      },
      {
        name: "a second check of another producer",
        reason: "rules",
        changes: withLintCheck("42"),
      },
      {
        name: "a second check without a producer",
        reason: "rules",
        changes: withLintCheck(null),
      },
      {
        name: "one approval fewer",
        reason: "rules",
        changes: {
          approvals: 1,
        },
      },
      {
        name: "discussions that are not enforced",
        reason: "rules",
        changes: {
          resolvedDiscussions: false,
        },
      },
    ])(
      "refuses $name as $reason",
      /** One change of the enforced rules decides. */
      function refuseUnenforced({ reason, changes }) {
        expectValue(enforcementRefusal(adopted, rulesWith(changes)), reason);
      },
    );

    test(
      "refuses a required status, because a rule of the host never names its account",
      /** A rule names an application, whose ID could equal the ID of an account by chance. */
      function refuseRequiredStatus() {
        const withStatus = adoptionWith({
          checks: {
            candidate: {
              kind: "head",
            },
            checks: [
              ...adopted.checks.checks,
              {
                kind: "status",
                context: "deploy",
                creatorId: "77",
              },
            ],
          },
        });

        const naming = rulesWith({
          checks: [
            ...enforced.checks,
            {
              name: "deploy",
              producerId: "77",
            },
          ],
        });

        expectValue(
          [enforcementRefusal(withStatus, naming), enforcementRefusal(adopted, naming)],
          ["rules", undefined],
        );
      },
    );

    test.each<string | null>(["41", "101", null])(
      "refuses a required pipeline job, although a rule names it with the producer %s",
      /** A rule names an application, and no application answers for a job of a pipeline. */
      function refuseRequiredJob(producerId) {
        const withJob = adoptionWith({
          checks: {
            candidate: {
              kind: "head",
            },
            checks: [
              ...adopted.checks.checks,
              {
                kind: "job",
                name: "required",
                source: "merge_request_event",
                projectId: "101",
              },
            ],
          },
        });

        const naming = rulesWith({
          checks: [
            ...enforced.checks,
            {
              name: "required",
              producerId,
            },
          ],
        });

        expectValue(
          [enforcementRefusal(withJob, naming), enforcementRefusal(adopted, naming)],
          ["rules", undefined],
        );
      },
    );

    test(
      "accept rules that ask for more than the decision",
      /** An additional check, approval or method does not weaken anything. */
      function acceptStricterRules() {
        const stricter = rulesWith({
          checks: [
            ...enforced.checks,
            {
              name: "build",
              producerId: null,
            },
          ],
          approvals: 3,
        });

        expectValue(enforcementRefusal(adopted, stricter), undefined);
      },
    );

    test(
      "accept a check that also has an entry of another producer",
      /** The union of several rules still requires the adopted producer. */
      function acceptSecondProducer() {
        const both = rulesWith({
          checks: [
            {
              name: "test",
              producerId: "999",
            },
            ...enforced.checks,
          ],
        });

        expectValue(enforcementRefusal(adopted, both), undefined);
      },
    );

    test(
      "leave discussions to the rules when the decision does not require them",
      /** Enforced or not, discussions cause no refusal then. */
      function ignoreDiscussions() {
        const lenient = adoptionWith({
          resolvedDiscussions: false,
        });

        const unenforced = rulesWith({
          resolvedDiscussions: false,
        });

        expectValue(
          [enforcementRefusal(lenient, unenforced), enforcementRefusal(lenient, enforced)],
          [undefined, undefined],
        );
      },
    );

    test(
      "report the causes in their fixed order",
      /** Rules with every cause are repaired from the front, one cause at a time. */
      function orderRuleCauses() {
        const everyCause = rulesWith({
          bypass: "possible",
          queue: true,
          upToDate: false,
          approvals: 0,
        });

        const withoutBypass: TargetRules = {
          ...everyCause,
          bypass: "never",
        };

        const withoutQueue: TargetRules = {
          ...withoutBypass,
          queue: false,
        };

        const upToDate: TargetRules = {
          ...withoutQueue,
          upToDate: true,
        };

        expectValue(
          [
            enforcementRefusal(adopted, everyCause),
            enforcementRefusal(adopted, withoutBypass),
            enforcementRefusal(adopted, withoutQueue),
            enforcementRefusal(adopted, upToDate),
            enforcementRefusal(adopted, enforced),
          ],
          ["bypass", "queue", "targetUnpinned", "rules", undefined],
        );
      },
    );
  },
);

/** Write out the complete list with this reason of the merge commit. */
function supportList(merge: MergeReason | null): readonly MergeSupport[] {
  return [
    {
      method: "merge",
      reason: merge,
    },
    {
      method: "squash",
      reason: "notAdopted",
    },
    {
      method: "rebase",
      reason: "notAdopted",
    },
    {
      method: "fastForward",
      reason: "notAdopted",
    },
    {
      method: "queue",
      reason: "queue",
    },
  ];
}

describe(
  "supportOf",
  /** Show every method. */ function describeSupportOf() {
    test(
      "list the adopted merge commit and the refused methods in their fixed order",
      /** The rules allow a squash too, which no decision adopts. */
      function listAdoptedMerge() {
        expectValue(supportOf(listed, [adopted], enforced), supportList(null));
      },
    );

    test(
      "disable the merge commit without a decision",
      /** The queue keeps its own reason. */
      function listWithoutDecisions() {
        expectValue(supportOf(listed, [], enforced), supportList("notAdopted"));
      },
    );

    test(
      "give the merge commit the refusal of the rules",
      /** An adopted method is not offered when the host does not enforce it. */
      function listUnenforcedMerge() {
        const unpinned = rulesWith({
          upToDate: false,
        });

        expectValue(supportOf(listed, [adopted], unpinned), supportList("targetUnpinned"));
      },
    );

    test(
      "keep the queue unavailable for a repository that has one",
      /** The queue of the host also refuses the direct merge commit. */
      function listQueueRepository() {
        const queued = rulesWith({
          queue: true,
          methods: ["merge", "queue"],
        });

        expectValue(supportOf(listed, [adopted], queued), supportList("queue"));
      },
    );
  },
);
