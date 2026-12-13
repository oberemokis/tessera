import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";

const contents = [
  "COMPOSE_PROJECT_NAME=tessera",
  "POSTGRES_USER=tessera",
  "POSTGRES_DB=tessera",
  "POSTGRES_PORT=55432",
  `POSTGRES_PASSWORD=${randomBytes(32).toString("hex")}`,
  "",
].join("\n");

try {
  await writeFile(new URL("../.env", import.meta.url), contents, {
    flag: "wx",
    mode: 0o600,
  });

  console.log("Created .env with a random local database password.");
} catch (error) {
  if (error instanceof Error && "code" in error && error.code === "EEXIST") {
    console.log("Kept existing .env.");
  } else {
    throw error;
  }
}
