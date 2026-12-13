import { once } from "node:events";
import { readFileSync } from "node:fs";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { PgClient } from "@effect/sql-pg";
import { ManagedRuntime, Redacted, Schema as S } from "effect";
import { HarnessTicket } from "./core/harness.ts";
import { client } from "./harness-fixture.ts";
import { registerHarness } from "./harness.ts";

const Input = S.Struct({
  ticket: HarnessTicket,
  url: S.String,
  mode: S.Literals(["crash", "run", "race"]),
  service: S.Struct({
    baseUrl: S.String,
    headers: S.Record(S.String, S.String),
    directory: S.String,
    workspace: S.String,
    model: S.Struct({ id: S.String, providerID: S.String }),
  }),
});

async function main() {
  const { ticket, url, service, mode } = S.decodeUnknownSync(Input)(
    JSON.parse(readFileSync(0, "utf8")),
  );
  if ([url, service.baseUrl].some((value) => new URL(value).hostname !== "127.0.0.1"))
    throw Error("Expected local fixtures");

  let race = mode === "race";
  const host = client({
    ...service,
    allow: () => true,
    fetch: async (request, init) => {
      const response = await fetch(request, init);
      // The tick has committed, but this worker has not saved the remote result.
      if (race) {
        race = false;

        const resume = once(process, "message");
        process.send?.("ready");
        await resume;
      }

      if (mode === "crash" && response.ok && response.url.endsWith("/prompt")) {
        await response.arrayBuffer();

        process.exit(74);
      }

      return response;
    },
  });
  const database = ManagedRuntime.make(PgClient.layer({ url: Redacted.make(url) }));

  DBOS.setConfig({
    name: "harness-fixture",
    applicationVersion: "v1",
    systemDatabaseUrl: url,
    enableOTLP: false,
    runAdminServer: false,
    logLevel: "error",
  });

  const workflow = registerHarness(host, (step) => database.runPromise(step));
  try {
    await DBOS.launch();

    const handle = await DBOS.startWorkflow(workflow, { workflowID: "child-restart" })(ticket);
    await handle.getResult();
  } finally {
    await DBOS.shutdown();
    await database.dispose();
  }
}

await main().catch(() => {
  process.exitCode = 1;
});
