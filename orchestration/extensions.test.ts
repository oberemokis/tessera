import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Result } from "effect";
import { expect, test } from "vitest";
import { lockExtension, runExtension } from "./extensions.ts";

const manifest = {
  id: "summary",
  version: "1.2.0",
  sdk: 1,
  source: "project:extensions/summary.ts",
};
const source = `import type {Extension} from "./extensions.ts";
const run: Extension = ({text}) => text.toUpperCase();`;
const candidate = { manifest, source };
const lock = Result.getOrThrow(lockExtension(candidate));

function permit(identity: typeof lock) {
  return { allow: true as const, identity };
}

test("execute the exact TypeScript source approved for the locked origin", () => {
  const grant = permit(structuredClone(lock));

  expect(Result.getOrThrow(runExtension(lock, candidate, grant, "ready"))).toBe("READY");
  expect(Object.isFrozen(lock)).toBe(true);
});

test("reject a changed implementation even under a fresh grant until the run is repinned", () => {
  const changed = { manifest, source: 'throw new Error("never activate");' };
  const grant = permit(Result.getOrThrow(lockExtension(changed)));

  expect(runExtension(lock, changed, grant, "")).toMatchObject({
    failure: { reason: "LockMismatch", snapshot: lock },
  });
});

test("revoking trust after success blocks reuse and preserves the original identity", () => {
  expect(Result.getOrThrow(runExtension(lock, candidate, permit(lock), "first"))).toBe("FIRST");

  const revoked = runExtension(lock, candidate, undefined, "retry");
  expect(revoked).toMatchObject({
    failure: { reason: "Untrusted", snapshot: { ...manifest, sha256: lock.sha256 } },
  });
  expect(runExtension(lock, candidate, permit({ ...lock, source: "other" }), "")).toMatchObject({
    failure: { reason: "Untrusted" },
  });
});

test.each([{ source: "other" }, { version: "1.2.1" }, { id: "other" }])(
  "block provenance drift %j with unchanged bytes",
  (patch) => {
    const moved = { ...candidate, manifest: { ...manifest, ...patch } };

    expect(runExtension(lock, moved, permit(lock), "")).toMatchObject({
      failure: { reason: "LockMismatch", snapshot: lock },
    });
  },
);

test("reject incompatible SDK versions even with matching trust and content", () => {
  const future = { ...lock, sdk: 2 };

  expect(
    runExtension(future, { ...candidate, manifest: { ...manifest, sdk: 2 } }, permit(future), ""),
  ).toMatchObject({ failure: { reason: "IncompatibleSdk", snapshot: future } });
});

test.each([
  "const run=async()=>{throw new Error()};",
  "const run = ;",
  "const run = () => 42;",
  'throw new Error("private");',
])("report invalid code without disclosing it: %s", (source) => {
  const invalid = { manifest, source };
  const snapshot = Result.getOrThrow(lockExtension(invalid));
  const result = runExtension(snapshot, invalid, permit(snapshot), "");

  expect(result).toMatchObject({ failure: { reason: "InvalidExtension" } });
  expect(JSON.stringify(result)).not.toContain("private");
});

test("never initialize a denied script or reuse its previous activation", () => {
  const dir = mkdtempSync(join(tmpdir(), "extension-"));
  const marker = join(dir, "activated");
  const script = {
    manifest,
    source: `process.getBuiltinModule("fs").appendFileSync(${JSON.stringify(marker)}, "x");
 const run=({text}:{text:string})=>text;`,
  };

  try {
    const snapshot = Result.getOrThrow(lockExtension(script));
    const grant = permit(snapshot);

    runExtension(snapshot, script, undefined, "");
    runExtension(lock, script, grant, "");
    const future = { ...snapshot, sdk: 2 };
    runExtension(future, { ...script, manifest: { ...manifest, sdk: 2 } }, permit(future), "");
    expect(existsSync(marker)).toBe(false);

    expect(Result.getOrThrow(runExtension(snapshot, script, grant, "ok"))).toBe("ok");
    runExtension(snapshot, script, undefined, "");
    expect(readFileSync(marker, "utf8")).toBe("x");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reject floating versions and ill-formed source before locking", () => {
  expect(
    lockExtension({ ...candidate, manifest: { ...manifest, version: "latest" } }),
  ).toMatchObject({ failure: "InvalidSource" });
  expect(lockExtension({ manifest, source: "\ud800" })).toMatchObject({ failure: "InvalidSource" });
});
