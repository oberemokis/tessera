import { execFileSync, spawnSync } from "node:child_process";

/** Git events with a script of the same name in `.githooks`. */
export const hookEvents = ["pre-commit", "pre-push"] as const;

/** One of the Git events that this repository checks. */
export type HookEvent = (typeof hookEvents)[number];

/** One key and value in the Git configuration. */
export interface Setting {
  /** Full name, such as `hook.tessera-pre-push.event`. */
  readonly key: string;
  /** Value exactly as Git stores it. */
  readonly value: string;
}

/** Tell a call by the registered hook from a call by someone else's hook. */
export const marker = {
  /** Environment variable that only the registered command sets. */
  name: "TESSERA_HOOK",
  /** Value that identifies the registered command. */
  value: "registered",
} as const;

/** Name a registered hook. Git reserves the bare event name for its own settings. */
export function hookName(event: HookEvent) {
  return `tessera-${event}`;
}

/** Name the configuration section that holds one registered hook. */
export function hookSection(event: HookEvent) {
  return `hook.${hookName(event)}`;
}

/** List the settings that register one script. They leave `core.hooksPath` alone. */
export function hookSettings(event: HookEvent): readonly Setting[] {
  const section = hookSection(event);

  return [
    {
      key: `${section}.command`,
      value: `${marker.name}=${marker.value} .githooks/${event}`,
    },
    {
      key: `${section}.event`,
      value: event,
    },
  ];
}

/** Run Git and return its output. A failure keeps Git's own message. */
export function git(...args: readonly string[]) {
  return execFileSync("git", args, {
    encoding: "utf8",
  });
}

/**
 * Ask Git whether it would run a configured hook for an event.
 * @param name - Hook name from the configuration, not a path.
 * @param settings - Extra settings for this question only.
 * @returns False for a disabled hook and for a Git without configured hooks.
 */
export function runsHook(event: HookEvent, name: string, settings: readonly Setting[] = []) {
  const { stdout } = spawnSync("git", [...asOptions(settings), "hook", "list", event], {
    encoding: "utf8",
  });

  // Git prints one name per line and puts "disabled" before a hook it would skip.
  return (stdout ?? "").split("\n").includes(name);
}

/** Pass one setting to a single Git command without saving it. */
function asOption({ key, value }: Setting) {
  return ["-c", `${key}=${value}`];
}

/** Pass several settings to a single Git command without saving them. */
function asOptions(settings: readonly Setting[]) {
  return settings.flatMap(asOption);
}
