import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = realpathSync(dirname(fileURLToPath(import.meta.url)));

const settings = join(root, "bunfig.toml");

const option = "--config=";

/** Node.js reads neither `.env` nor startup scripts from the working directory. */
const runsOnBun = process.versions.bun !== undefined;

/** Pass these before a Tessera script that starts in a directory Tessera does not control. */
export const launchArguments: readonly string[] = runsOnBun ? [`${option}${settings}`] : [];

/** Recognize the flag that selects a settings file. */
function selectsSettings(argument: string) {
  return argument.startsWith(option);
}

/** Bun applies the last flag and refuses to start if its file is missing. */
function selectedSettings() {
  return process.execArgv.findLast(selectsSettings);
}

/** Follow links in the path that the launcher named. */
function settingsFile(argument: string) {
  return realpathSync(argument.slice(option.length));
}

/** Without the flag Bun takes its settings from the working directory. */
function startedFromCheckout() {
  return realpathSync(process.cwd()) === root;
}

/**
 * Tell whether this process ignored the `.env` and `bunfig.toml` of a foreign working directory.
 * A `.env` there could redirect the session token to another server.
 * This detects a forgotten flag but cannot undo it. A foreign `preload` has already run with the
 * token in its environment, so launchers must always pass `launchArguments`.
 * @returns False when Bun may have read either file. Stop before using the environment.
 */
export function hasTrustedLaunch() {
  if (!runsOnBun) {
    return true;
  }

  const selected = selectedSettings();

  return selected === undefined ? startedFromCheckout() : settingsFile(selected) === settings;
}
