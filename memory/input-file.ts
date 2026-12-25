import { crc32, inflateSync } from "node:zlib";
import { Result } from "effect";
import { type InputFacts, InputType, inputSizeLimits } from "../core/input.ts";

/** Explain why the bytes cannot become an input. */
export type InputProblem =
  /** The bytes do not start like the claimed type. */
  | "Type"
  /** The file is larger than its type allows. */
  | "Size"
  /** The picture is wider or higher than a side may be. */
  | "Pixels"
  /** The document names an encryption entry, so a model may be unable to read it. */
  | "Encrypted"
  /** The structure is incomplete or contradicts itself. */
  | "Damaged";

/** Refuse a longer side, because the service would scale the picture and change its bytes. */
const sideLimit = 2000;

/** Stop a decompression bomb at 64 MiB. The largest allowed picture needs about 32 MB. */
const inflationLimit = 67_108_864;

/** Look for the end of a document in this many last bytes, because writers may add a short tail. */
const pdfTailLength = 1024;

/** The pixels of a picture. */
type Dimensions = {
  /** Count the pixels across. */
  readonly width: number;

  /** Count the pixels down. */
  readonly height: number;
};

/** The facts that only the structure of a type reveals. */
type Details = Omit<
  InputFacts,
  /** The caller already knows the claimed type. */
  | "type"
  /** The length of the bytes gives the size. */
  | "size"
>;

/** The picture has no pixels, which no real file claims. */
function hasEmptySide({ width, height }: Dimensions) {
  return width === 0 || height === 0;
}

/** At least one side is over the limit. */
function exceedsSideLimit({ width, height }: Dimensions) {
  return width > sideLimit || height > sideLimit;
}

/** Accept the dimensions of a picture whose structure is sound. */
function judgeDimensions(dimensions: Dimensions): Result.Result<Dimensions, InputProblem> {
  if (hasEmptySide(dimensions)) {
    return Result.fail("Damaged");
  }

  if (exceedsSideLimit(dimensions)) {
    return Result.fail("Pixels");
  }

  return Result.succeed(dimensions);
}

/** The bytes that every PNG starts with. */
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A PNG chunk states its length in four bytes. */
const chunkLengthSize = 4;

/** A PNG chunk has a name of four letters after its length. */
const chunkNameSize = 4;

/** A PNG chunk ends with a checksum of four bytes over its name and data. */
const chunkCrcSize = 4;

/** The header of a PNG has exactly this many bytes. */
const pngHeaderSize = 13;

/** Locate one PNG chunk. Positions instead of copies keep many tiny chunks cheap. */
type PngChunk = {
  /** Name the chunk with its four letters. */
  readonly name: string;

  /** Point to the first byte of its data. */
  readonly start: number;

  /** Point behind the last byte of its data, where the checksum starts. */
  readonly end: number;
};

/** The checksum behind the data matches the name and the data. */
function hasValidCrc(file: Buffer, nameStart: number, end: number) {
  return crc32(file.subarray(nameStart, end)) === file.readUInt32BE(end);
}

/** Read the chunk at a position, or nothing when it leaves the file or has a wrong checksum. */
function readPngChunk(file: Buffer, position: number): PngChunk | undefined {
  const nameStart = position + chunkLengthSize;

  const start = nameStart + chunkNameSize;

  // The length may be read only when the framing of an empty chunk is inside the file.
  if (start + chunkCrcSize > file.length) {
    return undefined;
  }

  const end = start + file.readUInt32BE(position);

  if (end + chunkCrcSize > file.length) {
    return undefined;
  }

  if (!hasValidCrc(file, nameStart, end)) {
    return undefined;
  }

  return {
    name: file.toString("latin1", nameStart, start),
    start,
    end,
  };
}

/** Read every chunk up to the end of the file. One damaged chunk makes the list empty. */
function readPngChunks(file: Buffer): readonly PngChunk[] {
  const chunks: PngChunk[] = [];

  let position = pngSignature.length;

  while (position < file.length) {
    const chunk = readPngChunk(file, position);

    if (!chunk) {
      return [];
    }

    chunks.push(chunk);

    position = chunk.end + chunkCrcSize;
  }

  return chunks;
}

/** Read the name that gives a chunk its place in the order. */
function chunkName(chunk: PngChunk) {
  return chunk.name;
}

/** The only header is first, there is image data, and the only end chunk is last. */
function hasPngOrder(chunks: readonly PngChunk[]) {
  const names = chunks.map(chunkName);

  // Searching from the end also refuses a second header, which could state other dimensions.
  const startsWithOnlyHeader = names.lastIndexOf("IHDR") === 0;

  const endsWithOnlyEnd = names.indexOf("IEND") === names.length - 1;

  return startsWithOnlyHeader && names.includes("IDAT") && endsWithOnlyEnd;
}

/** Read the dimensions from the header chunk, or nothing when it has another length. */
function readPngDimensions(file: Buffer, { start, end }: PngChunk): Dimensions | undefined {
  if (end - start !== pngHeaderSize) {
    return undefined;
  }

  return {
    width: file.readUInt32BE(start),
    height: file.readUInt32BE(start + 4),
  };
}

/** Join the image data, which a PNG may split over any number of chunks. */
function joinImageData(file: Buffer, chunks: readonly PngChunk[]) {
  /** The chunk carries a piece of the compressed picture. */
  function isImageData({ name }: PngChunk) {
    return name === "IDAT";
  }

  /** View the data of a chunk without its framing. */
  function chunkData({ start, end }: PngChunk) {
    return file.subarray(start, end);
  }

  return Buffer.concat(chunks.filter(isImageData).map(chunkData));
}

/** The compressed data is whole and stays within the limit. The pixels themselves are discarded. */
function inflates(data: Buffer) {
  try {
    inflateSync(data, {
      maxOutputLength: inflationLimit,
    });

    return true;
  } catch {
    // Every failure means the same refusal, and its message must not leave this module.
    return false;
  }
}

/** Judge a PNG in the order structure, pixels, image data. */
function inspectPng(file: Buffer): Result.Result<Dimensions, InputProblem> {
  const chunks = readPngChunks(file);

  const [header] = chunks;

  if (!header) {
    return Result.fail("Damaged");
  }

  if (!hasPngOrder(chunks)) {
    return Result.fail("Damaged");
  }

  const stated = readPngDimensions(file, header);

  if (!stated) {
    return Result.fail("Damaged");
  }

  const dimensions = judgeDimensions(stated);

  if (Result.isFailure(dimensions)) {
    return dimensions;
  }

  // The dimensions come first, so that an oversized picture is refused without any inflation.
  if (!inflates(joinImageData(file, chunks))) {
    return Result.fail("Damaged");
  }

  return dimensions;
}

/** The start marker and the first byte of the next marker, which every JPEG begins with. */
const jpegSignature = Buffer.from([0xff, 0xd8, 0xff]);

/** The first segment follows the two bytes of the start marker. */
const firstSegment = 2;

/** Every JPEG marker is this byte and a code. The byte may be repeated as a filler. */
const markerPrefix = 0xff;

/** A marker takes two bytes. */
const markerSize = 2;

/** The length of a JPEG segment takes two bytes and counts itself. */
const segmentLengthSize = 2;

/** The code of the segment that starts the compressed picture. */
const scanCode = 0xda;

/** The marker that ends the picture. The compressed data never contains it. */
const jpegEnd = Buffer.from([0xff, 0xd9]);

/** The codes between C0 and CF that hold tables or are reserved instead of describing a frame. */
const otherFrameRangeCodes: ReadonlySet<number> = new Set([0xc4, 0xc8, 0xcc]);

/** A frame states its precision in one byte, then its height and its width in two bytes each. */
const frameSizeEnd = 5;

/** Locate one JPEG segment. Positions instead of copies keep many tiny segments cheap. */
type JpegSegment = {
  /** Tell the kind of the segment by the second byte of its marker. */
  readonly code: number;

  /** Point to the first byte of its data. */
  readonly start: number;

  /** Point behind the last byte of its data. */
  readonly end: number;
};

/** The code starts a segment with a length, unlike a restart, start, end or stuffed marker. */
function hasSegmentLength(code: number) {
  const isStandalone = code >= 0xd0 && code <= 0xd9;

  return code > 0x01 && !isStandalone;
}

/** Skip the filler bytes that may stand before a marker. */
function skipFillers(file: Buffer, start: number) {
  let position = start;

  /** Another prefix follows this one, so this one is a filler. */
  function isFiller() {
    return file[position] === markerPrefix && file[position + 1] === markerPrefix;
  }

  while (isFiller()) {
    position += 1;
  }

  return position;
}

/** Read the segment at a position, or nothing when it is not a segment inside the file. */
function readJpegSegment(file: Buffer, position: number): JpegSegment | undefined {
  const lengthStart = position + markerSize;

  const start = lengthStart + segmentLengthSize;

  // The marker and the length may be read only when both are inside the file.
  if (start > file.length) {
    return undefined;
  }

  const code = file.readUInt8(position + 1);

  /** The bytes at the position are the marker of a segment that states its length. */
  function startsSegment() {
    return file.readUInt8(position) === markerPrefix && hasSegmentLength(code);
  }

  if (!startsSegment()) {
    return undefined;
  }

  const end = lengthStart + file.readUInt16BE(lengthStart);

  /** The segment contains its own length and ends inside the file. */
  function staysInFile() {
    return end >= start && end <= file.length;
  }

  if (!staysInFile()) {
    return undefined;
  }

  return {
    code,
    start,
    end,
  };
}

/** Read the segments up to and including the first scan. A walk that breaks before it is empty. */
function readSegmentsToScan(file: Buffer): readonly JpegSegment[] {
  const segments: JpegSegment[] = [];

  let position = firstSegment;

  while (position < file.length) {
    const segment = readJpegSegment(file, skipFillers(file, position));

    if (!segment) {
      return [];
    }

    segments.push(segment);

    if (segment.code === scanCode) {
      return segments;
    }

    position = segment.end;
  }

  return [];
}

/** The segment describes the picture, whatever its compression. */
function isFrame({ code }: JpegSegment) {
  const isInFrameRange = code >= 0xc0 && code <= 0xcf;

  return isInFrameRange && !otherFrameRangeCodes.has(code);
}

/** Read the dimensions from the only frame before the scan, or nothing without exactly one. */
function readJpegDimensions(
  file: Buffer,
  segments: readonly JpegSegment[],
): Dimensions | undefined {
  const [frame, secondFrame] = segments.filter(isFrame);

  // A second frame could state other dimensions than the ones that are judged.
  if (secondFrame) {
    return undefined;
  }

  if (!frame) {
    return undefined;
  }

  if (frame.end - frame.start < frameSizeEnd) {
    return undefined;
  }

  return {
    height: file.readUInt16BE(frame.start + 1),
    width: file.readUInt16BE(frame.start + 3),
  };
}

/** Judge a JPEG in the order structure, pixels. Bytes after the end marker are allowed. */
function inspectJpeg(file: Buffer): Result.Result<Dimensions, InputProblem> {
  const segments = readSegmentsToScan(file);

  const scan = segments.at(-1);

  if (!scan) {
    return Result.fail("Damaged");
  }

  if (!file.includes(jpegEnd, scan.end)) {
    return Result.fail("Damaged");
  }

  const dimensions = readJpegDimensions(file, segments);

  if (!dimensions) {
    return Result.fail("Damaged");
  }

  return judgeDimensions(dimensions);
}

/** The header that every PDF must have at its first byte. */
const pdfSignature = Buffer.from("%PDF-");

/** The key that gives a PDF object its type. */
const typeKey = Buffer.from("/Type");

/** The type of one page. The page tree has the longer name /Pages. */
const pageName = Buffer.from("/Page");

/** The bytes that a PDF treats as white space. */
const whiteSpace: ReadonlySet<number> = new Set(Buffer.from("\0\t\n\f\r "));

/** The bytes that end a PDF name: white space and the delimiters. */
const nameEnds: ReadonlySet<number> = new Set(Buffer.from("\0\t\n\f\r ()<>[]{}/%"));

/** The name /Encrypt, where a PDF may write each letter as `#` and its two hexadecimal digits. */
const encryptionName = /\/(?:E|#45)(?:n|#6e)(?:c|#63)(?:r|#72)(?:y|#79)(?:p|#70)(?:t|#74)/iu;

/** The document names an encryption entry in any spelling that a reader would resolve. */
function namesEncryption(file: Buffer) {
  // One character for each byte keeps every byte sequence searchable.
  return encryptionName.test(file.toString("latin1"));
}

/** The last bytes hold the pointer to the object table and the end marker. */
function hasPdfEnd(file: Buffer) {
  const tail = file.subarray(-pdfTailLength);

  return tail.includes("startxref") && tail.includes("%%EOF");
}

/** Find the first byte after any white space. The end of the file ends it too. */
function skipWhiteSpace(file: Buffer, start: number) {
  let position = start;

  /** The current byte is white space inside the file. */
  function isAtWhiteSpace() {
    const byte = file[position];

    return byte !== undefined && whiteSpace.has(byte);
  }

  while (isAtWhiteSpace()) {
    position += 1;
  }

  return position;
}

/** The name at a position is exactly /Page, not a longer one such as /Pages or /PageLabel. */
function isPageName(file: Buffer, start: number) {
  const end = start + pageName.length;

  const next = file[end];

  const endsHere = next === undefined || nameEnds.has(next);

  return endsHere && file.subarray(start, end).equals(pageName);
}

/** Count the page objects that are not compressed. Every byte is visited a fixed number of times. */
function countPages(file: Buffer) {
  let pages = 0;

  let position = file.indexOf(typeKey);

  while (position !== -1) {
    const value = skipWhiteSpace(file, position + typeKey.length);

    if (isPageName(file, value)) {
      pages += 1;
    }

    // Continue behind the white space, so that long runs of it are never read again.
    position = file.indexOf(typeKey, value);
  }

  return pages;
}

/** Report the pages only when at least one is readable, because zero would look like a fact. */
function pdfDetails(file: Buffer): Details {
  const pages = countPages(file);

  if (pages === 0) {
    return {};
  }

  return {
    pages,
  };
}

/** Judge a PDF in the order structure, encryption. */
function inspectPdf(file: Buffer): Result.Result<Details, InputProblem> {
  if (!hasPdfEnd(file)) {
    return Result.fail("Damaged");
  }

  // The name may be harmless text, but a false alarm only costs the developer a refusal.
  if (namesEncryption(file)) {
    return Result.fail("Encrypted");
  }

  return Result.succeed(pdfDetails(file));
}

/** Everything that differs between the media types. */
type Format = {
  /** Supply the first bytes of every file of this type. */
  readonly signature: Buffer;

  /** Judge the structure of a file that has the signature. */
  readonly inspect: (file: Buffer) => Result.Result<Details, InputProblem>;
};

/** Describe each media type that a stage may receive. */
const formats: Readonly<Record<InputType, Format>> = {
  "image/png": {
    signature: pngSignature,
    inspect: inspectPng,
  },
  "image/jpeg": {
    signature: jpegSignature,
    inspect: inspectJpeg,
  },
  "application/pdf": {
    signature: pdfSignature,
    inspect: inspectPdf,
  },
};

/** The bytes start with the signature. No two signatures can fit one file. */
function hasSignature(bytes: Uint8Array, signature: Buffer) {
  return signature.equals(bytes.subarray(0, signature.length));
}

/**
 * Name the media type that the first bytes have, for stored bytes whose type nobody claims.
 * @param bytes Untrusted content, of which only the first bytes are read.
 * @returns The type to inspect the bytes as, or nothing when they start like no accepted type.
 */
export function detectInputType(bytes: Uint8Array): InputType | undefined {
  /** The bytes start like a file of this type. */
  function startsLike(type: InputType) {
    return hasSignature(bytes, formats[type].signature);
  }

  return InputType.literals.find(startsLike);
}

/**
 * Judge the bytes of one input before anything stores or sends them.
 * @param bytes Untrusted content. No part of it reaches the result.
 * @param claimed The media type that the caller expects the bytes to have.
 * @returns The facts of a sound file, or the first problem in the order size, type, structure, pixels.
 */
export function inspectInput(
  bytes: Uint8Array,
  claimed: InputType,
): Result.Result<InputFacts, InputProblem> {
  const { signature, inspect } = formats[claimed];

  // The size comes first, so that no other check has to read more than the limit.
  if (bytes.length > inputSizeLimits[claimed]) {
    return Result.fail("Size");
  }

  // The view shares the memory of the caller instead of copying up to 10 MiB.
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  if (!hasSignature(file, signature)) {
    return Result.fail("Type");
  }

  /** Add the facts that are known without the structure. */
  function completeFacts(details: Details): InputFacts {
    return {
      type: claimed,
      size: bytes.length,
      ...details,
    };
  }

  return Result.map(inspect(file), completeFacts);
}
