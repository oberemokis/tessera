import { once } from "node:events";
import { Schema as S } from "effect";
import {
  WorkerService,
  HarnessMode,
  readWorkerInput,
  runRestart,
  markWorkerFailure,
} from "./workflow-fixture.ts";
import { HarnessTicket } from "./core/harness.ts";
import { client } from "./harness-fixture.ts";
import { registerHarness } from "./harness.ts";

/** Provide a harness ticket, database URL, worker mode, and service settings. */
const Input = S.Struct({
  /** Supply the harness ticket for the child workflow. */
  ticket: HarnessTicket,

  /** Supply the database URL with hostname 127.0.0.1. */
  url: S.String,

  /** Choose normal execution, a simulated crash, or a pause after the first response. */
  mode: HarnessMode,

  /** Provide the service endpoint, headers, directory, workspace, and model settings. */
  service: WorkerService,
});

/** Require both hosts to use 127.0.0.1 before running the ticket's workflow. */
async function main() {
  const { ticket, url, service, mode } = readWorkerInput(Input);

  let race = mode === "race";

  const host = client({
    ...service,

    /** Allow every request to the worker's service. */
    allow: () => true,

    /** Fetch responses, pausing once in race mode or simulating a crash after prompt success. */
    fetch: async (request, init) => {
      const response = await fetch(request, init);

      // The tick has committed, but this worker has not saved the remote result.
      if (race) {
        race = false;

        const resume = once(process, "message");

        process.send?.("ready");

        await resume;
      }

      /** Match successful responses in crash mode whose URLs end in /prompt. */
      function isCrashModePromptSuccess() {
        return mode === "crash" && response.ok && response.url.endsWith("/prompt");
      }

      if (isCrashModePromptSuccess()) {
        await response.arrayBuffer();

        process.exit(74);
      }

      return response;
    },
  });

  await runRestart({
    name: "harness-fixture",
    workflowID: "child-restart",
    url,
    ticket,
    /** Keep the submission race and prompt crash specific to the harness client. */
    register(runStep) {
      return registerHarness(host, runStep);
    },
  });
}

await main().catch(markWorkerFailure);
