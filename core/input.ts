import { Result, Schema as S } from "effect";
import { ArtifactReference } from "./vocabulary.ts";

/** Use the identifier schemas that name every other stored artifact. */
const { ownerId, digest } = ArtifactReference.fields;

/** Bound the inputs of one stage, because each of them is read again before every submission. */
const inputCountLimit = 8;

/** Allow 20 MiB together. Above 25 MiB the measured service drops the oldest image. */
const totalSizeLimit = 20_971_520;

/** Supply an integer greater than zero. */
const count = S.Int.check(S.isGreaterThan(0));

/** The media types that a stage may receive. */
export const InputType = S.Literals([
  /** A lossless picture, such as a screenshot. */
  "image/png",
  /** A photo. */
  "image/jpeg",
  /** A document with pages. */
  "application/pdf",
]);

/** Receive one media type that a stage may receive. */
export type InputType = typeof InputType.Type;

/** Keep a picture within 5 MiB after its base64 encoding, which adds a third: 3,932,160 bytes. */
const imageSizeLimit = 3_932_160;

/** Let two of the largest documents fit the 20 MiB of one manifest: 10 MiB. */
const pdfSizeLimit = 10_485_760;

/** Limit the size of one file in bytes. The client that reads it and the service share the limits. */
export const inputSizeLimits: Readonly<Record<InputType, number>> = {
  "image/png": imageSizeLimit,
  "image/jpeg": imageSizeLimit,
  "application/pdf": pdfSizeLimit,
};

/** Separate the parts of a reference. The artifact schema judges the owner and the digest. */
const referenceForm = /^(?<owner>[^/]+)\/(?<content>[^:]+):(?<mode>required|optional)$/u;

/** Judge the two parts of a reference that name the stored artifact. */
const decodeArtifact = S.decodeUnknownResult(ArtifactReference);

/** Read the three fields of a reference, or nothing when the text has another form. */
function readReference(text: string) {
  const parts = referenceForm.exec(text)?.groups;

  const artifact = decodeArtifact({
    ownerId: parts?.owner,
    digest: parts?.content,
  });

  if (Result.isFailure(artifact)) {
    return undefined;
  }

  return {
    ownerId: artifact.success.ownerId,
    digest: artifact.success.digest,
    required: parts?.mode === "required",
  };
}

/** The text is exactly one reference, without white space around it. */
function isReference(text: string) {
  return readReference(text) !== undefined;
}

/** Name one input on the wire as `<ownerId>/<sha256>:required` or `<ownerId>/<sha256>:optional`. */
export const InputReference = S.String.check(S.makeFilter(isReference));

/**
 * Split a decoded reference into its fields.
 * @param text A value that InputReference accepted. Any other text is a defect and throws.
 * @returns The owner, the digest of the content and whether the stage requires it.
 */
export function parseReference(text: typeof InputReference.Type) {
  const reference = readReference(text);

  // The message leaves the text out, because a caller could log it.
  if (!reference) {
    throw new TypeError("The input reference was not decoded");
  }

  return reference;
}

/** No value appears twice in the list. */
function areDistinct(values: readonly unknown[]) {
  return new Set(values).size === values.length;
}

/** Read the digest alone, so that another owner or mode does not make the content distinct. */
function referencedDigest(text: string) {
  return readReference(text)?.digest;
}

/** Refuse the same content twice, whoever owns it. */
function referencesDistinctContent(references: readonly string[]) {
  return areDistinct(references.map(referencedDigest));
}

/** Supply 1 to 8 references to distinct content. Their order is the order of delivery. */
export const InputReferences = S.Array(InputReference).check(
  S.isMinLength(1),
  S.isMaxLength(inputCountLimit),
  S.makeFilter(referencesDistinctContent),
);

/** What an inspection of the bytes found. */
export type InputFacts = {
  /** Name the media type that the bytes have. */
  readonly type: InputType;

  /** Count the bytes. */
  readonly size: number;

  /** Count the pixels across a picture. A document has no width. */
  readonly width?: number;

  /** Count the pixels down a picture. A document has no height. */
  readonly height?: number;

  /** Count the readable pages of a document. An absent key means that none was readable. */
  readonly pages?: number;
};

/** One frozen input. */
export const ManifestEntry = S.Struct({
  /** Identify the actor who owns the artifact, even when another actor starts the run. */
  ownerId,

  /** Identify the bytes by their lowercase SHA-256 digest. */
  digest,

  /** Block the stage when this input cannot be sent. An optional input is left out instead. */
  required: S.Boolean,

  /** Name the media type that the inspection found. */
  type: InputType,

  /** Supply the number of bytes. */
  size: count,

  /** Supply the pixels across a picture. */
  width: S.optionalKey(count),

  /** Supply the pixels down a picture. */
  height: S.optionalKey(count),

  /** Supply the readable pages of a document. An absent key means that none was readable. */
  pages: S.optionalKey(count),
});

/** Receive one frozen input. */
export type ManifestEntry = typeof ManifestEntry.Type;

/** Read the digest that identifies the content of an entry. */
function entryDigest(entry: ManifestEntry) {
  return entry.digest;
}

/** Refuse the same content twice, whoever owns it. */
function holdsDistinctContent(entries: readonly ManifestEntry[]) {
  return areDistinct(entries.map(entryDigest));
}

/** Add the bytes of one entry to the sum of the earlier ones. */
function addSize(total: number, { size }: ManifestEntry) {
  return total + size;
}

/**
 * The entries together stay within the total limit. A start asks this before it builds a manifest,
 * because a list that is too large is a conflict for the caller and not a defect.
 */
export function fitsTotalSize(entries: readonly ManifestEntry[]) {
  return entries.reduce(addSize, 0) <= totalSizeLimit;
}

/** Freeze 1 to 8 inputs with distinct content, at most 20 MiB together, in the order of delivery. */
export const Manifest = S.Array(ManifestEntry).check(
  S.isMinLength(1),
  S.isMaxLength(inputCountLimit),
  S.makeFilter(holdsDistinctContent),
  S.makeFilter(fitsTotalSize),
);

/** Explain why an input is not sent. */
const omissionReason = S.Literals([
  /** The selected route does not take this media type. */
  "UnsupportedType",
  /** The input does not fit what the text and the other inputs leave of the window. */
  "Budget",
  /** The content cannot be read any more: its access was revoked or it was collected. */
  "Unavailable",
]);

/** Receive the reason why an input is not sent. */
export type OmissionReason = typeof omissionReason.Type;

/** Name one input that is not sent. */
const refusedInput = S.Struct({
  /** Identify the content that is not sent. */
  digest,
  /** Explain why it is not sent. */
  reason: omissionReason,
});

/** The selection for one submission. Only an empty `missing` permits sending. */
export const Delivery = S.Struct({
  /** List the inputs to send in the order of the manifest. */
  sent: S.Array(
    S.Struct({
      /** Identify the content to send. */
      digest,
      /** Name its media type. */
      type: InputType,
    }),
  ),

  /** List the optional inputs that are left out, in the order of the manifest. */
  omitted: S.Array(refusedInput),

  /** List the required inputs that block the submission. Then `sent` is empty. */
  missing: S.Array(refusedInput),
});

/** Receive the selection for one submission. */
export type Delivery = typeof Delivery.Type;

/** Name one media part that a service was given or kept. */
export type Part = {
  /** Identify the bytes by their lowercase SHA-256 digest. */
  readonly digest: string;

  /** Name the media type as the service reports it, which can be an unknown one. */
  readonly type: string;
};

/** Accept only the same types and digests in the same order, with nothing missing or added. */
export function matchesParts(expected: readonly Part[], kept: readonly Part[]) {
  /** The service kept this part at the same position. */
  function isKeptInPlace({ digest: expectedDigest, type }: Part, index: number) {
    const part = kept[index];

    return part?.digest === expectedDigest && part.type === type;
  }

  // The comparison by position cannot see a part that was added at the end.
  return expected.length === kept.length && expected.every(isKeptInPlace);
}
