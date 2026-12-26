import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";
import { Data, Effect, Result, Schema as S } from "effect";
import type { Element } from "../core/browser.ts";
import { sha256 } from "../digest.ts";
import {
  BrowserFailure,
  type BrowserAdapter,
  type HostIdentity,
  type PageAction,
  type PageCapture,
  type PageIntent,
  type PageState,
  type PageTarget,
} from "./browser.ts";
import { isOutsideRoot, type OutputClaim } from "./native-output.ts";
import { readSnapshot } from "./orca-snapshot.ts";
import type { OrcaCommand } from "./orca-work.ts";

/** Say which Orca shows the page of a check, and where it leaves its pictures. */
export type OrcaBrowserOptions = {
  /** Run one command of the local Orca. */
  readonly command: OrcaCommand;

  /** Supply the absolute path of the assigned worktree. Orca must know it. */
  readonly worktree: string;

  /** Supply the workspace lease of this worktree. */
  readonly workspace: string;

  /** Supply the canonical directory in which this Orca leaves its pictures. */
  readonly captureRoot: string;
};

/** Name the cause of a failure as every adapter does. */
type Reason = BrowserFailure["reason"];

/** Translate the known error words of Orca. Each call decides alone about any other word. */
const reasons: ReadonlyMap<string, Reason> = new Map<string, Reason>([
  ["runtime_unavailable", "lost"],
  ["browser_tab_not_found", "lost"],
  ["browser_stale_ref", "stale"],
  ["browser_expected_url_mismatch", "moved"],
  ["selector_not_found", "refused"],
  ["invalid_argument", "refused"],
]);

/** End a command without a usable result. Nothing of the answer but its error word is kept. */
class CommandRefused extends Data.TaggedError("CommandRefused")<{
  /** Receive the error word of Orca, or an empty text without a readable answer. */
  readonly word: string;
}> {}

/** Report a cause without a text of the page or the system. */
function failure(reason: Reason) {
  return new BrowserFailure({
    reason,
  });
}

/** Translate a known word by the table, and everything else by the reason of the call. */
function translate({ word }: CommandRefused, fallback: Reason) {
  return failure(reasons.get(word) ?? fallback);
}

/** Without a usable answer to a reading, the page counts as gone. */
function lostReading(refusal: CommandRefused) {
  return translate(refusal, "lost");
}

/** Without a usable answer to a change, nobody knows whether it took effect. */
function uncertainEffect(refusal: CommandRefused) {
  return translate(refusal, "uncertain");
}

/** Explain a failed opening. Before a page exists, an absent host has lost nothing. */
function failedOpening(refusal: CommandRefused) {
  if (refusal.word === "runtime_unavailable") {
    return failure("unavailable");
  }

  return uncertainEffect(refusal);
}

/** A host that does not describe itself as usable offers no browser. */
function unavailableHost() {
  return failure("unavailable");
}

/** A search needs the host that may still show the page, so without it the page counts as gone. */
function lostHost() {
  return failure("lost");
}

/** Drop the cause of an unreadable answer, because it can quote the output. */
function unreadable() {
  return new CommandRefused({
    word: "",
  });
}

/** Read any answer of Orca. Its result is checked later, by the command that asked for it. */
const readAnswer = S.decodeUnknownEffect(
  S.fromJsonString(
    S.Union([
      /** Orca did what it was asked. */
      S.Struct({
        /** Mark a success. */
        ok: S.Literal(true),

        /** Receive the unchecked result. */
        result: S.Unknown,

        /** Receive what Orca adds to every answer. */
        _meta: S.Struct({
          /** Identify the process that answered. */
          runtimeId: S.String,
        }),
      }),

      /** Orca refused the command. */
      S.Struct({
        /** Mark a refusal. */
        ok: S.Literal(false),

        /** Receive the cause. */
        error: S.Struct({
          /** Receive the error word. */
          code: S.String,
        }),
      }),
    ]),
  ),
);

/** Read `status`. Only a local host that is ready and can be reached fits. */
const readHost = S.decodeUnknownEffect(
  S.Struct({
    /** Receive where the host runs. */
    target: S.Struct({
      /** Accept no remote host. */
      kind: S.Literal("local"),
    }),

    /** Receive the state of the running process. */
    runtime: S.Struct({
      /** Accept no process that is still starting or has ended. */
      state: S.Literal("ready"),

      /** Accept no process that gives no answers. */
      reachable: S.Literal(true),

      /** Identify the process. */
      runtimeId: S.String,

      /** Name the build. */
      appVersion: S.String,
    }),
  }),
);

/** Supply an ID that fits on either side of the slash in the page of a target. */
const nativeId = S.String.check(S.isPattern(/^[^/]+$/u));

/** Read the profile that was created. */
const readNewProfile = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the new profile. */
    profile: S.Struct({
      /** Identify the profile. */
      id: nativeId,

      /** Receive whether the profile is isolated. Orca can create another one than it was asked. */
      scope: S.String,
    }),
  }),
);

/** One profile in the list of Orca. */
const ListedProfile = S.Struct({
  /** Identify the profile. */
  id: S.String,

  /** Receive the label. Every profile of a check carries the ID of its operation. */
  label: S.String,
});

/** Receive one profile in the list of Orca. */
type ListedProfile = typeof ListedProfile.Type;

/** Read the list of profiles. */
const readProfiles = S.decodeUnknownEffect(
  S.Struct({
    /** Receive every profile, also those of somebody else. */
    profiles: S.Array(ListedProfile),
  }),
);

/** Read the page that was opened. */
const readNewTab = S.decodeUnknownEffect(
  S.Struct({
    /** Identify the page. */
    browserPageId: nativeId,
  }),
);

/** One page in the list of Orca. */
const ListedTab = S.Struct({
  /** Identify the page. */
  browserPageId: S.String,

  /** Identify the profile of the page. A closed page can stay in the list with null. */
  profileId: S.NullOr(S.String),

  /** Receive the address of the top document. */
  url: S.String,
});

/** Receive one page in the list of Orca. */
type ListedTab = typeof ListedTab.Type;

/** Read the list of pages. */
const readTabs = S.decodeUnknownEffect(
  S.Struct({
    /** Receive every page of the worktree, also those of somebody else. */
    tabs: S.Array(ListedTab),
  }),
);

/** Read the elements of a frame. */
const readElementList = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the text with one node per line. */
    snapshot: S.String,

    /** Receive the element behind each handle of the text. */
    refs: S.Record(
      S.String,
      S.Struct({
        /** Receive the accessible role. */
        role: S.String,

        /** Receive the accessible name. */
        name: S.String,
      }),
    ),
  }),
);

/** Read where the picture was left. */
const readScreenshot = S.decodeUnknownEffect(
  S.Struct({
    /** Accept no other format, because the claim states this one. */
    format: S.Literal("png"),

    /** Receive the path of the file. Its directory is not trusted. */
    path: S.String,
  }),
);

/** Read the end of a page. A page that was not closed leaves the call without a usable answer. */
const readClosedTab = S.decodeUnknownEffect(
  S.Struct({
    /** Accept only a page that is closed. */
    closed: S.Literal(true),
  }),
);

/** Read the end of a profile. Both answers mean that there is no such profile any more. */
const readDeletedProfile = S.decodeUnknownEffect(
  S.Struct({
    /** Receive whether the profile was still there. */
    deleted: S.Boolean,
  }),
);

/** Accept every result of a command that only confirms its success. */
const readConfirmation = S.decodeUnknownEffect(S.Unknown);

/** Check the result of one command. */
type ReadResult<A> = (result: unknown) => Effect.Effect<A, unknown>;

/** A checked result with the process that gave it. */
type Receipt<A> = {
  /** Supply the checked result. */
  readonly result: A;

  /** Identify the process that answered. */
  readonly instance: string;
};

/**
 * Send one command once and check its answer. The exit code decides nothing.
 * @param command Runs a command of Orca.
 * @param args The command with all of its options except `--json`.
 * @param readResult Checks the result of exactly this command.
 * @returns The checked result, or the error word. A missing or unreadable answer has no word.
 */
function sendCommand<A>(
  command: OrcaCommand,
  args: readonly string[],
  readResult: ReadResult<A>,
): Effect.Effect<Receipt<A>, CommandRefused> {
  return Effect.gen(
    /** Ask only when the Effect runs, so that building it sends nothing. */
    function* askOnce() {
      const { stdout } = yield* command([...args, "--json"]).pipe(Effect.mapError(unreadable));

      const answer = yield* readAnswer(stdout).pipe(Effect.mapError(unreadable));

      if (!answer.ok) {
        return yield* new CommandRefused({
          word: answer.error.code,
        });
      }

      const result = yield* readResult(answer.result).pipe(Effect.mapError(unreadable));

      const receipt: Receipt<A> = {
        result,
        instance: answer._meta.runtimeId,
      };

      return receipt;
    },
  );
}

/** Write an action with its element. The text stays in one argument, whatever it looks like. */
function actionArguments(ref: string, step: PageAction): readonly string[] {
  const element = ["--element", `@${ref}`];

  if (step.action === "click") {
    return ["click", ...element];
  }

  return ["fill", ...element, `--value=${step.value}`];
}

/** Bind the closed list of commands to one worktree. There is no other command. */
function createCommands({ command, worktree }: OrcaBrowserOptions) {
  const inWorktree = ["--worktree", `path:${worktree}`];

  /** Select one page by its ID and never the active one. */
  function onPage(page: string) {
    return ["--page", page, ...inWorktree];
  }

  /** Send one command of this list. */
  function send<A>(args: readonly string[], readResult: ReadResult<A>) {
    return sendCommand(command, args, readResult);
  }

  /** Ask who runs. */
  function showStatus() {
    return send(["status"], readHost);
  }

  /** Create an isolated profile with this label. */
  function createProfile(label: string) {
    return send(
      ["tab", "profile", "create", "--label", label, "--scope", "isolated"],
      readNewProfile,
    );
  }

  /** Delete a profile with its cookies. */
  function deleteProfile(profile: string) {
    return send(["tab", "profile", "delete", "--profile", profile], readDeletedProfile);
  }

  /** List all profiles. */
  function listProfiles() {
    return send(["tab", "profile", "list"], readProfiles);
  }

  /** Open a page in a profile. */
  function createTab(address: string, profile: string) {
    return send(
      ["tab", "create", "--url", address, ...inWorktree, "--profile", profile],
      readNewTab,
    );
  }

  /** List all pages of the worktree. */
  function listTabs() {
    return send(["tab", "list", ...inWorktree], readTabs);
  }

  /** Close a page. */
  function closeTab(page: string) {
    return send(["tab", "close", ...onPage(page)], readClosedTab);
  }

  /** Direct the next snapshot of a page to the frame of the candidate. */
  function enterFrame(page: string) {
    return send(["exec", "--command", "frame #candidate", ...onPage(page)], readConfirmation);
  }

  /** Read the frame that was entered. */
  function takeSnapshot(page: string) {
    return send(["snapshot", ...onPage(page)], readElementList);
  }

  /** Act on an element while the page is still at this address. */
  function performAction(page: string, ref: string, step: PageAction, address: string) {
    return send(
      [...actionArguments(ref, step), ...onPage(page), "--expect-url", address],
      readConfirmation,
    );
  }

  /** Take a picture of a page. */
  function takeScreenshot(page: string) {
    return send(["screenshot", ...onPage(page)], readScreenshot);
  }

  return {
    showStatus,
    createProfile,
    deleteProfile,
    listProfiles,
    createTab,
    listTabs,
    closeTab,
    enterFrame,
    takeSnapshot,
    performAction,
    takeScreenshot,
  };
}

/** The closed list of commands of one worktree. */
type Commands = ReturnType<typeof createCommands>;

/** Match the page of a target: the ID of its profile, a slash and its own ID. */
const pageForm = /^([^/]+)\/([^/]+)$/u;

/** The two IDs in the page of a target. */
type OwnPage = {
  /** Identify the profile that was created for the page. */
  readonly profile: string;

  /** Identify the page. */
  readonly page: string;
};

/** Read both IDs of a target. A page of another form belongs to no page of this adapter. */
function ownPageOf({ page: id }: PageTarget): Effect.Effect<OwnPage, BrowserFailure> {
  const [, profile, page] = pageForm.exec(id) ?? [];

  const hasBothIds = profile !== undefined && page !== undefined;

  if (!hasBothIds) {
    return Effect.fail(failure("stale"));
  }

  return Effect.succeed({
    profile,
    page,
  });
}

/** Identify a process of Orca. Every check has an isolated profile, so its ID is not named here. */
function identityOf(build: string, instance: string): HostIdentity {
  return {
    adapter: "orca",
    build,
    instance,
    profile: "isolated",
  };
}

/** Describe a page together with the profile that is deleted after it. */
function targetOf(identity: HostIdentity, own: OwnPage, address: string): PageTarget {
  return {
    identity,
    page: `${own.profile}/${own.page}`,
    address,
  };
}

/** Write an address as a browser reports it. An unusable address is a defect of the caller. */
function normalizeAddress(address: string) {
  return new URL(address).href;
}

/** Keep the pages of one profile. */
function tabsIn(profile: string, tabs: readonly ListedTab[]) {
  /** The page belongs to the profile. */
  function isInProfile({ profileId }: ListedTab) {
    return profileId === profile;
  }

  return tabs.filter(isInProfile);
}

/** Identify the running Orca. */
function identifyHost(commands: Commands): Effect.Effect<HostIdentity, BrowserFailure> {
  /** Take the build and the process from the answer. */
  function describeHost({ result }: Effect.Success<ReturnType<Commands["showStatus"]>>) {
    return identityOf(result.runtime.appVersion, result.runtime.runtimeId);
  }

  return commands.showStatus().pipe(Effect.map(describeHost), Effect.mapError(unavailableHost));
}

/** Delete a profile after a failed opening. The failure is reported, whatever the answer is. */
function dropProfile(commands: Commands, profile: string) {
  return Effect.result(commands.deleteProfile(profile));
}

/** Create the profile of an operation and give its ID, but only if the profile is isolated. */
function createOwnProfile(
  commands: Commands,
  operationId: string,
): Effect.Effect<string, BrowserFailure> {
  return Effect.gen(
    /** Check the scope before any page can use the profile. */
    function* createAndCheck() {
      const { result } = yield* commands
        .createProfile(operationId)
        .pipe(Effect.mapError(failedOpening));

      const { id, scope } = result.profile;

      if (scope !== "isolated") {
        yield* dropProfile(commands, id);

        return yield* failure("isolation");
      }

      return id;
    },
  );
}

/** Open the page of a new profile and give its ID. */
function openInProfile(
  commands: Commands,
  address: string,
  profile: string,
): Effect.Effect<string, BrowserFailure> {
  /** Explain the failure, and delete the profile if Orca certainly opened nothing in it. */
  function abandonProfile(refusal: CommandRefused): Effect.Effect<never, BrowserFailure> {
    return Effect.gen(
      /** Keep the profile after an unknown answer, because its label leads to the page. */
      function* dropUnused() {
        if (reasons.has(refusal.word)) {
          yield* dropProfile(commands, profile);
        }

        return yield* failedOpening(refusal);
      },
    );
  }

  /** Take the ID from the answer. */
  function readId({ result }: Effect.Success<ReturnType<Commands["createTab"]>>) {
    return result.browserPageId;
  }

  return commands
    .createTab(address, profile)
    .pipe(Effect.catch(abandonProfile), Effect.map(readId));
}

/** Open one page in a new profile of its own. */
function openPage(
  commands: Commands,
  operationId: string,
  address: string,
): Effect.Effect<PageTarget, BrowserFailure> {
  return Effect.gen(
    /** Label the profile with the operation, so that a lost page can be found. */
    function* openIsolated() {
      // An unusable address has to show before anything exists.
      const normalized = normalizeAddress(address);

      const identity = yield* identifyHost(commands);

      const profile = yield* createOwnProfile(commands, operationId);

      const page = yield* openInProfile(commands, normalized, profile);

      const own: OwnPage = {
        profile,
        page,
      };

      return targetOf(identity, own, normalized);
    },
  );
}

/** Choose the row of the own page, or else the first one that took its place in the profile. */
function currentTab({ profile, page }: OwnPage, tabs: readonly ListedTab[]) {
  const candidates = tabsIn(profile, tabs);

  /** The row is about the own page. */
  function isOwn({ browserPageId }: ListedTab) {
    return browserPageId === page;
  }

  return candidates.find(isOwn) ?? candidates[0];
}

/** Read which page is in the profile now. The caller compares it with the saved one. */
function readState(
  commands: Commands,
  target: PageTarget,
): Effect.Effect<PageState, BrowserFailure> {
  return Effect.gen(
    /** Take the process from the answer, so that a restart shows. */
    function* listAndChoose() {
      const own = yield* ownPageOf(target);

      const { result, instance } = yield* commands.listTabs().pipe(Effect.mapError(lostReading));

      const tab = currentTab(own, result.tabs);

      if (tab === undefined) {
        return yield* failure("lost");
      }

      const current: OwnPage = {
        profile: own.profile,
        page: tab.browserPageId,
      };

      const state: PageState = {
        target: targetOf(identityOf(target.identity.build, instance), current, tab.url),
        // Orca counts no loads and tells no focus.
        generation: "unknown",
        focused: null,
      };

      return state;
    },
  );
}

/** Read the elements of the candidate frame. */
function readFrame(
  commands: Commands,
  target: PageTarget,
): Effect.Effect<readonly Element[], BrowserFailure> {
  return Effect.gen(
    /** Enter the frame before each snapshot, because the page can have been loaded again. */
    function* enterAndRead() {
      const { page } = yield* ownPageOf(target);

      yield* commands.enterFrame(page).pipe(Effect.mapError(lostReading));

      const { result } = yield* commands.takeSnapshot(page).pipe(Effect.mapError(lostReading));

      const elements = readSnapshot(result.snapshot, result.refs);

      if (elements === null) {
        return yield* failure("lost");
      }

      return elements;
    },
  );
}

/** Send one action once. The receipt says nothing about its effect. */
function actOnPage(
  commands: Commands,
  target: PageTarget,
  ref: string,
  step: PageAction,
): Effect.Effect<void, BrowserFailure> {
  return Effect.gen(
    /** Send nothing for an element without a handle, because no argument could name it. */
    function* sendAction() {
      const { page } = yield* ownPageOf(target);

      if (ref === "") {
        return yield* failure("refused");
      }

      yield* commands
        .performAction(page, ref, step, target.address)
        .pipe(Effect.mapError(uncertainEffect));
    },
  );
}

/** Accept pictures of at most 5 MiB, in bytes. The output reader has the same limit. */
const pictureLimit = 5 * 1024 * 1024;

/** Refuse a picture without its path and the message of the system. */
function refusedPicture() {
  return failure("refused");
}

/** Open a picture for reading. */
function openPicture(path: string) {
  /** Fail on a link, and return at once from a pipe that has no writer. */
  function openWithoutFollowing() {
    return open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  }

  return Effect.tryPromise({
    try: openWithoutFollowing,
    catch: refusedPicture,
  });
}

/** Close a picture. A failure refuses it, so that a leaked descriptor is noticed. */
function closePicture(file: FileHandle) {
  /** Release the descriptor. */
  function closeDescriptor() {
    return file.close();
  }

  return Effect.tryPromise({
    try: closeDescriptor,
    catch: refusedPicture,
  });
}

/** Require a regular file within the limit, before any of its bytes is read. */
function requirePictureSize(file: FileHandle): Effect.Effect<void, BrowserFailure> {
  /** Ask the descriptor, because the path can name another file by now. */
  function inspect() {
    return file.stat();
  }

  return Effect.gen(
    /** Refuse a directory, a pipe and a file that is too large. */
    function* inspectAndJudge() {
      const status = yield* Effect.tryPromise({
        try: inspect,
        catch: refusedPicture,
      });

      const isReadable = status.isFile() && status.size <= pictureLimit;

      if (!isReadable) {
        yield* refusedPicture();
      }
    },
  );
}

/** Read an open picture and describe it for the output reader, which checks it again. */
function claimOpened(file: FileHandle, name: string): Effect.Effect<OutputClaim, BrowserFailure> {
  /** Read the whole file. */
  function readBytes() {
    return file.readFile();
  }

  return Effect.gen(
    /** Take the size from the bytes, so that it always fits the digest. */
    function* measureAndHash() {
      yield* requirePictureSize(file);

      const bytes = yield* Effect.tryPromise({
        try: readBytes,
        catch: refusedPicture,
      });

      const claim: OutputClaim = {
        path: name,
        size: bytes.byteLength,
        digest: sha256(bytes),
        type: "image/png",
      };

      return claim;
    },
  );
}

/** Claim the picture with this name directly below the capture root. */
function claimPicture(root: string, name: string): Effect.Effect<OutputClaim, BrowserFailure> {
  // The last segment of a path can still be empty or `..`.
  if (isOutsideRoot(root, name)) {
    return Effect.fail(refusedPicture());
  }

  /** Describe the picture while its descriptor is open. */
  function claimNamed(file: FileHandle) {
    return claimOpened(file, name);
  }

  return Effect.acquireUseRelease(openPicture(join(root, name)), claimNamed, closePicture);
}

/** Take a picture and claim its file. */
function capturePage(
  commands: Commands,
  { captureRoot, workspace }: OrcaBrowserOptions,
  target: PageTarget,
): Effect.Effect<PageCapture, BrowserFailure> {
  return Effect.gen(
    /** Take only the name from the answer, because the trusted host chose the directory. */
    function* photographAndClaim() {
      const { page } = yield* ownPageOf(target);

      const { result } = yield* commands.takeScreenshot(page).pipe(Effect.mapError(lostReading));

      const claim = yield* claimPicture(captureRoot, basename(result.path));

      const picture: PageCapture = {
        place: {
          directory: captureRoot,
          workspace,
        },
        claim,
      };

      return picture;
    },
  );
}

/** Find the ID of the only profile of an operation, or give null when it has none. */
function findProfile(
  commands: Commands,
  operationId: string,
): Effect.Effect<string | null, BrowserFailure> {
  /** The profile was created for the operation. */
  function isOwn({ label }: ListedProfile) {
    return label === operationId;
  }

  return Effect.gen(
    /** Refuse to choose between two profiles. */
    function* listAndFilter() {
      const { result } = yield* commands.listProfiles().pipe(Effect.mapError(lostReading));

      const [profile, ...others] = result.profiles.filter(isOwn);

      if (others.length > 0) {
        return yield* failure("stale");
      }

      return profile?.id ?? null;
    },
  );
}

/** Find the ID of the only page in a profile. A profile without any page is deleted. */
function findPageIn(
  commands: Commands,
  profile: string,
): Effect.Effect<string | null, BrowserFailure> {
  return Effect.gen(
    /** Refuse to choose between two pages. */
    function* listAndFilter() {
      const { result } = yield* commands.listTabs().pipe(Effect.mapError(lostReading));

      const [tab, ...others] = tabsIn(profile, result.tabs);

      if (others.length > 0) {
        return yield* failure("stale");
      }

      if (tab === undefined) {
        yield* commands.deleteProfile(profile).pipe(Effect.mapError(lostReading));

        return null;
      }

      return tab.browserPageId;
    },
  );
}

/** Find the page of an operation by the label of its profile. */
function findPage(
  commands: Commands,
  { operationId, address }: PageIntent,
): Effect.Effect<PageTarget | null, BrowserFailure> {
  return Effect.gen(
    /** Look for the profile first, because the list of pages names no operation. */
    function* searchByLabel() {
      const identity = yield* identifyHost(commands).pipe(Effect.mapError(lostHost));

      const profile = yield* findProfile(commands, operationId);

      if (profile === null) {
        return null;
      }

      const page = yield* findPageIn(commands, profile);

      if (page === null) {
        return null;
      }

      const own: OwnPage = {
        profile,
        page,
      };

      return targetOf(identity, own, normalizeAddress(address));
    },
  );
}

/** Say whether a page was closed now or was already gone. */
type PageEnding = Effect.Success<ReturnType<BrowserAdapter["close"]>>;

/** Close a page by its ID. A page that Orca does not find is gone. */
function endPage(commands: Commands, page: string): Effect.Effect<PageEnding, BrowserFailure> {
  return Effect.gen(
    /** Send the close once. */
    function* closeOnce() {
      const closing = yield* Effect.result(commands.closeTab(page));

      if (Result.isSuccess(closing)) {
        return "closed";
      }

      if (closing.failure.word === "browser_tab_not_found") {
        return "gone";
      }

      return yield* uncertainEffect(closing.failure);
    },
  );
}

/** Close the page of a target and delete its profile. */
function closePage(
  commands: Commands,
  target: PageTarget,
): Effect.Effect<PageEnding, BrowserFailure> {
  return Effect.gen(
    /** Keep the profile while the page may be open, because its label leads to the page. */
    function* closeAndDelete() {
      const { profile, page } = yield* ownPageOf(target);

      const ending = yield* endPage(commands, page);

      yield* commands.deleteProfile(profile).pipe(Effect.mapError(uncertainEffect));

      return ending;
    },
  );
}

/**
 * Run checks in the browser of a local Orca. Each page gets a new isolated profile, and every
 * command names its page by ID.
 * @param options The commands, the assigned worktree and the directory of the pictures.
 * @returns The adapter. Nothing is started or opened before a check asks for it.
 */
export function orcaBrowser(options: OrcaBrowserOptions): BrowserAdapter {
  const commands = createCommands(options);

  /** Open the page of an operation. */
  function openOwn(operationId: string, address: string) {
    return openPage(commands, operationId, address);
  }

  /** Read the state of a page. */
  function readCurrent(target: PageTarget) {
    return readState(commands, target);
  }

  /** Read the elements of a page. */
  function readElements(target: PageTarget) {
    return readFrame(commands, target);
  }

  /** Act on an element of a page. */
  function act(target: PageTarget, ref: string, step: PageAction) {
    return actOnPage(commands, target, ref, step);
  }

  /** Take a picture of a page. */
  function capture(target: PageTarget) {
    return capturePage(commands, options, target);
  }

  /** Find the page of an operation. */
  function find(intent: PageIntent) {
    return findPage(commands, intent);
  }

  /** Close a page. */
  function close(target: PageTarget) {
    return closePage(commands, target);
  }

  return {
    capabilities: new Set(["isolated-profile", "capture", "interact"]),
    captureNeeds: "page",
    // `sendCommand` asks only when it runs, so this value sends nothing yet.
    identify: identifyHost(commands),
    open: openOwn,
    state: readCurrent,
    read: readElements,
    act,
    capture,
    find,
    close,
  };
}
