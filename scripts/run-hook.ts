import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { checkStaged } from "./check-staged.ts";
import { git, type HookEvent, hookEvents, hookName, marker, runsHook } from "./hook-settings.ts";

/** Names to compare with an argument that may be anything. */
const eventNames: readonly string[] = hookEvents;

/** Accept only the events that have a script. */
function isHookEvent(name: string): name is HookEvent {
  return eventNames.includes(name);
}

/** Read the event that the calling script handles. */
function requestedEvent() {
  const name = process.argv[2] ?? "";

  if (!isHookEvent(name)) {
    throw Error("Expected `pre-commit` or `pre-push`");
  }

  return name;
}

/** A global hook may call the same script, while Git also runs the registered command. */
function isDuplicate(event: HookEvent) {
  return process.env[marker.name] !== marker.value && runsHook(event, hookName(event));
}

/** Read the local commit from one `<local ref> <local oid> <remote ref> <remote oid>` line. */
function localCommit(line: string) {
  return line.split(" ")[1] ?? "";
}

/** A deleted ref has an object name of zeros and no content to compare. */
function hasContent(commit: string) {
  return /[1-9a-f]/.test(commit);
}

/** Check whether tracked files here differ from a commit. */
function differsFromCheckout(commit: string) {
  const { status } = spawnSync("git", ["diff", "--quiet", commit, "--"]);

  return status !== 0;
}

/** Read the commits that this push sends from the refs on standard input. */
function pushedCommits() {
  return readFileSync(0, "utf8").split("\n").map(localCommit).filter(hasContent);
}

/** Warn when the check reads other content than the push sends. */
function reportOtherContent() {
  if (pushedCommits().some(differsFromCheckout)) {
    console.error(
      "pre-push: the check reads your working files, which differ from a commit you are pushing.",
    );
  }
}

/** Ask Git which variables tie a command to one repository. */
function repositoryVariables() {
  return git("rev-parse", "--local-env-vars").split("\n").filter(Boolean);
}

/** Drop the variables that would point Git commands in the tests at this repository. */
function checkEnvironment() {
  const environment = {
    ...process.env,
  };

  for (const name of [...repositoryVariables(), marker.name]) {
    delete environment[name];
  }

  return environment;
}

/** Run the project's own check before anything leaves this checkout. */
function checkPush() {
  reportOtherContent();

  const { error, status } = spawnSync(process.execPath, ["run", "check"], {
    env: checkEnvironment(),
    stdio: ["ignore", "inherit", "inherit"],
  });

  if (error) {
    throw Error(
      `bun run check did not start (${error.message}). Install the Bun version named in package.json, then push again.`,
    );
  }

  return status === 0;
}

/** Do the work of each event and return whether Git may continue. */
const checks = {
  "pre-commit": checkStaged,
  "pre-push": checkPush,
};

/** Run one check once, even if two hooks ask for it. */
function runHook() {
  const event = requestedEvent();

  if (isDuplicate(event)) {
    console.error(`${event}: the registered hook runs this check.`);

    return true;
  }

  return checks[event]();
}

/** Print the reason for a failure instead of a stack trace and stop Git. */
function main() {
  try {
    process.exitCode = runHook() ? 0 : 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);

    process.exitCode = 1;
  }
}

main();
