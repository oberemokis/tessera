import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    const entries = [join(checkout, "tools"), "runtime", tools, ".", "", moreTools];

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
    locate: function relativeRoot() {
      return "runtime";
    },
  },
])(
  "refuse a win32 environment with $problem",
  /** The complete environment of the same places is admitted. */
  function refuseWindowsVariable({ name, locate }) {
    const layout = createLayout();

    const complete = windowsEnvironment(layout);

    const { [name]: _replaced, ...rest } = complete;

    const changed = locate
      ? {
          ...rest,
          [name]: locate(layout),
        }
      : rest;

    /** Separate the environment with the one problem. */
    function separateChanged() {
      return separatedEnvironment(changed, layout.checkout, "win32");
    }

    const admitted = separatedEnvironment(complete, layout.checkout, "win32");

    expectRefused(separateChanged, [layout.base, name, name.toUpperCase()]);

    expectEnvironment(admitted, complete);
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

    const unsafe = [join(checkout, "tools"), "runtime", ".", ""];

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
