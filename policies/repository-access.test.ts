import { expect, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { admitRepository, authorizeScope } from "./repository-access.ts";

const scope = {
  actorId: "ACTOR-owner",
  projectId: "PROJECT-a",
  alias: "widgets",
};

const context = {
  actorId: scope.actorId,
  projectId: scope.projectId,
  stageId: "STAGE-review",
  environment: "preview",
};

const reviewer = {
  ...context,
  target: scope.alias,
  role: "reviewer",
};

const current = {
  ...context,
  resource: {
    projectId: scope.projectId,
    target: scope.alias,
  },
  action: "repository.read",
  lineage: [reviewer],
  tools: ["repository.read"],
};

/** Decide one scope against fresh facts and keep the outcome as a value. */
function decide(requested: typeof scope, facts: object = current) {
  return Effect.result(authorizeScope(requested, Effect.succeed(facts)));
}

/** Require an accepted decision. */
function expectAllowed(observed: Result.Result<unknown, unknown>) {
  expect(observed).toMatchObject({
    _tag: "Success",
  });
}

/** Require a typed refusal with the given fields. */
function expectDenied(observed: Result.Result<unknown, unknown>, expected: object) {
  expect(observed).toMatchObject({
    _tag: "Failure",
    failure: expected,
  });
}

it.effect(
  "allow the exact actor, project, read action and alias",
  /** The matching grant permits the read. */
  function allowExactScope() {
    return Effect.map(decide(scope), expectAllowed);
  },
);

it.effect.each<[string, Partial<typeof scope>]>([
  [
    "project",
    {
      projectId: "PROJECT-b",
    },
  ],
  [
    "actor",
    {
      actorId: "ACTOR-other",
    },
  ],
  [
    "alias",
    {
      alias: "gadgets",
    },
  ],
])(
  "deny another %s",
  /** The exact scope passes, and the one difference denies. */
  function denyOtherScope([_name, difference]) {
    return Effect.gen(
      /** Allow the exact scope, then deny the one that differs. */
      function* compareScopes() {
        expectAllowed(yield* decide(scope));

        const outcome = yield* decide({
          ...scope,
          ...difference,
        });

        expectDenied(outcome, {
          _tag: "AccessDenied",
        });
      },
    );
  },
);

it.effect(
  "deny a grant for repository.write alone",
  /** Permission to write does not stand in for the requested read. */
  function denyWriteOnlyGrant() {
    return Effect.gen(
      /** Allow the read grant, then deny facts that only permit writing. */
      function* compareReadAndWriteGrants() {
        expectAllowed(yield* decide(scope));

        const writeOnly = {
          ...current,
          action: "repository.write",
          lineage: [
            {
              ...reviewer,
              role: "implementer",
            },
          ],
          tools: ["repository.write"],
        };

        expectDenied(yield* decide(scope, writeOnly), {
          _tag: "AccessDenied",
        });
      },
    );
  },
);

const identity = {
  repositoryId: "101",
  principalId: "11",
};

it.each([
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
])(
  "deny another %s with its own reason",
  /** Matching identities are admitted, and the one difference is named. */
  function denyOtherIdentity(reason, difference) {
    expectAllowed(admitRepository(identity, identity));

    const observed = {
      ...identity,
      ...difference,
    };

    expectDenied(admitRepository(identity, observed), {
      _tag: "RepositoryDenied",
      reason,
    });
  },
);
