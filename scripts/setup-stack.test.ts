import { execFile } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";

const exec = promisify(execFile);

/** Return an isolated setup runner and configuration path with automatic directory cleanup. */
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "tessera-setup-"));

  onTestFinished(
    /** Delete the temporary setup directory and its contents after the test. */
    function removeSetupDirectory() {
      return rm(root, {
        recursive: true,
        force: true,
      });
    },
  );

  await mkdir(join(root, "scripts"));

  const script = join(root, "scripts", "setup-stack.ts");

  await copyFile(new URL("./setup-stack.ts", import.meta.url), script);

  return {
    root,
    file: join(root, ".env"),

    /** Run setup in the temporary directory with an empty environment. */
    run: () =>
      exec(process.execPath, [script], {
        cwd: root,
        env: {},
      }),
  };
}

it(
  "preserves an existing legacy configuration byte for byte",
  /** Setup preserves every byte of an existing legacy configuration. */
  async function preserveLegacyConfiguration() {
    const { file, run } = await fixture();

    const original = "POSTGRES_USER=legacy\r\nPOSTGRES_PASSWORD=fixture";

    await writeFile(file, original);

    await run();

    expectUnchangedLegacyFile(await readFile(file, "utf8"), original);
  },
);

/** Setup preserves the legacy text and CRLF separator without adding a trailing newline. */
function expectUnchangedLegacyFile(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

it(
  "creates one private, complete configuration under concurrent setup",
  /** Three concurrent setup runs produce one complete, private configuration file. */
  async function createPrivateConfigurationConcurrently() {
    const { file, run } = await fixture();

    const outputs = await Promise.all([run(), run(), run()]);

    /** Identify runs whose standard output announces configuration creation. */
    function reportsConfigurationCreation({ stdout }: NonNullable<typeof outputs>[number]) {
      return stdout.includes("Created");
    }

    /** Select output reporting a newly created configuration. */
    function creationMessages() {
      return outputs.filter(reportsConfigurationCreation);
    }

    expectSingleConfigurationCreator(creationMessages(), 1);

    /** Identify runs whose standard output reports keeping the configuration. */
    function reportsConfigurationPreservation({ stdout }: NonNullable<typeof outputs>[number]) {
      return stdout.includes("Kept");
    }

    /** Select output reporting a preserved configuration. */
    function preservationMessages() {
      return outputs.filter(reportsConfigurationPreservation);
    }

    expectTwoPreservationReports(preservationMessages(), 2);

    if (process.platform !== "win32") {
      expectOwnerOnlyPermissions((await stat(file)).mode & 0o777, 0o600);
    }

    const contents = await readFile(file, "utf8");

    expectCompleteStackConfiguration(
      contents,
      /^COMPOSE_PROJECT_NAME=tessera\nPOSTGRES_USER=tessera\nPOSTGRES_DB=tessera\nPOSTGRES_PORT=55432\nPOSTGRES_PASSWORD=[a-f0-9]{64}\n$/,
    );
  },
);

/** Exactly one of three concurrent runs reports creating the configuration. */
function expectSingleConfigurationCreator(observed: unknown, expected: number) {
  expect(observed).toHaveLength(expected);
}

/** Exactly two concurrent runs report keeping the existing configuration. */
function expectTwoPreservationReports(observed: unknown, expected: number) {
  expect(observed).toHaveLength(expected);
}

/** Outside Windows, mode 0600 grants read and write access only to the owner. */
function expectOwnerOnlyPermissions(observed: number, expected: number) {
  expect(observed).toBe(expected);
}

/** The configuration specifies tessera for project, user, and database, port 55432, and a password. */
function expectCompleteStackConfiguration(observed: string, expected: RegExp) {
  expect(observed).toMatch(expected);
}

/** Windows ignores the mode of a directory, and root may write to any of them. */
const ignoresDirectoryMode = process.platform === "win32" || process.getuid?.() === 0;

it.skipIf(ignoresDirectoryMode)(
  "exits with a failure if file creation is denied",
  /** Setup fails without leaving a file when permissions prevent configuration creation. */
  async function failWithoutWritePermission() {
    const { root, file, run } = await fixture();

    await chmod(root, 0o500);

    try {
      await expectAccessDeniedExit(run(), {
        code: 1,
        stderr: expect.stringContaining("EACCES"),
      });

      await expectNoConfigurationFile(stat(file), {
        code: "ENOENT",
      });
    } finally {
      await chmod(root, 0o700);
    }
  },
);

/** Setup exits with code 1 and reports EACCES on standard error. */
async function expectAccessDeniedExit(observed: Promise<unknown>, expected: object) {
  await expect(observed).rejects.toMatchObject(expected);
}

/** The failed setup leaves no configuration file behind. */
async function expectNoConfigurationFile(observed: Promise<unknown>, expected: object) {
  await expect(observed).rejects.toMatchObject(expected);
}
