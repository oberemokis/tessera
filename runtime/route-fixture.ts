import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { onTestFinished } from "vitest";
import { sha256 } from "../digest.ts";
import { startRecordName, type RestrictedRoute } from "./opencode-settings.ts";
import type { Control, ControlEvidence } from "./restrictions.ts";

/** Name the directories of one service. */
type ServiceDirectories = NonNullable<RestrictedRoute["service"]>;

/**
 * Locate the compiled file in the settings directory of a service.
 * @param place Installation, layout or service with this directory.
 * @returns The path of the file, which can be missing.
 */
export function compiledPath({ settings }: Pick<ServiceDirectories, "settings">) {
  return join(settings, "opencode.jsonc");
}

/**
 * Identify the compiled file as it is now, the way a route approves it.
 * @param place Installation, layout or service with this directory. The file must exist.
 * @returns The SHA-256 digest of its bytes.
 */
export function compiledFileDigest(place: Pick<ServiceDirectories, "settings">) {
  return sha256(readFileSync(compiledPath(place)));
}

/**
 * Locate the record of the start in the data directory of a service.
 * @param place Installation, layout or service with this directory.
 * @returns The path of the record, which can be missing.
 */
export function recordPath({ data }: Pick<ServiceDirectories, "data">) {
  return join(data, startRecordName);
}

/**
 * List the controls that can act while a service starts, in their judged order. Tests compare the
 * product with this list, so it does not come from the product.
 */
export const startupControls: readonly Control[] = ["plugins", "mcp", "hooks", "warming"];

/**
 * Let a stage run without some controls.
 * @param route Approved route, which stays unchanged.
 * @param optional The only controls that the new route excuses. Earlier ones become mandatory.
 * @returns The route with the changed restriction.
 */
export function excusing(route: RestrictedRoute, ...optional: readonly Control[]): RestrictedRoute {
  return {
    ...route,
    restriction: {
      ...route.restriction,
      optional,
    },
  };
}

/**
 * Mark evidence that an optional control does not excuse.
 * @param item Item of evidence, which stays unchanged.
 * @returns The same item with the mandatory mark.
 */
export function mandatory(item: ControlEvidence): ControlEvidence {
  return {
    ...item,
    mandatory: true,
  };
}

/** Create an empty directory that the end of the test removes. */
function temporaryDirectory() {
  const directory = mkdtempSync(join(tmpdir(), "tessera-checkout-"));

  /** Remove the directory with its content. */
  function remove() {
    rmSync(directory, {
      recursive: true,
      force: true,
    });
  }

  onTestFinished(remove);

  return directory;
}

/**
 * Create a checkout that the end of the test removes. Call it only while a test runs.
 * @param files Texts by their paths in the checkout.
 * @returns The path of the checkout, which is no Git repository.
 */
export function checkoutWith(files: Readonly<Record<string, string>>) {
  const checkout = temporaryDirectory();

  for (const [path, text] of Object.entries(files)) {
    const file = join(checkout, path);

    mkdirSync(dirname(file), {
      recursive: true,
    });

    writeFileSync(file, text);
  }

  return checkout;
}

/** Approve one file by the digest of its text. */
function approval([path, text]: [string, string]) {
  return {
    path,
    digest: sha256(text),
  };
}

/** Approve each file by the digest of its text, in the given order. */
function approvals(files: Readonly<Record<string, string>>) {
  return Object.entries(files).map(approval);
}

/**
 * Restrict a stage that can load exactly these instructions.
 * @param files Approved texts by their paths in the checkout.
 * @returns A route without a service, whose controls are all mandatory.
 */
export function approving(files: Readonly<Record<string, string>>): RestrictedRoute {
  return {
    restriction: {
      stage: "STAGE-build",
      optional: [],
    },
    settingsDigest: "a".repeat(64),
    agent: "build",
    tools: ["read"],
    skills: [],
    servers: [],
    instructions: approvals(files),
    warming: false,
  };
}
