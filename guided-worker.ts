import { readFileSync } from "node:fs";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { PgClient } from "@effect/sql-pg";
import { ManagedRuntime, Redacted, Schema as S } from "effect";
import { Ticket } from "./core/guided.ts";
import { client } from "./guided-fixture.ts";
import { registerGuided } from "./guided.ts";

const Input = S.Struct({
  ticket: Ticket,
  url: S.String,
  crash: S.Literals(["before", "after", "interrupt", "never"]),
  service: S.Struct({
    baseUrl: S.String,
    headers: S.Record(S.String, S.String),
    directory: S.String,
    workspace: S.String,
    model: S.Struct({ id: S.String, providerID: S.String }),
  }),
});

async function main() {
  const input = S.decodeUnknownSync(Input)(JSON.parse(readFileSync(0, "utf8")));
  const { ticket, url, service, crash } = input;
  if ([url, service.baseUrl].some((value) => new URL(value).hostname !== "127.0.0.1"))
    throw Error("Expected local fixtures");

  const host = await client({
    ...service,
    allow: (_target, action) => {
      // The session has been attached, but dispatch has not been fenced yet.
      if (crash === "before" && action === "resume") process.exit(71);
      if (crash === "interrupt" && action === "requestCancellation") process.exit(73);

      return true;
    },
    fetch: async (request, options) => {
      const response = await fetch(request, options);
      if (crash === "after" && response.ok && response.url.endsWith("/prompt")) {
        await response.arrayBuffer();

        process.exit(72);
      }

      return response;
    },
  });

  const database = ManagedRuntime.make(PgClient.layer({ url: Redacted.make(url) }));
  DBOS.setConfig({
    name: "guided-fixture",
    applicationVersion: "v1",
    systemDatabaseUrl: url,
    enableOTLP: false,
    runAdminServer: false,
    logLevel: "error",
  });

  const workflow = registerGuided(host, (step) => database.runPromise(step));
  try {
    await DBOS.launch();

    const handle = await DBOS.startWorkflow(workflow, { workflowID: "guided-restart" })(ticket);
    await handle.getResult();
  } finally {
    await DBOS.shutdown();
    await database.dispose();
  }
}

await main().catch(() => {
  process.exitCode = 1;
});
