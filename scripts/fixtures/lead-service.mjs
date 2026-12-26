import { existsSync, readFileSync, writeFileSync } from "node:fs";

const file = "state.json";
const sonnet = {
  id: "sonnet",
  providerID: "claude-agent",
  variant: "high",
};
const opus = {
  id: "opus",
  providerID: "claude-agent",
  variant: "xhigh",
};

/** Permit only the controller and the assigned worktrees. */
function outsideCheckout() {
  return process.cwd() !== process.env.HOME && !process.cwd().includes("/.worktrees/lead-");
}

/** Simulate effective model drift independent of the selected profile. */
function useOpus(role) {
  return ["architect", "implementer"].includes(role) || existsSync("changed-model");
}

/** Isolate a profile override to the assigned specialist. */
function changedSpecialist(role) {
  return role === "implementer" && existsSync("changed-specialist");
}

/** Make a lead fault visible in only one of its possible locations. */
function changedLead(role, directory) {
  const marker = directory === process.env.HOME ? "changed-root" : "changed-worktree";

  return role === "lead" && existsSync(marker);
}

/** Drift can affect a single specialist or the location where the lead runs. */
function prompt(role, directory) {
  if (changedSpecialist(role)) {
    return "Other";
  }

  if (changedLead(role, directory)) {
    return "Other";
  }

  return existsSync("changed-prompt") ? "Other" : "Lead";
}

/** Resolve profiles at the current checkout. */
function profiles() {
  if (outsideCheckout()) {
    process.exit(5);
  }

  const directory = process.cwd();
  process.chdir(process.env.HOME);
  if (existsSync("disabled")) {
    console.error("PRIVATE METADATA");
    process.exit(1);
  }

  const agents = [];
  const permissions = [
    {
      action: "*",
      resource: "*",
      effect: existsSync("open-lead") ? "allow" : "deny",
    },
  ];

  if (existsSync("late-allow")) {
    permissions.push({
      action: "subagent",
      resource: "tessera-implementer",
      effect: "allow",
    });
  }

  for (const role of ["lead", "planner", "tester", "architect", "implementer"]) {
    agents.push({
      name: "tessera-" + role,
      model: useOpus(role) ? opus : sonnet,
      mode: existsSync("primary") ? "primary" : "subagent",
      system: prompt(role, directory),
      permissions,
    });
  }

  return agents;
}

/** Limit direct descendants exactly as the session list endpoint does. */
function children(state, params) {
  /** Match the parent, regardless of the role or title. */
  function belongs(session) {
    return session.parentID === params.get("parentID");
  }

  return Object.values(state)
    .filter(belongs)
    .slice(0, Number(params.get("limit")));
}

/** Fail only the second reservation in a batch. */
function rejectCore(input) {
  return input.title === "lead-core-2" && existsSync("reject-core");
}

/** A repeated create returns the existing record without changing its location. */
function create(state, input) {
  const parent = state[input.parentID];
  if (!parent) {
    process.exit(4);
  }

  const rejection = input.agent === "tessera-lead" ? "reject-lead" : "reject-child";
  if (rejectCore(input)) {
    process.exit(3);
  }

  if (existsSync(rejection)) {
    process.exit(3);
  }

  state[input.id] ??= {
    ...input,
    location: parent.location,
  };

  writeFileSync(file, JSON.stringify(state));

  // Simulate a transport failure after the service accepted the specialist.
  if (input.agent !== "tessera-lead") {
    if (existsSync("lost")) {
      process.exit(3);
    }
  }

  return state[input.id];
}

/** Persist each mutation independently so the next CLI invocation can observe it. */
function request(method, path, input) {
  const state = JSON.parse(readFileSync(file, "utf8"));
  const parts = path.split("/");
  const id = parts.at(-1);

  if (method === "GET") {
    if (path.startsWith("/api/session?parentID=")) {
      return children(state, new URLSearchParams(path.split("?")[1]));
    }

    return state[id];
  }

  if (method === "POST") {
    if (path === "/api/session") {
      return create(state, input);
    }

    if (id === "move") {
      if (!existsSync("ignore-move")) {
        state[parts.at(-2)].location = input;
        writeFileSync(file, JSON.stringify(state));
      }

      process.exit(0);
    }
  }

  if (method === "PATCH") {
    if (existsSync("ignore-patch")) {
      process.exit(0);
    }

    if (state[id].agent !== "tessera-lead") {
      if (existsSync("fail-child-patch")) {
        process.exit(3);
      }
    }

    Object.assign(state[id], input);
    writeFileSync(file, JSON.stringify(state));
    process.exit(0);
  }

  process.exit(2);
}

/** Support metadata calls only. A prompt or provider invocation must fail. */
function main() {
  const [operation, method, path, flag, text] = process.argv.slice(2);

  if (operation === "debug") {
    if (method !== "agents") {
      process.exit(2);
    }

    console.log(JSON.stringify(profiles()));
    return;
  }

  if (operation !== "api") {
    process.exit(2);
  }

  const input = flag === "--data" ? JSON.parse(text) : undefined;
  const data = request(method, path, input);
  if (!data) {
    process.exit(4);
  }

  console.log(
    JSON.stringify({
      data,
    }),
  );
}

main();
