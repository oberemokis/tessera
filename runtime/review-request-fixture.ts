import { Result, Schema as S, type Effect } from "effect";
import type { Visibility } from "../core/readers.ts";
import type { RepositoryInstance, RepositoryMapping } from "../core/repository.ts";
import type { ReviewPhase } from "../core/review-request.ts";
import type { ReviewState } from "../policies/review-request.ts";
import { createRegistry } from "./adapters.ts";
import { github } from "./github.ts";
import { githubReviews } from "./github-review-request.ts";
import { gitlab } from "./gitlab.ts";
import { gitlabReviews } from "./gitlab-review-request.ts";
import type { RepositoryHost } from "./repository-host.ts";
import {
  firstSite,
  routes,
  samplePath,
  secondSite,
  success,
  type Answer,
  type LoopbackServer,
  type ReceivedRequest,
  type repositoryServers,
} from "./repository-host-fixture.ts";

/** Select the wire format of the host that holds the reviews. */
export type HostForm =
  /** The host answers like GitHub. */
  | "github"
  /** The host answers like GitLab. */
  | "gitlab";

/** Identify one repository of the controlled host. */
export type ReviewSite = Pick<
  RepositoryMapping,
  /** Name the repository in the configuration. */
  | "alias"
  /** Locate the repository at the host. */
  | "path"
  /** Identify the repository at the host. */
  | "repositoryId"
>;

/** Name the repository that holds the reviews. It is the sample repository of every server. */
export const reviewTarget: ReviewSite = {
  alias: firstSite.alias,
  path: samplePath,
  repositoryId: "101",
};

/** Name a fork of the target under another owner. */
export const reviewFork: ReviewSite = {
  alias: "fork-a",
  path: ["forker", "widgets"],
  repositoryId: "102",
};

/** Name another repository of the target's owner, which GitHub cannot name as a source. */
export const reviewSibling: ReviewSite = {
  alias: "sibling-a",
  path: ["acme", "sibling"],
  repositoryId: "104",
};

/** Identify the repository that an administrator can put at the path of the target. */
export const exchangedId = "109";

const sites: readonly ReviewSite[] = [reviewTarget, reviewFork, reviewSibling];

/** List characters in the address of a page that an approver cannot read clearly. */
export const addressFlaws = [
  {
    flaw: "a line break",
    inserted: "\n",
  },
  {
    flaw: "a space",
    inserted: " ",
  },
  {
    flaw: "a zero-width space",
    inserted: "\u200B",
  },
] as const;

/** Number the first review apart from the sample change that every server answers. */
const firstNumber = 21;

/** Hold one review as the host stores it. The body can end with a marker. */
export type ForgeReview = {
  /** Supply the number within the target repository. */
  readonly number: number;

  /** Supply the title without the draft prefix of GitLab. */
  readonly title: string;

  /** Supply the body as the host shows it. */
  readonly body: string;

  /** Identify the account that opened the review. */
  readonly authorId: string;

  /** Supply the state. */
  readonly state: ReviewPhase;

  /** Say whether the review is a draft. */
  readonly draft: boolean;

  /** Identify the repository with the proposed commits, or say that it was deleted. */
  readonly sourceRepositoryId:
    /** The repository has this identifier. */
    | string
    /** The repository was deleted. */
    | null;

  /** Name the source branch. */
  readonly sourceRef: string;

  /** Supply the source commit that the review shows. */
  readonly head: string;

  /** Name the target branch. */
  readonly targetRef: string;

  /** Supply the address of the page of the review. */
  readonly url:
    /** The host shows this address. */
    | string
    /** The host shows the usual address below its origin. */
    | null;
};

/** Say what the host does with a write. */
export type WriteMode =
  /** Carry it out and answer. */
  | "answer"
  /** Carry it out, then answer with an outage. */
  | "lose"
  /** Carry it out, then answer in an undocumented form. */
  | "garble"
  /** Refuse it without an effect. */
  | "reject"
  /** Answer with an outage and carry out nothing. */
  | "drop";

/** Decode the creation of a pull request. */
const decodePull = S.decodeUnknownSync(
  S.Struct({
    /** Receive the title. */
    title: S.String,

    /** Receive the owner and the branch, separated by a colon. */
    head: S.String,

    /** Receive the name of the source repository. The real host ignores a wrong name. */
    head_repo: S.optionalKey(S.String),

    /** Receive the target branch. */
    base: S.String,

    /** Receive the body. */
    body: S.String,

    /** Receive the draft state. */
    draft: S.Boolean,

    /** Require that nobody else gets the right to push to the source branch. */
    maintainer_can_modify: S.Literal(false),
  }),
  {
    onExcessProperty: "error",
  },
);

/** Decode the creation of a merge request. */
const decodeMerge = S.decodeUnknownSync(
  S.Struct({
    /** Receive the source branch. */
    source_branch: S.String,

    /** Receive the target branch. */
    target_branch: S.String,

    /** Receive the project that holds the review. */
    target_project_id: S.Number,

    /** Receive the title, which carries the draft state. */
    title: S.String,

    /** Receive the body. */
    description: S.String,
  }),
  {
    onExcessProperty: "error",
  },
);

/** Decode the change of a pull request. */
const decodePullChange = S.decodeUnknownSync(
  S.Struct({
    /** Receive the new title. */
    title: S.optionalKey(S.String),

    /** Receive the new body. */
    body: S.optionalKey(S.String),
  }),
  {
    onExcessProperty: "error",
  },
);

/** Decode the change of a merge request. */
const decodeMergeChange = S.decodeUnknownSync(
  S.Struct({
    /** Receive the new title, which carries the draft state. */
    title: S.optionalKey(S.String),

    /** Receive the new body. */
    description: S.optionalKey(S.String),
  }),
  {
    onExcessProperty: "error",
  },
);

/** Describe what a write asks for, apart from the wire format. */
type Requested = Partial<
  Omit<
    ForgeReview,
    /** The host assigns the number. */
    "number"
  >
>;

const draftPrefix = "Draft: ";

/** Read the draft state from a title of GitLab. */
function mergeTitle(title: string) {
  const draft = title.startsWith(draftPrefix);

  return {
    title: draft ? title.slice(draftPrefix.length) : title,
    draft,
  };
}

/** Find the repository with this owner. The target and its sibling share one. */
function siteOfOwner(owner: string) {
  /** Compare the first segment of the path. */
  function belongsTo({ path }: ReviewSite) {
    return path[0] === owner;
  }

  const site = sites.find(belongsTo);

  if (!site) {
    throw Error("The head of the pull request names an unknown owner");
  }

  return site;
}

/** Read a creation in GitHub's form. */
function requestedPull(body: unknown): Requested {
  const { title, head, base, body: text, draft } = decodePull(body);

  const [owner = "", ref = ""] = head.split(":");

  return {
    title,
    body: text,
    draft,
    sourceRepositoryId: siteOfOwner(owner).repositoryId,
    sourceRef: ref,
    targetRef: base,
  };
}

/** Read a creation in GitLab's form. The project in the address holds the source branch. */
function requestedMerge(source: ReviewSite, body: unknown): Requested {
  const merge = decodeMerge(body);

  if (String(merge.target_project_id) !== reviewTarget.repositoryId) {
    throw Error("The merge request names another target project");
  }

  return {
    ...mergeTitle(merge.title),
    body: merge.description,
    sourceRepositoryId: source.repositoryId,
    sourceRef: merge.source_branch,
    targetRef: merge.target_branch,
  };
}

/** Read a change in GitHub's form. */
function changedPull(body: unknown): Requested {
  return decodePullChange(body);
}

/** Read a change in GitLab's form. */
function changedMerge(body: unknown): Requested {
  const { title, description } = decodeMergeChange(body);

  const text =
    description === undefined
      ? {}
      : {
          body: description,
        };

  return title === undefined
    ? text
    : {
        ...mergeTitle(title),
        ...text,
      };
}

/** Supply the address of a review page, which is below the origin of the server by default. */
function reviewUrl(origin: string, { number, url }: ForgeReview) {
  return url ?? `${origin}/${samplePath.join("/")}/reviews/${number}`;
}

/** Build the immutable identifier of a review, which differs from its number. */
function reviewId(number: number) {
  return 9000 + number;
}

/** Show a review as GitHub does, together with fields that Tessera does not read. */
function shownPull(origin: string, review: ForgeReview, target: string | null) {
  const { sourceRepositoryId } = review;

  return {
    id: reviewId(review.number),
    number: review.number,
    html_url: reviewUrl(origin, review),
    title: review.title,
    body: review.body === "" ? null : review.body,
    user: {
      id: Number(review.authorId),
      login: "synthetic",
    },
    state: review.state === "open" ? "open" : "closed",
    merged_at: review.state === "merged" ? "2026-01-01T00:00:00Z" : null,
    draft: review.draft,
    head: {
      ref: review.sourceRef,
      sha: review.head,
      repo:
        sourceRepositoryId === null
          ? null
          : {
              id: Number(sourceRepositoryId),
            },
    },
    base: {
      ref: review.targetRef,
      sha: target,
      repo: {
        id: Number(reviewTarget.repositoryId),
      },
    },
  };
}

const mergeStates = {
  open: "opened",
  closed: "closed",
  merged: "merged",
} as const;

/** Show a review as GitLab does, together with a field that Tessera does not read. */
function shownMerge(origin: string, review: ForgeReview) {
  const { sourceRepositoryId } = review;

  return {
    id: reviewId(review.number),
    iid: review.number,
    web_url: reviewUrl(origin, review),
    title: review.draft ? `${draftPrefix}${review.title}` : review.title,
    description: review.body === "" ? null : review.body,
    author: {
      id: Number(review.authorId),
      username: "synthetic",
    },
    state: mergeStates[review.state],
    draft: review.draft,
    merge_status: "checking",
    source_branch: review.sourceRef,
    target_branch: review.targetRef,
    source_project_id: sourceRepositoryId === null ? null : Number(sourceRepositoryId),
    target_project_id: Number(reviewTarget.repositoryId),
    sha: review.head,
  };
}

/** Name the route of one branch. */
function branchRoute(form: HostForm, { path }: ReviewSite, ref: string) {
  const name = encodeURIComponent(ref);

  return form === "github"
    ? `${routes.github.repository(path)}/branches/${name}`
    : `${routes.gitlab.repository(path)}/repository/branches/${name}`;
}

/** Name the route below which a repository answers for its reviews. */
function reviewsRoute(form: HostForm, { path }: ReviewSite) {
  return form === "github"
    ? `${routes.github.repository(path)}/pulls`
    : `${routes.gitlab.repository(path)}/merge_requests`;
}

/** Name the first page of all reviews of one source branch. */
function listRoute(form: HostForm, source: ReviewSite, ref: string) {
  const query =
    form === "github"
      ? {
          head: `${source.path[0]}:${ref}`,
          state: "all",
          per_page: "100",
          page: "1",
        }
      : {
          source_branch: ref,
          source_project_id: source.repositoryId,
          state: "all",
          per_page: "100",
          page: "1",
        };

  return `${reviewsRoute(form, reviewTarget)}?${new URLSearchParams(query)}`;
}

/** Answer with an outage, which proves nothing about the request before it. */
function outage(): Answer {
  return {
    status: 502,
    headers: {},
    body: {
      message: "Bad Gateway",
    },
  };
}

/** Refuse a write for its content. */
function unprocessable(): Answer {
  return {
    status: 422,
    headers: {},
    body: {
      message: "Validation Failed",
    },
  };
}

/** Say that a resource does not exist. */
function notFound(): Answer {
  return {
    status: 404,
    headers: {},
    body: {
      message: "Not Found",
    },
  };
}

/** Do nothing before a write. */
function keepState() {}

/**
 * Keep branches and reviews behind one controlled server and answer from their present state.
 * An open review follows its source branch, as at the real hosts.
 * @param server Server that answers the requests.
 * @param form Wire format of the answers.
 * @returns Functions that seed, change and read the state.
 */
function reviewForge(server: LoopbackServer, form: HostForm) {
  const branches = new Map<string, string>();

  const reviews = new Map<number, ForgeReview>();

  const known = new Set<string>();

  let mode: WriteMode = "answer";

  let distortion: Requested = {};

  let beforeWrite: () => void = keepState;

  let visibility: Visibility = "private";

  /** Hold the repository that the host has at the path of the target. */
  let atTarget: ReviewSite = reviewTarget;

  /** Read the repository at the path of the target with the present visibility. */
  function readTarget() {
    return success({
      ...repositoryReport(atTarget),
      visibility,
    });
  }

  server.answerWith(routes.github.repository(reviewTarget.path), readTarget);

  server.answerWith(routes.gitlab.repository(reviewTarget.path), readTarget);

  /** Choose who can read the target repository. */
  function setVisibility(next: Visibility) {
    visibility = next;
  }

  /** Put another repository at the path of the target. Its branches and reviews look the same. */
  function exchangeRepository() {
    atTarget = {
      ...reviewTarget,
      repositoryId: exchangedId,
    };
  }

  /** Read the commit of a branch. */
  function tipAt(repositoryId: string | null, ref: string) {
    return branches.get(`${repositoryId}:${ref}`) ?? null;
  }

  /** Read a stored review. A test that names an unknown one is wrong. */
  function stored(number: number) {
    const review = reviews.get(number);

    if (!review) {
      throw Error("The host has no such review");
    }

    return review;
  }

  /** Read a review with the present commit of its source branch. */
  function present(number: number): ForgeReview {
    const review = stored(number);

    // A finished review keeps the commit that it had at its end.
    if (review.state !== "open") {
      return review;
    }

    const tip = tipAt(review.sourceRepositoryId, review.sourceRef);

    // A deleted source branch has no commit that could replace the last one.
    if (tip === null) {
      return review;
    }

    return {
      ...review,
      head: tip,
    };
  }

  /** Show one review in the wire format of the host. */
  function shown(number: number) {
    const review = present(number);

    return form === "github"
      ? shownPull(server.origin, review, tipAt(reviewTarget.repositoryId, review.targetRef))
      : shownMerge(server.origin, review);
  }

  /** Answer for one branch. */
  function answerBranch(site: ReviewSite, ref: string) {
    const tip = tipAt(site.repositoryId, ref);

    if (tip === null) {
      return notFound();
    }

    return success({
      name: ref,
      commit:
        form === "github"
          ? {
              sha: tip,
            }
          : {
              id: tip,
            },
    });
  }

  /** Answer with every review of one source branch, the newest first. */
  function answerList(site: ReviewSite, ref: string) {
    /** Compare the source of one review. */
    function comesFrom(number: number) {
      const review = stored(number);

      return review.sourceRepositoryId === site.repositoryId && review.sourceRef === ref;
    }

    const numbers = [...reviews.keys()].filter(comesFrom).toReversed();

    return success(numbers.map(shown));
  }

  /** Serve a branch and the reviews that come from it. */
  function serveBranch(site: ReviewSite, ref: string) {
    const route = branchRoute(form, site, ref);

    if (known.has(route)) {
      return;
    }

    known.add(route);

    /** Read the branch when the request arrives. */
    function readBranch() {
      return answerBranch(site, ref);
    }

    /** Read the reviews when the request arrives. */
    function readList() {
      return answerList(site, ref);
    }

    server.answerWith(route, readBranch);

    server.answerWith(listRoute(form, site, ref), readList);
  }

  /** Answer a write that was carried out, as the mode says. */
  function answerCarriedOut(status: number, number: number): Answer {
    if (mode === "lose") {
      return outage();
    }

    return {
      status,
      headers: {},
      body: mode === "garble" ? {} : shown(number),
    };
  }

  /** Carry out a write, unless the mode forbids it. */
  function carryOut(status: number, apply: () => number): Answer {
    beforeWrite();

    if (mode === "reject") {
      return unprocessable();
    }

    return mode === "drop" ? outage() : answerCarriedOut(status, apply());
  }

  /** Store a changed review. */
  function change(number: number, changes: Requested) {
    reviews.set(number, {
      ...stored(number),
      ...changes,
    });
  }

  /** Serve the read and the change of one review. */
  function serveReview(number: number) {
    const route = `${reviewsRoute(form, reviewTarget)}/${number}`;

    /** Read the review when the request arrives. */
    function readReview() {
      return success(shown(number));
    }

    /** Change the review as the request asks. */
    function changeReview({ body }: ReceivedRequest) {
      const requested: unknown = JSON.parse(body);

      /** Store the change. */
      function apply() {
        change(number, form === "github" ? changedPull(requested) : changedMerge(requested));

        change(number, distortion);

        return number;
      }

      return carryOut(200, apply);
    }

    server.answerWith(route, readReview);

    server.answerWrite(form === "github" ? "PATCH" : "PUT", route, changeReview);
  }

  /** Add a review with the next number. Unnamed fields describe the fork's branch `feature`. */
  function open(changes: Requested = {}) {
    const number = firstNumber + reviews.size;

    const review: ForgeReview = {
      number,
      title: "Synthetic review",
      body: "",
      authorId: server.principalId,
      state: "open",
      draft: false,
      sourceRepositoryId: reviewFork.repositoryId,
      sourceRef: "feature",
      head: "0".repeat(40),
      targetRef: "main",
      url: null,
      ...changes,
    };

    reviews.set(number, {
      ...review,
      head: tipAt(review.sourceRepositoryId, review.sourceRef) ?? review.head,
    });

    serveReview(number);

    return number;
  }

  /** Serve the creation of reviews from one repository. */
  function serveCreation(site: ReviewSite) {
    /** Open the review that the request asks for. */
    function createReview({ body }: ReceivedRequest) {
      const parsed: unknown = JSON.parse(body);

      const requested = form === "github" ? requestedPull(parsed) : requestedMerge(site, parsed);

      /** Store the review. */
      function apply() {
        return open({
          ...requested,
          ...distortion,
        });
      }

      return carryOut(201, apply);
    }

    server.answerWrite("POST", reviewsRoute(form, site), createReview);
  }

  if (form === "github") {
    serveCreation(reviewTarget);
  } else {
    sites.forEach(serveCreation);
  }

  /** Put a branch at a commit, or remove it with null. */
  function setBranch(site: ReviewSite, ref: string, commit: string | null) {
    const key = `${site.repositoryId}:${ref}`;

    if (commit === null) {
      branches.delete(key);
    } else {
      branches.set(key, commit);
    }

    serveBranch(site, ref);
  }

  /** Choose what happens to every later write. */
  function control(next: WriteMode) {
    mode = next;
  }

  /** Replace fields of every review that a later write opens or changes. */
  function distort(changes: Requested) {
    distortion = changes;
  }

  /** Run a step when a write arrives and before it is carried out. */
  function onWrite(step: () => void) {
    beforeWrite = step;
  }

  /** Recognize a request that changes something. */
  function isWrite({ method }: ReceivedRequest) {
    return method !== "GET";
  }

  /** List the writes that arrived, whether or not they were carried out. */
  function writes() {
    return server.requests().filter(isWrite);
  }

  /** List every review in the order of its number. */
  function list() {
    return [...reviews.keys()].map(present);
  }

  return {
    setVisibility,
    exchangeRepository,
    setBranch,
    open,
    change,
    control,
    distort,
    onWrite,
    writes,
    reviews: list,
  };
}

/** Control the branches, the reviews and the readers of one controlled host. */
export type ReviewForge = ReturnType<typeof reviewForge>;

/** Receive the servers behind a controlled host. */
type Servers = Effect.Success<ReturnType<typeof repositoryServers>>;

/** Report the identity of one repository with the fields of both wire formats. */
function repositoryReport({ path, repositoryId }: ReviewSite) {
  return {
    id: Number(repositoryId),
    full_name: path.join("/"),
    path_with_namespace: path.join("/"),
  };
}

/** Detect a site whose identity never changes. The forge answers for the target itself. */
function keepsIdentity(site: ReviewSite) {
  return site !== reviewTarget;
}

/** Serve the identity of one repository in both wire formats. */
function serveRepository(server: LoopbackServer, site: ReviewSite) {
  const report = success(repositoryReport(site));

  server.answer(routes.github.repository(site.path), report);

  server.answer(routes.gitlab.repository(site.path), report);
}

/** Read a configured installation. */
function instanceOf({ directory }: RepositoryHost, name: string): RepositoryInstance {
  const instance = directory.instances.get(name);

  if (!instance) {
    throw Error("The directory has no such installation");
  }

  return instance;
}

/**
 * Build a host whose first installation holds the target, a fork and a sibling repository.
 * The second installation stays as the fixture of the repository host supplies it.
 * @param servers Controlled servers of one test.
 * @param form Wire format of the first installation.
 * @returns The configured host, its reviews and the wire format of its first installation.
 */
export function reviewHost(servers: Servers, form: HostForm) {
  const isGithub = form === "github";

  const host = servers.host({
    first: form,
    second: isGithub ? "gitlab" : "github",
  });

  const first = instanceOf(host, firstSite.instance);

  const second = instanceOf(host, secondSite.instance);

  const mappings = new Map(host.directory.mappings);

  /** Serve the unchanging identity of one site. */
  function serveSite(site: ReviewSite) {
    serveRepository(servers.first, site);
  }

  sites.filter(keepsIdentity).forEach(serveSite);

  for (const site of sites) {
    mappings.set(site.alias, {
      ...site,
      instance: first.id,
      principalId: servers.first.principalId,
    });
  }

  const registry = Result.getOrThrow(
    createRegistry(isGithub ? [github(first), gitlab(second)] : [gitlab(first), github(second)]),
  );

  const configured: RepositoryHost = {
    ...host,
    directory: {
      ...host.directory,
      mappings,
    },
    registry,
  };

  const provider = isGithub ? githubReviews(first) : gitlabReviews(first);

  return {
    host: configured,
    forge: reviewForge(servers.first, form),
    provider,
  };
}

/** Receive one configured host with its reviews. */
export type ReviewHost = ReturnType<typeof reviewHost>;

/**
 * Describe a stored review as Tessera reads it, for example to compute its version.
 * @param origin Web origin of the installation.
 * @param review Review as the host stores it.
 * @returns The decoded review.
 */
export function shownReview(origin: string, review: ForgeReview): ReviewState {
  const { number, title, body, authorId, state, draft, head } = review;

  return {
    id: String(reviewId(number)),
    number,
    url: reviewUrl(origin, review),
    title,
    body,
    authorId,
    state,
    draft,
    source: {
      repositoryId: review.sourceRepositoryId,
      ref: review.sourceRef,
    },
    head,
    target: {
      repositoryId: reviewTarget.repositoryId,
      ref: review.targetRef,
    },
  };
}
