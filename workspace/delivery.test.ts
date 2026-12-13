import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import fs, { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { vi } from "vitest";
import { evidence, fixture, temporaryRoot } from "./delivery-fixture.ts";
import { deliveryPlan } from "./delivery-plan.ts";
import { integrate } from "./delivery.ts";
import { git } from "./git-root.ts";

vi.mock(import("node:fs/promises"), async (load) => {
  const fs = await load();

  return { ...fs, writeFile: vi.fn(fs.writeFile) };
});

let root: string;
let context: Awaited<ReturnType<typeof fixture>>;

beforeEach(async () => {
  root = temporaryRoot();
  context = await fixture(root);
});

afterEach(() => {
  vi.mocked(writeFile).mockReset();
  vi.unstubAllEnvs();
  rmSync(root, { force: true, recursive: true });
});

function deliver() {
  const { project, request, grant } = context;

  return integrate(project, request, () => Effect.succeed(grant));
}

function read(...args: string[]) {
  return Effect.promise(async () => (await git(root, ...args)).trim());
}

const intact = Effect.gen(function* () {
  expect(yield* read("rev-parse", "HEAD")).toBe(context.other);
  expect(yield* read("show", ":source")).toBe("staged");

  expect(readFileSync(join(root, "source"), "utf8")).toBe("unstaged");
  expect(readFileSync(join(root, "notes"), "utf8")).toBe("untracked");
});

// Disturb the real transaction after the adapter's last read, or drop its response.
function interceptUpdate(script: string, reflog = ":") {
  const bin = join(root, "bin");
  mkdirSync(bin);

  const shim = `#!/bin/sh
PATH=\${PATH#*:}
case " $* " in
  *" update-ref --stdin "*) ${script} ;;
  *" reflog show "*) ${reflog} ;;
esac
exec git "$@"
`;
  writeFileSync(join(bin, "git"), shim, { mode: 0o700 });
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
}

it.effect("advances only the approved branch with the exact code and specification", () =>
  Effect.gen(function* () {
    const { revision, base, grant } = context;
    const receipt = yield* deliver();

    expect(receipt).toMatchObject({
      status: "integrated",
      operationId: grant.decision.operationId,
      revision,
      observed: revision,
    });
    expect(yield* read("show", "delivery:source")).toBe("verified");
    expect(yield* read("show", "delivery:specs/req.json")).toBe('{"title":"Verified"}');
    expect(yield* read("rev-parse", "delivery^")).toBe(base);

    yield* intact;
  }),
);

for (const branch of ["delivery", "proposed"]) {
  it.effect(`a ${branch} update during dispatch defeats the Git transaction`, () =>
    Effect.gen(function* () {
      const { base, revision, other } = context;
      const previous = branch === "delivery" ? base : revision;
      interceptUpdate(`git update-ref refs/heads/${branch} ${other} ${previous} || exit 2`);

      const refused = yield* deliver();
      expect(refused.status).toBe("blocked");
      vi.unstubAllEnvs();

      expect(yield* read("rev-parse", "delivery")).toBe(branch === "delivery" ? other : base);
      expect(yield* read("rev-parse", "proposed")).toBe(branch === "proposed" ? other : revision);
      expect(yield* read("show", `${revision}:source`)).toBe("verified");
      yield* intact;

      // Even if someone resets the branch, this operation cannot attempt a second write.
      yield* read("update-ref", `refs/heads/${branch}`, previous, other);
      expect((yield* deliver()).status).toBe("blocked");
      expect(yield* read("rev-parse", "delivery")).toBe(base);
    }),
  );
}

it.effect("never replaces a symbolic target introduced at the same revision", () =>
  Effect.gen(function* () {
    yield* read("branch", "alias", context.base);
    interceptUpdate("git symbolic-ref refs/heads/delivery refs/heads/alias || exit 2");

    expect(yield* deliver()).toMatchObject({ status: "blocked", reason: "Target" });
    vi.unstubAllEnvs();

    expect(yield* read("symbolic-ref", "refs/heads/delivery")).toBe("refs/heads/alias");
    expect(yield* read("rev-parse", "alias")).toBe(context.base);
    yield* intact;
  }),
);

it.effect("a checked-out target appearing at prepare keeps its original base and edits", () =>
  Effect.gen(function* () {
    interceptUpdate("git worktree add -q late delivery && echo local >late/source || exit 2");

    expect(yield* deliver()).toMatchObject({ status: "blocked", reason: "Occupied" });
    vi.unstubAllEnvs();

    expect(yield* read("rev-parse", "delivery")).toBe(context.base);
    expect(readFileSync(join(root, "late/source"), "utf8")).toBe("local\n");
    yield* intact;
  }),
);

function deliverDuringPartialWrite(interleave: () => Promise<void>) {
  const { project, request, grant } = context;

  return integrate(project, request, (_, phase) => {
    if (phase === "dispatch") {
      vi.mocked(writeFile).mockImplementationOnce(async (path, data, options) => {
        await fs.writeFile(path, "{", options);
        await interleave();

        await fs.writeFile(path, data);
      });
    }

    return Effect.succeed(grant);
  });
}

it.effect("recovers an interrupted receipt write without another Git update", () =>
  Effect.gen(function* () {
    const { base, revision } = context;
    const initial = deliverDuringPartialWrite(() => Promise.reject(Error("Interrupted write")));

    expect((yield* Effect.flip(initial))._tag).toBe("DeliveryUnavailable");
    expect(yield* read("rev-parse", "delivery")).toBe(revision);

    const recovered = yield* deliver();
    expect(recovered).toMatchObject({ status: "integrated", revision });
    expect(yield* read("reflog", "show", "--format=%H", "delivery")).toBe(`${revision}\n${base}`);

    yield* intact;
  }),
);

it("reconciles an in-flight receipt before the original writer publishes", async () => {
  const { revision, base } = context;
  let replay: unknown;

  const original = deliverDuringPartialWrite(async () => {
    replay = await Effect.runPromise(deliver());
  });

  const receipt = await Effect.runPromise(original);
  expect(receipt).toMatchObject({ status: "integrated", revision });
  expect(replay).toEqual(receipt);

  expect(await git(root, "reflog", "show", "--format=%H", "delivery")).toBe(
    `${revision}\n${base}\n`,
  );
});

it.effect("persists a lost response recovered on the next invocation", () =>
  Effect.gen(function* () {
    const { other, revision } = context;
    interceptUpdate('git "$@"; exit 1', "exit 1");

    const failure = yield* Effect.flip(deliver());
    expect(failure._tag).toBe("DeliveryUnavailable");
    vi.unstubAllEnvs();

    const recovered = yield* deliver();
    expect(recovered).toMatchObject({ status: "integrated", revision });
    yield* read("update-ref", "refs/heads/delivery", other, revision);

    expect(yield* deliver()).toEqual({ ...recovered, observed: other });
    yield* intact;
  }),
);

it.effect("requires a new acceptance, approval and operation after divergence", () =>
  Effect.gen(function* () {
    const { project, request, grant, revision, other } = context;
    yield* read("update-ref", "refs/heads/delivery", other);
    expect(yield* deliver()).toMatchObject({ status: "blocked", reason: "Target" });

    const tree = yield* read("rev-parse", `${revision}^{tree}`);
    const resolved = yield* read("commit-tree", tree, "-p", other, "-m", "resolved");
    yield* read("update-ref", "refs/heads/proposed", resolved, revision);

    const refreshed = {
      ...request,
      approvalId: "APPROVAL-renewed",
      engineering: evidence(other, resolved),
    };
    const { scope } = deliveryPlan(project, refreshed);
    const attempt = (proof: unknown) => integrate(project, refreshed, () => Effect.succeed(proof));

    expect((yield* Effect.flip(attempt(grant)))._tag).toBe("DeliveryDenied");
    expect((yield* Effect.flip(attempt({ ...grant, scope })))._tag).toBe("DeliveryMismatch");
    expect(yield* read("rev-parse", "delivery")).toBe(other);

    const renewed = { scope, decision: { result: "valid", operationId: "OP-renewed" } };
    expect(yield* attempt(renewed)).toMatchObject({ status: "integrated", revision: resolved });
    expect(yield* read("rev-parse", "delivery^")).toBe(other);
    yield* intact;
  }),
);

function misplacedParent() {
  return Effect.gen(function* () {
    const { base, revision } = context;
    const commit = yield* read("cat-file", "commit", revision);
    const rootCommit = commit.replace(`parent ${base}\n`, "");
    const text = rootCommit.replace("\n\n", `\nparent ${base}\n\n`);

    writeFileSync(join(root, "misplaced"), text + "\n");
    const candidate = yield* read("hash-object", "-t", "commit", "-w", "misplaced");
    yield* read("update-ref", "refs/heads/proposed", candidate, revision);

    return candidate;
  });
}

it.effect("rejects a root commit with a misplaced parent header", () =>
  Effect.gen(function* () {
    const { project, request, base, grant } = context;
    const candidate = yield* misplacedParent();
    expect(yield* read("rev-list", "--parents", "-1", candidate)).toBe(candidate);

    const input = { ...request, engineering: evidence(base, candidate) };
    const { scope } = deliveryPlan(project, input);
    const result = yield* integrate(project, input, () => Effect.succeed({ ...grant, scope }));

    expect(result).toMatchObject({ status: "blocked", reason: "Conflict" });
    expect(yield* read("rev-parse", "delivery")).toBe(base);
    expect(yield* read("rev-parse", "proposed")).toBe(candidate);
    yield* intact;
  }),
);

it.effect("keeps conflicting edits on both sides until a new candidate is checked", () =>
  Effect.gen(function* () {
    const { project, request, grant, revision, other } = context;
    yield* read("update-ref", "refs/heads/delivery", other);

    const rebasedPlan = { ...request, engineering: evidence(other, revision) };
    const { scope } = deliveryPlan(project, rebasedPlan);

    const result = yield* integrate(project, rebasedPlan, () =>
      Effect.succeed({ ...grant, scope }),
    );
    expect(result).toMatchObject({ status: "blocked", reason: "Conflict", observed: other });
    expect(yield* read("show", "delivery:source")).toBe("competing");
    expect(yield* read("show", "proposed:source")).toBe("verified");

    yield* intact;
  }),
);

function largeHistory() {
  return Effect.gen(function* () {
    const { other, base } = context;
    const message = "x".repeat(64 * 1024);

    // Keep individual arguments small while taking the reflog over 1 MiB.
    for (let i = 0; i < 9; i++) {
      yield* read("update-ref", "-m", message, "refs/heads/delivery", other, base);
      yield* read("update-ref", "-m", message, "refs/heads/delivery", base, other);
    }

    return yield* read("reflog", "show", "--format=%H", "delivery");
  });
}

it.effect("recovers a lost reply once with more than 1 MiB of reflog history", () =>
  Effect.gen(function* () {
    const { revision } = context;
    const history = yield* largeHistory();
    interceptUpdate('git "$@"; exit 1');

    const recovered = yield* deliver();
    vi.unstubAllEnvs();

    expect(recovered).toMatchObject({ status: "integrated", revision });
    expect(yield* deliver()).toEqual(recovered);
    expect(yield* read("reflog", "show", "--format=%H", "delivery")).toBe(
      `${revision}\n${history}`,
    );

    yield* intact;
  }),
);

it.effect("recovers a lost Git reply and never replays over a later target", () =>
  Effect.gen(function* () {
    const { revision, other } = context;
    interceptUpdate(
      'git "$@" | while read -r line; do [ "$line" = "commit: ok" ] || echo "$line"; done; exit 1',
    );

    const first = yield* deliver();
    vi.unstubAllEnvs();

    expect(first).toMatchObject({ status: "integrated", revision });
    yield* read("update-ref", "refs/heads/delivery", other, revision);

    const replay = yield* deliver();
    expect(replay).toEqual({ ...first, observed: other });
    expect(yield* read("rev-parse", "delivery")).toBe(other);
    expect(yield* read("reflog", "show", "--format=%H", "delivery")).toBe(
      [other, revision, context.base].join("\n"),
    );

    yield* intact;
  }),
);

it.effect("a matching target alone never proves this operation ran", () =>
  Effect.gen(function* () {
    const { base, revision } = context;
    interceptUpdate(`git update-ref refs/heads/delivery ${revision} ${base}; exit 1`);

    expect((yield* deliver()).status).toBe("uncertain");
    vi.unstubAllEnvs();

    yield* read("update-ref", "refs/heads/delivery", base, revision);
    expect((yield* deliver()).status).toBe("uncertain");
    expect(yield* read("rev-parse", "delivery")).toBe(base);
  }),
);

it.effect("a changed candidate or missing test report cannot reuse prior acceptance", () =>
  Effect.gen(function* () {
    const { project, request, grant, other, base } = context;
    const { engineering } = request;
    const current = { ...engineering.current, revision: other };

    for (const change of [{ current }, { verified: engineering.verified.slice(1) }]) {
      const input = { ...request, engineering: { ...engineering, ...change } };
      const failure = yield* Effect.flip(integrate(project, input, () => Effect.succeed(grant)));

      expect(failure._tag).toBe("InvalidDelivery");
    }

    expect(yield* read("rev-parse", "delivery")).toBe(base);
  }),
);

it.effect("binds approval to repository, branch, evidence, candidate and declared delta", () =>
  Effect.gen(function* () {
    const { project, request, grant, other, base, revision } = context;
    const changes = [
      { target: "author" },
      { source: "author" },
      { approvalId: "APPROVAL-another" },
      { engineering: evidence(base, other) },
      { engineering: evidence(base, revision, "another-reviewer") },
      { specification: { ...request.specification, after: request.specification.before } },
    ];

    for (const change of changes) {
      const failure = yield* Effect.flip(
        integrate(project, { ...request, ...change }, () => Effect.succeed(grant)),
      );

      expect(failure._tag).toBe("DeliveryDenied");
    }

    expect(deliveryPlan({ ...project, inode: project.inode + 1n }, request).scope).not.toEqual(
      grant.scope,
    );
    expect(existsSync(join(root, ".tessera"))).toBe(false);
  }),
);

it.effect("compares the approved specification trees with the actual commits", () =>
  Effect.gen(function* () {
    const { project, request, grant, base } = context;
    const { specification } = request;
    const forged = { ...request, specification: { ...specification, after: specification.before } };
    const { scope } = deliveryPlan(project, forged);

    const result = yield* integrate(project, forged, () => Effect.succeed({ ...grant, scope }));

    expect(result).toMatchObject({ status: "blocked", reason: "Specification" });
    expect(yield* read("rev-parse", "delivery")).toBe(base);
  }),
);

it.effect("refuses changes under the private project root", () =>
  Effect.gen(function* () {
    const { project, request, grant, base } = context;
    const source = join(root, "preview");
    yield* read("worktree", "add", "-q", source, request.source);

    const local = ".tessera/local";
    mkdirSync(join(source, local), { recursive: true });
    writeFileSync(join(source, local, "placeholder"), "");
    yield* read("-C", source, "add", "-f", "--", local);
    yield* read("-C", source, "commit", "-q", "--amend", "--no-edit");

    const revision = yield* read("rev-parse", request.source);
    const input = { ...request, engineering: evidence(base, revision) };
    const { scope } = deliveryPlan(project, input);

    const result = yield* integrate(project, input, () => Effect.succeed({ ...grant, scope }));
    expect(result).toMatchObject({ status: "blocked", reason: "Private" });
    expect(yield* read("rev-parse", "delivery")).toBe(base);
    yield* intact;
  }),
);

it.effect("requires current access before dispatch and fences a denied operation", () =>
  Effect.gen(function* () {
    const { project, request, grant, base } = context;
    const denied = { ...grant, decision: { result: "denied", reason: "revoked" } };

    const command = integrate(project, request, (_, phase) =>
      Effect.succeed(phase === "dispatch" ? denied : grant),
    );
    expect((yield* Effect.flip(command))._tag).toBe("DeliveryDenied");
    expect(yield* read("rev-parse", "delivery")).toBe(base);

    const replay = integrate(project, request, () => Effect.succeed(denied));
    expect((yield* Effect.flip(replay))._tag).toBe("DeliveryDenied");
    expect((yield* deliver()).status).toBe("uncertain");
    expect(yield* read("rev-parse", "delivery")).toBe(base);
  }),
);

it.effect("blocks checked-out targets even with a valid approval", () =>
  Effect.gen(function* () {
    const path = join(root, ".tessera-other");
    yield* read("worktree", "add", "-q", path, "delivery");
    writeFileSync(join(path, "source"), "author edit");

    expect(yield* deliver()).toMatchObject({ status: "blocked", reason: "Occupied" });
    expect(yield* read("rev-parse", "delivery")).toBe(context.base);
    expect(readFileSync(join(path, "source"), "utf8")).toBe("author edit");
  }),
);
