import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  type ChildList,
  placeBelow,
  type ReadSessionPage,
  type SessionPage,
} from "./opencode-placement.ts";
import { RuntimeFailure } from "./runtime.ts";

/** The pages of one list, each with its entries. */
type Pages = readonly (readonly unknown[])[];

/** What the controlled lists answer. */
type Script = {
  /** Give the pages of each list by the name of the list. An absent list is empty. */
  readonly lists: ReadonlyMap<string, Pages>;

  /** Fail the named requests. An absent key fails none. */
  readonly faults?: ReadonlyMap<string, RuntimeFailure["reason"]>;
};

/** Name one list as the requests of these tests name it. */
function nameOf({ parentID, archived }: ChildList) {
  return archived ? `${parentID} archived` : parentID;
}

/** Stand in for the lists of the service and record every request. */
function controlledLists({ lists, faults = new Map<string, RuntimeFailure["reason"]>() }: Script) {
  const requests: string[] = [];

  /** Cut one page out of a list. Its cursor is the number of the page that follows. */
  function pageOf(name: string, index: number): SessionPage {
    const pages = lists.get(name) ?? [];

    const next = index + 1;

    return {
      entries: pages[index] ?? [],
      next: next < pages.length ? String(next) : undefined,
    };
  }

  /** Record one request and then fail it or answer it. */
  const readPage: ReadSessionPage = function readRecordedPage(list, cursor) {
    return Effect.suspend(
      /** Record at the time of the run, not when the effect is built. */
      function recordRequest(): Effect.Effect<SessionPage, RuntimeFailure> {
        const name = nameOf(list);

        const request = cursor === undefined ? name : `${name} after ${cursor}`;

        requests.push(request);

        const reason = faults.get(request);

        if (reason === undefined) {
          return Effect.succeed(pageOf(name, Number(cursor ?? 0)));
        }

        return Effect.fail(
          new RuntimeFailure({
            reason,
          }),
        );
      },
    );
  };

  return {
    readPage,
    requests,
  };
}

/** Walk below the root and keep the places or the reason of the failure, with all requests. */
function walkScripted(script: Script) {
  return Effect.gen(
    /** Keep the service, so that its requests can be read after the walk. */
    function* walkAndRecord() {
      const service = controlledLists(script);

      /** Name the failure by its stable reason. */
      function reasonOf(failure: RuntimeFailure) {
        return failure.reason;
      }

      /** Keep the places as they are. */
      function keepPlaces<Places>(places: Places) {
        return places;
      }

      const answer = yield* Effect.match(placeBelow("ses_root", service.readPage), {
        onFailure: reasonOf,
        onSuccess: keepPlaces,
      });

      return {
        answer,
        requests: service.requests,
      };
    },
  );
}

/** Write the entry of a session below another one. */
function entryOf(id: string, parentID: string) {
  return {
    id,
    parentID,
  };
}

/** Write the two requests for a session whose lists have one page. */
function bothLists(session: string) {
  return [session, `${session} archived`];
}

it.effect(
  "place every level, every page and every archived child of the prompted session",
  Effect.fn(
    /** A child in another directory is named by the same list and counts like any other. */
    function* placeWholeTree() {
      const elsewhere = {
        ...entryOf("ses_b", "ses_root"),
        location: {
          directory: "/elsewhere",
        },
      };

      const observed = yield* walkScripted({
        lists: new Map<string, Pages>([
          ["ses_root", [[entryOf("ses_a", "ses_root")], [elsewhere]]],
          ["ses_root archived", [[entryOf("ses_c", "ses_root")]]],
          ["ses_a", [[entryOf("ses_d", "ses_a")]]],
          ["ses_c archived", [[entryOf("ses_e", "ses_c")]]],
        ]),
      });

      expect(observed).toStrictEqual({
        answer: {
          sessions: new Map([
            ["ses_a", "ses_root"],
            ["ses_b", "ses_root"],
            ["ses_c", "ses_root"],
            ["ses_d", "ses_a"],
            ["ses_e", "ses_c"],
          ]),
          complete: true,
        },
        requests: [
          "ses_root",
          "ses_root after 1",
          "ses_root archived",
          ...bothLists("ses_a"),
          ...bothLists("ses_b"),
          ...bothLists("ses_c"),
          ...bothLists("ses_d"),
          ...bothLists("ses_e"),
        ],
      });
    },
  ),
);

/** One entry that places no session. */
type EntryRow = {
  /** Name the entry, as the title of the test. */
  readonly situation: string;

  /** Supply the entry that stands beside a readable one. */
  readonly entry: unknown;
};

/** Script a readable child with a child of its own, beside one more entry below the root. */
function besideSibling(entry: unknown): Script {
  return {
    lists: new Map<string, Pages>([
      ["ses_root", [[entry, entryOf("ses_a", "ses_root")]]],
      ["ses_a", [[entryOf("ses_d", "ses_a")]]],
    ]),
  };
}

const siblingRequests = [...bothLists("ses_root"), ...bothLists("ses_a")];

it.effect(
  "call the places complete when every entry can be placed",
  Effect.fn(
    /** This is the control for the refused entries below. */
    function* placeReadableEntries() {
      const observed = yield* walkScripted(besideSibling(entryOf("ses_x", "ses_root")));

      expect(observed).toStrictEqual({
        answer: {
          sessions: new Map([
            ["ses_x", "ses_root"],
            ["ses_a", "ses_root"],
            ["ses_d", "ses_a"],
          ]),
          complete: true,
        },
        requests: [
          ...bothLists("ses_root"),
          ...bothLists("ses_x"),
          ...bothLists("ses_a"),
          ...bothLists("ses_d"),
        ],
      });
    },
  ),
);

it.effect.each<EntryRow>([
  {
    situation: "an entry without an ID",
    entry: {
      parentID: "ses_root",
    },
  },
  {
    situation: "an entry whose ID is no text",
    entry: {
      id: 7,
      parentID: "ses_root",
    },
  },
  {
    situation: "an entry that is no object",
    entry: "ses_x",
  },
  {
    situation: "an entry that names no parent",
    entry: {
      id: "ses_x",
    },
  },
  {
    situation: "an entry of another parent",
    entry: entryOf("ses_x", "ses_other"),
  },
])(
  "keep the readable places but call them incomplete after $situation",
  Effect.fn(
    /** The walk goes on below the readable sibling and never asks about the refused entry. */
    function* refuseEntry({ entry }: EntryRow) {
      const observed = yield* walkScripted(besideSibling(entry));

      expect(observed).toStrictEqual({
        answer: {
          sessions: new Map([
            ["ses_a", "ses_root"],
            ["ses_d", "ses_a"],
          ]),
          complete: false,
        },
        requests: [...siblingRequests, ...bothLists("ses_d")],
      });
    },
  ),
);

it.effect(
  "give the prompted session no place below one of its own descendants",
  Effect.fn(
    /** The sibling in the same list keeps its place. */
    function* refuseRootBelowItself() {
      const observed = yield* walkScripted({
        lists: new Map<string, Pages>([
          ["ses_root", [[entryOf("ses_a", "ses_root")]]],
          ["ses_a", [[entryOf("ses_root", "ses_a"), entryOf("ses_d", "ses_a")]]],
        ]),
      });

      expect(observed).toStrictEqual({
        answer: {
          sessions: new Map([
            ["ses_a", "ses_root"],
            ["ses_d", "ses_a"],
          ]),
          complete: false,
        },
        requests: [...siblingRequests, ...bothLists("ses_d")],
      });
    },
  ),
);

it.effect(
  "keep the first place of a session that a second parent names",
  Effect.fn(
    /** The session is asked about only once. */
    function* refuseSecondPlace() {
      const observed = yield* walkScripted({
        lists: new Map<string, Pages>([
          ["ses_root", [[entryOf("ses_a", "ses_root"), entryOf("ses_b", "ses_root")]]],
          ["ses_b", [[entryOf("ses_a", "ses_b")]]],
        ]),
      });

      expect(observed).toStrictEqual({
        answer: {
          sessions: new Map([
            ["ses_a", "ses_root"],
            ["ses_b", "ses_root"],
          ]),
          complete: false,
        },
        requests: [...bothLists("ses_root"), ...bothLists("ses_a"), ...bothLists("ses_b")],
      });
    },
  ),
);

it.effect(
  "call the places incomplete when the list of one parent names a session twice",
  Effect.fn(
    /** A list that moved between two pages can repeat one session and leave out another. */
    function* refuseRepeatedChild() {
      const observed = yield* walkScripted({
        lists: new Map<string, Pages>([
          [
            "ses_root",
            [
              [entryOf("ses_a", "ses_root")],
              [entryOf("ses_a", "ses_root"), entryOf("ses_b", "ses_root")],
            ],
          ],
        ]),
      });

      expect(observed).toStrictEqual({
        answer: {
          sessions: new Map([
            ["ses_a", "ses_root"],
            ["ses_b", "ses_root"],
          ]),
          complete: false,
        },
        requests: [
          "ses_root",
          "ses_root after 1",
          "ses_root archived",
          ...bothLists("ses_a"),
          ...bothLists("ses_b"),
        ],
      });
    },
  ),
);

/** Write one page for each child of the root, so that each child costs one request. */
function onePagePerChild(count: number) {
  /** Write the page that names one child. */
  function pageOfChild(_: unknown, index: number) {
    return [entryOf(`ses_${index}`, "ses_root")];
  }

  return Array.from(
    {
      length: count,
    },
    pageOfChild,
  );
}

/** Walk a root whose present list has the given pages and whose archived list has one child. */
function walkPages(count: number) {
  return Effect.gen(
    /** Count only the requests about the root, because each child is asked about too. */
    function* countRootPages() {
      const observed = yield* walkScripted({
        lists: new Map<string, Pages>([
          ["ses_root", onePagePerChild(count)],
          ["ses_root archived", [[entryOf("ses_archived", "ses_root")]]],
        ]),
      });

      /** Tell whether a request asked for a page of the root. */
      function asksRoot(request: string) {
        return request.startsWith("ses_root");
      }

      const places = typeof observed.answer === "string" ? undefined : observed.answer;

      return {
        rootPages: observed.requests.filter(asksRoot).length,
        placed: places?.sessions.size,
        complete: places?.complete,
      };
    },
  );
}

it.effect(
  "read at most 64 pages of one session and call a longer one incomplete",
  Effect.fn(
    /** The present and the archived list of a session share the limit. */
    function* boundPages() {
      const within = yield* walkPages(63);

      const beyond = yield* walkPages(64);

      expect({
        within,
        beyond,
      }).toStrictEqual({
        within: {
          rootPages: 64,
          placed: 64,
          complete: true,
        },
        beyond: {
          rootPages: 64,
          placed: 64,
          complete: false,
        },
      });
    },
  ),
);

/** Walk a root with the given number of children in one page. */
function walkChildren(count: number) {
  return Effect.gen(
    /** Keep only the size of the outcome, because the places are numerous. */
    function* countPlaces() {
      /** Write the entry of one child. */
      function childAt(_: unknown, index: number) {
        return entryOf(`ses_${index}`, "ses_root");
      }

      const children = Array.from(
        {
          length: count,
        },
        childAt,
      );

      const observed = yield* walkScripted({
        lists: new Map<string, Pages>([["ses_root", [children]]]),
      });

      const places = typeof observed.answer === "string" ? undefined : observed.answer;

      return {
        requests: observed.requests.length,
        placed: places?.sessions.size,
        complete: places?.complete,
      };
    },
  );
}

it.effect(
  "place at most 1024 sessions and end the walk when one more is named",
  Effect.fn(
    /** At the limit every placed session is still asked about. */
    function* boundSessions() {
      const atLimit = yield* walkChildren(1024);

      const overLimit = yield* walkChildren(1025);

      expect({
        atLimit,
        overLimit,
      }).toStrictEqual({
        atLimit: {
          requests: 2050,
          placed: 1024,
          complete: true,
        },
        overLimit: {
          requests: 1,
          placed: 1024,
          complete: false,
        },
      });
    },
  ),
);

/** One walk with failed pages and what it still places. */
type LostRow = {
  /** Name the outcome, as the title of the test. */
  readonly outcome: string;

  /** Name the requests that fail. */
  readonly lost: readonly string[];

  /** Write every placed session with the one above it. */
  readonly sessions: readonly (readonly [string, string])[];

  /** Write all requests of the walk. */
  readonly requests: readonly string[];
};

/** Script two children of the root, one on each page, the second with a child of its own. */
function lostScript(
  lost: readonly string[],
  reason: RuntimeFailure["reason"] = "UnknownOutcome",
): Script {
  /** Fail this request with the given reason. */
  function faultOf(request: string): [string, RuntimeFailure["reason"]] {
    return [request, reason];
  }

  return {
    lists: new Map<string, Pages>([
      ["ses_root", [[entryOf("ses_a", "ses_root")], [entryOf("ses_b", "ses_root")]]],
      ["ses_b", [[entryOf("ses_d", "ses_b")]]],
    ]),
    faults: new Map(lost.map(faultOf)),
  };
}

const rootRequests = ["ses_root", "ses_root after 1", "ses_root archived"];

const bothChildren = [
  ["ses_a", "ses_root"],
  ["ses_b", "ses_root"],
] as const;

const wholeTree = [...bothChildren, ["ses_d", "ses_b"]] as const;

it.effect.each<LostRow>([
  {
    outcome: "keep the first page and read on after a lost second page",
    lost: ["ses_root after 1"],
    sessions: [["ses_a", "ses_root"]],
    requests: [...rootRequests, ...bothLists("ses_a")],
  },
  {
    outcome: "walk on after two lost pages",
    lost: ["ses_a", "ses_a archived"],
    sessions: wholeTree,
    requests: [
      ...rootRequests,
      ...bothLists("ses_a"),
      ...bothLists("ses_b"),
      ...bothLists("ses_d"),
    ],
  },
  {
    outcome: "end the walk at the third lost page and keep the places",
    lost: ["ses_a", "ses_a archived", "ses_b"],
    sessions: bothChildren,
    requests: [...rootRequests, ...bothLists("ses_a"), "ses_b"],
  },
  {
    outcome: "keep walking when only one list of the prompted session is lost",
    lost: ["ses_root"],
    sessions: [],
    requests: ["ses_root", "ses_root archived"],
  },
])(
  "$outcome",
  Effect.fn(
    /** Every lost page leaves the places incomplete. */
    function* walkPastLoss({ lost, sessions, requests }: LostRow) {
      const observed = yield* walkScripted(lostScript(lost));

      expect(observed).toStrictEqual({
        answer: {
          sessions: new Map(sessions),
          complete: false,
        },
        requests,
      });
    },
  ),
);

it.effect(
  "fail with an unknown outcome when no page was answered",
  Effect.fn(
    /** The row above with one answered list is the control. */
    function* refuseSilentService() {
      const observed = yield* walkScripted(
        lostScript(["ses_root", "ses_root archived"], "Unavailable"),
      );

      expect(observed).toStrictEqual({
        answer: "UnknownOutcome",
        requests: ["ses_root", "ses_root archived"],
      });
    },
  ),
);

/** One denied page and all requests up to it. */
type DenialRow = {
  /** Name the denied request. */
  readonly at: string;

  /** Write all requests, ending with the denied one. */
  readonly requests: readonly string[];
};

it.effect.each<DenialRow>([
  {
    at: "ses_root",
    requests: ["ses_root"],
  },
  {
    at: "ses_root after 1",
    requests: ["ses_root", "ses_root after 1"],
  },
  {
    at: "ses_a",
    requests: [...rootRequests, "ses_a"],
  },
])(
  "end the walk at once with a denial of $at",
  Effect.fn(
    /** Places that were answered before are not given out after a denial. */
    function* endAtDenial({ at, requests }: DenialRow) {
      const observed = yield* walkScripted(lostScript([at], "Denied"));

      expect(observed).toStrictEqual({
        answer: "Denied",
        requests,
      });
    },
  ),
);
