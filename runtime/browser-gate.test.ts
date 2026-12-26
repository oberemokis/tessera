import { once } from "node:events";
import {
  createServer,
  request,
  Server,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { connect, type AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import { vi } from "vitest";
import { openGate } from "./browser-gate.ts";

/** Receive an open gate. */
type Gate = Effect.Success<ReturnType<typeof openGate>>;

/** What one loopback site saw of a request, taken as soon as its head arrived. */
type Arrival = {
  /** Receive the HTTP method. */
  readonly method: string;

  /** Receive the request target as sent. */
  readonly path: string;

  /** Receive the headers as sent. */
  readonly headers: IncomingHttpHeaders;
};

/** Answer one request after its whole body arrived. */
type Reply = (arrival: Arrival, body: string, response: ServerResponse) => void;

/** Answer with a plain page. */
function plainReply(_arrival: Arrival, _body: string, response: ServerResponse) {
  response.writeHead(200, {
    "content-type": "text/plain",
  });

  response.end("candidate");
}

/** Reject a listener without a TCP port before reading its port. */
function isTcpAddress(address: ReturnType<Server["address"]>): address is AddressInfo {
  return typeof address === "object" && address !== null;
}

/** Bind a server to a free loopback port. */
async function listen(server: Server) {
  server.listen(0, "127.0.0.1");

  await once(server, "listening");

  const address = server.address();

  if (!isTcpAddress(address)) {
    throw Error("The loopback server has no TCP port");
  }

  return address.port;
}

/** Stop a server and drop its connections. */
async function close(server: Server) {
  const closed = once(server, "close");

  server.close();

  server.closeAllConnections();

  await closed;
}

/** Start a site that logs every request and every upgrade that reaches it. */
async function startSite(reply: Reply) {
  const arrivals: Arrival[] = [];

  /** Log a request before its body is read, so that a part of a request counts too. */
  function record(incoming: IncomingMessage) {
    const arrival = {
      method: incoming.method ?? "",
      path: incoming.url ?? "",
      headers: incoming.headers,
    };

    arrivals.push(arrival);

    return arrival;
  }

  /** Answer once the body is complete. */
  function receive(incoming: IncomingMessage, response: ServerResponse) {
    const arrival = record(incoming);

    const chunks: Buffer[] = [];

    /** Keep one part of the body. */
    function keepChunk(chunk: Buffer) {
      chunks.push(chunk);
    }

    /** Hand the whole body to the reply. */
    function answer() {
      reply(arrival, Buffer.concat(chunks).toString("utf8"), response);
    }

    incoming.on("data", keepChunk);

    incoming.on("end", answer);
  }

  /** Count an upgrade that got through, then drop it. */
  function dropUpgrade(incoming: IncomingMessage, socket: Duplex) {
    record(incoming);

    socket.destroy();
  }

  const server = createServer(receive);

  server.on("upgrade", dropUpgrade);

  const port = await listen(server);

  /** Copy the log, so that a later request does not change an earlier result. */
  function received(): readonly Arrival[] {
    return [...arrivals];
  }

  return {
    server,
    port,
    origin: `http://127.0.0.1:${port}`,
    received,
  };
}

/** Run one loopback site until the surrounding scope ends. */
function site(reply: Reply = plainReply) {
  /** Start the server when the scope acquires it. */
  function open() {
    return startSite(reply);
  }

  /** Close the server even if the test failed. */
  function release({ server }: Awaited<ReturnType<typeof startSite>>) {
    /** Wait until the port is free again. */
    function stop() {
      return close(server);
    }

    return Effect.promise(stop);
  }

  return Effect.acquireRelease(Effect.promise(open), release);
}

/** Start a candidate, a decoy that must stay untouched and a gate before the candidate. */
const scene = Effect.fn(
  /** All of them close with the scope of the test. */
  function* openScene(reply: Reply = plainReply) {
    const candidate = yield* site(reply);

    const decoy = yield* site();

    const gate = yield* openGate(candidate.origin);

    return {
      candidate,
      decoy,
      gate,
    };
  },
);

/** One answer as the client saw it. */
type Answer = {
  /** Receive the status code. */
  readonly status: number;

  /** Receive the response headers. */
  readonly headers: IncomingHttpHeaders;

  /** Receive the whole body as text. */
  readonly body: string;
};

/** What one request carries beside its address. */
type Sent = {
  /** Name the method, `GET` when absent. */
  readonly method?: string;

  /** Supply the request target exactly as written, `/` when absent. */
  readonly path?: string;

  /** Supply headers. A `host` here replaces the one of the addressed origin. */
  readonly headers?: Readonly<Record<string, string>>;

  /** Supply the body. */
  readonly body?: string;

  /** Leave the `Host` header out. */
  readonly hostless?: boolean;
};

/** Read the port of an origin. */
function portOf(origin: string) {
  return Number(new URL(origin).port);
}

/** Name the gate's `Host` but connect to the loopback address, because not every resolver can. */
function send(origin: string, sent: Sent = {}) {
  const headers = sent.hostless
    ? {
        ...sent.headers,
      }
    : {
        host: new URL(origin).host,
        ...sent.headers,
      };

  /** Settle with the whole answer, or reject when the connection breaks first. */
  function exchange(resolve: (answer: Answer) => void, reject: (error: Error) => void) {
    /** Collect the answer. */
    function readAnswer(response: IncomingMessage) {
      const chunks: Buffer[] = [];

      /** Keep one part of the body. */
      function keepChunk(chunk: Buffer) {
        chunks.push(chunk);
      }

      /** Settle with the complete body. */
      function finish() {
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      }

      response.on("data", keepChunk);

      response.on("end", finish);

      response.on("error", reject);
    }

    /** Report an accepted upgrade, which no case expects. */
    function readUpgrade(response: IncomingMessage, socket: Duplex) {
      socket.destroy();

      resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: "",
      });
    }

    const target = {
      host: "127.0.0.1",
      port: portOf(origin),
      method: sent.method ?? "GET",
      path: sent.path ?? "/",
      headers,
      setHost: false,
      agent: false,
    };

    const outgoing = request(target, readAnswer);

    outgoing.on("upgrade", readUpgrade);

    outgoing.on("error", reject);

    outgoing.end(sent.body);
  }

  return new Promise<Answer>(exchange);
}

/** Send one request as an Effect. A broken connection fails the test. */
function ask(origin: string, sent: Sent = {}) {
  /** Start the request when the Effect runs. */
  function start() {
    return send(origin, sent);
  }

  return Effect.promise(start);
}

/** Write the whole policy of the shell page, which may only frame the content port. */
function shellPolicy({ content }: Gate) {
  return `default-src 'none'; frame-src ${content}; style-src 'unsafe-inline'; frame-ancestors 'none'`;
}

/** Write the whole policy of the content port, which only the shell may frame. */
function contentPolicy({ shell }: Gate) {
  return [
    "sandbox allow-scripts allow-same-origin allow-forms",
    "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:",
    "form-action 'self'",
    "base-uri 'self'",
    `frame-ancestors ${shell}`,
  ].join("; ");
}

/** Build the whole log that a case expects. */
function logged(changes: Partial<Gate["log"]> = {}) {
  return {
    loads: 0,
    refused: [],
    foreignCookies: 0,
    ...changes,
  };
}

const namedEntities: ReadonlyMap<string, string> = new Map([
  ["amp", "&"],
  ["apos", "'"],
  ["gt", ">"],
  ["lt", "<"],
  ["quot", '"'],
]);

/** Read one character reference of HTML. */
function readEntity(entity: string, name: string) {
  if (name.startsWith("#")) {
    return String.fromCodePoint(Number(name.replace(/^#x/iu, "0x").replace(/^#/u, "")));
  }

  return namedEntities.get(name) ?? entity;
}

/** Take the frames of a page apart, so that the page around them can be compared. */
function readShell(body: string) {
  // A quoted attribute may contain the closing bracket.
  const frames = body.match(/<iframe\b(?:[^>"]|"[^"]*")*>/giu) ?? [];

  const frame = frames[0] ?? "";

  const source = /\ssrc="([^"]*)"/u.exec(frame);

  const address = (source?.[1] ?? "").replace(/&(#x?[0-9a-f]+|[a-z]+);/giu, readEntity);

  return {
    frames: frames.length,
    id: /\sid="([^"]*)"/u.exec(frame)?.[1],
    title: /\stitle="([^"]*)"/u.exec(frame)?.[1],
    sandbox: /\ssandbox="([^"]*)"/u.exec(frame)?.[1],
    address: URL.canParse(address) ? new URL(address).href : address,
    surroundings: body.replace(source?.[0] ?? "", ""),
  };
}

/** Read the parts of a shell answer that a case compares. */
function shellAnswer({ status, headers, body }: Answer) {
  return {
    status,
    type: headers["content-type"]?.split(";")[0],
    policy: headers["content-security-policy"],
    ...readShell(body),
  };
}

describe(
  "the shell port",
  /** Check the one page that holds the frame. */
  function describeShell() {
    it.live.each([
      {
        input: "the root",
        path: "/",
      },
      {
        input: "a path with a query",
        path: "/app/page?q=1&r=2",
      },
      {
        input: "a path with a quote",
        path: '/a"onload="alert(1)',
      },
      {
        input: "a path with a script element",
        path: "/<script>alert(1)</script>",
      },
      {
        input: "a query that closes the frame",
        path: '/?q="></iframe><script>alert(1)</script>',
      },
    ])(
      "answers $input with one frame on the content port",
      /** The page differs from the one of the root only in the address of its frame. */
      function framesContent({ path }) {
        return Effect.scoped(
          Effect.gen(
            /** Read the root page first, then the page of the path. */
            function* compareWithRoot() {
              const { candidate, gate } = yield* scene();

              const root = shellAnswer(yield* ask(gate.shell));

              const observed = shellAnswer(
                yield* ask(gate.shell, {
                  path,
                }),
              );

              expect(observed).toStrictEqual({
                status: 200,
                type: "text/html",
                policy: shellPolicy(gate),
                frames: 1,
                id: "candidate",
                title: "candidate",
                sandbox: "allow-scripts allow-same-origin allow-forms",
                address: new URL(gate.content + path).href,
                surroundings: root.surroundings,
              });

              expect(candidate.received()).toStrictEqual([]);
            },
          ),
        );
      },
    );

    it.live.each([
      {
        input: "a request in absolute form",
        target: "http://127.0.0.1:DECOY/x",
      },
      {
        input: "a path with two leading slashes",
        target: "//127.0.0.1:DECOY/x",
      },
      {
        input: "a path with a backslash",
        target: "/\\127.0.0.1:DECOY/x",
      },
    ])(
      "keeps the frame on the content port for $input",
      /** No request target can move the frame to another origin. */
      function keepsFrameOrigin({ target }) {
        return Effect.scoped(
          Effect.gen(
            /** Ask the shell for a target that names the decoy. */
            function* askForDecoy() {
              const { decoy, gate } = yield* scene();

              const answer = yield* ask(gate.shell, {
                path: target.replace("DECOY", String(decoy.port)),
              });

              const { address } = readShell(answer.body);

              expect(new URL(address).origin).toBe(gate.content);
            },
          ),
        );
      },
    );
  },
);

/** Answer with the status and the type that the query names, and repeat the method and body. */
function echoReply(arrival: Arrival, body: string, response: ServerResponse) {
  const query = new URL(arrival.path, "http://candidate.invalid").searchParams;

  response.writeHead(Number(query.get("status")), {
    "content-type": query.get("type") ?? "",
  });

  response.end(`${arrival.method} ${body}`);
}

/** Read the part of a logged request that a case compares. */
function requestLine({ method, path, headers }: Arrival) {
  return {
    method,
    path,
    type: headers["content-type"],
  };
}

/** Answer with every header that could weaken the policy of the gate. */
function hostileReply(_arrival: Arrival, _body: string, response: ServerResponse) {
  // The type of `writeHead` allows one policy only, a server can send several.
  response.setHeader("content-security-policy", ["default-src *", "frame-ancestors *"]);

  response.writeHead(200, {
    "x-frame-options": "DENY",
    "x-content-type-options": "sniff",
    // A browser opens a connection for this link, and no policy limits it.
    link: "<http://127.0.0.1:1/>; rel=preconnect",
    "x-dns-prefetch-control": "on",
    "set-cookie": [
      "wide=1; Domain=localhost",
      "dotted=2; Path=/; domain=.localhost",
      "kept=3; Path=/",
    ],
  });

  response.end("candidate");
}

describe(
  "the content port",
  /** Check what passes between the frame and the candidate. */
  function describeContent() {
    it.live.each([
      {
        method: "GET",
        status: 200,
        type: "text/html; charset=utf-8",
        sent: "",
        answered: "GET ",
      },
      {
        method: "POST",
        status: 200,
        type: "application/json",
        sent: '{"name":"Ada"}',
        answered: 'POST {"name":"Ada"}',
      },
      {
        method: "GET",
        status: 404,
        type: "text/plain",
        sent: "",
        answered: "GET ",
      },
      {
        method: "GET",
        status: 500,
        type: "text/css",
        sent: "",
        answered: "GET ",
      },
      {
        method: "HEAD",
        status: 200,
        type: "text/html",
        sent: "",
        answered: "",
      },
      {
        method: "PUT",
        status: 201,
        type: "text/plain",
        sent: "put",
        answered: "PUT put",
      },
      {
        method: "PATCH",
        status: 200,
        type: "text/plain",
        sent: "patch",
        answered: "PATCH patch",
      },
      {
        method: "DELETE",
        status: 200,
        type: "text/plain",
        sent: "gone",
        answered: "DELETE gone",
      },
    ])(
      "passes $method with status $status under its own policy",
      /** Status, body and type arrive unchanged, and the candidate sees the same request. */
      function passesRequest({ method, status, type, sent, answered }) {
        return Effect.scoped(
          Effect.gen(
            /** Send one request with a query through the gate. */
            function* passThrough() {
              const { candidate, gate } = yield* scene(echoReply);

              const path = `/echo?status=${status}&type=${encodeURIComponent(type)}`;

              const answer = yield* ask(gate.content, {
                method,
                path,
                headers: {
                  "content-type": "application/x-sent",
                  "content-length": String(Buffer.byteLength(sent)),
                },
                body: sent,
              });

              const observed = {
                status: answer.status,
                type: answer.headers["content-type"],
                body: answer.body,
                policy: answer.headers["content-security-policy"],
                sniffing: answer.headers["x-content-type-options"],
                received: candidate.received().map(requestLine),
              };

              expect(observed).toStrictEqual({
                status,
                type,
                body: answered,
                policy: contentPolicy(gate),
                sniffing: "nosniff",
                received: [
                  {
                    method,
                    path,
                    type: "application/x-sent",
                  },
                ],
              });
            },
          ),
        );
      },
    );

    it.live(
      "keeps its policy against the headers of the candidate",
      /** The candidate cannot widen the policy, forbid the frame or set a cookie for a domain. */
      function replacesHeaders() {
        return Effect.scoped(
          Effect.gen(
            /** Read one hostile answer. */
            function* readHostileAnswer() {
              const { gate } = yield* scene(hostileReply);

              const { headers } = yield* ask(gate.content);

              const observed = {
                policy: headers["content-security-policy"],
                framing: headers["x-frame-options"],
                sniffing: headers["x-content-type-options"],
                cookies: headers["set-cookie"],
                link: headers.link,
                prefetch: headers["x-dns-prefetch-control"],
              };

              expect(observed).toStrictEqual({
                policy: contentPolicy(gate),
                framing: undefined,
                sniffing: "nosniff",
                cookies: ["kept=3; Path=/"],
                link: undefined,
                prefetch: "off",
              });
            },
          ),
        );
      },
    );
  },
);

/** Open a gate for an origin that must be refused, and say how it was refused. */
function refusalOf(origin: string) {
  return Effect.flip(Effect.scoped(openGate(origin)));
}

describe(
  "the approved origin",
  /** Check that a gate leads to one loopback origin only. */
  function describeOrigin() {
    it.live.each([
      {
        input: "the name localhost",
        origin: "http://localhost:PORT",
      },
      {
        input: "another loopback address",
        origin: "http://127.0.0.2:PORT",
      },
      {
        input: "the IPv6 loopback",
        origin: "http://[::1]:PORT",
      },
      {
        input: "another host",
        origin: "http://example.com:PORT",
      },
      {
        input: "HTTPS",
        origin: "https://127.0.0.1:PORT",
      },
      {
        input: "a path",
        origin: "http://127.0.0.1:PORT/app",
      },
      {
        input: "a query",
        origin: "http://127.0.0.1:PORT?page=1",
      },
      {
        input: "a user",
        origin: "http://user@127.0.0.1:PORT",
      },
      {
        input: "credentials",
        origin: "http://user:secret@127.0.0.1:PORT",
      },
      {
        input: "no port",
        origin: "http://127.0.0.1",
      },
      {
        input: "no scheme",
        origin: "127.0.0.1:PORT",
      },
    ])(
      "refuses an origin with $input and opens no port",
      /** The refused origin opens nothing, and the plain one opens the two ports of a gate. */
      function refusesOrigin({ origin }) {
        return Effect.scoped(
          Effect.gen(
            /** Count the listening servers around both attempts. */
            function* countListeners() {
              const candidate = yield* site();

              const listening = vi.spyOn(Server.prototype, "listen");

              const refusal = yield* refusalOf(origin.replace("PORT", String(candidate.port)));

              const refusedPorts = listening.mock.calls.length;

              yield* openGate(candidate.origin);

              expect(refusal).toMatchObject({
                _tag: "GateRejected",
                reason: "origin",
              });

              expect([refusedPorts, listening.mock.calls.length]).toStrictEqual([0, 2]);

              expect(candidate.received()).toStrictEqual([]);
            },
          ),
        );
      },
    );

    it.live.each([
      {
        input: "a request in absolute form",
        target: "http://127.0.0.1:DECOY/x",
      },
      {
        input: "an absolute form with another name",
        target: "http://localhost:DECOY/x",
      },
      {
        input: "a path with two leading slashes",
        target: "//127.0.0.1:DECOY/x",
      },
      {
        input: "a path with a backslash",
        target: "/\\127.0.0.1:DECOY/x",
      },
    ])(
      "never reaches another server through $input",
      /** The odd target reaches the candidate or nobody, and a plain one reaches the candidate. */
      function staysOnCandidate({ target }) {
        return Effect.scoped(
          Effect.gen(
            /** Send the odd target first, then a plain one. */
            function* sendBoth() {
              const { candidate, decoy, gate } = yield* scene();

              yield* ask(gate.content, {
                path: target.replace("DECOY", String(decoy.port)),
              });

              const plain = yield* ask(gate.content, {
                path: "/x",
              });

              const observed = {
                decoy: decoy.received(),
                status: plain.status,
                last: candidate.received().at(-1)?.path,
              };

              expect(observed).toStrictEqual({
                decoy: [],
                status: 200,
                last: "/x",
              });
            },
          ),
        );
      },
    );
  },
);

const frameHeaders = {
  "sec-fetch-dest": "iframe",
};

describe(
  "the name of the gate",
  /** Check that only a request that knows the name gets through. */
  function describeName() {
    it.live(
      "gives each gate a random name and ports of its own",
      /** Both addresses of one gate share the name, and two gates share nothing. */
      function namesGates() {
        return Effect.scoped(
          Effect.gen(
            /** Compare the addresses of two gates for one origin. */
            function* openTwice() {
              const { candidate, gate } = yield* scene();

              const other = yield* openGate(candidate.origin);

              const addresses = [gate.shell, gate.content, other.shell, other.content];

              /** Read the host name of an address. */
              function nameOf(address: string) {
                return new URL(address).hostname;
              }

              /** Read the address back as an origin, which drops anything beyond it. */
              function originOf(address: string) {
                return new URL(address).origin;
              }

              const names = addresses.map(nameOf);

              expect(addresses.map(originOf)).toStrictEqual(addresses);

              expect(names[0]).toMatch(/^[a-z]?[0-9a-f]{32}\.localhost$/u);

              expect([names[0] === names[1], names[2] === names[3]]).toStrictEqual([true, true]);

              expect(new Set(names).size).toBe(2);

              expect(new Set(addresses.map(portOf)).size).toBe(4);
            },
          ),
        );
      },
    );

    it.live(
      "takes the given name",
      /** A test of the profile isolation can choose the name of both ports. */
      function usesGivenName() {
        return Effect.scoped(
          Effect.gen(
            /** Open a gate with a name. */
            function* openNamed() {
              const candidate = yield* site();

              const gate = yield* openGate(candidate.origin, "canary");

              const observed = [new URL(gate.shell).hostname, new URL(gate.content).hostname];

              expect(observed).toStrictEqual(["canary.localhost", "canary.localhost"]);
            },
          ),
        );
      },
    );

    it.live.each([
      {
        input: "the loopback address",
        host: "127.0.0.1:PORT",
      },
      {
        input: "the name localhost",
        host: "localhost:PORT",
      },
      {
        input: "another name",
        host: "other.localhost:PORT",
      },
      {
        input: "the name without a port",
        host: "canary.localhost",
      },
      {
        input: "the name with a longer domain",
        host: "canary.localhost.example:PORT",
      },
      {
        input: "the name with a wrong port",
        host: "canary.localhost:1",
      },
      {
        input: "no Host header",
        host: undefined,
      },
    ])(
      "answers 421 on both ports to $input",
      /** The stranger learns no name, reaches nobody and counts as no load. */
      function refusesStranger({ host }) {
        return Effect.scoped(
          Effect.gen(
            /** Send the stranger's request to both ports, then the same one with the name. */
            function* compareWithNamed() {
              const candidate = yield* site();

              const gate = yield* openGate(candidate.origin, "canary");

              /** Build the request of a stranger to one port. */
              function strangerTo(origin: string): Sent {
                return host === undefined
                  ? {
                      headers: frameHeaders,
                      hostless: true,
                    }
                  : {
                      headers: {
                        ...frameHeaders,
                        host: host.replace("PORT", String(portOf(origin))),
                      },
                    };
              }

              const shell = yield* ask(gate.shell, strangerTo(gate.shell));

              const content = yield* ask(gate.content, strangerTo(gate.content));

              const refused = {
                statuses: [shell.status, content.status],
                leaks: JSON.stringify([shell, content]).includes("canary"),
                reached: candidate.received().length,
                log: gate.log,
              };

              const namedShell = yield* ask(gate.shell);

              const namedContent = yield* ask(gate.content, {
                headers: frameHeaders,
              });

              const passed = {
                statuses: [namedShell.status, namedContent.status],
                reached: candidate.received().length,
                log: gate.log,
              };

              expect(refused).toStrictEqual({
                statuses: [421, 421],
                leaks: false,
                reached: 0,
                log: logged(),
              });

              expect(passed).toStrictEqual({
                statuses: [200, 200],
                reached: 1,
                log: logged({
                  loads: 1,
                }),
              });
            },
          ),
        );
      },
    );

    it.live.each([
      {
        input: "the content port",
        sender: "content",
        page: "/page?q=1",
      },
      {
        input: "the shell port",
        sender: "shell",
        page: "/",
      },
    ] as const)(
      "shows the candidate its own origin for a request from $input",
      /** A development server that checks these headers answers, and never sees the name. */
      function rewritesHeaders({ sender, page }) {
        return Effect.scoped(
          Effect.gen(
            /** Send the headers that a browser adds. */
            function* sendFromPage() {
              const { candidate, gate } = yield* scene();

              yield* ask(gate.content, {
                method: "POST",
                headers: {
                  origin: gate[sender],
                  referer: gate[sender] + page,
                },
              });

              const headers = candidate.received()[0]?.headers ?? {};

              const observed = {
                host: headers.host,
                origin: headers.origin,
                referer: headers.referer,
                named: JSON.stringify(headers).includes(new URL(gate.content).hostname),
              };

              expect(observed).toStrictEqual({
                host: `127.0.0.1:${candidate.port}`,
                origin: candidate.origin,
                referer: candidate.origin + page,
                named: false,
              });
            },
          ),
        );
      },
    );
  },
);

const oneMebibyte = 1_048_576;

const tenMebibytes = 10_485_760;

/** The fixed page that replaces everything that the gate refuses. */
const refusalPage = {
  status: 403,
  type: "text/plain; charset=utf-8",
  body: "Refused by the browser gate.",
  location: undefined,
  disposition: undefined,
};

/** Read the parts of an answer that a refusal replaces. */
function page({ status, headers, body }: Answer) {
  return {
    status,
    type: headers["content-type"],
    body,
    location: headers.location,
    disposition: headers["content-disposition"],
  };
}

/** Answer `/answer` with the given headers and every other path with a plain page. */
function onAnswerPath(headers: Readonly<Record<string, string>>): Reply {
  /** Choose by the path alone. */
  return function reply(arrival, body, response) {
    if (arrival.path !== "/answer") {
      plainReply(arrival, body, response);

      return;
    }

    response.writeHead(200, {
      ...headers,
    });

    response.end("candidate");
  };
}

/** Answer with as many bytes as the query names, with their number announced or in chunks. */
function sizedReply(arrival: Arrival, _body: string, response: ServerResponse) {
  const query = new URL(arrival.path, "http://candidate.invalid").searchParams;

  const bytes = Buffer.alloc(Number(query.get("bytes")), "a");

  if (query.get("framing") === "length") {
    response.writeHead(200, {
      "content-length": bytes.length,
    });

    response.end(bytes);

    return;
  }

  response.writeHead(200);

  response.write(bytes);

  response.end();
}

/** Answer with the number of bytes that arrived. */
function countingReply(_arrival: Arrival, body: string, response: ServerResponse) {
  response.writeHead(200);

  response.end(String(body.length));
}

/** Build an upload of the given size, with its length announced or in chunks. */
function upload(bytes: number, framing: "length" | "chunked"): Sent {
  const announced: Readonly<Record<string, string>> =
    framing === "length"
      ? {
          "content-length": String(bytes),
        }
      : {
          "transfer-encoding": "chunked",
        };

  return {
    method: "POST",
    headers: announced,
    body: "a".repeat(bytes),
  };
}

/** Give a list of the given length to repeat a request. */
function times(length: number) {
  return Array.from({
    length,
  }).keys();
}

describe(
  "the refusals",
  /** Check that everything that wants to leave the gate is stopped and logged. */
  function describeRefusals() {
    it.live.each([
      {
        input: "the decoy",
        target: "http://127.0.0.1:DECOY/x",
      },
      {
        input: "the decoy without a scheme",
        target: "//127.0.0.1:DECOY/x",
      },
      {
        input: "another scheme",
        target: "https://127.0.0.1:CANDIDATE/x",
      },
      {
        input: "another port",
        target: "http://127.0.0.1:1/x",
      },
      {
        input: "another name of the loopback",
        target: "http://localhost:CANDIDATE/x",
      },
    ])(
      "refuses a redirect to $input",
      /** The redirect out is replaced, and one within the origin passes. */
      function refusesRedirect({ target }) {
        return Effect.scoped(
          Effect.gen(
            /** Let the candidate redirect out on one path and within on another. */
            function* redirectBoth() {
              const decoy = yield* site();

              const candidate = yield* site(
                /** Build the location from the path of the request. */
                function redirectReply(arrival, _body, response) {
                  const location =
                    arrival.path === "/answer"
                      ? target
                          .replace("DECOY", String(decoy.port))
                          .replace("CANDIDATE", String(response.socket?.localPort))
                      : "/next";

                  response.writeHead(302, {
                    location,
                  });

                  response.end();
                },
              );

              const gate = yield* openGate(candidate.origin);

              const refused = page(
                yield* ask(gate.content, {
                  path: "/answer",
                }),
              );

              const passed = yield* ask(gate.content, {
                path: "/within",
              });

              const observed = {
                refused,
                passed: [
                  passed.status,
                  new URL(passed.headers.location ?? "", `${gate.content}/within`).href,
                ],
                decoy: decoy.received(),
                log: gate.log,
              };

              expect(observed).toStrictEqual({
                refused: refusalPage,
                passed: [302, `${gate.content}/next`],
                decoy: [],
                log: logged({
                  refused: [
                    {
                      kind: "redirect",
                    },
                  ],
                }),
              });
            },
          ),
        );
      },
    );

    it.live.each([
      {
        input: "a relative path",
        status: 301,
        target: "/next?a=1",
        expected: "/next?a=1",
      },
      {
        input: "a relative name",
        status: 303,
        target: "next?a=1",
        expected: "/dir/next?a=1",
      },
      {
        input: "an absolute address",
        status: 302,
        target: "http://127.0.0.1:CANDIDATE/next?a=1",
        expected: "/next?a=1",
      },
      {
        input: "an absolute address that keeps the method",
        status: 307,
        target: "http://127.0.0.1:CANDIDATE/next",
        expected: "/next",
      },
      {
        input: "a permanent absolute address",
        status: 308,
        target: "http://127.0.0.1:CANDIDATE/next",
        expected: "/next",
      },
    ])(
      "points a redirect to $input at the content port",
      /** A redirect within the origin keeps its status and stays behind the gate. */
      function rewritesRedirect({ status, target, expected }) {
        return Effect.scoped(
          Effect.gen(
            /** Follow nothing and resolve the location as a browser would. */
            function* readLocation() {
              const candidate = yield* site(
                /** Redirect to the target of the row. */
                function redirectReply(_arrival, _body, response) {
                  response.writeHead(status, {
                    location: target.replace("CANDIDATE", String(response.socket?.localPort)),
                  });

                  response.end();
                },
              );

              const gate = yield* openGate(candidate.origin);

              const answer = yield* ask(gate.content, {
                path: "/dir/from",
              });

              const location = new URL(answer.headers.location ?? "", `${gate.content}/dir/from`);

              const observed = [answer.status, location.href, gate.log];

              expect(observed).toStrictEqual([status, gate.content + expected, logged()]);
            },
          ),
        );
      },
    );

    it.live.each(["attachment", 'Attachment; filename="report.csv"'])(
      "refuses the answer with the disposition %s",
      /** A download is replaced, and an inline answer passes unchanged. */
      function refusesAttachment(disposition) {
        return Effect.scoped(
          Effect.gen(
            /** Read the download and then an ordinary page. */
            function* downloadAndRead() {
              const { gate } = yield* scene(
                onAnswerPath({
                  "content-disposition": disposition,
                }),
              );

              const refused = page(
                yield* ask(gate.content, {
                  path: "/answer",
                }),
              );

              const inline = yield* scene(
                onAnswerPath({
                  "content-disposition": "inline",
                }),
              );

              const passed = page(
                yield* ask(inline.gate.content, {
                  path: "/answer",
                }),
              );

              expect(refused).toStrictEqual(refusalPage);

              expect([passed.status, passed.disposition, passed.body]).toStrictEqual([
                200,
                "inline",
                "candidate",
              ]);

              expect(gate.log).toStrictEqual(
                logged({
                  refused: [
                    {
                      kind: "attachment",
                    },
                  ],
                }),
              );
            },
          ),
        );
      },
    );

    it.live(
      "refuses an upgrade",
      /** A WebSocket never reaches the candidate. */
      function refusesUpgrade() {
        return Effect.scoped(
          Effect.gen(
            /** Ask for a WebSocket, then for the same path without the upgrade. */
            function* upgradeAndRead() {
              const { candidate, gate } = yield* scene();

              const refused = page(
                yield* ask(gate.content, {
                  path: "/socket",
                  headers: {
                    connection: "Upgrade",
                    upgrade: "websocket",
                    "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
                    "sec-websocket-version": "13",
                  },
                }),
              );

              const reached = candidate.received().length;

              const passed = yield* ask(gate.content, {
                path: "/socket",
              });

              const observed = {
                refused,
                reached: [reached, candidate.received().length],
                passed: passed.status,
                log: gate.log,
              };

              expect(observed).toStrictEqual({
                refused: refusalPage,
                reached: [0, 1],
                passed: 200,
                log: logged({
                  refused: [
                    {
                      kind: "upgrade",
                    },
                  ],
                }),
              });
            },
          ),
        );
      },
    );

    it.live.each(["length", "chunked"] as const)(
      "refuses a request body over 1 MiB sent with %s framing",
      /** One byte more than the limit reaches nobody. */
      function refusesLargeRequest(framing) {
        return Effect.scoped(
          Effect.gen(
            /** Upload past the limit, then exactly the limit. */
            function* uploadTwice() {
              const { candidate, gate } = yield* scene(countingReply);

              const refused = page(yield* ask(gate.content, upload(oneMebibyte + 1, framing)));

              const reached = candidate.received().length;

              const passed = yield* ask(gate.content, upload(oneMebibyte, framing));

              const observed = {
                refused,
                reached: [reached, candidate.received().length],
                passed: [passed.status, passed.body],
                log: gate.log,
              };

              expect(observed).toStrictEqual({
                refused: refusalPage,
                reached: [0, 1],
                passed: [200, String(oneMebibyte)],
                log: logged({
                  refused: [
                    {
                      kind: "size",
                    },
                  ],
                }),
              });
            },
          ),
        );
      },
    );

    it.live.each(["length", "chunked"])(
      "refuses an answer over 10 MiB sent with %s framing",
      /** No part of the large answer reaches the page. */
      function refusesLargeAnswer(framing) {
        return Effect.scoped(
          Effect.gen(
            /** Read past the limit, then exactly the limit. */
            function* downloadTwice() {
              const { gate } = yield* scene(sizedReply);

              const refused = page(
                yield* ask(gate.content, {
                  path: `/big?bytes=${tenMebibytes + 1}&framing=${framing}`,
                }),
              );

              const passed = yield* ask(gate.content, {
                path: `/limit?bytes=${tenMebibytes}&framing=${framing}`,
              });

              const observed = {
                refused,
                passed: [passed.status, passed.body.length],
                log: gate.log,
              };

              expect(observed).toStrictEqual({
                refused: refusalPage,
                passed: [200, tenMebibytes],
                log: logged({
                  refused: [
                    {
                      kind: "size",
                    },
                  ],
                }),
              });
            },
          ),
        );
      },
    );

    it.live(
      "refuses request 501",
      /** 500 requests pass, and a request with another name is not one of them. */
      function refusesRequestCount() {
        return Effect.scoped(
          Effect.gen(
            /** Use up the budget of one gate. */
            function* exhaustBudget() {
              const { candidate, gate } = yield* scene();

              yield* ask(gate.content, {
                headers: {
                  host: `127.0.0.1:${portOf(gate.content)}`,
                },
              });

              /** Send one of the allowed requests. */
              function sendAllowed() {
                return ask(gate.content);
              }

              const answers = yield* Effect.forEach(times(500), sendAllowed, {
                concurrency: 20,
              });

              const refused = page(yield* ask(gate.content));

              /** Read the status of an answer. */
              function statusOf({ status }: Answer) {
                return status;
              }

              const observed = {
                statuses: [...new Set(answers.map(statusOf))],
                refused,
                reached: candidate.received().length,
                log: gate.log,
              };

              expect(observed).toStrictEqual({
                statuses: [200],
                refused: refusalPage,
                reached: 500,
                log: logged({
                  refused: [
                    {
                      kind: "count",
                    },
                  ],
                }),
              });
            },
          ),
        );
      },
    );
  },
);

/** Read the cookies that the candidate received with each request. */
function cookieHeader({ headers }: Arrival) {
  return headers.cookie;
}

/** Send one request of the frame with the given cookies. */
function askWithCookies(gate: Gate, cookie: string) {
  return ask(gate.content, {
    headers: {
      ...frameHeaders,
      cookie,
    },
  });
}

/** Set the session cookie of the candidate on every answer. */
function sessionReply(_arrival: Arrival, _body: string, response: ServerResponse) {
  response.writeHead(200, {
    "set-cookie": "session=own; Path=/",
  });

  response.end("candidate");
}

describe(
  "the cookies",
  /** Check that a cookie from before the first script never reaches the candidate. */
  function describeCookies() {
    it.live(
      "holds back every cookie of the first request of the frame",
      /** Foreign names stay blocked, and the candidate's own cookies pass. */
      function holdsForeignCookies() {
        return Effect.scoped(
          Effect.gen(
            /** Begin with a shared profile and add the candidate's cookies later. */
            function* browseWithSharedProfile() {
              const { candidate, gate } = yield* scene(sessionReply);

              // A request with another name is not the first one of the frame.
              yield* ask(gate.content, {
                headers: {
                  host: `127.0.0.1:${portOf(gate.content)}`,
                },
              });

              const first = yield* askWithCookies(gate, "canary=secret-canary; other=secret-other");

              yield* askWithCookies(gate, "canary=secret-canary; session=own");

              yield* askWithCookies(
                gate,
                "canary=secret-changed; session=own; script=2; other=secret-other",
              );

              yield* askWithCookies(gate, "canary=secret-canary");

              const observed = {
                set: first.headers["set-cookie"],
                received: candidate.received().map(cookieHeader),
                log: gate.log,
              };

              expect(observed).toStrictEqual({
                set: ["session=own; Path=/"],
                received: [undefined, "session=own", "session=own; script=2", undefined],
                log: logged({
                  loads: 4,
                  foreignCookies: 2,
                }),
              });
            },
          ),
        );
      },
    );

    it.live(
      "forwards the cookies that appear after a first request without any",
      /** An isolated profile has no foreign cookie. */
      function forwardsOwnCookies() {
        return Effect.scoped(
          Effect.gen(
            /** Load the frame once without cookies, then with them. */
            function* browseWithOwnProfile() {
              const { candidate, gate } = yield* scene(sessionReply);

              yield* ask(gate.content, {
                headers: frameHeaders,
              });

              yield* askWithCookies(gate, "session=own; script=2");

              const observed = {
                received: candidate.received().map(cookieHeader),
                log: gate.log,
              };

              expect(observed).toStrictEqual({
                received: [undefined, "session=own; script=2"],
                log: logged({
                  loads: 2,
                }),
              });
            },
          ),
        );
      },
    );
  },
);

describe(
  "the loads",
  /** Check what counts as a load of the frame. */
  function describeLoads() {
    it.live.each([
      {
        input: "an image",
        headers: {
          "sec-fetch-dest": "image",
        },
      },
      {
        input: "a script",
        headers: {
          "sec-fetch-dest": "script",
        },
      },
      {
        input: "a top document",
        headers: {
          "sec-fetch-dest": "document",
        },
      },
      {
        input: "a request of a script",
        headers: {
          "sec-fetch-dest": "empty",
        },
      },
      {
        input: "a request without the header",
        headers: undefined,
      },
    ])(
      "does not count $input",
      /** Only the request for the document of a frame counts. */
      function countsFrames({ headers }) {
        return Effect.scoped(
          Effect.gen(
            /** Send the other request, then load the frame twice. */
            function* loadAfterOther() {
              const { gate } = yield* scene();

              yield* ask(
                gate.content,
                headers === undefined
                  ? {}
                  : {
                      headers,
                    },
              );

              const other = gate.log;

              yield* ask(gate.content, {
                headers: frameHeaders,
              });

              yield* ask(gate.content, {
                headers: frameHeaders,
              });

              expect([other, gate.log]).toStrictEqual([
                logged(),
                logged({
                  loads: 2,
                }),
              ]);
            },
          ),
        );
      },
    );
  },
);

/** Say whether a port takes a connection, or with which code it refuses. */
function connection(origin: string) {
  /** Connect once and drop the connection at once. */
  function attempt(resolve: (outcome: string) => void) {
    const socket = connect(portOf(origin), "127.0.0.1");

    /** Report the open port. */
    function accept() {
      socket.destroy();

      resolve("connected");
    }

    /** Report why there is no connection. */
    function reject(error: NodeJS.ErrnoException) {
      resolve(error.code ?? error.message);
    }

    socket.on("connect", accept);

    socket.on("error", reject);
  }

  /** Start when the Effect runs. */
  function start() {
    return new Promise<string>(attempt);
  }

  return Effect.promise(start);
}

/** Try both ports of a gate. */
function connections({ shell, content }: Gate) {
  return Effect.all([connection(shell), connection(content)]);
}

/** Build a candidate that never answers and reports when its request arrives and is abandoned. */
function hangingCandidate() {
  const arrived = Promise.withResolvers<void>();

  const abandoned = Promise.withResolvers<void>();

  /** Keep the answer open until the other side gives up. */
  function reply(_arrival: Arrival, _body: string, response: ServerResponse) {
    response.on("close", abandoned.resolve);

    arrived.resolve();
  }

  return {
    reply,
    arrived: Effect.promise(
      /** Wait for the request. */
      function awaitArrival() {
        return arrived.promise;
      },
    ),
    abandoned: Effect.promise(
      /** Wait for the end of the connection. */
      function awaitAbandonment() {
        return abandoned.promise;
      },
    ),
  };
}

/** Start a request that stays open. Either way of ending it is accepted. */
function pendingRequest(origin: string) {
  /** Report that the client is no longer waiting. */
  function ended() {
    return "ended";
  }

  const settled = send(origin, {
    path: "/hang",
  }).then(ended, ended);

  /** Wait for the end of the request. */
  function awaitEnd() {
    return settled;
  }

  return Effect.promise(awaitEnd);
}

/** Hold a gate open until the fiber is interrupted. */
function holdGate(origin: string, opened: Deferred.Deferred<Gate>) {
  return Effect.scoped(
    Effect.gen(
      /** Hand out the gate and never finish. */
      function* hold() {
        const gate = yield* openGate(origin);

        yield* Deferred.succeed(opened, gate);

        return yield* Effect.never;
      },
    ),
  );
}

/** Find an origin on which nothing listens, by closing a server that had it. */
async function deadOrigin() {
  const server = createServer();

  const port = await listen(server);

  await close(server);

  return `http://127.0.0.1:${port}`;
}

describe(
  "the end of the gate",
  /** Check that nothing stays open. */
  function describeEnd() {
    it.live(
      "closes both ports with the scope while an answer still hangs",
      /** The pending client and the request to the candidate end too. */
      function closesWithScope() {
        return Effect.scoped(
          Effect.gen(
            /** Leave the scope of the gate with a request in the air. */
            function* leaveScope() {
              const hanging = hangingCandidate();

              const candidate = yield* site(hanging.reply);

              const inside = yield* Effect.scoped(
                Effect.gen(
                  /** Open the gate and leave a request pending. */
                  function* useGate() {
                    const gate = yield* openGate(candidate.origin);

                    const before = yield* connections(gate);

                    const pending = pendingRequest(gate.content);

                    // The request runs from here on, the Effect only waits for its end.
                    yield* hanging.arrived;

                    return {
                      gate,
                      before,
                      pending,
                    };
                  },
                ),
              );

              const after = yield* connections(inside.gate);

              const pending = yield* inside.pending;

              yield* hanging.abandoned;

              expect([inside.before, after, pending]).toStrictEqual([
                ["connected", "connected"],
                ["ECONNREFUSED", "ECONNREFUSED"],
                "ended",
              ]);
            },
          ),
        );
      },
    );

    it.live(
      "closes both ports when the owner is interrupted",
      /** An interruption releases like a regular end. */
      function closesOnInterruption() {
        return Effect.scoped(
          Effect.gen(
            /** Interrupt the fiber that holds the gate. */
            function* interruptOwner() {
              const hanging = hangingCandidate();

              const candidate = yield* site(hanging.reply);

              const opened = yield* Deferred.make<Gate>();

              const owner = yield* holdGate(candidate.origin, opened).pipe(Effect.forkChild);

              const gate = yield* Deferred.await(opened);

              const before = yield* connections(gate);

              const waiting = pendingRequest(gate.content);

              yield* hanging.arrived;

              yield* Fiber.interrupt(owner);

              const after = yield* connections(gate);

              const pending = yield* waiting;

              yield* hanging.abandoned;

              expect([before, after, pending]).toStrictEqual([
                ["connected", "connected"],
                ["ECONNREFUSED", "ECONNREFUSED"],
                "ended",
              ]);
            },
          ),
        );
      },
    );

    it.live(
      "answers 502 without detail for a candidate that is down",
      /** The failure names no address and no system error. */
      function reportsDeadCandidate() {
        return Effect.scoped(
          Effect.gen(
            /** Ask a gate before nothing and a gate before a live candidate. */
            function* askDeadAndLive() {
              const gate = yield* openGate(yield* Effect.promise(deadOrigin));

              const answer = yield* ask(gate.content);

              const live = yield* scene();

              const passed = yield* ask(live.gate.content);

              const headers = JSON.stringify(answer.headers);

              const observed = {
                dead: page(answer),
                leaks: ["127.0.0.1", "ECONN"].map(
                  /** Search the headers for one detail. */
                  function isNamed(detail) {
                    return headers.includes(detail);
                  },
                ),
                live: passed.status,
                log: gate.log,
              };

              expect(observed).toStrictEqual({
                dead: {
                  status: 502,
                  type: "text/plain; charset=utf-8",
                  body: "The candidate did not answer.",
                  location: undefined,
                  disposition: undefined,
                },
                leaks: [false, false],
                live: 200,
                log: logged(),
              });
            },
          ),
        );
      },
    );
  },
);
