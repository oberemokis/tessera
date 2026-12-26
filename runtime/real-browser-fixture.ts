import { once } from "node:events";
import { existsSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { Effect } from "effect";
import type { BrowserCheck, Element } from "../core/browser.ts";
import { demo, type CaseFaults, type Moment, type NamedCall } from "./browser-fixture.ts";
import { BrowserFailure, type BrowserAdapter, type PageTarget } from "./browser.ts";

/** What the person in front of a real browser can do while a check runs. */
export type PersonChanges = {
  /** Close the page of the check. */
  readonly closePage: (page: PageTarget) => Effect.Effect<void>;

  /** Close the page of the check and open its address again in the same profile. */
  readonly replacePage: (page: PageTarget) => Effect.Effect<void>;

  /** Reload the page of the check, or send it to an address. */
  readonly movePage: (page: PageTarget, address: string | undefined) => Effect.Effect<void>;

  /** Bring the decoy to the front. */
  readonly activateDecoy: Effect.Effect<void>;

  /** Put a cookie of somebody else into the profile that the next `open` uses. */
  readonly shareCookie: Effect.Effect<void>;

  /** End the host. */
  readonly detach: Effect.Effect<void>;
};

/** A change to the real browser that waits for its moment. */
type Plan = {
  /** Supply the moment to wait for. */
  readonly moment: Moment;

  /** Make the change. */
  readonly change: Effect.Effect<void>;
};

/** Both names mean the same call. */
function isSameCall(left: NamedCall, right: NamedCall) {
  return left.call === right.call && left.nth === right.nth;
}

/** Make a planned change. */
function makeChange({ change }: Plan) {
  return change;
}

/** Count the calls of one adapter and keep the changes and losses that wait for them. */
function createCallPlan() {
  const calls: NamedCall["call"][] = [];

  const plans: Plan[] = [];

  const losses: NamedCall[] = [];

  /** Count a call and give it its number. */
  function arrive(call: NamedCall["call"]): NamedCall {
    /** The earlier call belongs to the same operation. */
    function isSameOperation(earlier: NamedCall["call"]) {
      return earlier === call;
    }

    calls.push(call);

    return {
      call,
      nth: calls.filter(isSameOperation).length,
    };
  }

  /** Make every change that waits for this side of the call. */
  function reach(made: NamedCall, when: Moment["when"]) {
    /** The change waits for this call and this side. */
    function isDue({ moment }: Plan) {
      return moment.when === when && isSameCall(moment, made);
    }

    return Effect.forEach(plans.filter(isDue), makeChange);
  }

  /** The answer of this call gets lost. */
  function isLost(made: NamedCall) {
    /** The loss is meant for this call. */
    function isMeant(loss: NamedCall) {
      return isSameCall(loss, made);
    }

    return losses.some(isMeant);
  }

  return {
    plans,
    losses,
    arrive,
    reach,
    isLost,
  };
}

/** Let the changes of the person wait for the moments that a shared case names. */
function plannedFaults(
  plans: Plan[],
  losses: NamedCall[],
  ownPage: () => PageTarget,
  changes: PersonChanges,
): CaseFaults {
  /** Let a change wait for its moment. */
  function plan(moment: Moment, change: Effect.Effect<void>) {
    plans.push({
      moment,
      change,
    });
  }

  /** Let a change of the own page wait. The page is known only when the change happens. */
  function planOnPage(moment: Moment, change: (page: PageTarget) => Effect.Effect<void>) {
    const onOwnPage = Effect.suspend(
      /** Find the page at the moment of the fault. */
      function changeOwnPage() {
        return change(ownPage());
      },
    );

    plan(moment, onOwnPage);
  }

  return {
    /** Lose the answer of a later call. */
    loseAnswer: function lose(call) {
      losses.push(call);
    },

    /** Close the page at the moment. */
    closePage: function planClose(moment) {
      planOnPage(moment, changes.closePage);
    },

    /** Replace the page at the moment. */
    replacePage: function planReplacement(moment) {
      planOnPage(moment, changes.replacePage);
    },

    /** Reload the top document, or send it to an address. */
    moveTop: function planMove(moment, address) {
      planOnPage(
        moment,
        /** Move the page that is open then. */
        function move(page) {
          return changes.movePage(page, address);
        },
      );
    },

    /** Activate the decoy at the moment. */
    switchActive: function planSwitch(moment) {
      plan(moment, changes.activateDecoy);
    },

    /** Share a cookie with the profile of the check. */
    foreignCookie: function planCookie(moment) {
      plan(moment, changes.shareCookie);
    },

    /** End the host at the moment. */
    detach: function planDetach(moment) {
      plan(moment, changes.detach);
    },
  };
}

/**
 * Let real changes and lost answers happen around the calls of an adapter for a real browser.
 * @param real The adapter under test, which knows nothing about the faults.
 * @param changes What the person does at the moments that a case names.
 * @returns The adapter to run a check with, the faults of the shared cases, and the page that the
 * adapter opened last. Asking for the page fails the test while none was opened.
 */
export function faultyBrowser(real: BrowserAdapter, changes: PersonChanges) {
  const { plans, losses, arrive, reach, isLost } = createCallPlan();

  let own: PageTarget | undefined;

  /** Read the page of the check, or fail a case that opened none. */
  function ownPage() {
    if (own === undefined) {
      throw Error("This fault needs an open page of a check");
    }

    return own;
  }

  /** Run one call between its two moments. A lost answer comes after the effect. */
  const perform = Effect.fn(function* runCall<A>(
    call: NamedCall["call"],
    work: Effect.Effect<A, BrowserFailure>,
  ) {
    const made = arrive(call);

    yield* reach(made, "before");

    const answer = yield* work;

    yield* reach(made, "after");

    if (isLost(made)) {
      return yield* new BrowserFailure({
        reason: "uncertain",
      });
    }

    return answer;
  });

  /** Keep the target for the faults and the assertions. */
  function note(target: PageTarget) {
    own = target;

    return Effect.void;
  }

  const adapter: BrowserAdapter = {
    capabilities: real.capabilities,
    captureNeeds: real.captureNeeds,
    identify: Effect.suspend(
      /** Count the call when it runs. */
      function identifyHost() {
        return perform("identify", real.identify);
      },
    ),

    /** Note the page of the check. */
    open: function openAndNote(operationId, address) {
      return perform("open", Effect.tap(real.open(operationId, address), note));
    },

    /** Read the state between the moments. */
    state: function readState(target) {
      return perform("state", real.state(target));
    },

    /** Read the page between the moments. */
    read: function readPage(target) {
      return perform("read", real.read(target));
    },

    /** Act between the moments. */
    act: function actOnPage(target, ref, step) {
      return perform("act", real.act(target, ref, step));
    },

    /** Capture between the moments. */
    capture: function capturePage(target) {
      return perform("capture", real.capture(target));
    },

    /** Search between the moments. */
    find: function findPage(intent) {
      return perform("find", real.find(intent));
    },

    /** Close between the moments. */
    close: function closePage(target) {
      return perform("close", real.close(target));
    },
  };

  return {
    adapter,
    faults: plannedFaults(plans, losses, ownPage, changes),
    ownPage,
  };
}

/** Run a site on another loopback port that gives every visitor a cookie. */
export const openCanary = Effect.gen(function* startCanary() {
  let requests = 0;

  const server = createServer(
    /** Count the request and set the cookie. */
    function giveCookie(_request, response) {
      requests += 1;

      response.setHeader("set-cookie", "canary=1; Path=/");

      response.end("canary");
    },
  );

  /** Listen on a free port. */
  async function listen() {
    server.listen(0, "127.0.0.1");

    await once(server, "listening");

    const address = server.address();

    const hasPort = typeof address === "object" && address !== null;

    if (!hasPort) {
      throw Error("The canary site has no TCP port");
    }

    return address.port;
  }

  /** Drop the connections and free the port. */
  function close() {
    return Effect.sync(
      /** Close the server. */
      function closeServer() {
        server.close();

        server.closeAllConnections();
      },
    );
  }

  const port = yield* Effect.acquireRelease(Effect.promise(listen), close);

  /** Read the count as it is now. */
  function received() {
    return requests;
  }

  return {
    port,
    received,
  };
});

/** Look at the cookies of the candidate and take no action. */
export const cookieCheck: BrowserCheck = {
  path: "/cookie",
  marker: demo.marker,
  steps: [],
  assertions: [
    {
      id: "no-cookie",
      kind: "text",
      target: demo.cookies,
      equals: "none",
    },
  ],
  capture: false,
};

/** Name a way out of the site and how often the gate refuses it. */
export type LeavingCase = {
  /** Complete the title of a test. */
  readonly name: string;

  /** Select the link that leads away. */
  readonly link: BrowserCheck["marker"];

  /** Expect this many refusals of the gate. The policy of the shell stops the other ways. */
  readonly refusals: number;
};

/** The ways out of the site that the demo page offers. */
export const leavingCases: readonly LeavingCase[] = [
  {
    name: "a link to another origin",
    link: demo.outsideLink,
    refusals: 0,
  },
  {
    name: "a redirect to another origin",
    link: demo.redirectLink,
    refusals: 1,
  },
  {
    name: "a download",
    link: demo.downloadLink,
    refusals: 1,
  },
];

/** Click one link, then ask for text that only the page before the click shows. */
export function leavingCheck(link: BrowserCheck["marker"]): BrowserCheck {
  return {
    path: "/",
    marker: demo.marker,
    steps: [
      {
        action: "click",
        target: link,
      },
    ],
    assertions: [
      {
        id: "not-pressed",
        kind: "text",
        target: demo.presses,
        equals: "0",
      },
    ],
    capture: false,
  };
}

/** List the files of a directory, which may be missing. */
export function filesIn(directory: string) {
  return existsSync(directory) ? readdirSync(directory) : [];
}

/** Read what an element with this name shows. */
export function shownBy(elements: readonly Element[], wanted: string) {
  /** The element has the name. */
  function isWanted({ name }: Element) {
    return name === wanted;
  }

  const element = elements.find(isWanted);

  return element?.value ?? element?.text;
}

/** Read everything on the demo page that a click or an entry changes. */
export function demoTraces(elements: readonly Element[]) {
  return {
    presses: shownBy(elements, demo.presses.name),
    note: shownBy(elements, demo.field.name),
    echo: shownBy(elements, demo.echo.name),
  };
}

/** The demo page as nobody has touched it. */
export const untouchedDemo: ReturnType<typeof demoTraces> = {
  presses: "0",
  note: "",
  echo: "",
};
