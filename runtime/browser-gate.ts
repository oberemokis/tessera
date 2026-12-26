import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  createServer,
  request as startRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type RequestOptions,
  type Server,
  type ServerResponse,
} from "node:http";
import { Data, Effect, type Scope } from "effect";

/** Bind and connect to this address only. */
const loopback = "127.0.0.1";

/** Allow a request body of 1 MiB. */
const uploadLimit = 1_048_576;

/** Allow an answer body of 10 MiB, counted as it arrives. */
const answerLimit = 10_485_760;

/** Allow this many requests to the content port in the life of a gate. */
const requestLimit = 500;

/** Pass only these methods to the candidate. */
const passedMethods: ReadonlySet<string> = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
]);

/** Treat an answer as a redirect only for the statuses that a browser follows. */
const redirectStatuses: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** Grant the candidate these rights. The frame and the policy of its content must agree. */
const sandboxRights = "allow-scripts allow-same-origin allow-forms";

/** Report why no gate opened, without an address or a system error. */
export class GateRejected extends Data.TaggedError("GateRejected")<{
  /** Receive the cause. */
  readonly reason:
    /** The origin is not `http://127.0.0.1:<port>`. */
    | "origin"
    /** The system gave no loopback port. */
    | "unavailable";
}> {}

/** Name what the gate stopped. */
type RefusalKind =
  /** A redirect led out of the approved origin. */
  | "redirect"
  /** An answer was a download. */
  | "attachment"
  /** A request asked for another protocol, such as WebSocket. */
  | "upgrade"
  /** A request body or an answer was too large. */
  | "size"
  /** The gate had already taken all the requests that it allows. */
  | "count";

/** One thing that the gate stopped. It names no address. */
type Refusal = {
  /** Receive what was stopped. */
  readonly kind: RefusalKind;
};

/** What happened at a gate so far. It holds counts and kinds, never an address, name or value. */
type GateLog = {
  /** Count the requests for the document of a frame. */
  readonly loads: number;

  /** List the refusals in their order. */
  readonly refused: readonly Refusal[];

  /** Count the distinct names of foreign cookies. More than zero proves a shared profile. */
  readonly foreignCookies: number;
};

/** An open gate. Its ports close with the scope that opened it. */
export type Gate = {
  /** Open this origin in the browser. It ends without a slash. */
  readonly shell: string;

  /** Find the candidate frame by this origin. It ends without a slash. */
  readonly content: string;

  /** Read a copy of the log as it is now. */
  readonly log: GateLog;
};

/** The one address that a gate leads to. */
type ApprovedOrigin = {
  /** Connect to this port. */
  readonly port: number;

  /** Send this text as the `Host` header. */
  readonly host: string;

  /** Compare redirects with this origin, and name it in `Origin` and `Referer`. */
  readonly origin: string;
};

/** Match the only accepted form of an origin and take its port. */
const originForm = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/u;

/** Take an origin apart, or give null when no gate may lead to it. */
function readOrigin(text: string): ApprovedOrigin | null {
  // Without a match this is not a number, which fails the comparison too.
  const port = Number(originForm.exec(text)?.[1]);

  const isPort = port <= 65_535;

  if (!isPort) {
    return null;
  }

  // A browser leaves port 80 out of both texts, and so does this parser.
  const { host, origin } = new URL(text);

  return {
    port,
    host,
    origin,
  };
}

/** Report an origin that no gate may lead to. */
function rejectedOrigin() {
  return new GateRejected({
    reason: "origin",
  });
}

/** Report that the system gave no port, without its error. */
function unavailablePort() {
  return new GateRejected({
    reason: "unavailable",
  });
}

/** A server that listens on the loopback address. */
type LoopbackServer = {
  /** Receive the running server. */
  readonly server: Server;

  /** Receive the port that the system chose. */
  readonly port: number;
};

/** Leave a connection that the system could not accept to the browser, which sees it fail. */
function ignoreAcceptFailure() {}

/** Listen on a free loopback port. No request is answered yet. */
async function startServer(): Promise<LoopbackServer> {
  // By default Node itself answers a request without `Host`, and not with 421.
  const server = createServer({
    requireHostHeader: false,
  });

  server.listen(0, loopback);

  await once(server, "listening");

  // An error event without a listener would end the process of the host.
  server.on("error", ignoreAcceptFailure);

  const address = server.address();

  const hasPort = typeof address === "object" && address !== null;

  if (!hasPort) {
    throw Error("The gate has no TCP port");
  }

  return {
    server,
    port: address.port,
  };
}

/** Close a port together with its connections, also those whose answer still hangs. */
function stopServer({ server }: LoopbackServer) {
  /** Settle when the port is free and every connection has ended. */
  async function close() {
    const closed = once(server, "close");

    server.close();

    server.closeAllConnections();

    await closed;
  }

  return Effect.promise(close);
}

/** Hold one loopback port for the life of the surrounding scope. */
const openServer = Effect.acquireRelease(
  Effect.tryPromise({
    try: startServer,
    catch: unavailablePort,
  }),
  stopServer,
);

/** Headers by their lowercase names. Only `set-cookie` has a list. */
type HeaderMap = Map<string, string | string[]>;

/** One whole answer, before any part of it is sent. */
type Reply = {
  /** Supply the status code. */
  readonly status: number;

  /** Supply the headers without a length, which the server adds. */
  readonly headers: ReadonlyMap<string, string | string[]>;

  /** Supply the complete body. */
  readonly body: string | Buffer;
};

/** Build an answer of the gate itself. Its fixed text says nothing about the cause. */
function textReply(status: number, body: string): Reply {
  return {
    status,
    headers: new Map([["content-type", "text/plain; charset=utf-8"]]),
    body,
  };
}

/** Replace everything that the gate stops. */
const refusedReply = textReply(403, "Refused by the browser gate.");

/** Replace the answer of a candidate that gives none or breaks off. */
const unansweredReply = textReply(502, "The candidate did not answer.");

/** Answer a client that does not know the name. It must not learn the name from this. */
const misdirectedReply = textReply(421, "This address is not served here.");

/** Send one whole answer. */
function sendReply(response: ServerResponse, { status, headers, body }: Reply) {
  response.statusCode = status;

  for (const [name, value] of headers) {
    response.setHeader(name, value);
  }

  // Node adds the length here, and leaves it out for an answer that has no body.
  response.end(body);
}

/** Signal the end of a connection, whether its answer was sent or the client went away. */
function departureOf(response: ServerResponse) {
  const departure = new AbortController();

  /** Stop what still works for this client. */
  function leave() {
    departure.abort();
  }

  response.once("close", leave);

  return departure.signal;
}

/** Choose the answer to one request. The signal says that nobody waits for it any more. */
type Responder = (request: IncomingMessage, left: AbortSignal) => Promise<Reply>;

/** The only `Host` header of the request names this origin. */
function isAddressedTo(origin: string, request: IncomingMessage) {
  const hosts = request.headersDistinct.host;

  return hosts?.length === 1 && hosts[0] === new URL(origin).host;
}

/** Answer the requests to one port. A request under another name reaches no responder. */
function answerRequests(server: Server, origin: string, respond: Responder) {
  /** Answer one request. Nothing that a client or the candidate sends may end the process. */
  async function answer(request: IncomingMessage, response: ServerResponse) {
    const left = departureOf(response);

    try {
      const reply = isAddressedTo(origin, request)
        ? await respond(request, left)
        : misdirectedReply;

      if (!left.aborted) {
        sendReply(response, reply);
      }
    } catch {
      // The client broke off its upload, or the candidate sent a head that nobody may repeat.
      response.destroy();
    }
  }

  server.on("request", answer);
}

/** Read the path and the query of a request. The result always starts with a slash. */
function pathOf({ url = "/" }: IncomingMessage) {
  // Every other form of a target names a host. A browser sends none of them to an origin.
  return url.startsWith("/") ? url : "/";
}

/** Write the policy of the shell. It frames the content port and loads nothing else. */
function shellPolicy(content: string) {
  return `default-src 'none'; frame-src ${content}; style-src 'unsafe-inline'; frame-ancestors 'none'`;
}

/** Write the policy of the candidate. It stays on its own port, and only the shell frames it. */
function contentPolicy(shell: string) {
  return [
    `sandbox ${sandboxRights}`,
    "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:",
    "form-action 'self'",
    "base-uri 'self'",
    `frame-ancestors ${shell}`,
  ].join("; ");
}

/**
 * Escape a text for an attribute of HTML in double quotes.
 * @param text The untrusted text.
 * @returns The text with a reference in place of every character of markup.
 */
function escapeAttribute(text: string) {
  // The ampersand goes first, because every other reference contains one.
  return text
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/** Write the page around the candidate. Only the address of the frame depends on the request. */
function shellPage(address: string) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Browser check</title>
<style>html, body { height: 100%; margin: 0 } iframe { border: 0; display: block; height: 100%; width: 100% }</style>
</head>
<body>
<iframe id="candidate" title="candidate" sandbox="${sandboxRights}" src="${escapeAttribute(address)}"></iframe>
</body>
</html>
`;
}

/** Build the page of the shell port, whose frame opens the same path on the content port. */
function shellReply(content: string, path: string): Reply {
  return {
    status: 200,
    headers: new Map([
      ["content-type", "text/html; charset=utf-8"],
      ["content-security-policy", shellPolicy(content)],
      ["x-content-type-options", "nosniff"],
    ]),
    body: shellPage(content + path),
  };
}

/** Serve the shell. No request to it reaches the candidate. */
function shellResponder(content: string): Responder {
  /** Answer every path with the page. */
  return async function respondWithShell(request) {
    return shellReply(content, pathOf(request));
  };
}

/** Drop what belongs to one connection or to the length of one message. Each side has its own. */
const connectionHeaders: ReadonlySet<string> = new Set([
  "connection",
  "content-length",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** Drop these from a request. The gate writes two of them itself, and Node answered `expect`. */
const droppedFromRequest: ReadonlySet<string> = new Set(["cookie", "expect", "host"]);

/**
 * Drop these from an answer. The gate writes the policy and filters the cookies itself. A link and
 * the reporting headers would let the browser reach an address that no policy limits.
 */
const droppedFromAnswer: ReadonlySet<string> = new Set([
  "content-security-policy",
  "content-security-policy-report-only",
  "link",
  "nel",
  "report-to",
  "reporting-endpoints",
  "set-cookie",
  "x-frame-options",
]);

/** Read which further headers the sender limits to its connection. */
function connectionOptions({ connection = "" }: IncomingHttpHeaders) {
  /** Write a name as Node writes the names of headers. */
  function normalizeName(name: string) {
    return name.trim().toLowerCase();
  }

  return new Set(connection.split(",").map(normalizeName));
}

/** Copy the headers that may cross the gate in either direction. */
function crossingHeaders(headers: IncomingHttpHeaders, dropped: ReadonlySet<string>) {
  const options = connectionOptions(headers);

  const crossing: HeaderMap = new Map();

  /** No list stops this header. */
  function mayCross(name: string) {
    return !connectionHeaders.has(name) && !options.has(name) && !dropped.has(name);
  }

  for (const [name, value] of Object.entries(headers)) {
    const isCrossing = value !== undefined && mayCross(name);

    if (isCrossing) {
      crossing.set(name, value);
    }
  }

  return crossing;
}

/** Split the cookies of a request into pairs such as `name=value`. */
function cookiePairs({ cookie = "" }: IncomingHttpHeaders) {
  /** Drop the space that separates two pairs. */
  function trimPair(pair: string) {
    return pair.trim();
  }

  /** Skip the gap that a stray semicolon leaves. */
  function isFilled(pair: string) {
    return pair !== "";
  }

  return cookie.split(";").map(trimPair).filter(isFilled);
}

/** Read the name of a pair. A browser sends a cookie without a name as its bare value. */
function cookieName(pair: string) {
  const separator = pair.indexOf("=");

  return separator === -1 ? "" : pair.slice(0, separator).trim();
}

/** The cookie names no domain, so the browser returns it to this gate only. */
function isHostOnly(cookie: string) {
  return !/;\s*domain\s*=/iu.test(cookie);
}

/** Choose the headers of an answer that the page may see. */
function pageHeaders(headers: IncomingHttpHeaders) {
  const passed = crossingHeaders(headers, droppedFromAnswer);

  const cookies = (headers["set-cookie"] ?? []).filter(isHostOnly);

  if (cookies.length > 0) {
    passed.set("set-cookie", cookies);
  }

  return passed;
}

/** Put an answer under the policy of the gate. This comes last, so nothing can replace it. */
function underPolicy(reply: Reply, policy: string): Reply {
  const headers: HeaderMap = new Map(reply.headers);

  headers.set("content-security-policy", policy);

  headers.set("x-content-type-options", "nosniff");

  // A browser would otherwise look up the names in the links of the page before anybody clicks.
  headers.set("x-dns-prefetch-control", "off");

  return {
    ...reply,
    headers,
  };
}

/** Keep what one gate counted and learned. */
function createRecord() {
  const refused: Refusal[] = [];

  const foreignNames = new Set<string>();

  let requests = 0;

  let loads = 0;

  /** Remember the names of cookies that no script of the candidate can have set. */
  function learnForeignNames(headers: IncomingHttpHeaders) {
    for (const pair of cookiePairs(headers)) {
      foreignNames.add(cookieName(pair));
    }
  }

  /** Count a request with the right name, whatever becomes of it. */
  function arrive(headers: IncomingHttpHeaders) {
    requests += 1;

    // The first load comes before any script of the candidate. This must precede its count.
    if (loads === 0) {
      learnForeignNames(headers);
    }

    if (headers["sec-fetch-dest"] === "iframe") {
      loads += 1;
    }
  }

  /** The last counted request was one too many. */
  function isExhausted() {
    return requests > requestLimit;
  }

  /** Log a refusal and give the page that replaces what was stopped. */
  function refuse(kind: RefusalKind) {
    refused.push({
      kind,
    });

    return refusedReply;
  }

  /** Write the cookies that the candidate can have set. The text is empty when there are none. */
  function ownCookies(headers: IncomingHttpHeaders) {
    /** The name did not come from outside. */
    function isOwn(pair: string) {
      return !foreignNames.has(cookieName(pair));
    }

    return cookiePairs(headers).filter(isOwn).join("; ");
  }

  /** Copy the log, so that a later request does not change an earlier reading. */
  function read(): GateLog {
    return {
      loads,
      refused: [...refused],
      foreignCookies: foreignNames.size,
    };
  }

  return {
    arrive,
    isExhausted,
    refuse,
    ownCookies,
    read,
  };
}

/** Receive the state of one gate. */
type GateRecord = ReturnType<typeof createRecord>;

/** What all requests to one gate share. */
type GateParts = {
  /** Lead to this candidate only. */
  readonly approved: ApprovedOrigin;

  /** Recognize the page around the candidate by this origin. */
  readonly shell: string;

  /** Keep the candidate on this origin. */
  readonly content: string;

  /** Count and log here. */
  readonly record: GateRecord;
};

/** A request that passed every rule, with its whole body. */
type Admitted = {
  /** Supply the method, the path and the headers. */
  readonly request: IncomingMessage;

  /** Supply the body. It is empty for a request without one. */
  readonly upload: Buffer;

  /** End the exchange when nobody waits for its answer any more. */
  readonly left: AbortSignal;
};

/** Rewrite these headers, because a browser names the origin of the gate in them. */
const originHeaders = ["origin", "referer"] as const;

/** Put the approved origin in place of an origin of the gate. Any other text stays as it is. */
function showApprovedOrigin(text: string, { approved, shell, content }: GateParts) {
  for (const origin of [shell, content]) {
    // One port can begin with the digits of the other, so the origin must end here.
    const isNamed = text === origin || text.startsWith(`${origin}/`);

    if (isNamed) {
      return approved.origin + text.slice(origin.length);
    }
  }

  return text;
}

/** Write the headers that the candidate sees. None of them names the gate. */
function candidateHeaders({ request, upload }: Admitted, gate: GateParts): OutgoingHttpHeaders {
  const passed = crossingHeaders(request.headers, droppedFromRequest);

  const cookies = gate.record.ownCookies(request.headers);

  passed.set("host", gate.approved.host);

  // The gate never decompresses, and its limit should count what the page will hold.
  passed.set("accept-encoding", "identity");

  for (const name of originHeaders) {
    const value = request.headers[name];

    if (value !== undefined) {
      passed.set(name, showApprovedOrigin(value, gate));
    }
  }

  if (cookies !== "") {
    passed.set("cookie", cookies);
  }

  // Without this, Node sends the body of a GET or a DELETE with nothing that marks its end.
  if (upload.length > 0) {
    passed.set("content-length", String(upload.length));
  }

  return Object.fromEntries(passed);
}

/** Address an admitted request to the candidate. Only its path comes from the page. */
function candidateTarget(admitted: Admitted, gate: GateParts): RequestOptions {
  const { request, left } = admitted;

  return {
    host: loopback,
    port: gate.approved.port,
    method: request.method,
    path: pathOf(request),
    headers: candidateHeaders(admitted, gate),
    // A connection for each request leaves no idle one behind when the gate closes.
    agent: false,
    signal: left,
  };
}

/** Send a request to the candidate and wait for the head of its answer. */
function startExchange(admitted: Admitted, gate: GateParts) {
  const { promise, resolve, reject } = Promise.withResolvers<IncomingMessage>();

  const outgoing = startRequest(candidateTarget(admitted, gate));

  outgoing.once("response", resolve);

  // This listener stays, because an error after the head would otherwise end the process.
  outgoing.on("error", reject);

  // A switch of protocols that nobody asked for ends the request without an error.
  outgoing.once("close", reject);

  outgoing.end(admitted.upload);

  return promise;
}

/** Where an answer sends the browser. */
type Destination =
  /** The answer is no redirect. */
  | {
      /** Mark an answer that the browser shows. */
      readonly _tag: "none";
    }
  /** The redirect stays within the approved origin. */
  | {
      /** Mark a redirect that may pass. */
      readonly _tag: "inside";

      /** Supply the same place on the content port. */
      readonly location: string;
    }
  /** The redirect leaves the approved origin, or nobody can tell where it leads. */
  | {
      /** Mark a redirect that must not pass. */
      readonly _tag: "outside";
    };

/** Report an answer that sends the browser nowhere. */
function noDestination(): Destination {
  return {
    _tag: "none",
  };
}

/** Report a redirect that stays behind the gate. */
function insideDestination(location: string): Destination {
  return {
    _tag: "inside",
    location,
  };
}

/** Report a redirect that would leave the gate. */
function outsideDestination(): Destination {
  return {
    _tag: "outside",
  };
}

/** Resolve a location as a browser does, against the address that the candidate was asked for. */
function resolveLocation(location: string, path: string, { approved, content }: GateParts) {
  const base = approved.origin + path;

  if (!URL.canParse(location, base)) {
    return outsideDestination();
  }

  const { origin, pathname, search, hash } = new URL(location, base);

  return origin === approved.origin
    ? insideDestination(content + pathname + search + hash)
    : outsideDestination();
}

/** Find out where an answer to a request for this path leads. */
function destinationOf(answer: IncomingMessage, path: string, gate: GateParts) {
  const { statusCode = 0 } = answer;

  const { location } = answer.headers;

  const isRedirect = redirectStatuses.has(statusCode) && location !== undefined;

  return isRedirect ? resolveLocation(location, path, gate) : noDestination();
}

/** A browser downloads an answer with any disposition but `inline`, also with an unknown one. */
function isDownload(headers: IncomingHttpHeaders) {
  const disposition = headers["content-disposition"] ?? "inline";

  return disposition.split(";")[0]?.trim().toLowerCase() !== "inline";
}

/** Find what stops an answer before its body is read, or give null. */
function refusedHead(headers: IncomingHttpHeaders, destination: Destination): RefusalKind | null {
  if (destination._tag === "outside") {
    return "redirect";
  }

  return isDownload(headers) ? "attachment" : null;
}

/** Read an answer, or give null past the limit. Leaving the loop early cuts the connection. */
async function readAnswer(answer: AsyncIterable<Buffer>) {
  const chunks: Buffer[] = [];

  let size = 0;

  for await (const chunk of answer) {
    size += chunk.length;

    if (size > answerLimit) {
      return null;
    }

    chunks.push(chunk);
  }

  return Buffer.concat(chunks);
}

/** Repeat an answer of the candidate, with its redirect pointed at the content port. */
function relayedReply(answer: IncomingMessage, destination: Destination, body: Buffer): Reply {
  // Only the type leaves the status open. A received answer always has one.
  const { statusCode = 502 } = answer;

  const headers = pageHeaders(answer.headers);

  if (destination._tag === "inside") {
    headers.set("location", destination.location);
  }

  return {
    status: statusCode,
    headers,
    body,
  };
}

/** Pass an answer on as a whole or not at all, so that no part of a refused one gets out. */
async function judgeAnswer(answer: IncomingMessage, path: string, gate: GateParts) {
  const destination = destinationOf(answer, path, gate);

  const refusal = refusedHead(answer.headers, destination);

  if (refusal !== null) {
    answer.destroy();

    return gate.record.refuse(refusal);
  }

  const body = await readAnswer(answer);

  return body === null ? gate.record.refuse("size") : relayedReply(answer, destination, body);
}

/** Ask the candidate. Its own failure is no refusal, so it leaves nothing in the log. */
async function askCandidate(admitted: Admitted, gate: GateParts) {
  try {
    const answer = await startExchange(admitted, gate);

    return await judgeAnswer(answer, pathOf(admitted.request), gate);
  } catch {
    return unansweredReply;
  }
}

/** Answer a method that the gate does not know. No kind of refusal stands for it. */
const unknownMethodReply: Reply = {
  status: 405,
  headers: new Map([
    ["content-type", "text/plain; charset=utf-8"],
    ["allow", [...passedMethods].join(", ")],
  ]),
  body: "The browser gate does not pass this method.",
};

/** Find what stops a request before its body is read, or give null. */
function stoppedHead({ method = "", headers }: IncomingMessage, record: GateRecord) {
  if (record.isExhausted()) {
    return record.refuse("count");
  }

  // Without a listener for upgrades, Node hands such a request over like any other.
  if (headers.upgrade !== undefined) {
    return record.refuse("upgrade");
  }

  return passedMethods.has(method) ? null : unknownMethodReply;
}

/**
 * Read an upload, or give null past the limit. The rest is read too but not kept: a client that
 * still sends would lose the refusal together with its connection.
 */
async function readUpload(request: AsyncIterable<Buffer>) {
  const chunks: Buffer[] = [];

  let size = 0;

  for await (const chunk of request) {
    size += chunk.length;

    if (size <= uploadLimit) {
      chunks.push(chunk);
    }
  }

  return size > uploadLimit ? null : Buffer.concat(chunks);
}

/** Serve the candidate under the policy of the gate. */
function contentResponder(gate: GateParts): Responder {
  const { shell, record } = gate;

  const policy = contentPolicy(shell);

  /** Apply the rules to one request, and pass it on if none of them stops it. */
  async function admit(request: IncomingMessage, left: AbortSignal) {
    record.arrive(request.headers);

    const stopped = stoppedHead(request, record);

    if (stopped !== null) {
      return stopped;
    }

    const upload = await readUpload(request);

    if (upload === null) {
      return record.refuse("size");
    }

    const admitted = {
      request,
      upload,
      left,
    };

    return askCandidate(admitted, gate);
  }

  /** Put every answer under the policy, also a refusal. */
  return async function respondWithCandidate(request, left) {
    return underPolicy(await admit(request, left), policy);
  };
}

/** Choose a name of 128 random bits, which no other page can guess. */
function randomName() {
  // The letter in front makes every result a host label by the oldest rules too.
  return `t${randomBytes(16).toString("hex")}`;
}

/** Write the origin of one port. A browser resolves every such name to the loopback address. */
function originOf(name: string, { port }: LoopbackServer) {
  return `http://${name}.localhost:${port}`;
}

/** Show the addresses and the log of a gate, and nothing that could change it. */
function exposeGate({ shell, content, record }: GateParts): Gate {
  return {
    shell,
    content,

    /** Copy the log at every reading. */
    get log() {
      return record.read();
    },
  };
}

/** Serve the approved origin on two ports of the surrounding scope. */
const serveGate = Effect.fn(
  /** Each port names the other one in its policy, so both open before either answers. */
  function* openPorts(approved: ApprovedOrigin, name: string) {
    const shellServer = yield* openServer;

    const contentServer = yield* openServer;

    const gate: GateParts = {
      approved,
      shell: originOf(name, shellServer),
      content: originOf(name, contentServer),
      record: createRecord(),
    };

    answerRequests(shellServer.server, gate.shell, shellResponder(gate.content));

    answerRequests(contentServer.server, gate.content, contentResponder(gate));

    return exposeGate(gate);
  },
);

/**
 * Open a gate between a browser and one candidate. The shell port shows a page with one frame, and
 * the content port passes that frame through to the candidate. Whatever would leave the approved
 * origin is refused and logged. The surrounding scope closes both ports and every open request.
 * @param origin The origin of the candidate, exactly `http://127.0.0.1:<port>`.
 * @param name The lowercase host label of both ports. Without it every gate gets a random one.
 * @returns The addresses of both ports and the log. A bad origin fails before any port opens.
 */
export function openGate(
  origin: string,
  name?: string,
): Effect.Effect<Gate, GateRejected, Scope.Scope> {
  /** Choose the random name when the gate opens, so that running the Effect twice gives two. */
  function open() {
    const approved = readOrigin(origin);

    return approved === null
      ? Effect.fail(rejectedOrigin())
      : serveGate(approved, name ?? randomName());
  }

  return Effect.suspend(open);
}
