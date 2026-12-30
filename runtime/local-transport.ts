/** Name each variable that can send a request through a proxy, in upper case. */
const proxyNames: ReadonlySet<string> = new Set(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]);

/** The variable names a proxy. Runtimes differ in the spelling that they read, so each one counts. */
function namesProxy([name, value]: readonly [string, string | undefined]) {
  // An empty value switches a proxy off.
  return proxyNames.has(name.toUpperCase()) && Boolean(value);
}

/** The process has this list of exceptions, even if the list is empty. */
function isPresent(exceptions: string | undefined) {
  return exceptions !== undefined;
}

/**
 * Remove the spaces around one entry.
 * @param entry Text between two commas of the list.
 * @returns The entry alone, which is empty if the text has only spaces.
 */
function trimEntry(entry: string) {
  return entry.trim();
}

/**
 * Split one list of exceptions into its entries.
 * @param exceptions Value of the variable, with commas between the entries.
 * @returns The entries in their order without spaces around them. An empty list gives one empty
 * entry.
 */
function exceptionEntries(exceptions: string) {
  return exceptions.split(",").map(trimEntry);
}

/** List the exceptions under each spelling that the process has. */
function presentLists({ NO_PROXY, no_proxy }: NodeJS.ProcessEnv) {
  return [NO_PROXY, no_proxy].filter(isPresent);
}

/** Every present list of exceptions covers the host, and there is at least one. */
function isExcepted(host: string, environment: NodeJS.ProcessEnv) {
  /** The list names exactly this host or every host. Runtimes read any other form differently. */
  function coversHost(exceptions: string) {
    const entries = exceptionEntries(exceptions);

    return entries.includes(host) || entries.includes("*");
  }

  // Runtimes prefer different spellings, so one list alone proves nothing while both are present.
  const lists = presentLists(environment);

  return lists.length > 0 && lists.every(coversHost);
}

/**
 * Refuse a proxy between this process and a service on the same machine, because the proxy would
 * receive the password of the service. Bun 1.5.0 sends a loopback request with its `Authorization`
 * header to such a proxy, and Node 24 does so with `NODE_USE_ENV_PROXY=1`. The check does not depend
 * on the runtime.
 * @param origin Bare origin of the service.
 * @param environment Variables of this process.
 * @throws An `Error` that names neither a value nor the address if a proxy is set and the exceptions
 * do not cover the host of the service.
 */
export function requireDirectTransport(origin: string, environment: NodeJS.ProcessEnv) {
  if (!Object.entries(environment).some(namesProxy)) {
    return;
  }

  if (!isExcepted(new URL(origin).hostname, environment)) {
    throw Error("Expected a proxy exception for the service of a restricted stage");
  }
}
