import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";

/** Generate a fresh local database credential without passing it through command arguments. */
function configuration() {
  return [
    "COMPOSE_PROJECT_NAME=tessera",
    "POSTGRES_USER=tessera",
    "POSTGRES_DB=tessera",
    "POSTGRES_PORT=55432",
    `POSTGRES_PASSWORD=${randomBytes(32).toString("hex")}`,
    "",
  ].join("\n");
}

// The bootstrap script must also run when copied into an empty installation.
/**
 * Recognize an existing configuration without hiding write failures.
 * @param error Value thrown by exclusive file creation.
 * @returns True only for a filesystem EEXIST error.
 */
function alreadyExists(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "EEXIST";
}

/** Create a private file without overwriting a concurrent installation's password. */
function createConfiguration(file: URL, contents: string) {
  return writeFile(file, contents, {
    flag: "wx",
    mode: 0o600,
  });
}

/** Bind credential generation and exclusive creation without caching a password across installations. */
function createInstaller(generate: typeof configuration, create: typeof createConfiguration) {
  /** Bootstrap a local installation, keeping an existing configuration byte-for-byte intact. */
  async function setup(script: string) {
    const contents = generate();

    try {
      const file = new URL("../.env", script);

      await create(file, contents);

      console.log("Created .env with a random local database password.");
    } catch (error) {
      if (!alreadyExists(error)) {
        throw error;
      }

      console.log("Kept existing .env.");
    }
  }

  return setup;
}

const install = createInstaller(configuration, createConfiguration);

await install(import.meta.url);
