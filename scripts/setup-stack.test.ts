import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";

const exec = promisify(execFile);

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "tessera-setup-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));

  await mkdir(join(root, "scripts"));
  const script = join(root, "scripts", "setup-stack.ts");
  await copyFile(new URL("./setup-stack.ts", import.meta.url), script);

  return {
    file: join(root, ".env"),
    run: (...flags: string[]) => exec(process.execPath, [...flags, script], { cwd: root, env: {} }),
  };
}

it("preserves an existing legacy configuration byte for byte", async () => {
  const { file, run } = await fixture();
  const original = "POSTGRES_USER=legacy\r\nPOSTGRES_PASSWORD=fixture";
  await writeFile(file, original);

  await run();

  expect(await readFile(file, "utf8")).toBe(original);
});

it("creates one private, complete configuration under concurrent setup", async () => {
  const { file, run } = await fixture();

  const outputs = await Promise.all([run(), run(), run()]);

  expect(outputs.filter(({ stdout }) => stdout.includes("Created"))).toHaveLength(1);
  expect(outputs.filter(({ stdout }) => stdout.includes("Kept"))).toHaveLength(2);
  if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);

  const contents = await readFile(file, "utf8");
  expect(contents).toMatch(
    /^COMPOSE_PROJECT_NAME=tessera\nPOSTGRES_USER=tessera\nPOSTGRES_DB=tessera\nPOSTGRES_PORT=55432\nPOSTGRES_PASSWORD=[a-f0-9]{64}\n$/,
  );
});

it("exits with a failure if file creation is denied", async () => {
  const { file, run } = await fixture();

  await expect(run("--permission", "--allow-fs-read=*")).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("ERR_ACCESS_DENIED"),
  });

  await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
});
