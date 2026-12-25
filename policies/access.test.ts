import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { authorize } from "./access.ts";

const request = {
  actorId: "ACTOR-owner",
  projectId: "PROJECT-a",
  action: "repository.read",
  target: "repo-a",
};

const reviewer = {
  actorId: request.actorId,
  projectId: request.projectId,
  target: request.target,
  stageId: "STAGE-review",
  environment: "preview",
  role: "reviewer",
};

const editor = {
  ...reviewer,
  role: "implementer",
};

const current = {
  actorId: request.actorId,
  projectId: request.projectId,
  resource: {
    projectId: request.projectId,
    target: request.target,
  },
  action: request.action,
  stageId: reviewer.stageId,
  environment: reviewer.environment,
  lineage: [reviewer],
  tools: ["repository.read"],
};

/** Return denial details or fail on approval, using the original request by default. */
function denial(scope: unknown, input: unknown = request) {
  return Effect.flip(authorize(input, Effect.succeed(scope)));
}

it.effect(
  "bind a decision to the authenticated actor and the resolved operation",
  /** Authorization requires the authenticated actor, project, target, and action to match the request. */
  function matchRequestToScope() {
    return Effect.gen(
      /** Try a matching request, then vary request details and resource ownership. */
      function* varyRequestAndResourceIdentity() {
        const allowed = yield* authorize(request, Effect.succeed(current));

        expectMatchingReadAllowed(allowed, request);

        for (const override of [
          {
            actorId: "ACTOR-other",
          },
          {
            projectId: "PROJECT-b",
          },
          {
            target: "repo-b",
          },
          {
            action: "repository.write",
          },
        ]) {
          expectAccessReason(
            (yield* denial(current, {
              ...request,
              ...override,
            })).reason,
            "identity",
          );
        }

        const foreign = {
          ...current.resource,
          projectId: "PROJECT-b",
        };

        expectAccessReason(
          (yield* denial({
            ...current,
            resource: foreign,
          })).reason,
          "identity",
        );

        // The resource still matches here, so only the actor's own project can refuse.
        expectAccessReason(
          (yield* denial({
            ...current,
            projectId: "PROJECT-b",
          })).reason,
          "identity",
        );
      },
    );
  },
);

it.effect(
  "a malformed request is refused before any current fact is read",
  /** Invalid input must not cause a lookup of private policy data. */
  function validateRequestFirst() {
    return Effect.gen(
      /** Count resolutions while the request names an unknown action. */
      function* submitMalformedRequest() {
        let resolutions = 0;

        const resolve = Effect.sync(
          /** Record that the policy facts were read. */
          function resolveFacts() {
            resolutions += 1;

            return current;
          },
        );

        const malformed = {
          ...request,
          action: "shell",
        };

        expectAccessReason((yield* Effect.flip(authorize(malformed, resolve))).reason, "invalid");

        expectNoResolution(resolutions, 0);
      },
    );
  },
);

/** The resolver never ran. */
function expectNoResolution(observed: number, expected: number) {
  expect(observed).toBe(expected);
}

/** Authorization returns the matching read request unchanged. */
function expectMatchingReadAllowed(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/**
 * Check why the requested operation lacks authorization.
 * @param observed - Access decision reason.
 * @param expected - Required reason.
 * @returns Nothing; a mismatch fails the test.
 */
function expectAccessReason(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

it.effect(
  "intersect every ancestor role with its exact context",
  /** Every ancestor must permit the write in the exact request context. */
  function requireEveryAncestorGrant() {
    return Effect.gen(
      /** Try an authorized write, then vary ancestor roles and individual context details. */
      function* varyWriteAncestry() {
        const write = {
          ...request,
          action: "repository.write",
        };

        const route = {
          ...current,
          action: write.action,
          tools: [write.action],
          lineage: [editor],
        };

        expectImplementerWriteAllowed(yield* authorize(write, Effect.succeed(route)), write);

        for (const lineage of [[reviewer, editor, editor], [editor, reviewer], [reviewer]]) {
          expectAccessReason(
            (yield* denial(
              {
                ...route,
                lineage,
              },
              write,
            )).reason,
            "grant",
          );
        }

        for (const restriction of [
          {
            stageId: "STAGE-plan",
          },
          {
            environment: "production",
          },
          {
            target: "repo-b",
          },
          {
            actorId: "ACTOR-peer",
          },
          {
            projectId: "PROJECT-b",
          },
        ]) {
          const lineage = [
            {
              ...editor,
              ...restriction,
            },
            editor,
          ];

          expectAccessReason(
            (yield* denial(
              {
                ...route,
                lineage,
              },
              write,
            )).reason,
            "grant",
          );
        }
      },
    );
  },
);

/** Authorization returns the write request unchanged for a matching implementer. */
function expectImplementerWriteAllowed(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

it.effect(
  "reject the entire read profile when another tool can escape it",
  /** Adding an unsafe or unknown tool invalidates the entire read profile. */
  function rejectUnsafeReadProfiles() {
    return Effect.gen(
      /** Try unsafe tool combinations, unsupported actions, empty lineage, and a caller-supplied role. */
      function* varyReadAccessInputs() {
        for (const path of ["shell", "terminal", "repository.write", "unknown-tool"]) {
          const tools = [...current.tools, path];

          expectAccessReason(
            (yield* denial({
              ...current,
              tools,
            })).reason,
            "profile",
          );
        }

        const editorScope = {
          ...current,
          lineage: [editor],
          tools: ["repository.write"],
        };

        // Every listed tool is permitted, but none of them is the requested read.
        expectAccessReason((yield* denial(editorScope)).reason, "profile");

        const unknownFact = {
          ...current,
          unrestricted: true,
        };

        expectAccessReason((yield* denial(unknownFact)).reason, "invalid");

        for (const action of ["shell", "terminal", "unknown", "toString"]) {
          expectAccessReason(
            (yield* denial(
              {
                ...current,
                action,
              },
              {
                ...request,
                action,
              },
            )).reason,
            "invalid",
          );
        }

        expectAccessReason(
          (yield* denial({
            ...current,
            lineage: [],
          })).reason,
          "invalid",
        );

        expectAccessReason(
          (yield* denial(current, {
            ...request,
            role: "implementer",
          })).reason,
          "invalid",
        );
      },
    );
  },
);

it.effect(
  "recheck lookup, dispatch and retry without reusing an earlier allow",
  /** Lookup, dispatch, and retries each require approval under the current policy. */
  function reauthorizeLookupAndDispatch() {
    return Effect.gen(
      /** Change and restore policy around lookup and dispatch, recording successful disclosures. */
      function* varyDisclosurePolicy() {
        let policy = current;

        const read = authorize(
          request,
          Effect.sync(
            /** Return the policy in effect when the read runs. */
            function currentReadPolicy() {
              return policy;
            },
          ),
        );

        const disclosed: string[] = [];

        /** Prepare to record history disclosure after lookup authorization succeeds. */
        function prepareHistoryDisclosure() {
          return Effect.sync(
            /** Record history disclosure and return the updated disclosure count. */
            function recordHistoryDisclosure() {
              return disclosed.push("history");
            },
          );
        }

        const lookup = Effect.andThen(read, prepareHistoryDisclosure);

        /** Prepare to record output disclosure after dispatch authorization succeeds. */
        function prepareOutputDisclosure() {
          return Effect.sync(
            /** Record output disclosure and return the updated disclosure count. */
            function recordOutputDisclosure() {
              return disclosed.push("result");
            },
          );
        }

        const dispatch = Effect.andThen(read, prepareOutputDisclosure);

        policy = {
          ...current,
          environment: "production",
        };

        expectAccessReason((yield* Effect.flip(lookup)).reason, "grant");

        policy = current;

        yield* lookup;

        policy = {
          ...current,
          tools: ["repository.read", "shell"],
        };

        expectAccessReason((yield* Effect.flip(dispatch)).reason, "profile");

        policy = current;

        yield* dispatch;

        expectOrderedDisclosures(disclosed, ["history", "result"]);
      },
    );
  },
);

/** The log records exactly one history disclosure followed by one result disclosure. */
function expectOrderedDisclosures(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toEqual(expected);
}

it.effect(
  "downgrading an ancestor prevents a previously allowed write on retry",
  /** Downgrading the parent to reviewer blocks a previously authorized write on retry. */
  function blockWriteAfterDowngrade() {
    return Effect.gen(
      /** Publish once, downgrade the parent to reviewer, then retry the write. */
      function* retryWithReviewerParent() {
        const write = {
          ...request,
          action: "repository.write",
        };

        let parent = editor;
        let revision = 0;

        const resolve = Effect.sync(
          /** Build the repository write scope with the current parent and implementer. */
          function currentWriteScope() {
            return {
              ...current,
              action: write.action,
              lineage: [parent, editor],
              tools: [write.action],
            };
          },
        );

        /** Prepare to advance the revision only after write authorization succeeds. */
        function prepareRevisionIncrement() {
          return Effect.sync(
            /** Increment the revision by one and return its new value. */
            function advancePublicationRevision() {
              return ++revision;
            },
          );
        }

        const publish = Effect.andThen(authorize(write, resolve), prepareRevisionIncrement);

        yield* publish;

        parent = reviewer;

        expectAccessReason((yield* Effect.flip(publish)).reason, "grant");

        expectSingleRevision(revision, 1);
      },
    );
  },
);

/** The denied retry leaves the revision at one. */
function expectSingleRevision(observed: number, expected: number) {
  expect(observed).toBe(expected);
}

it.effect.each(["ci.run", "ci.retry", "ci.cancel", "change.merge"])(
  "only an implementer with the matching tool may request %s",
  /** A controlled action needs the role and the tool of exactly this action. */
  function limitControlledAction(action) {
    return Effect.gen(
      /** Permit the implementer, then vary the chain of roles and the tool profile. */
      function* varyControlledAccess() {
        const control = {
          ...request,
          action,
        };

        const route = {
          ...current,
          action,
          tools: [action],
          lineage: [editor],
        };

        expectControlledActionAllowed(yield* authorize(control, Effect.succeed(route)), control);

        for (const lineage of [[reviewer], [reviewer, editor], [editor, reviewer]]) {
          expectAccessReason(
            (yield* denial(
              {
                ...route,
                lineage,
              },
              control,
            )).reason,
            "grant",
          );
        }

        expectAccessReason(
          (yield* denial(
            {
              ...route,
              tools: ["repository.read"],
            },
            control,
          )).reason,
          "profile",
        );
      },
    );
  },
);

/** Authorization returns the controlled request unchanged for a matching implementer. */
function expectControlledActionAllowed(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

it.effect(
  "facts for a repository write do not permit a merge",
  /** A merge is its own action and never part of a write. */
  function separateMerge() {
    return Effect.gen(
      /** Ask for a merge while the facts describe a repository write. */
      function* requestMerge() {
        const facts = {
          ...current,
          action: "repository.write",
          tools: ["repository.write"],
          lineage: [editor],
        };

        const control = {
          ...request,
          action: "change.merge",
        };

        expectAccessReason((yield* denial(facts, control)).reason, "identity");
      },
    );
  },
);

it.effect(
  "facts for the start of an execution do not permit a CI start",
  /** One action of the current facts never stands for another. */
  function separateCiStart() {
    return Effect.gen(
      /** Ask for a CI start while the facts describe an execution start. */
      function* requestCiStart() {
        const facts = {
          ...current,
          action: "execution.start",
          tools: ["execution.start"],
          lineage: [editor],
        };

        const control = {
          ...request,
          action: "ci.run",
        };

        expectAccessReason((yield* denial(facts, control)).reason, "identity");
      },
    );
  },
);
