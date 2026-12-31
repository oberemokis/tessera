import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, expect, it } from "vitest";
import { separatedEnvironment } from "./checkout-separation.ts";

/** Hold the places of one disposable checkout and of the programs beside it. */
type Layout = {
  /** The temporary root of everything below. */
  readonly base: string;

  /** The checkout that no variable may lead into. */
  readonly checkout: string;

  /** A directory of programs outside of the checkout. */
  readonly tools: string;

  /** A second directory of programs outside of the checkout. */
  readonly moreTools: string;

  /** The directory that stands for the one of Windows. */
  readonly windows: string;

  /** The file that stands for the command interpreter of Windows. */
  readonly shell: string;
};

/** A Windows machine splits a drive at `:`, so only the Windows rules run there. */
const isWindowsMachine = process.platform === "win32";

/**
 * Tests run from the repository root, so this relative path names a real directory outside of every
 * disposable checkout. Only its relative form can refuse it.
 */
const relativeDirectory = "runtime";

/** The temporary roots that the current test created. */
const temporaryDirectories: string[] = [];

/** Remove every temporary directory of the finished test. */
function removeTemporaryDirectories() {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {
      recursive: true,
      force: true,
    });
  }
}

afterEach(removeTemporaryDirectories);

/** Create real places, because a path that cannot be resolved may lie anywhere. */
function createLayout(): Layout {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "tessera-separation-")));

  temporaryDirectories.push(base);

  const layout = {
    base,
    checkout: join(base, "checkout"),
    tools: join(base, "tools"),
    moreTools: join(base, "more-tools"),
    windows: join(base, "windows"),
    shell: join(base, "windows", "cmd.exe"),
  };

  for (const directory of [
    layout.checkout,
    join(layout.checkout, "tools"),
    join(layout.checkout, "windows"),
    layout.tools,
    layout.moreTools,
    layout.windows,
  ]) {
    mkdirSync(directory);
  }

  for (const file of [layout.shell, join(layout.checkout, "cmd.exe")]) {
    writeFileSync(file, "Synthetic content.");
  }

  return layout;
}

/** Give a complete environment of Windows, spelled as Windows does it. */
function windowsEnvironment({ tools, windows, shell }: Layout): NodeJS.ProcessEnv {
  return {
    Path: tools,
    ComSpec: shell,
    SystemRoot: windows,
    windir: windows,
  };
}

/** The environment has exactly these variables. */
function expectEnvironment(observed: NodeJS.ProcessEnv, expected: NodeJS.ProcessEnv) {
  expect(observed).toStrictEqual(expected);
}

/** The environment is refused with an error that repeats none of these texts. */
function expectRefused(build: () => NodeJS.ProcessEnv, withheld: readonly string[]) {
  expect(build).toThrow(Error);

  for (const text of withheld) {
    expect(build).not.toThrow(text);
  }
}

it(
  "keep on win32 only the absolute entries of Path outside of the checkout, in their order",
  /** An entry that another process can read differently, or that the project fills, falls away. */
  function filterWindowsPath() {
    const layout = createLayout();

    const { checkout, tools, moreTools } = layout;

    // The relative entries name real directories outside of the checkout.
    const entries = [join(checkout, "tools"), relativeDirectory, tools, ".", "", moreTools];

    const given = {
      ...windowsEnvironment(layout),
      Path: entries.join(";"),
    };

    const separated = separatedEnvironment(given, checkout, "win32");

    expectEnvironment(separated, {
      ...windowsEnvironment(layout),
      Path: `${tools};${moreTools}`,
    });
  },
);

/** Give an environment with another value of one variable. */
function withValue(environment: NodeJS.ProcessEnv, name: string, value: string): NodeJS.ProcessEnv {
  return {
    ...environment,
    [name]: value,
  };
}

it.each<{
  /** Name the problem in the title. */
  readonly problem: string;

  /** Name the changed variable. */
  readonly name: "Path" | "ComSpec" | "SystemRoot" | "windir";

  /** Supply the unsafe place that the variable names. Without one it is absent. */
  readonly locate?: (layout: Layout) => string;
}>([
  {
    problem: "no PATH",
    name: "Path",
  },
  {
    problem: "no COMSPEC",
    name: "ComSpec",
  },
  {
    problem: "no SYSTEMROOT",
    name: "SystemRoot",
  },
  {
    problem: "no WINDIR",
    name: "windir",
  },
  {
    problem: "a COMSPEC in the checkout",
    name: "ComSpec",
    /** Name an interpreter of the project. */
    locate: function shellOfCheckout({ checkout }) {
      return join(checkout, "cmd.exe");
    },
  },
  {
    problem: "a SYSTEMROOT in the checkout",
    name: "SystemRoot",
    /** Name a system directory of the project. */
    locate: function rootOfCheckout({ checkout }) {
      return join(checkout, "windows");
    },
  },
  {
    problem: "a WINDIR in the checkout",
    name: "windir",
    /** Name a Windows directory of the project. */
    locate: function windowsOfCheckout({ checkout }) {
      return join(checkout, "windows");
    },
  },
  {
    problem: "a relative SYSTEMROOT",
    name: "SystemRoot",
    /** Name a real directory outside of the checkout, which another process would not find. */
    locate: function relativeRoot({ tools }) {
      return relative(process.cwd(), tools);
    },
  },
])(
  "refuse a win32 environment with $problem",
  /** The complete environment of the same places is admitted. */
  function refuseWindowsVariable({ name, locate }) {
    const layout = createLayout();

    const complete = windowsEnvironment(layout);

    const { [name]: _replaced, ...rest } = complete;

    const changed = locate ? withValue(rest, name, locate(layout)) : rest;

    /** Separate the environment with the one problem. */
    function separateChanged() {
      return separatedEnvironment(changed, layout.checkout, "win32");
    }

    const admitted = separatedEnvironment(complete, layout.checkout, "win32");

    expectRefused(separateChanged, [layout.base, name, name.toUpperCase()]);

    expectEnvironment(admitted, complete);
  },
);

/** Name one variable together with its value. */
type Variable = readonly [string, string];

/** Give the complete environment with exactly these spellings of `SYSTEMROOT`, in their order. */
function withRoots(layout: Layout, roots: readonly Variable[]): NodeJS.ProcessEnv {
  const { SystemRoot: _replaced, ...rest } = windowsEnvironment(layout);

  return {
    ...rest,
    ...Object.fromEntries(roots),
  };
}

it.each([
  {
    position: "after",
    /** Keep the outside spelling first. */
    arrange: function keepOrder(roots: readonly Variable[]) {
      return roots;
    },
  },
  {
    position: "before",
    /** Put the spelling in the checkout first. */
    arrange: function reverseOrder(roots: readonly Variable[]) {
      return [...roots].reverse();
    },
  },
])(
  "refuse a win32 SYSTEMROOT in the checkout listed $position one outside of it",
  /** E-13:AC-04: a plain object holds both spellings, and either can reach the process. */
  function refuseSecondSpelling({ arrange }) {
    const layout = createLayout();

    const { checkout, windows } = layout;

    const outside: Variable = ["SystemRoot", windows];

    const mixed = withRoots(layout, arrange([outside, ["SYSTEMROOT", join(checkout, "windows")]]));

    const separate = withRoots(layout, arrange([outside, ["SYSTEMROOT", windows]]));

    /** Separate the environment with the one spelling in the checkout. */
    function separateMixed() {
      return separatedEnvironment(mixed, checkout, "win32");
    }

    const admitted = separatedEnvironment(separate, checkout, "win32");

    expectRefused(separateMixed, [layout.base]);

    expectEnvironment(admitted, separate);
  },
);

/** Pair one platform with the separator of its search path. */
type SearchPathRules = {
  /** Name the platform. */
  readonly platform: "win32" | "linux";

  /** Give what separates two entries there. */
  readonly separator: ";" | ":";
};

/** The rules of this platform can run on this machine. */
function runsHere({ platform }: SearchPathRules) {
  return platform === "win32" || !isWindowsMachine;
}

/** List the rules of each platform whose search path is judged. */
const searchPathRules: SearchPathRules[] = [
  {
    platform: "win32",
    separator: ";",
  },
  {
    platform: "linux",
    separator: ":",
  },
];

it.each(searchPathRules.filter(runsHere))(
  "refuse a $platform PATH without a safe entry",
  /** One entry outside of the checkout makes the same PATH usable. */
  function refuseUnsafePath({ platform, separator }) {
    const layout = createLayout();

    const { base, checkout, tools } = layout;

    const unsafe = [join(checkout, "tools"), relativeDirectory, ".", ""];

    const { Path: _replaced, ...around } = windowsEnvironment(layout);

    /** Separate the PATH that leads nowhere else. */
    function separateUnsafe() {
      return separatedEnvironment(
        {
          ...around,
          PATH: unsafe.join(separator),
        },
        checkout,
        platform,
      );
    }

    const admitted = separatedEnvironment(
      {
        ...around,
        PATH: [...unsafe, tools].join(separator),
      },
      checkout,
      platform,
    );

    expectRefused(separateUnsafe, [base, "PATH"]);

    expectEnvironment(admitted, {
      ...around,
      PATH: tools,
    });
  },
);

/** Describe one way from an entry through two links to the programs. */
type Chain = {
  /** Name the form of the way in the title. */
  readonly form: string;

  /** Write the text of the first link, which leads to the second one. */
  readonly targetOf: (base: string, second: string) => string;

  /** Name what the entry spells below the first link. */
  readonly below: string;
};

/** Spell the whole target of the first link. */
function absoluteTarget(_base: string, second: string) {
  return second;
}

/** Spell the target of the first link from its own directory. */
function relativeTarget(base: string, second: string) {
  return relative(base, second);
}

/**
 * Lead from a first link beside the checkout through a second one in the holder to the programs.
 * @returns The entry for a search path. Its spelling never names the holder.
 */
function linkThrough(
  { base, tools }: Layout,
  { targetOf, below }: Chain,
  holder: string,
  name: string,
) {
  const first = join(base, `${name}-first`);

  const second = join(holder, `${name}-second`);

  symlinkSync(tools, second);

  symlinkSync(targetOf(base, second), first);

  return join(first, below);
}

/** Separate a linux search path of this entry and an ordinary one. */
function separateBeside({ checkout, moreTools }: Layout, entry: string) {
  return separatedEnvironment(
    {
      PATH: [entry, moreTools].join(":"),
    },
    checkout,
    "linux",
  );
}

/** Hold what the separation made of a way through the checkout and of one around it. */
type Separations = {
  /** The environment of the search path with the entry that passes the checkout. */
  readonly through: NodeJS.ProcessEnv;

  /** The environment of the search path with the entry that never enters it. */
  readonly around: NodeJS.ProcessEnv;
};

/**
 * Expect a search path without the way through the checkout but with the same way around it.
 * @param observed What the separation made of the two ways.
 * @param around Entry of the same form that never enters the checkout.
 */
function expectOnlyWayAround({ moreTools }: Layout, observed: Separations, around: string) {
  expectEnvironment(observed.through, {
    PATH: moreTools,
  });

  expectEnvironment(observed.around, {
    PATH: `${around}:${moreTools}`,
  });
}

it.skipIf(isWindowsMachine).each<Chain>([
  {
    form: "an absolute first target",
    targetOf: absoluteTarget,
    below: "",
  },
  {
    form: "a relative first target",
    targetOf: relativeTarget,
    below: "",
  },
  {
    form: "a link in the middle of the path",
    targetOf: absoluteTarget,
    below: "bin",
  },
  {
    form: "a separator at the end of the entry",
    targetOf: absoluteTarget,
    below: "/",
  },
])(
  "drop a linux PATH entry that passes a link in the checkout, with $form",
  /** E-13:AC-04: work on the project can point that link elsewhere. */
  function dropLinkedWay(chain) {
    const layout = createLayout();

    const { base, checkout, tools } = layout;

    mkdirSync(join(tools, "bin"));

    const through = linkThrough(layout, chain, checkout, "inside");

    const around = linkThrough(layout, chain, base, "outside");

    const observed = {
      through: separateBeside(layout, through),
      around: separateBeside(layout, around),
    };

    expectOnlyWayAround(layout, observed, around);
  },
);

/** Open a directory of the holder with the first link, and leave it with one below. */
function linkOutOfHolder({ base, tools }: Layout, holder: string, name: string) {
  const area = join(holder, `${name}-area`);

  const first = join(base, `${name}-first`);

  mkdirSync(area);

  symlinkSync(tools, join(area, "second"));

  symlinkSync(area, first);

  return join(first, "second");
}

/** Open a directory beside the checkout with the first link, and enter the holder with one below. */
function linkIntoHolder({ base, tools }: Layout, holder: string, name: string) {
  const area = join(base, `${name}-area`);

  const first = join(base, `${name}-first`);

  const last = join(holder, `${name}-last`);

  mkdirSync(area);

  symlinkSync(tools, last);

  symlinkSync(last, join(area, "second"));

  symlinkSync(area, first);

  return join(first, "second");
}

it.skipIf(isWindowsMachine).each([
  {
    link: "first",
    leadThrough: linkOutOfHolder,
  },
  {
    link: "second",
    leadThrough: linkIntoHolder,
  },
])(
  "drop a linux PATH entry with a link below a link when only the $link one enters the checkout",
  /** E-13:AC-04: each link on the way counts, and what follows it is judged behind it. */
  function dropNestedLinks({ leadThrough }) {
    const layout = createLayout();

    const { base, checkout } = layout;

    const through = leadThrough(layout, checkout, "inside");

    const around = leadThrough(layout, base, "outside");

    const observed = {
      through: separateBeside(layout, through),
      around: separateBeside(layout, around),
    };

    expectOnlyWayAround(layout, observed, around);
  },
);

/**
 * Lead a first link through a second one to a directory of the holder, then up and through a link
 * in the holder. A link of the same name beside the second one never enters the holder, so a reader
 * that drops `..` together with the name before it finds a way too.
 * @returns The entry for a search path. Only the text of its link names `..`.
 */
function linkUpIntoHolder({ base, tools }: Layout, holder: string, name: string) {
  const beside = join(base, `${name}-beside`);

  const area = join(holder, `${name}-area`);

  const areaLink = join(beside, "area");

  const last = `${name}-last`;

  const first = join(base, `${name}-first`);

  mkdirSync(beside);

  mkdirSync(area);

  symlinkSync(tools, join(holder, last));

  symlinkSync(tools, join(beside, last));

  symlinkSync(area, areaLink);

  // `join` would drop `..` together with the link before it.
  symlinkSync(`${areaLink}/../${last}`, first);

  return first;
}

it.skipIf(isWindowsMachine)(
  "drop a linux PATH entry whose link target goes up from a link into the checkout",
  /** E-13:AC-04: `..` leaves the place that the link before it leads to, not the link itself. */
  function dropWayUpFromLink() {
    const layout = createLayout();

    const { base, checkout } = layout;

    const through = linkUpIntoHolder(layout, checkout, "inside");

    const around = linkUpIntoHolder(layout, base, "outside");

    const observed = {
      through: separateBeside(layout, through),
      around: separateBeside(layout, around),
    };

    expectOnlyWayAround(layout, observed, around);
  },
);

it.skipIf(isWindowsMachine)(
  "drop the linux PATH entries in a checkout that the caller names through a link",
  /** E-13:AC-04: the checkout is one place, however the caller and an entry spell it. */
  function dropEntriesOfLinkedCheckout() {
    const { base, checkout, tools } = createLayout();

    const link = join(base, "checkout-link");

    symlinkSync(checkout, link);

    const given = {
      PATH: [join(checkout, "tools"), join(link, "tools"), tools].join(":"),
    };

    const separated = separatedEnvironment(given, link, "linux");

    expectEnvironment(separated, {
      PATH: tools,
    });
  },
);

it.skipIf(isWindowsMachine)(
  "leave an absent linux PATH absent and Path unchanged",
  /** Outside of Windows another spelling names an ordinary variable. */
  function keepOtherSpelling() {
    const { checkout } = createLayout();

    const inside = join(checkout, "tools");

    const given = {
      Path: inside,
      PROBE_KEY: "synthetic-probe-key",
    };

    /** Separate the same entry under the name that counts. */
    function separateSearchPath() {
      return separatedEnvironment(
        {
          PATH: inside,
        },
        checkout,
        "linux",
      );
    }

    const separated = separatedEnvironment(given, checkout, "linux");

    expectEnvironment(separated, given);

    expectRefused(separateSearchPath, [checkout]);
  },
);
