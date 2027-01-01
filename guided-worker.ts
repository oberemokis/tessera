import { Schema as S } from "effect";
import {
  WorkerService,
  GuidedCrash,
  readWorkerInput,
  runRestart,
  markWorkerFailure,
} from "./workflow-fixture.ts";
import { Ticket } from "./core/guided.ts";
import { operatorClient } from "./guided-fixture.ts";
import { registerGuided } from "./guided.ts";

/** Supply a guided ticket, database URL, crash mode, and service settings. */
const Input = S.Struct({
  /** Supply the ticket for the guided restart workflow. */
  ticket: Ticket,

  /** Supply the PostgreSQL URL for workflow steps and DBOS system storage. */
  url: S.String,

  /** Select an exit point: created session, resume, successful prompt, cancellation, or none. */
  crash: GuidedCrash,

  /** Supply the service base URL, headers, directory, workspace, and model settings. */
  service: WorkerService,
});

/** Reject nonlocal fixtures, await the guided restart workflow, and release resources. */
async function main() {
  const { ticket, url, service, crash } = readWorkerInput(Input);

  const host = await operatorClient({
    ...service,

    /** Allow actions unless the configured crash interrupts resume or cancellation. */
    allow: (_target, action) => {
      // The session has been attached, but dispatch has not been fenced yet.

      /** In before mode, a resume action triggers exit code 71. */
      function isBeforeModeResume() {
        return crash === "before" && action === "resume";
      }

      if (isBeforeModeResume()) {
        process.exit(71);
      }

      /** In interrupt mode, a cancellation request triggers exit code 73. */
      function isInterruptModeCancellationRequest() {
        return crash === "interrupt" && action === "requestCancellation";
      }

      if (isInterruptModeCancellationRequest()) {
        process.exit(73);
      }

      return true;
    },

    /** Forward requests and simulate a crash after the configured successful response. */
    fetch: async (request, options) => {
      const response = await fetch(request, options);

      /** In created mode, the successful reply to a new session triggers exit code 75. */
      function isCreatedModeSession() {
        // The same path lists sessions with GET, and the method can arrive in either argument.
        const method = options?.method ?? (request instanceof Request ? request.method : "GET");

        return (
          crash === "created" &&
          response.ok &&
          method === "POST" &&
          new URL(response.url).pathname === "/api/session"
        );
      }

      if (isCreatedModeSession()) {
        await response.arrayBuffer();

        process.exit(75);
      }

      /** In after mode, successful responses with URLs ending in /prompt trigger exit code 72. */
      function isAfterModePromptSuccess() {
        return crash === "after" && response.ok && response.url.endsWith("/prompt");
      }

      if (isAfterModePromptSuccess()) {
        await response.arrayBuffer();

        process.exit(72);
      }

      return response;
    },
  });

  await runRestart({
    name: "guided-fixture",
    workflowID: "guided-restart",
    url,
    ticket,
    /** Bind this worker's dispatch and cancellation fault points to the guided workflow. */
    register(runStep) {
      return registerGuided(host, runStep);
    },
  });
}

await main().catch(markWorkerFailure);
