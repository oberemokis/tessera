import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { readImport } from "./import-file.ts";

const imageLimit = 3_932_160;

const documentLimit = 10_485_760;

const png = "image/png";

const jpeg = "image/jpeg";

const pdf = "application/pdf";

/** Name the directories of one scenario. */
type Place = {
  /** Hold everything that the scenario creates. */
  readonly root: string;

  /** Serve as the working directory of the import. */
  readonly workspace: string;

  /** Lie beside the working directory and share its name as a prefix. */
  readonly outside: string;
};

let place: Place;

/** Create a fresh working directory with a neighbour that must stay unreadable. */
function createPlace() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tessera-import-")));

  place = {
    root,
    workspace: join(root, "work"),
    outside: join(root, "work-other"),
  };

  mkdirSync(place.workspace);

  mkdirSync(place.outside);
}

/** Remove everything that the scenario created. */
function removePlace() {
  rmSync(place.root, {
    recursive: true,
    force: true,
  });
}

/** Supply bytes that a text decoding would change. */
function content(mark: string) {
  return Buffer.concat([Buffer.from([0x00, 0xff, 0x80, 0x0d, 0x0a]), Buffer.from(mark)]);
}

/** Write one file below the working directory and return its bytes. */
function put(name: string, bytes: Buffer = content(name)) {
  writeFileSync(join(place.workspace, name), bytes);

  return bytes;
}

/** Write one file beside the working directory. */
function putOutside(name: string) {
  writeFileSync(join(place.outside, name), content("outside"));
}

/** The import returned this type and exactly these bytes. */
async function expectRead(path: string, type: string, bytes: Buffer, directory = place.workspace) {
  const read = await Effect.runPromise(readImport(path, directory));

  expect(read.type).toBe(type);

  expect(Buffer.from(read.bytes).equals(bytes)).toBe(true);
}

/** The import failed with the one value that every refusal has. */
async function expectRefused(path: string) {
  const failure = await Effect.runPromise(Effect.flip(readImport(path, place.workspace)));

  expect(failure).toBe("invalid");
}

/** Accept each extension in both cases with the type that it names. */
async function acceptExtensions() {
  const samples = [
    ["a.png", png],
    ["b.jpg", jpeg],
    ["c.jpeg", jpeg],
    ["d.pdf", pdf],
    ["E.PNG", png],
    ["F.JPG", jpeg],
    ["G.JPEG", jpeg],
    ["H.PDF", pdf],
  ] as const;

  for (const [name, type] of samples) {
    await expectRead(name, type, put(name));
  }
}

/** Accept relative and absolute paths and names that look unusual. */
async function acceptPathForms() {
  mkdirSync(join(place.workspace, "inner"));

  await expectRead("inner/a.png", png, put("inner/a.png"));

  await expectRead(join(place.workspace, "b.png"), png, put("b.png"));

  await expectRead("a name with spaces.png", png, put("a name with spaces.png"));

  await expectRead("-leading.png", png, put("-leading.png"));
}

/** Follow a link to a file below, and a working directory that is a link itself. */
async function acceptInnerLinks() {
  mkdirSync(join(place.workspace, "inner"));

  const bytes = put("inner/target.png");

  symlinkSync(join(place.workspace, "inner", "target.png"), join(place.workspace, "linked.png"));

  await expectRead("linked.png", png, bytes);

  const alias = join(place.root, "alias");

  symlinkSync(place.workspace, alias);

  await expectRead("inner/target.png", png, bytes, alias);

  await expectRead(join(alias, "inner", "target.png"), png, bytes, alias);

  await expectRead(join(place.workspace, "inner", "target.png"), png, bytes, alias);
}

/** Refuse each way out of the working directory beside the closest path that stays in it. */
async function refuseEscapes() {
  putOutside("secret.png");

  const bytes = put("a.png");

  symlinkSync(join(place.outside, "secret.png"), join(place.workspace, "escape.png"));

  symlinkSync(place.outside, join(place.workspace, "door"));

  const refused = [
    "../work-other/secret.png",
    join(place.outside, "secret.png"),
    "escape.png",
    "door/secret.png",
  ];

  for (const path of refused) {
    await expectRefused(path);

    await expectRead("a.png", png, bytes);
  }
}

/** Refuse a link whose name promises another type than its target has, beside an honest link. */
async function refuseRenamingLinks() {
  const bytes = put("a.png");

  put("settings.env");

  put("b.pdf");

  for (const [target, name] of [
    ["settings.env", "settings.png"],
    ["b.pdf", "b.png"],
  ] as const) {
    symlinkSync(join(place.workspace, target), join(place.workspace, name));

    await expectRefused(name);
  }

  symlinkSync(join(place.workspace, "a.png"), join(place.workspace, "honest.png"));

  await expectRead("honest.png", png, bytes);
}

/** Refuse what is not a file with a known extension beside an accepted neighbour. */
async function refuseOtherEntries() {
  const bytes = put("a.png");

  mkdirSync(join(place.workspace, "folder.png"));

  put("notes.txt");

  put("picture");

  for (const path of ["absent.png", "folder.png", "notes.txt", "picture"]) {
    await expectRefused(path);

    await expectRead("a.png", png, bytes);
  }
}

/** Refuse a named pipe that nobody writes to. */
async function refusePipe() {
  execFileSync("mkfifo", [join(place.workspace, "pipe.png")]);

  await expectRefused("pipe.png");

  await expectRead("a.png", png, put("a.png"));
}

/** Accept a file at the limit of its type and refuse one byte more. */
async function boundSizes() {
  const samples = [
    ["png", png, imageLimit],
    ["jpg", jpeg, imageLimit],
    ["pdf", pdf, documentLimit],
  ] as const;

  for (const [extension, type, limit] of samples) {
    const largest = put(`largest.${extension}`, Buffer.alloc(limit, 7));

    put(`over.${extension}`, Buffer.alloc(limit + 1, 7));

    await expectRead(`largest.${extension}`, type, largest);

    await expectRefused(`over.${extension}`);
  }
}

/** Refuse a sparse file of 16 GiB, which cannot be read whole within the time of the test. */
async function refuseHugeFile() {
  put("huge.pdf");

  truncateSync(join(place.workspace, "huge.pdf"), 16 * 1024 ** 3);

  await expectRefused("huge.pdf");
}

/** Register the cases of the one function that reads an import. */
function describeReadImport() {
  beforeEach(createPlace);

  afterEach(removePlace);

  test("reads each extension in both cases with its type", acceptExtensions);

  test("reads relative, absolute and unusual names", acceptPathForms);

  test("follows links that stay below the working directory", acceptInnerLinks);

  test("refuses every way out of the working directory", refuseEscapes);

  test("refuses a link that promises another type than its target", refuseRenamingLinks);

  test("refuses missing entries, directories and other extensions", refuseOtherEntries);

  test.skipIf(process.platform === "win32")(
    "refuses a named pipe without waiting for a writer",
    refusePipe,
    5000,
  );

  test("accepts the limit of each type and refuses one byte more", boundSizes, 20000);

  test("refuses a file far over the limit at once", refuseHugeFile, 5000);
}

describe("readImport", describeReadImport);
