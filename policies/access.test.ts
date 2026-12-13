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

const editor = { ...reviewer, role: "implementer" };

const current = {
  actorId: request.actorId,
  projectId: request.projectId,
  resource: { projectId: request.projectId, target: request.target },
  action: request.action,
  stageId: reviewer.stageId,
  environment: reviewer.environment,
  lineage: [reviewer],
  tools: ["repository.read"],
};

function denial(scope: unknown, input: unknown = request) {
  return Effect.flip(authorize(input, Effect.succeed(scope)));
}

it.effect("bind a decision to the authenticated actor and the resolved operation", () =>
  Effect.gen(function* () {
    const allowed = yield* authorize(request, Effect.succeed(current));

    expect(allowed).toEqual(request);

    for (const override of [
      { actorId: "ACTOR-other" },
      { projectId: "PROJECT-b" },
      { target: "repo-b" },
      { action: "repository.write" },
    ]) {
      expect((yield* denial(current, { ...request, ...override })).reason).toBe("identity");
    }

    const foreign = { ...current.resource, projectId: "PROJECT-b" };
    expect((yield* denial({ ...current, resource: foreign })).reason).toBe("identity");
  }),
);

it.effect("intersect every ancestor role with its exact context", () =>
  Effect.gen(function* () {
    const write = { ...request, action: "repository.write" };
    const route = { ...current, action: write.action, tools: [write.action], lineage: [editor] };

    expect(yield* authorize(write, Effect.succeed(route))).toEqual(write);

    for (const lineage of [[reviewer, editor, editor], [editor, reviewer], [reviewer]]) {
      expect((yield* denial({ ...route, lineage }, write)).reason).toBe("grant");
    }

    for (const restriction of [
      { stageId: "STAGE-plan" },
      { environment: "production" },
      { target: "repo-b" },
      { actorId: "ACTOR-peer" },
      { projectId: "PROJECT-b" },
    ]) {
      const lineage = [{ ...editor, ...restriction }, editor];
      expect((yield* denial({ ...route, lineage }, write)).reason).toBe("grant");
    }
  }),
);

it.effect("reject the entire read profile when another tool can escape it", () =>
  Effect.gen(function* () {
    for (const path of ["shell", "terminal", "repository.write", "unknown-tool"]) {
      const tools = [...current.tools, path];
      expect((yield* denial({ ...current, tools })).reason).toBe("profile");
    }

    for (const action of ["shell", "terminal", "unknown", "toString"]) {
      expect((yield* denial({ ...current, action }, { ...request, action })).reason).toBe(
        "invalid",
      );
    }

    expect((yield* denial({ ...current, lineage: [] })).reason).toBe("invalid");
    expect((yield* denial(current, { ...request, role: "implementer" })).reason).toBe("invalid");
  }),
);

it.effect("recheck lookup, dispatch and retry without reusing an earlier allow", () =>
  Effect.gen(function* () {
    let policy = current;
    const read = authorize(
      request,
      Effect.sync(() => policy),
    );
    const disclosed: string[] = [];

    const lookup = Effect.andThen(read, () => Effect.sync(() => disclosed.push("history")));
    const dispatch = Effect.andThen(read, () => Effect.sync(() => disclosed.push("result")));

    policy = { ...current, environment: "production" };
    expect((yield* Effect.flip(lookup)).reason).toBe("grant");

    policy = current;
    yield* lookup;

    policy = { ...current, tools: ["repository.read", "shell"] };
    expect((yield* Effect.flip(dispatch)).reason).toBe("profile");

    policy = current;
    yield* dispatch;

    expect(disclosed).toEqual(["history", "result"]);
  }),
);

it.effect("downgrading an ancestor prevents a previously allowed write on retry", () =>
  Effect.gen(function* () {
    const write = { ...request, action: "repository.write" };
    let parent = editor;
    let revision = 0;

    const resolve = Effect.sync(() => ({
      ...current,
      action: write.action,
      lineage: [parent, editor],
      tools: [write.action],
    }));

    const publish = Effect.andThen(authorize(write, resolve), () => Effect.sync(() => ++revision));
    yield* publish;

    parent = reviewer;

    expect((yield* Effect.flip(publish)).reason).toBe("grant");
    expect(revision).toBe(1);
  }),
);
