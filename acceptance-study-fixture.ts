import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { StudyRequest } from "./acceptance.ts";
import { sha256 } from "./digest.ts";
import { owner } from "./local-api-fixture.ts";
import type { ModelCall } from "./runtime/service-fixture.ts";
import type { ResearchFindings } from "./workflows/research.ts";

/** Describe the findings as the JSON text holds them. */
type Findings = typeof ResearchFindings.Encoded;

/**
 * Turn the default findings into what the model writes. A text is written as it is and any other
 * value as JSON. With `undefined` the model finishes its turn without a file.
 */
export type StudyAnswer = (findings: Findings) => unknown;

/** Name the two documents that the study reads, relative to this repository. */
export const studyDocuments = ["state/recovery.md", "docs/execution.md"] as const;

/** Locate a document of this repository, whose root holds this file. */
function locateDocument(document: (typeof studyDocuments)[number]) {
  return fileURLToPath(new URL(document, import.meta.url));
}

const [recoveryGuide, executionModel] = studyDocuments;

/** Supply the absolute path of each document. */
const documents = {
  recovery: locateDocument(recoveryGuide),
  execution: locateDocument(executionModel),
};

/** Name the parts around the ID in the name of a findings file. Every study has a new ID. */
const findingsName = {
  prefix: "findings-",
  extension: ".json",
} as const;

/** Match the name of a findings file with a UUID as its ID. */
const findingsPattern = new RegExp(
  `${findingsName.prefix}[0-9a-f-]{36}${findingsName.extension.replace(".", "\\.")}`,
  "u",
);

/**
 * Recognize the file that the agent of a study leaves for its findings.
 * @param name Name of the file, relative to the directory of the study.
 * @returns Whether the name begins and ends like that of a findings file.
 */
export function isFindingsFile(name: string) {
  return name.startsWith(findingsName.prefix) && name.endsWith(findingsName.extension);
}

/**
 * Find the name of a findings file in a text, such as a model request.
 * @param text Text to search.
 * @returns The first such name without its directory, or nothing if the text has none.
 */
export function findingsNameIn(text: string): string | undefined {
  return findingsPattern.exec(text)?.[0];
}

/**
 * Name a document by its present bytes.
 * @param path Path of the document.
 * @returns The SHA-256 hex digest of the bytes.
 */
export function fileDigest(path: string) {
  return sha256(readFileSync(path));
}

/**
 * Name a document as the study stores it.
 * @param document Absolute path of the document.
 * @returns The operator, who owns the stored bytes, and the SHA-256 hex digest of the present bytes.
 */
function referenceOf(document: string) {
  return {
    ownerId: owner.actorId,
    digest: fileDigest(document),
  };
}

/** Answer the question with one cited passage of each document. */
function defaultFindings(): Findings {
  return {
    schemaVersion: 1,
    approaches: [
      "Collect every comparison that the recovery guide leaves to the operator, then look for the reason in the execution model.",
    ],
    findings: [
      {
        claim:
          "The operator compares every external operation with the inventory that was kept apart from the database, including operations newer than the dump.",
        citations: [
          {
            source: referenceOf(documents.recovery),
            locator: 'Section "Reconcile each invocation", item "Compare every external operation"',
          },
        ],
      },
      {
        claim:
          "A restored database may be older than a dispatch, so an empty operation list does not prove that nothing was sent.",
        citations: [
          {
            source: referenceOf(documents.execution),
            locator: 'Section "Proposed recovery boundaries", item "Restore or upgrade"',
          },
        ],
      },
    ],
    uncertainties: [
      "The documents do not say how to find an external effect that neither the database nor the inventory recorded.",
    ],
    hypotheses: [
      "An operation sent after the dump appears in the separate inventory but not in the restored database.",
    ],
  };
}

/**
 * Turn an answer into the content of the findings file.
 * @param answer What the model shall write.
 * @returns A text as it is, and every other value as JSON.
 */
function fileContent(answer: unknown) {
  return typeof answer === "string" ? answer : JSON.stringify(answer);
}

/** List the properties that the instructions of the study must explain. */
const explainedProperties = [
  "schemaVersion",
  "approaches",
  "findings",
  "uncertainties",
  "hypotheses",
];

/** Find the path of the findings file, which has a new name in every study. */
function findingsPath({ directory }: StudyRequest, request: string) {
  const { prefix, extension } = findingsName;

  const start = request.indexOf(join(directory, prefix));
  const end = request.indexOf(extension, start);

  const isMissing = start < 0 || end < 0;

  return isMissing ? undefined : request.slice(start, end + extension.length);
}

/** Tell whether the instructions explain one property of the findings. */
function explains(request: string, property: string) {
  return request.includes(`- "${property}":`);
}

/** Tell whether a copy exists and holds the bytes with this digest. */
function holdsBytes(copy: string, digest: string) {
  return existsSync(copy) && fileDigest(copy) === digest;
}

/** Tell whether a request names one source by path and digest, and the path holds its bytes. */
function suppliesSource(
  { directory }: StudyRequest,
  request: string,
  document: string,
  index: number,
) {
  const { digest } = referenceOf(document);

  const copy = join(directory, `source-${index + 1}${extname(document)}`);

  const namesCopy = request.includes(copy) && request.includes(digest);

  return namesCopy && holdsBytes(copy, digest);
}

/** Tell whether a request holds everything that an agent needs to answer. */
function isAnswerable(study: StudyRequest, request: string) {
  /** The instructions explain this property. */
  function isExplained(property: string) {
    return explains(request, property);
  }

  /** The request supplies this document. */
  function isSupplied(document: string, index: number) {
    return suppliesSource(study, request, document, index);
  }

  const isComplete = explainedProperties.every(isExplained) && study.sources.every(isSupplied);

  return request.includes(study.question) && isComplete;
}

/**
 * Locate the private directory of the study.
 * @param project Main checkout of the project.
 * @returns A path beside the project, which exists only once the study is open.
 */
export function studyDirectory(project: string) {
  return join(dirname(project), "study");
}

/** Let the model write the default findings as they are. */
function writeDefault(findings: Findings) {
  return findings;
}

/** Play the agent of the study. The answer belongs to the site, so it survives a reconnect. */
export function controlledStudy() {
  let study: StudyRequest | undefined;
  let answer: StudyAnswer = writeDefault;

  /** Create the private directory beside the project and ask the question there. */
  function open(project: string): StudyRequest {
    const directory = studyDirectory(project);

    mkdirSync(directory, {
      mode: 0o700,
    });

    study = {
      question: "What must an operator compare by hand after a restore?",
      sources: [documents.recovery, documents.execution],
      directory,
    };

    return study;
  }

  /** Recognize a model request of the study by its private directory. */
  function belongsToStudy(body: string) {
    return study !== undefined && body.includes(`${study.directory}/`);
  }

  /**
   * Write the findings only if the request holds everything that an agent needs. The answer is asked
   * for at the moment of writing, so that it can also change the project.
   */
  function writeFindings(body: string): ModelCall | undefined {
    const openStudy = study;

    // The brief arrives as JSON text within JSON text, and nothing in it needs a backslash.
    const requestText = body.replaceAll("\\", "");

    const canAnswer = openStudy !== undefined && isAnswerable(openStudy, requestText);
    if (!canAnswer) {
      return undefined;
    }

    const path = findingsPath(openStudy, requestText);
    if (path === undefined) {
      return undefined;
    }

    const written = answer(defaultFindings());
    if (written === undefined) {
      return undefined;
    }

    return {
      name: "write",
      arguments: JSON.stringify({
        path,
        content: fileContent(written),
      }),
    };
  }

  return {
    open,
    belongsToStudy,
    writeFindings,

    /** Replace what the model writes in every later study. */
    answerStudy(next: StudyAnswer) {
      answer = next;
    },
  };
}
