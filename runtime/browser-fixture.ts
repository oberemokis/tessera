import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { BrowserCheck, Element } from "../core/browser.ts";
import { sha256 } from "../digest.ts";
import {
  BrowserFailure,
  type BrowserAdapter,
  type BrowserCapability,
  type CheckOutcome,
  type HostIdentity,
  type PageAction,
  type PageCapture,
  type PageIntent,
  type PageState,
  type PageTarget,
} from "./browser.ts";

/** Bind and connect to this address only. */
const loopback = "127.0.0.1";

/** Name the elements of the demo site, so that no test repeats their texts. */
export const demo = {
  /** Prove that a page belongs to the demo site. `/unmarked` does not have it. */
  marker: {
    role: "heading",
    name: "Tessera demo",
  },

  /** Add one to the presses. */
  button: {
    role: "button",
    name: "Count",
  },

  /** Show how often the button was pressed since the page was loaded. */
  presses: {
    role: "status",
    name: "Presses",
  },

  /** Take a text. */
  field: {
    role: "textbox",
    name: "Note",
  },

  /** Repeat the text of the field. */
  echo: {
    role: "status",
    name: "Echo",
  },

  /** Link straight to the other origin. */
  outsideLink: {
    role: "link",
    name: "Outside",
  },

  /** Link to a redirect that leads to the other origin. */
  redirectLink: {
    role: "link",
    name: "Redirect",
  },

  /** Link to a file that a browser would download. */
  downloadLink: {
    role: "link",
    name: "Download",
  },

  /** Link to the page that sets a cookie. */
  cookieLink: {
    role: "link",
    name: "Cookie",
  },

  /** Show, on `/cookie`, the cookies that came with the request, or `none`. */
  cookies: {
    role: "status",
    name: "Cookies",
  },
} as const;

/** Answer one request to a loopback site. */
type SiteAnswer = (request: IncomingMessage, response: ServerResponse) => void;

/** Read the port of a server that listens. */
function portOf(server: Server) {
  const address = server.address();

  const hasPort = typeof address === "object" && address !== null;

  if (!hasPort) {
    throw Error("The demo site has no TCP port");
  }

  return address.port;
}

/** Start a site on a free loopback port. */
async function startSite(answer: SiteAnswer) {
  const server = createServer(answer);

  server.listen(0, loopback);

  await once(server, "listening");

  return {
    server,
    origin: `http://${loopback}:${portOf(server)}`,
  };
}

/** Stop a site and drop its connections. */
function stopSite({ server }: Awaited<ReturnType<typeof startSite>>) {
  /** Wait until the port is free again. */
  async function close() {
    const closed = once(server, "close");

    server.close();

    server.closeAllConnections();

    await closed;
  }

  return Effect.promise(close);
}

/** Run a site until the surrounding scope ends. */
function openSite(answer: SiteAnswer) {
  /** Start the server when the scope acquires it. */
  function start() {
    return startSite(answer);
  }

  return Effect.acquireRelease(Effect.promise(start), stopSite);
}

/** Write a page around its content. */
function htmlPage(content: string) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Demo</title>
</head>
<body>
${content}
</body>
</html>
`;
}

/**
 * Give a real browser the two behaviors of the demo page. The controlled browser runs no script and
 * follows the same two attributes itself.
 */
const demoScript = `
for (const button of document.querySelectorAll("[data-counts]")) {
  const output = document.getElementById(button.dataset.counts);
  button.addEventListener("click", () => {
    output.textContent = String(Number(output.textContent) + 1);
  });
}
for (const field of document.querySelectorAll("[data-repeats]")) {
  const output = document.getElementById(field.dataset.repeats);
  field.addEventListener("input", () => {
    output.textContent = field.value;
  });
}
`;

/** Write the main page with this heading and a link to the other origin. */
function demoPage(heading: string, outside: string) {
  return htmlPage(`<h1>${heading}</h1>
<button type="button" data-counts="presses">${demo.button.name}</button>
<output id="presses" aria-label="${demo.presses.name}">0</output>
<label for="note">${demo.field.name}</label>
<input id="note" type="text" value="" data-repeats="echo">
<output id="echo" aria-label="${demo.echo.name}"></output>
<a href="${outside}/linked">${demo.outsideLink.name}</a>
<a href="/redirect">${demo.redirectLink.name}</a>
<a href="/download">${demo.downloadLink.name}</a>
<a href="/cookie">${demo.cookieLink.name}</a>
<script>${demoScript}</script>`);
}

/** Write the page that shows the cookies of its own request. */
function cookiePage(cookies: string) {
  return htmlPage(`<h1>${demo.marker.name}</h1>
<output aria-label="${demo.cookies.name}">${cookies}</output>
<a href="/cookie">${demo.cookieLink.name}</a>`);
}

/** Send a page. */
function sendPage(response: ServerResponse, body: string) {
  response.setHeader("content-type", "text/html; charset=utf-8");

  response.end(body);
}

/** Send the browser to the other origin. */
function sendRedirect(response: ServerResponse, outside: string) {
  response.writeHead(302, {
    location: `${outside}/redirected`,
  });

  response.end();
}

/** Send a file that a browser would save. */
function sendDownload(response: ServerResponse) {
  response.writeHead(200, {
    "content-type": "application/octet-stream",
    "content-disposition": 'attachment; filename="demo.bin"',
  });

  response.end("download");
}

/** Set the cookie of the site and show the cookies that came back. */
function sendCookie(request: IncomingMessage, response: ServerResponse) {
  response.setHeader("set-cookie", "visit=demo; Path=/");

  sendPage(response, cookiePage(request.headers.cookie ?? "none"));
}

/** Report a path that the demo site does not have. */
function sendMissing(response: ServerResponse) {
  response.statusCode = 404;

  sendPage(response, htmlPage("<p>Missing</p>"));
}

/** Answer as the demo site, which knows the other origin only by its address. */
function demoAnswer(outside: string): SiteAnswer {
  /** Choose the page by the path alone. */
  return function answer(request, response) {
    const { pathname } = new URL(request.url ?? "/", "http://demo.invalid");

    switch (pathname) {
      case "/":
        return sendPage(response, demoPage(demo.marker.name, outside));
      case "/unmarked":
        return sendPage(response, demoPage("Another page", outside));
      case "/redirect":
        return sendRedirect(response, outside);
      case "/download":
        return sendDownload(response);
      case "/cookie":
        return sendCookie(request, response);
      default:
        return sendMissing(response);
    }
  };
}

/** Run a second origin that no check may reach. */
const openOutside = Effect.gen(
  /** Count from zero for every site. */
  function* openCountingSite() {
    let requests = 0;

    /** Count a request before it is answered. */
    function count(_request: IncomingMessage, response: ServerResponse) {
      requests += 1;

      response.end("outside");
    }

    /** Read the count as it is now. */
    function received() {
      return requests;
    }

    const { origin } = yield* openSite(count);

    return {
      origin,
      received,
    };
  },
);

/** Receive the running demo site. */
export type DemoSite = {
  /** Open the gate to this origin. */
  readonly origin: string;

  /** Watch the other origin, to which the links and the redirect lead. */
  readonly outside: {
    /** Receive the address of the other origin. */
    readonly origin: string;

    /** Count every request that reached the other origin. */
    readonly received: () => number;
  };
};

/**
 * Run the demo site and a second origin until the surrounding scope ends.
 * @returns The address of the site, and the address and the request count of the second origin.
 */
export const demoSite = Effect.fn(
  /** The second origin opens first, because the pages name its address. */
  function* openDemoSite() {
    const outside = yield* openOutside;

    const { origin } = yield* openSite(demoAnswer(outside.origin));

    const site: DemoSite = {
      origin,
      outside,
    };

    return site;
  },
);

/** One element of a loaded page. Actions change its text and its value. */
type PageNode = {
  /** Supply the lowercase tag. */
  readonly tag: string;

  /** Supply the attributes by their names. */
  readonly attributes: ReadonlyMap<string, string>;

  /** Hold the rendered text. */
  text: string;

  /** Hold the content of a form field. Any other element has null. */
  value: string | null;
};

/** Give the tags of the demo site the roles that a browser gives them. */
const roles: ReadonlyMap<string, string> = new Map([
  ["h1", "heading"],
  ["button", "button"],
  ["output", "status"],
  ["input", "textbox"],
  ["a", "link"],
]);

/** Match an opening tag of the demo site with the text behind it. A label only names a field. */
const nodeForm = /<(h1|button|output|label|input|a)\b([^>]*)>([^<]*)/gu;

/** Match one attribute in double quotes. */
const attributeForm = /([a-z-]+)="([^"]*)"/gu;

/** Match the address of the frame in the page of a gate. */
const frameForm = /<iframe\b[^>]*\ssrc="([^"]*)"/u;

/** Read the attributes of one tag. */
function readAttributes(text: string) {
  const attributes = new Map<string, string>();

  for (const [, name = "", value = ""] of text.matchAll(attributeForm)) {
    attributes.set(name, value);
  }

  return attributes;
}

/** Build a node from the tag, the attributes and the text of one match. */
function toNode([, tag = "", source = "", text = ""]: readonly string[]): PageNode {
  const attributes = readAttributes(source);

  return {
    tag,
    attributes,
    text: text.trim(),
    value: tag === "input" ? (attributes.get("value") ?? "") : null,
  };
}

/** Read the elements of a demo page. Any other page, such as a refusal, has none. */
function parseNodes(html: string): readonly PageNode[] {
  const nodes: PageNode[] = [];

  for (const match of html.matchAll(nodeForm)) {
    nodes.push(toNode(match));
  }

  return nodes;
}

/** Find a node by its ID. */
function nodeById(nodes: readonly PageNode[], id: string) {
  /** The node has this ID. */
  function hasId({ attributes }: PageNode) {
    return attributes.get("id") === id;
  }

  return nodes.find(hasId);
}

/** Read the label of a form field. */
function labelOf({ attributes }: PageNode, nodes: readonly PageNode[]) {
  const id = attributes.get("id");

  /** The node is the label of this field. */
  function isLabel(candidate: PageNode) {
    return id !== undefined && candidate.attributes.get("for") === id;
  }

  return nodes.find(isLabel)?.text;
}

/** Compute the accessible name in the order that a browser follows. */
function nameOf(node: PageNode, nodes: readonly PageNode[]) {
  return node.attributes.get("aria-label") ?? labelOf(node, nodes) ?? node.text;
}

/** Report the value of a form field and the text of any other element. */
function contentOf({ text, value }: PageNode): Pick<
  Element,
  /** Receive the rendered text of an element that is no field. */
  | "text"
  /** Receive the content of a field. */
  | "value"
> {
  if (value === null) {
    return {
      text,
    };
  }

  return {
    value,
  };
}

/** One cookie of a profile. */
type Cookie = {
  /** Return the cookie to this host name only, or to every host when null. */
  readonly host: string | null;

  /** Supply the cookie as `name=value`. */
  readonly pair: string;
};

/** One browser profile. All of its pages share the cookies. */
type Profile = {
  /** Identify the profile. */
  readonly id: string;

  /** Hold the cookies by host and name, so that a new value replaces the old one. */
  readonly cookies: Map<string, Cookie>;
};

/** One open page. */
type Page = {
  /** Identify the page. No other page of the browser ever gets this ID. */
  readonly id: string;

  /** Supply the profile that the page was opened in. */
  readonly profile: Profile;

  /** Name the worktree that shows the page. */
  readonly worktree: string;

  /** Supply the intent of the operation that opened the page, or null for any other page. */
  readonly intent: PageIntent | null;

  /** Hold the address of the top document. */
  address: string;

  /** Count the loads of the top document. */
  generation: number;

  /** Count the readings, because a handle is good for the last one only. */
  reading: number;

  /** Hold the address of the candidate frame. */
  frame: string;

  /** Hold the source of the frame, so that the page can start again. */
  html: string;

  /** Hold the elements of the frame. */
  nodes: readonly PageNode[];
};

/** Put a document into the frame. Everything that was typed or counted there is gone. */
function showInFrame(page: Page, frame: string, html: string) {
  page.frame = frame;

  page.html = html;

  page.nodes = parseNodes(html);
}

/** Keep a cookie in a profile. */
function keepCookie({ cookies }: Profile, cookie: Cookie) {
  const [name] = cookie.pair.split("=");

  cookies.set(`${cookie.host} ${name}`, cookie);
}

/** Keep every cookie that an answer sets. The demo site and the gate name no other host in one. */
function keepAnswerCookies(profile: Profile, host: string, headers: readonly string[]) {
  for (const header of headers) {
    const [pair = ""] = header.split(";");

    keepCookie(profile, {
      host,
      pair,
    });
  }
}

/** Write the cookie header for a host, or no header when the profile has no cookie for it. */
function cookieHeader({ cookies }: Profile, host: string): Readonly<Record<string, string>> {
  /** The browser sends this cookie to the host. */
  function isSent(cookie: Cookie) {
    return cookie.host === null || cookie.host === host;
  }

  /** Read the part of a cookie that a request carries. */
  function pairOf({ pair }: Cookie) {
    return pair;
  }

  const pairs = [...cookies.values()].filter(isSent).map(pairOf);

  if (pairs.length === 0) {
    return {};
  }

  return {
    cookie: pairs.join("; "),
  };
}

/** Say what a browser loads. The gate counts the loads of a frame by this header. */
type Destination =
  /** Load the top document. */
  | "document"
  /** Load the document of a frame. */
  | "iframe";

/** Send one request of a page and keep the cookies of its answer. */
async function requestText(profile: Profile, address: string, destination: Destination) {
  const { host, hostname, port, pathname, search } = new URL(address);

  // Not every resolver knows the name of a gate, so the request names it but goes to loopback.
  const response = await fetch(`http://${loopback}:${port}${pathname}${search}`, {
    // The gate stops the redirect of the demo site. If it did not, nothing here may follow it.
    redirect: "manual",
    headers: {
      ...cookieHeader(profile, hostname),
      host,
      "sec-fetch-dest": destination,
    },
  });

  keepAnswerCookies(profile, hostname, response.headers.getSetCookie());

  return response.text();
}

/** Load a document. A failed connection gives an empty one, as a browser shows no page then. */
async function loadText(profile: Profile, address: string, destination: Destination) {
  try {
    return await requestText(profile, address, destination);
  } catch {
    return "";
  }
}

/** Load an address into the candidate frame. */
async function loadFrame(page: Page, address: string) {
  const html = await loadText(page.profile, address, "iframe");

  showInFrame(page, address, html);
}

/** Load the top document and then the frame that it names. */
async function loadPage(page: Page) {
  const shell = await loadText(page.profile, page.address, "document");

  const source = frameForm.exec(shell)?.[1];

  // Without a frame there is no candidate, and the page stays empty.
  if (source !== undefined) {
    await loadFrame(page, source.replaceAll("&amp;", "&"));
  }
}

/** The link stays on the origin that the frame shows. */
function staysInside(href: string, frame: string) {
  if (!URL.canParse(href, frame)) {
    return false;
  }

  return new URL(href, frame).origin === new URL(frame).origin;
}

/** Follow a link in the frame. The policy of the shell lets no other origin into it. */
async function followLink(page: Page, href: string) {
  if (!staysInside(href, page.frame)) {
    showInFrame(page, page.frame, "");

    return;
  }

  await loadFrame(page, new URL(href, page.frame).href);
}

/** Name every operation of an adapter. */
type CallName =
  /** Ask who the host is. */
  | "identify"
  /** Open a page. */
  | "open"
  /** Read the state of a page. */
  | "state"
  /** Read the elements of a page. */
  | "read"
  /** Click or enter text. */
  | "act"
  /** Take a picture. */
  | "capture"
  /** Look for the page of a lost `open`. */
  | "find"
  /** Close a page. */
  | "close";

/** Name one call of an adapter, such as its second action. */
export type NamedCall = {
  /** Name the operation. */
  readonly call: CallName;

  /** Count the calls of this operation from 1. */
  readonly nth: number;
};

/** Name one moment in the work of a browser. */
export type Moment = NamedCall & {
  /** Choose the side of the call. */
  readonly when:
    /** The host has the request and has done nothing yet. */
    | "before"
    /** The effect has happened. A call that failed has no such moment. */
    | "after";
};

/** Switch a fault on for one moment. */
type Fault = (moment: Moment) => void;

/** The faults that the shared cases need. The stand-in of every host supplies them. */
export type CaseFaults = {
  /** Let the call take effect and lose its answer. The adapter reports `uncertain`. */
  readonly loseAnswer: (call: NamedCall) => void;

  /** Close the page of the check. */
  readonly closePage: Fault;

  /** Put a page with another ID and the same content in the place of the page of the check. */
  readonly replacePage: Fault;

  /** Load the top document again, or send it to an address. Only the generation always changes. */
  readonly moveTop: (moment: Moment, address?: string) => void;

  /** Make the decoy the active page. */
  readonly switchActive: Fault;

  /** Put a cookie of somebody else into the profile of the check. It must precede `open`. */
  readonly foreignCookie: Fault;

  /** Take the host away. Its pages stay open, and no call reaches them. */
  readonly detach: Fault;
};

/** All faults of the controlled browser. A fault of a page affects the page opened last. */
export type BrowserFaults = CaseFaults & {
  /** Show another worktree, which holds the decoy. */
  readonly switchWorktree: Fault;

  /** Take the focus from the whole browser. */
  readonly unfocus: Fault;

  /** Restart the host, so that the same pages belong to another instance. */
  readonly switchIdentity: Fault;

  /** Make every later picture larger than 5 MiB. */
  readonly oversizeCapture: Fault;

  /** Let every later claim name a file outside of the capture root. */
  readonly foreignFile: Fault;
};

/** A change that waits for its moment. */
type Plan = {
  /** Supply the moment to wait for. */
  readonly moment: Moment;

  /** Make the change. */
  readonly strike: () => void;
};

/** Both names mean the same call. */
function isSameCall(left: NamedCall, right: NamedCall) {
  return left.call === right.call && left.nth === right.nth;
}

/** Count the calls of one browser and keep the faults that wait for them. */
function createSchedule() {
  const calls: CallName[] = [];

  const plans: Plan[] = [];

  const losses: NamedCall[] = [];

  /** Let a change wait for its moment. */
  function plan(moment: Moment, strike: Plan["strike"]) {
    plans.push({
      moment,
      strike,
    });
  }

  /** Lose the answer of a later call. */
  function lose(call: NamedCall) {
    losses.push(call);
  }

  /** Count a call and give it its number. */
  function arrive(call: CallName): NamedCall {
    /** The earlier call belongs to the same operation. */
    function isSameOperation(earlier: CallName) {
      return earlier === call;
    }

    calls.push(call);

    return {
      call,
      nth: calls.filter(isSameOperation).length,
    };
  }

  /** Make every change that waits for this side of the call. */
  function reach(call: NamedCall, when: Moment["when"]) {
    for (const { moment, strike } of plans) {
      const isDue = moment.when === when && isSameCall(moment, call);

      if (isDue) {
        strike();
      }
    }
  }

  /** The answer of this call gets lost. */
  function isLost(call: NamedCall) {
    /** The loss is meant for this call. */
    function isMeant(loss: NamedCall) {
      return isSameCall(loss, call);
    }

    return losses.some(isMeant);
  }

  /** Copy the names of all calls so far. */
  function list(): readonly CallName[] {
    return [...calls];
  }

  return {
    plan,
    lose,
    arrive,
    reach,
    isLost,
    list,
  };
}

/** Receive the schedule of one browser. */
type Schedule = ReturnType<typeof createSchedule>;

/** Something that happened to a page. The ID names the page that it reached, right or wrong. */
export type PageEvent =
  /** The page was opened, captured or closed. */
  | {
      /** Identify the page. */
      readonly page: string;

      /** Name what happened to the page as a whole. */
      readonly action:
        /** A check opened the page. */
        | "open"
        /** A picture shows the page. */
        | "capture"
        /** The adapter closed the page. */
        | "close";
    }
  /** An element was clicked. */
  | {
      /** Identify the page. */
      readonly page: string;

      /** Mark a click. */
      readonly action: "click";

      /** Supply the accessible name of the element. */
      readonly element: string;
    }
  /** A text was entered. */
  | {
      /** Identify the page. */
      readonly page: string;

      /** Mark an input. */
      readonly action: "fill";

      /** Supply the accessible name of the field. */
      readonly element: string;

      /** Supply the text. */
      readonly value: string;
    };

/** Vary one controlled browser. An omitted option keeps its default. */
export type BrowserOptions = {
  /** Name the adapter, `controlled` by default. A headless route is the same browser by name. */
  readonly adapter?: string;

  /** List what the host supports. By default it supports everything. */
  readonly capabilities?: readonly BrowserCapability[];

  /** Say what a picture needs, `focus` by default. */
  readonly captureNeeds?: BrowserAdapter["captureNeeds"];

  /** Let the host know which page has the focus, as it does by default. */
  readonly tellsFocus?: boolean;
};

/** The state of one controlled browser. */
type Host = {
  /** Name the adapter. */
  readonly adapter: string;

  /** Say what a picture needs. */
  readonly captureNeeds: BrowserAdapter["captureNeeds"];

  /** Say whether the host knows which page has the focus. */
  readonly tellsFocus: boolean;

  /** Supply the profile of every check. */
  readonly profile: Profile;

  /** Hold each page under the ID that was opened there. A replacement has another ID itself. */
  readonly pages: Map<string, Page>;

  /** List what happened to the pages, in order. */
  readonly events: PageEvent[];

  /** Count the pages that ever existed. */
  created: number;

  /** Count the starts of the host. */
  instance: number;

  /** Tell whether calls reach the host. */
  isAttached: boolean;

  /** Tell whether the browser has the focus of the desktop. */
  isFocused: boolean;

  /** Name the worktree that is shown. */
  worktree: string;

  /** Identify the active page. */
  active: string;

  /** Identify the page that was opened last, or null before the first one. */
  latest: string | null;

  /** Choose what is wrong with the next pictures. */
  pictures:
    /** Nothing is wrong. */
    | "sound"
    /** They are too large. */
    | "oversize"
    /** Their claims name a file outside of the root. */
    | "foreign";
};

/** Name the worktree that every check runs in. */
const assignedWorktree = "worktree-assigned";

/** Name the worktree of the decoy. */
const otherWorktree = "worktree-other";

/** Mark the profile of somebody else. No candidate may ever see this cookie. */
const canary: Cookie = {
  host: null,
  pair: "canary=private",
};

/** Describe a page that is not loaded yet. */
type PageSeed = Pick<
  Page,
  /** Supply the profile. */
  | "profile"
  /** Name the worktree. */
  | "worktree"
  /** Supply the intent, or null. */
  | "intent"
  /** Supply the address of the top document. */
  | "address"
>;

/** Add an empty page under a new ID and make it the active one. */
function addPage(host: Host, seed: PageSeed) {
  host.created += 1;

  const page: Page = {
    ...seed,
    id: `page-${host.created}`,
    generation: 1,
    reading: 0,
    frame: "about:blank",
    html: "",
    nodes: [],
  };

  host.pages.set(page.id, page);

  host.active = page.id;

  return page;
}

/** Build a profile without cookies. */
function createProfile(id: string): Profile {
  return {
    id,
    cookies: new Map(),
  };
}

/** Build a browser without pages. */
function createHost(options: BrowserOptions): Host {
  const { adapter = "controlled", captureNeeds = "focus", tellsFocus = true } = options;

  return {
    adapter,
    captureNeeds,
    tellsFocus,
    profile: createProfile("profile-checks"),
    pages: new Map(),
    events: [],
    created: 0,
    instance: 1,
    isAttached: true,
    isFocused: true,
    worktree: assignedWorktree,
    active: "",
    latest: null,
    pictures: "sound",
  };
}

/**
 * Open the two pages that belong to somebody else. The decoy has the same elements as the demo
 * site, so that an action on the wrong page takes effect there and is seen.
 */
function openForeignPages(host: Host) {
  const profile = createProfile("profile-personal");

  keepCookie(profile, canary);

  const unrelated = addPage(host, {
    profile,
    worktree: assignedWorktree,
    intent: null,
    address: "about:blank#unrelated",
  });

  const decoy = addPage(host, {
    profile,
    worktree: otherWorktree,
    intent: null,
    address: "about:blank#decoy",
  });

  showInFrame(decoy, decoy.frame, demoPage("Decoy", "http://decoy.invalid"));

  return {
    decoy: decoy.id,
    unrelated: unrelated.id,
  };
}

/** Find the place of the page that a check opened last, or fail a case that opened none. */
function latestPage({ latest, pages }: Host) {
  const page = latest === null ? undefined : pages.get(latest);

  if (page === undefined) {
    throw Error("This fault needs an open page of a check");
  }

  return page;
}

/** Put another page with a fresh copy of the content in the place of a page. */
function replacePage(host: Host, page: Page) {
  const replacement = addPage(host, {
    profile: page.profile,
    worktree: page.worktree,
    intent: null,
    address: page.address,
  });

  showInFrame(replacement, page.frame, page.html);

  // A handle of the old page fits the new one, so an unchecked action would take effect there.
  replacement.reading = page.reading;

  host.pages.delete(replacement.id);

  host.pages.set(page.id, replacement);
}

/** Load the top document again, or leave the shell for another address. */
function moveTop(page: Page, address: string | undefined) {
  page.generation += 1;

  if (address === undefined) {
    showInFrame(page, page.frame, page.html);

    return;
  }

  page.address = address;

  showInFrame(page, "about:blank", "");
}

/** Connect the fault points of one browser to its schedule. */
function createFaults(host: Host, schedule: Schedule, decoy: string): BrowserFaults {
  /** Build a fault that changes the browser. */
  function changing(change: () => void): Fault {
    /** Let the change wait for its moment. */
    return function planChange(moment) {
      schedule.plan(moment, change);
    };
  }

  /** Close the page as its user would. */
  function closeLatest() {
    latestPage(host);

    host.pages.delete(host.latest ?? "");

    host.active = decoy;
  }

  /** Replace the page as its user would. */
  function replaceLatest() {
    replacePage(host, latestPage(host));
  }

  /** Move the top document of the page. */
  function moveLatest(moment: Moment, address?: string) {
    /** Find the page at the moment of the fault, not when it is planned. */
    function move() {
      moveTop(latestPage(host), address);
    }

    schedule.plan(moment, move);
  }

  /** Activate the decoy. */
  function activateDecoy() {
    host.active = decoy;
  }

  /** Share the canary with the profile of the checks. */
  function shareCookie() {
    keepCookie(host.profile, canary);
  }

  /** Cut the connection to the host. */
  function cutHost() {
    host.isAttached = false;
  }

  /** Show the other worktree. */
  function showOtherWorktree() {
    host.worktree = otherWorktree;
  }

  /** Give the focus to another program. */
  function dropFocus() {
    host.isFocused = false;
  }

  /** Count another start. */
  function restart() {
    host.instance += 1;
  }

  /** Make the pictures too large. */
  function enlargePictures() {
    host.pictures = "oversize";
  }

  /** Point the claims at another file. */
  function misplacePictures() {
    host.pictures = "foreign";
  }

  return {
    loseAnswer: schedule.lose,
    closePage: changing(closeLatest),
    replacePage: changing(replaceLatest),
    moveTop: moveLatest,
    switchActive: changing(activateDecoy),
    foreignCookie: changing(shareCookie),
    detach: changing(cutHost),
    switchWorktree: changing(showOtherWorktree),
    unfocus: changing(dropFocus),
    switchIdentity: changing(restart),
    oversizeCapture: changing(enlargePictures),
    foreignFile: changing(misplacePictures),
  };
}

/** The directories of one browser. */
type CaptureFiles = {
  /** Supply the directory that is removed at the end. A foreign file lies directly in it. */
  readonly base: string;

  /** Supply the canonical capture root below it. */
  readonly root: string;
};

/** Create an empty capture root. */
async function createCaptureFiles(): Promise<CaptureFiles> {
  // An output reader refuses a root that is reached through a link, as the one of macOS is.
  const base = await realpath(await mkdtemp(join(tmpdir(), "tessera-browser-")));

  const root = join(base, "captures");

  await mkdir(root);

  return {
    base,
    root,
  };
}

/** Remove the capture root with every picture. */
function removeCaptureFiles({ base }: CaptureFiles) {
  /** Remove the files even if a test left some behind. */
  function remove() {
    return rm(base, {
      recursive: true,
      force: true,
    });
  }

  return Effect.promise(remove);
}

/** Hold a capture root for the life of the surrounding scope. */
const captureFiles = Effect.acquireRelease(Effect.promise(createCaptureFiles), removeCaptureFiles);

/** Open every PNG file with these eight bytes. */
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Enlarge a picture by 5 MiB, so that it exceeds the limit by its own few bytes. */
const oversizePadding = 5_242_880;

/** Build one chunk of a PNG file. No reader of Tessera checks the checksum, so it stays zero. */
function pngChunk(type: string, data: Buffer) {
  const length = Buffer.alloc(4);

  length.writeUInt32BE(data.byteLength);

  const checksum = Buffer.alloc(4);

  return Buffer.concat([length, Buffer.from(type, "latin1"), data, checksum]);
}

/** Build a file with the structure of a PNG. It names its page, so two pages never look alike. */
function pictureOf({ id }: Page, padding: number) {
  return Buffer.concat([
    pngSignature,
    pngChunk("IHDR", Buffer.alloc(13)),
    pngChunk("tEXt", Buffer.from(`page\0${id}`, "latin1")),
    pngChunk("IDAT", Buffer.alloc(padding)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Write a picture of the page and claim it, with the fault that is switched on. */
async function writePicture(page: Page, { root }: CaptureFiles, pictures: Host["pictures"]) {
  const bytes = pictureOf(page, pictures === "oversize" ? oversizePadding : 0);

  const path = pictures === "foreign" ? `../${page.id}.png` : `${page.id}.png`;

  await writeFile(join(root, path), bytes);

  const picture: PageCapture = {
    place: {
      directory: root,
      workspace: assignedWorktree,
    },
    claim: {
      path,
      size: bytes.byteLength,
      digest: sha256(bytes),
      type: "image/png",
    },
  };

  return picture;
}

/** Report why the browser did not do what it was asked. */
function failed(reason: BrowserFailure["reason"]) {
  return new BrowserFailure({
    reason,
  });
}

/** Say what a detached host means for a call: no browser at all, or the loss of a known page. */
function absenceOf(call: CallName) {
  switch (call) {
    case "identify":
    case "open":
    case "find":
      return failed("unavailable");
    default:
      return failed("lost");
  }
}

/** Identify the browser with one of its profiles. */
function identityOf({ adapter, instance }: Host, profile: Profile): HostIdentity {
  return {
    adapter,
    build: "controlled-1",
    instance: `instance-${instance}`,
    profile: profile.id,
  };
}

/** Describe a page as the host knows it now. */
function targetOf(host: Host, { id, profile, address }: Page): PageTarget {
  return {
    identity: identityOf(host, profile),
    page: id,
    address,
  };
}

/** Both identities name the same process and the same profile. */
function isSameIdentity(left: HostIdentity, right: HostIdentity) {
  const isSameHost = left.adapter === right.adapter && left.build === right.build;

  return isSameHost && left.instance === right.instance && left.profile === right.profile;
}

/** The page is what a person sees and types into. */
function hasFocus({ isFocused, worktree, active }: Host, page: Page) {
  return isFocused && worktree === page.worktree && active === page.id;
}

/** Name a node for one reading. A handle of an earlier reading fits no node any more. */
function refOf({ reading }: Page, index: number) {
  return `r${reading}e${index}`;
}

/** Find the node that a handle names. */
function nodeByRef(page: Page, ref: string) {
  /** The handle names this node in the last reading. */
  function isNamed(_node: PageNode, index: number) {
    return refOf(page, index) === ref;
  }

  return page.nodes.find(isNamed);
}

/** Read every element with a role under a new handle. */
function readElements(page: Page): readonly Element[] {
  page.reading += 1;

  const elements: Element[] = [];

  for (const [index, node] of page.nodes.entries()) {
    const role = roles.get(node.tag);

    if (role !== undefined) {
      elements.push({
        role,
        name: nameOf(node, page.nodes),
        ref: refOf(page, index),
        ...contentOf(node),
      });
    }
  }

  return elements;
}

/** Follow the attribute that makes a button count. */
function countPress({ nodes }: Page, node: PageNode) {
  const counter = nodeById(nodes, node.attributes.get("data-counts") ?? "");

  if (counter) {
    counter.text = String(Number(counter.text) + 1);
  }
}

/** Click a node. The click is recorded before its effect, which can replace the content. */
async function click({ events }: Host, page: Page, node: PageNode) {
  events.push({
    page: page.id,
    action: "click",
    element: nameOf(node, page.nodes),
  });

  countPress(page, node);

  const href = node.attributes.get("href");

  if (href !== undefined) {
    await followLink(page, href);
  }
}

/** Enter a text and follow the attribute that makes an output repeat it. */
function fill({ events }: Host, page: Page, node: PageNode, value: string) {
  events.push({
    page: page.id,
    action: "fill",
    element: nameOf(node, page.nodes),
    value,
  });

  node.value = value;

  const echo = nodeById(page.nodes, node.attributes.get("data-repeats") ?? "");

  if (echo) {
    echo.text = value;
  }
}

/** Click a node of the page. */
function pressNode(host: Host, page: Page, node: PageNode) {
  /** Wait until a followed link is loaded. */
  function press() {
    return click(host, page, node);
  }

  return Effect.promise(press);
}

/** Act on the page that is there now. Whether it is the right one is for the runner to check. */
function actOn(host: Host, page: Page, ref: string, step: PageAction) {
  const node = nodeByRef(page, ref);

  // The element is gone, or its handle belongs to an earlier reading.
  if (!node) {
    return Effect.fail(failed("stale"));
  }

  if (step.action === "click") {
    return pressNode(host, page, node);
  }

  // Only a form field has a value to replace.
  if (node.value === null) {
    return Effect.fail(failed("refused"));
  }

  return Effect.succeed(fill(host, page, node, step.value));
}

/** Find the page that a picture shows. A host that needs the focus captures what is visible. */
function visiblePage({ captureNeeds, active, pages }: Host, page: Page) {
  /** The page is the active one. */
  function isActive({ id }: Page) {
    return id === active;
  }

  if (captureNeeds === "page") {
    return page;
  }

  return [...pages.values()].find(isActive) ?? page;
}

/** Build the adapter of one browser. It finds pages by ID and leaves every comparison to others. */
function createAdapter(
  host: Host,
  schedule: Schedule,
  files: CaptureFiles,
  capabilities: BrowserAdapter["capabilities"],
): BrowserAdapter {
  /** Run one call between its two moments. A lost answer comes after the effect. */
  function perform<A>(call: CallName, work: () => Effect.Effect<A, BrowserFailure>) {
    return Effect.gen(
      /** Count the call when it runs, so that a repeated Effect is another call. */
      function* runCall() {
        const made = schedule.arrive(call);

        schedule.reach(made, "before");

        if (!host.isAttached) {
          return yield* absenceOf(call);
        }

        const answer = yield* work();

        schedule.reach(made, "after");

        if (schedule.isLost(made)) {
          return yield* failed("uncertain");
        }

        return answer;
      },
    );
  }

  /** Find what is in the place of a page now. */
  function locate({ page: id }: PageTarget): Effect.Effect<Page, BrowserFailure> {
    const page = host.pages.get(id);

    return page ? Effect.succeed(page) : Effect.fail(failed("lost"));
  }

  /** Name the profile that a check would get. */
  function readIdentity() {
    return Effect.succeed(identityOf(host, host.profile));
  }

  /** Open a page in the profile of the checks and load it. */
  function open(operationId: string, address: string) {
    /** Record the page before it loads, because it exists from here on. */
    async function openPage() {
      const page = addPage(host, {
        profile: host.profile,
        worktree: assignedWorktree,
        intent: {
          operationId,
          address,
        },
        address,
      });

      host.latest = page.id;

      host.events.push({
        page: page.id,
        action: "open",
      });

      await loadPage(page);

      return targetOf(host, page);
    }

    /** Wait until the frame is loaded. */
    function load() {
      return Effect.promise(openPage);
    }

    return perform("open", load);
  }

  /** Report the page in this place, also when it is another one. */
  function state(target: PageTarget) {
    /** Describe the page and its focus. */
    function describe(page: Page): PageState {
      return {
        target: targetOf(host, page),
        generation: `generation-${page.generation}`,
        focused: host.tellsFocus ? hasFocus(host, page) : null,
      };
    }

    /** Look the page up when the call runs. */
    function inspect() {
      return locate(target).pipe(Effect.map(describe));
    }

    return perform("state", inspect);
  }

  /** Read the frame of the page in this place. */
  function read(target: PageTarget) {
    /** Look the page up when the call runs. */
    function inspect() {
      return locate(target).pipe(Effect.map(readElements));
    }

    return perform("read", inspect);
  }

  /** Act on the page in this place. */
  function act(target: PageTarget, ref: string, step: PageAction) {
    /** Hand the action to whatever page is there. */
    function deliver(page: Page): Effect.Effect<void, BrowserFailure> {
      return actOn(host, page, ref, step);
    }

    /** Look the page up when the call runs. */
    function reachPage() {
      return locate(target).pipe(Effect.flatMap(deliver));
    }

    return perform("act", reachPage);
  }

  /** Take a picture and record the page that it shows. */
  function capture(target: PageTarget) {
    /** Write the picture of what is visible. */
    function photograph(page: Page) {
      const shown = visiblePage(host, page);

      host.events.push({
        page: shown.id,
        action: "capture",
      });

      /** Wait until the file is complete. */
      function write() {
        return writePicture(shown, files, host.pictures);
      }

      return Effect.promise(write);
    }

    /** Look the page up when the call runs. */
    function reachPage() {
      return locate(target).pipe(Effect.flatMap(photograph));
    }

    return perform("capture", reachPage);
  }

  /** Look for the page of an operation. */
  function find({ operationId, address }: PageIntent) {
    /** The page was opened with exactly this intent. */
    function isOwn({ intent }: Page) {
      return intent?.operationId === operationId && intent.address === address;
    }

    /** Give the page, or null when the operation has none. */
    function search() {
      const page = [...host.pages.values()].find(isOwn);

      return Effect.succeed(page ? targetOf(host, page) : null);
    }

    return perform("find", search);
  }

  /** Close the page with this ID. A replacement in its place stays open. */
  function closePage(id: string) {
    if (host.pages.get(id)?.id !== id) {
      return "gone";
    }

    host.pages.delete(id);

    host.events.push({
      page: id,
      action: "close",
    });

    return "closed";
  }

  /** Close the page of a target. */
  function close(target: PageTarget) {
    /** Close nothing in another browser, where the same ID can mean another page. */
    function closeOwn(): Effect.Effect<ReturnType<typeof closePage>, BrowserFailure> {
      const isOwnHost = isSameIdentity(target.identity, identityOf(host, host.profile));

      return isOwnHost ? Effect.succeed(closePage(target.page)) : Effect.fail(failed("stale"));
    }

    return perform("close", closeOwn);
  }

  return {
    capabilities,
    captureNeeds: host.captureNeeds,
    identify: perform("identify", readIdentity),
    open,
    state,
    read,
    act,
    capture,
    find,
    close,
  };
}

/** Receive one controlled browser with everything that a test can watch or break. */
export type ControlledBrowser = {
  /** Give this adapter to the runner. */
  readonly adapter: BrowserAdapter;

  /** Switch faults on. */
  readonly faults: BrowserFaults;

  /** Identify the active page of somebody else, which has the elements of the demo site. */
  readonly decoy: string;

  /** Identify an empty page of somebody else in the worktree of the check. */
  readonly unrelated: string;

  /** Copy the IDs of the open pages, in the order in which their places were opened. */
  readonly pages: () => readonly string[];

  /** Copy the list of what happened to which page. Reading a page leaves nothing in it. */
  readonly events: () => readonly PageEvent[];

  /** Copy the names of all calls, also of those that failed. */
  readonly calls: () => readonly CallName[];
};

/** List what a browser supports unless an option says otherwise. */
const allCapabilities: readonly BrowserCapability[] = ["isolated-profile", "capture", "interact"];

/**
 * Run an in-memory browser until the surrounding scope ends. It loads pages through a real gate,
 * and a decoy and an unrelated page are open from the start.
 * @param options The name and the abilities of the browser.
 * @returns The adapter, its faults and the record of what reached which page.
 */
export const controlledBrowser = Effect.fn(
  /** The scope owns only the pictures. Everything else is memory. */
  function* openControlledBrowser(options: BrowserOptions = {}) {
    const { capabilities = allCapabilities } = options;

    const files = yield* captureFiles;

    const host = createHost(options);

    const schedule = createSchedule();

    const { decoy, unrelated } = openForeignPages(host);

    /** Read the ID of the page that is in a place now. */
    function pageId({ id }: Page) {
      return id;
    }

    /** List the open pages. */
    function pages() {
      return [...host.pages.values()].map(pageId);
    }

    /** Copy the record, so that a later action does not change an earlier reading. */
    function events() {
      return [...host.events];
    }

    const browser: ControlledBrowser = {
      adapter: createAdapter(host, schedule, files, new Set(capabilities)),
      faults: createFaults(host, schedule, decoy),
      decoy,
      unrelated,
      pages,
      events,
      calls: schedule.list,
    };

    return browser;
  },
);

/** One check that every host must decide in the same way. */
export type BrowserCase = {
  /** Name the case in the title of a test. */
  readonly name: string;

  /** Supply the check to run against the demo site. */
  readonly check: BrowserCheck;

  /** Switch the faults of the case on, before the check starts. */
  readonly prepare: (faults: CaseFaults) => void;

  /** Supply the whole outcome without the identity of the host, which differs for each. */
  readonly expected: Omit<
    CheckOutcome,
    /** Leave the host to the test that knows it. */
    "host"
  >;
};

/** Enter this text into the field. */
const note = "hello";

/**
 * Press once, enter a text and expect both effects. A repeated press would show another number. The
 * check asks for no picture, because the claim of one differs from host to host.
 */
const demoCheck: BrowserCheck = {
  path: "/",
  marker: demo.marker,
  steps: [
    {
      action: "click",
      target: demo.button,
    },
    {
      action: "fill",
      target: demo.field,
      value: note,
    },
  ],
  assertions: [
    {
      id: "pressed-once",
      kind: "text",
      target: demo.presses,
      equals: "1",
    },
    {
      id: "note-repeated",
      kind: "text",
      target: demo.echo,
      equals: note,
    },
  ],
  capture: false,
};

/** Expect a second press that never happens. The other assertion still holds. */
const failingCheck: BrowserCheck = {
  ...demoCheck,
  assertions: [
    {
      id: "pressed-twice",
      kind: "text",
      target: demo.presses,
      equals: "2",
    },
    {
      id: "note-repeated",
      kind: "text",
      target: demo.echo,
      equals: note,
    },
  ],
};

/** Open a page of the same site that has every element but the marker. */
const unmarkedCheck: BrowserCheck = {
  ...demoCheck,
  path: "/unmarked",
};

/** Name the moment between the two actions. The number of any other call depends on time. */
const afterFirstAction: Moment = {
  call: "act",
  nth: 1,
  when: "after",
};

/** Expect that the demo check passes. */
const passedOutcome: BrowserCase["expected"] = {
  status: "passed",
  assertions: [
    {
      id: "pressed-once",
      status: "passed",
    },
    {
      id: "note-repeated",
      status: "passed",
    },
  ],
  gate: {
    refused: 0,
  },
  capture: null,
  cleanup: "closed",
};

/** Expect a check that ended before anything was judged. */
function openOutcome(
  reason: NonNullable<CheckOutcome["reason"]>,
  cleanup: CheckOutcome["cleanup"] = "closed",
): BrowserCase["expected"] {
  return {
    status: "inconclusive",
    reason,
    assertions: [],
    gate: {
      refused: 0,
    },
    capture: null,
    cleanup,
  };
}

/** Leave the host as it is. */
function keepHost() {}

/** Close the page between the two actions. */
function losePage({ closePage }: CaseFaults) {
  closePage(afterFirstAction);
}

/** Replace the page between the two actions. */
function exchangePage({ replacePage: replace }: CaseFaults) {
  replace(afterFirstAction);
}

/** Activate the decoy between the two actions. */
function activateOther({ switchActive }: CaseFaults) {
  switchActive(afterFirstAction);
}

/** Send the top document away between the two actions. */
function leaveShell({ moveTop: move }: CaseFaults) {
  move(afterFirstAction, "about:blank");
}

/** Lose the answer of the second action, which has happened. */
function loseSecondAnswer({ loseAnswer }: CaseFaults) {
  loseAnswer({
    call: "act",
    nth: 2,
  });
}

/** Share the profile before the page opens. */
function shareProfile({ foreignCookie }: CaseFaults) {
  foreignCookie({
    call: "open",
    nth: 1,
    when: "before",
  });
}

/** Take the host away between the two actions. */
function detachHost({ detach }: CaseFaults) {
  detach(afterFirstAction);
}

/**
 * The checks that every adapter must decide alike. This module registers no test, so each test file
 * runs the table with its own host.
 */
export const browserCases: readonly BrowserCase[] = [
  {
    name: "a passing check",
    check: demoCheck,
    prepare: keepHost,
    expected: passedOutcome,
  },
  {
    name: "a failing assertion",
    check: failingCheck,
    prepare: keepHost,
    expected: {
      ...passedOutcome,
      status: "failed",
      assertions: [
        {
          id: "pressed-twice",
          status: "failed",
        },
        {
          id: "note-repeated",
          status: "passed",
        },
      ],
    },
  },
  {
    name: "a missing marker",
    check: unmarkedCheck,
    prepare: keepHost,
    expected: openOutcome("marker"),
  },
  {
    name: "a lost target",
    check: demoCheck,
    prepare: losePage,
    expected: openOutcome("lost"),
  },
  {
    name: "a replaced page",
    check: demoCheck,
    prepare: exchangePage,
    expected: openOutcome("stale"),
  },
  {
    name: "a switched active page",
    check: demoCheck,
    prepare: activateOther,
    expected: passedOutcome,
  },
  {
    name: "a moved top page",
    check: demoCheck,
    prepare: leaveShell,
    expected: openOutcome("moved"),
  },
  {
    name: "a lost answer",
    check: demoCheck,
    prepare: loseSecondAnswer,
    expected: openOutcome("uncertain"),
  },
  {
    name: "a foreign cookie",
    check: demoCheck,
    prepare: shareProfile,
    expected: openOutcome("profile"),
  },
  {
    name: "a detached host",
    check: demoCheck,
    prepare: detachHost,
    expected: openOutcome("lost", "left"),
  },
];
