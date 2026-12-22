import { spawnSync } from "node:child_process";
import {
  git,
  type HookEvent,
  hookEvents,
  hookSection,
  hookSettings,
  runsHook,
  type Setting,
} from "./hook-settings.ts";

/** Where to look for settings that already use the names of these hooks. */
type Scope =
  /** Every file that Git reads, because a global setting also takes effect here. */
  | "all"
  /** Only this clone and its linked worktrees. */
  | "local";

/** Hook that exists only while setup asks what this Git supports. */
const probe = "tessera-probe";

/** Read one `key`, newline, `value` record from Git. */
function parseSetting(record: string): Setting {
  const end = record.indexOf("\n");

  return {
    key: record.slice(0, end),
    value: record.slice(end + 1),
  };
}

/** Read the settings saved under one hook's name. Git exits with 1 when there are none. */
function savedSettings(event: HookEvent, scope: Scope) {
  const files = scope === "local" ? ["--local"] : [];

  const pattern = `^${hookSection(event).replace(".", "\\.")}\\.`;

  const { stdout } = spawnSync("git", ["config", ...files, "--null", "--get-regexp", pattern], {
    encoding: "utf8",
  });

  return (stdout ?? "").split("\0").filter(Boolean).map(parseSetting);
}

/** Check whether a list holds the same key and value. */
function includesSetting(settings: readonly Setting[], { key, value }: Setting) {
  /** Compare one entry with the wanted setting. */
  function isSame(setting: Setting) {
    return setting.key === key && setting.value === value;
  }

  return settings.some(isSame);
}

/** Find settings under our names that setup would not have written. */
function conflictsIn(event: HookEvent, scope: Scope) {
  const own = hookSettings(event);

  /** Somebody else chose this key or value. */
  function isForeign(setting: Setting) {
    return !includesSetting(own, setting);
  }

  return savedSettings(event, scope).filter(isForeign);
}

/** Describe every taken setting of both hooks. */
function describeConflicts(scope: Scope) {
  /** Describe the taken settings of one hook. */
  function describeEvent(event: HookEvent) {
    return conflictsIn(event, scope).map(describeSetting);
  }

  return hookEvents.flatMap(describeEvent);
}

/** Stop before the first write if any name is already taken. */
function requireNoConflicts(scope: Scope) {
  const conflicts = describeConflicts(scope);
  if (conflicts.length > 0) {
    throw Error(
      `These Git settings already use the names of the Tessera hooks:\n${conflicts.join("\n")}\n` +
        "Nothing was changed. Rename or unset them, then try again.",
    );
  }
}

/** Show a setting the way `git config` prints it. */
function describeSetting({ key, value }: Setting) {
  return `  ${key} ${value}`;
}

/** Stop unless this Git would run a configured hook for the event. */
function requireSupport(event: HookEvent) {
  const settings = [
    {
      key: `hook.${probe}.command`,
      value: "true",
    },
    {
      key: `hook.${probe}.event`,
      value: event,
    },
  ];

  if (!runsHook(event, probe, settings)) {
    throw Error(
      `This Git would not run a configured ${event} hook. Nothing was changed.\n` +
        `Install Git 2.54 or newer and check that hook.${event}.enabled is not false.`,
    );
  }
}

/** Save the settings that are still missing, so a repeated setup adds nothing. */
function register(event: HookEvent) {
  const saved = savedSettings(event, "all");

  for (const setting of hookSettings(event)) {
    if (!includesSetting(saved, setting)) {
      git("config", "--local", setting.key, setting.value);
    }
  }
}

/** Register both hooks next to the ones Git already runs. */
function setup() {
  hookEvents.forEach(requireSupport);

  requireNoConflicts("all");

  hookEvents.forEach(register);

  console.log(
    "Hooks are on for this clone. A commit checks staged files and a push runs `bun run check`.\n" +
      "Your other hooks and core.hooksPath stay as they were.",
  );
}

/** Drop one registration and leave every other setting in place. */
function unregister(event: HookEvent) {
  if (savedSettings(event, "local").length > 0) {
    git("config", "--local", "--remove-section", hookSection(event));
  }
}

/** Remove only what setup wrote. */
function remove() {
  requireNoConflicts("local");

  hookEvents.forEach(unregister);

  console.log("Hooks are off for this clone. Your other hooks stay as they were.");
}

/** Choose the requested action. */
function selectAction(name: string | undefined) {
  if (name === "setup") {
    return setup;
  }

  if (name === "remove") {
    return remove;
  }

  throw Error("Expected `setup` or `remove`");
}

/** Stop on anything after the action, so `--help` cannot change the clone. */
function requireNoOptions(options: readonly string[]) {
  if (options.length > 0) {
    throw Error(`Unexpected argument: ${options.join(" ")}\nNothing was changed.`);
  }
}

/** Print the reason instead of a stack trace, because the reader has to act on it. */
function main() {
  const [name, ...options] = process.argv.slice(2);

  try {
    requireNoOptions(options);

    selectAction(name)();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);

    process.exitCode = 1;
  }
}

main();
