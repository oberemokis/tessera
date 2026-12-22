import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import manifest from "./package.json" with { type: "json" };

const root = realpathSync(dirname(fileURLToPath(import.meta.url)));

/** Bun looks for these files in the working directory unless a flag names them. */
const settings = [
  {
    option: "--config=",
    path: join(root, "bunfig.toml"),
  },
  {
    // `paths` in a foreign file can replace the Tessera script itself.
    option: "--tsconfig-override=",
    path: join(root, "tsconfig.json"),
  },
] as const;

/** One settings file and the flag that selects it. */
type Setting = (typeof settings)[number];

/** Name Tessera's own copy of a settings file. */
function toArgument({ option, path }: Setting) {
  return `${option}${path}`;
}

/** Name every settings file of this checkout. */
function trustedArguments(): readonly string[] {
  return settings.map(toArgument);
}

/** Pass these before a Tessera script that starts in a directory Tessera does not control. */
export const launchArguments = trustedArguments();

/** Follow links before comparing. A path that cannot be read leads nowhere trusted. */
function leadsTo(path: string, expected: string) {
  try {
    return realpathSync(path) === expected;
  } catch {
    return false;
  }
}

/** Bun applies the last of several equal flags. */
function selectedPath(option: string) {
  /** Recognize the flag that selects this file. */
  function selectsFile(argument: string) {
    return argument.startsWith(option);
  }

  return process.execArgv.findLast(selectsFile)?.slice(option.length);
}

/** Without a flag Bun takes the file from the working directory. */
function usesTrustedFile({ option, path }: Setting) {
  const selected = selectedPath(option);

  return selected === undefined ? leadsTo(".", root) : leadsTo(selected, path);
}

/** The flags and the private socket are only checked on this version. */
function runsPinnedVersion() {
  return process.versions.bun === manifest.engines.bun;
}

/**
 * Tell whether the pinned Bun runs this process without the settings files of a foreign directory.
 * A `.env` there could redirect the session token to another server.
 * This detects a forgotten flag but cannot undo it. Foreign code has already run with the token in
 * its environment, so launchers must always pass `launchArguments`.
 * @returns False for another version or a foreign file. Stop before using the environment.
 */
export function hasTrustedLaunch() {
  return runsPinnedVersion() && settings.every(usesTrustedFile);
}
