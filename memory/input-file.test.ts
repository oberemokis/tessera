import { crc32, deflateSync } from "node:zlib";
import { Result } from "effect";
import { describe, expect, it } from "vitest";
import type { InputFacts, InputType } from "../core/input.ts";
import { inspectInput, type InputProblem } from "./input-file.ts";

/** 3,932,160 bytes, which is 5 MiB of base64. */
const imageLimit = 3_932_160;

/** 10 MiB. */
const pdfLimit = 10_485_760;

const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Encode an unsigned number in four big-endian bytes. */
function uint32(value: number) {
  const bytes = Buffer.alloc(4);

  bytes.writeUInt32BE(value);

  return bytes;
}

/** Frame PNG chunk data with its length, name and CRC. */
function chunk(name: string, data: Uint8Array) {
  const body = Buffer.concat([Buffer.from(name), data]);

  return Buffer.concat([uint32(data.length), body, uint32(crc32(body))]);
}

/** Describe an 8-bit grayscale picture without interlacing. */
function header(width: number, height: number) {
  return Buffer.concat([uint32(width), uint32(height), Buffer.from([8, 0, 0, 0, 0])]);
}

/** Compress black scanlines, each led by its filter byte. */
function pixels(width: number, height: number) {
  return deflateSync(Buffer.alloc((width + 1) * height));
}

/** Build a complete PNG of the given dimensions. */
function png({ width = 4, height = 3 } = {}) {
  return Buffer.concat([
    pngSignature,
    chunk("IHDR", header(width, height)),
    chunk("IDAT", pixels(width, height)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Build a PNG from the given chunks, so that a case can leave one out or spoil it. */
function pngOf(...chunks: Buffer[]) {
  return Buffer.concat([pngSignature, ...chunks]);
}

const pngHeader = chunk("IHDR", header(4, 3));

const pngData = chunk("IDAT", pixels(4, 3));

const pngEnd = chunk("IEND", Buffer.alloc(0));

/** Pad a PNG with a private ancillary chunk up to an exact size. */
function pngOfSize(size: number) {
  // A chunk adds 12 bytes of framing to its data.
  const padding = Buffer.alloc(size - png().length - 12);

  return pngOf(pngHeader, chunk("paDd", padding), pngData, pngEnd);
}

/** Change one byte of a copy. A negative position counts from the end. */
function flipped(bytes: Buffer, position: number) {
  const copy = Buffer.from(bytes);

  const index = position < 0 ? copy.length + position : position;

  copy.writeUInt8(copy.readUInt8(index) ^ 0xff, index);

  return copy;
}

/** Frame one JPEG segment. Its length counts itself but not the marker. */
function segment(marker: number, data: readonly number[]) {
  const length = data.length + 2;

  return Buffer.from([0xff, marker, length >> 8, length & 0xff, ...data]);
}

/** Describe a one-component frame: precision, height, width and the component. */
function frame(marker: number, width: number, height: number) {
  return segment(marker, [8, height >> 8, height & 0xff, width >> 8, width & 0xff, 1, 1, 0x11, 0]);
}

const jpegStart = Buffer.from([0xff, 0xd8]);

const jpegEnd = Buffer.from([0xff, 0xd9]);

const application = segment(0xe0, [0x4a, 0x46, 0x49, 0x46, 0, 1, 2, 0, 0, 1, 0, 1, 0, 0]);

// A Huffman table shares the C0-CF range with the frame headers but is not one.
const huffman = segment(0xc4, [0, ...Array<number>(16).fill(0)]);

// The scan header is followed by entropy data, here with one stuffed FF byte.
const scan = Buffer.concat([
  segment(0xda, [1, 1, 0, 0, 63, 0]),
  Buffer.from([0x12, 0xff, 0x00, 0x34]),
]);

/** Build a complete JPEG of the given dimensions, baseline unless another frame is named. */
function jpeg({ width = 4, height = 3, marker = 0xc0 } = {}) {
  return Buffer.concat([
    jpegStart,
    application,
    huffman,
    frame(marker, width, height),
    scan,
    jpegEnd,
  ]);
}

/** Extend a JPEG with zero bytes after its end marker up to an exact size. */
function jpegOfSize(size: number) {
  return Buffer.concat([jpeg(), Buffer.alloc(size - jpeg().length)]);
}

const pdfTrailer = "startxref\n9\n%%EOF\n";

/** Write one numbered PDF object. */
function pdfObject(number: number, dictionary: string) {
  return `${number} 0 obj\n<< ${dictionary} >>\nendobj\n`;
}

/** Write the header, catalog, page tree and the given number of pages. */
function pdfBody(pages: number, pageType = "/Type /Page") {
  const objects = [
    "%PDF-1.7\n",
    pdfObject(1, "/Type /Catalog /Pages 2 0 R"),
    pdfObject(2, `/Type /Pages /Count ${pages}`),
  ];

  for (let index = 0; index < pages; index += 1) {
    objects.push(pdfObject(index + 3, `${pageType} /Parent 2 0 R`));
  }

  return objects.join("");
}

/** Build a complete PDF. The extra text lands between the pages and the trailer. */
function pdf({ pages = 1, pageType = "/Type /Page", extra = "" } = {}) {
  return Buffer.from(`${pdfBody(pages, pageType)}${extra}${pdfTrailer}`);
}

/** Pad a PDF with one comment line up to an exact size. */
function pdfOfSize(size: number) {
  // The comment sign and its line break take two bytes.
  const padding = "x".repeat(size - pdf().length - 2);

  return pdf({
    extra: `%${padding}\n`,
  });
}

/** The inspection succeeded with exactly these facts and no other key. */
function expectFacts(observed: Result.Result<InputFacts, InputProblem>, expected: InputFacts) {
  expect(Result.getOrThrow(observed)).toStrictEqual(expected);
}

/** The inspection refused the bytes for this problem. */
function expectProblem(observed: Result.Result<InputFacts, InputProblem>, expected: InputProblem) {
  expect(Result.isFailure(observed) && observed.failure).toBe(expected);
}

/** One input that passes, with every fact that the inspection must report. */
type Accepted = {
  /** Name the row. */
  readonly input: string;
  /** Supply the bytes, whose length is the expected size. */
  readonly bytes: Buffer;
  /** Claim this type. */
  readonly type: typeof InputType.Type;
  /** Expect these facts besides type and size. */
  readonly facts: {
    /** Pixels across a picture. */
    readonly width?: number;
    /** Pixels down a picture. */
    readonly height?: number;
    /** Readable pages of a PDF. */
    readonly pages?: number;
  };
};

/** One input that is refused. */
type Refused = {
  /** Name the row. */
  readonly input: string;
  /** Supply the bytes. */
  readonly bytes: Buffer;
  /** Claim this type. */
  readonly type: typeof InputType.Type;
  /** Expect this problem. */
  readonly problem: InputProblem;
};

/** Inspect an accepted row and compare all its facts. */
function inspectsAccepted({ bytes, type, facts }: Accepted) {
  const observed = inspectInput(bytes, type);

  expectFacts(observed, {
    type,
    size: bytes.length,
    ...facts,
  });
}

/** Inspect a refused row and compare its problem. */
function inspectsRefused({ bytes, type, problem }: Refused) {
  const observed = inspectInput(bytes, type);

  expectProblem(observed, problem);
}

/** The dimensions of the default synthetic pictures. */
const small = {
  width: 4,
  height: 3,
};

const accepted: Accepted[] = [
  {
    input: "a PNG",
    bytes: png(),
    type: "image/png",
    facts: small,
  },
  {
    input: "a PNG with its image data in two chunks",
    bytes: pngOf(
      pngHeader,
      chunk("IDAT", pixels(4, 3).subarray(0, 3)),
      chunk("IDAT", pixels(4, 3).subarray(3)),
      pngEnd,
    ),
    type: "image/png",
    facts: small,
  },
  {
    input: "a JPEG",
    bytes: jpeg(),
    type: "image/jpeg",
    facts: small,
  },
  {
    input: "a progressive JPEG",
    bytes: jpeg({
      marker: 0xc2,
    }),
    type: "image/jpeg",
    facts: small,
  },
  {
    input: "a JPEG with bytes after its end marker",
    bytes: Buffer.concat([jpeg(), Buffer.from("phone data")]),
    type: "image/jpeg",
    facts: small,
  },
  {
    input: "a PNG of 2000 x 2000",
    bytes: png({
      width: 2000,
      height: 2000,
    }),
    type: "image/png",
    facts: {
      width: 2000,
      height: 2000,
    },
  },
  {
    input: "a JPEG of 2000 x 2000",
    bytes: jpeg({
      width: 2000,
      height: 2000,
    }),
    type: "image/jpeg",
    facts: {
      width: 2000,
      height: 2000,
    },
  },
  {
    input: "a PNG of exactly the size limit",
    bytes: pngOfSize(imageLimit),
    type: "image/png",
    facts: small,
  },
  {
    input: "a JPEG of exactly the size limit",
    bytes: jpegOfSize(imageLimit),
    type: "image/jpeg",
    facts: small,
  },
  {
    input: "a PDF of exactly the size limit",
    bytes: pdfOfSize(pdfLimit),
    type: "application/pdf",
    facts: {
      pages: 1,
    },
  },
  {
    input: "a PDF",
    bytes: pdf(),
    type: "application/pdf",
    facts: {
      pages: 1,
    },
  },
  {
    input: "a PDF with two readable pages",
    bytes: pdf({
      pages: 2,
    }),
    type: "application/pdf",
    facts: {
      pages: 2,
    },
  },
  {
    input: "a PDF with page types written without white space",
    bytes: pdf({
      pages: 2,
      pageType: "/Type/Page",
    }),
    type: "application/pdf",
    facts: {
      pages: 2,
    },
  },
  {
    input: "a PDF with page types broken across lines",
    bytes: pdf({
      pages: 2,
      pageType: "/Type \r\n\t/Page",
    }),
    type: "application/pdf",
    facts: {
      pages: 2,
    },
  },
  {
    input: "a PDF without a readable page, where /Pages is not a page",
    bytes: pdf({
      pages: 0,
    }),
    type: "application/pdf",
    facts: {},
  },
  {
    input: "a PDF where /PageLabel is not a page",
    bytes: pdf({
      extra: pdfObject(9, "/Type /PageLabel"),
    }),
    type: "application/pdf",
    facts: {
      pages: 1,
    },
  },
  {
    input: "a PDF with a short tail after %%EOF",
    bytes: Buffer.concat([pdf(), Buffer.from(" ".repeat(900))]),
    type: "application/pdf",
    facts: {
      pages: 1,
    },
  },
];

const wrongType: Refused[] = [
  {
    input: "empty bytes as PNG",
    bytes: Buffer.alloc(0),
    type: "image/png",
    problem: "Type",
  },
  {
    input: "empty bytes as JPEG",
    bytes: Buffer.alloc(0),
    type: "image/jpeg",
    problem: "Type",
  },
  {
    input: "empty bytes as PDF",
    bytes: Buffer.alloc(0),
    type: "application/pdf",
    problem: "Type",
  },
  {
    input: "text",
    bytes: Buffer.from("a short note"),
    type: "image/png",
    problem: "Type",
  },
  {
    input: "a PNG claimed as JPEG",
    bytes: png(),
    type: "image/jpeg",
    problem: "Type",
  },
  {
    input: "a JPEG claimed as PDF",
    bytes: jpeg(),
    type: "application/pdf",
    problem: "Type",
  },
  {
    input: "%PDF- after the first byte",
    bytes: Buffer.concat([Buffer.from(" "), pdf()]),
    type: "application/pdf",
    problem: "Type",
  },
  {
    input: "bytes of no known type at exactly the size limit",
    bytes: Buffer.alloc(imageLimit),
    type: "image/png",
    problem: "Type",
  },
];

const tooLarge: Refused[] = [
  {
    input: "a PNG one byte over the limit",
    bytes: pngOfSize(imageLimit + 1),
    type: "image/png",
    problem: "Size",
  },
  {
    input: "a JPEG one byte over the limit",
    bytes: jpegOfSize(imageLimit + 1),
    type: "image/jpeg",
    problem: "Size",
  },
  {
    input: "a PDF one byte over the limit",
    bytes: pdfOfSize(pdfLimit + 1),
    type: "application/pdf",
    problem: "Size",
  },
  {
    input: "bytes of no known type over the image limit",
    bytes: Buffer.alloc(imageLimit + 1),
    type: "image/png",
    problem: "Size",
  },
  {
    input: "bytes of no known type over the PDF limit",
    bytes: Buffer.alloc(pdfLimit + 1),
    type: "application/pdf",
    problem: "Size",
  },
];

const tooManyPixels: Refused[] = [
  {
    input: "a PNG 2001 wide",
    bytes: png({
      width: 2001,
    }),
    type: "image/png",
    problem: "Pixels",
  },
  {
    input: "a PNG 2001 high",
    bytes: png({
      height: 2001,
    }),
    type: "image/png",
    problem: "Pixels",
  },
  {
    input: "a JPEG 2001 wide",
    bytes: jpeg({
      width: 2001,
    }),
    type: "image/jpeg",
    problem: "Pixels",
  },
  {
    input: "a JPEG 2001 high",
    bytes: jpeg({
      height: 2001,
    }),
    type: "image/jpeg",
    problem: "Pixels",
  },
  {
    input: "a PNG 2001 wide before its image data are inflated",
    bytes: pngOf(
      chunk("IHDR", header(2001, 3)),
      chunk("IDAT", Buffer.from("not a deflate stream")),
      pngEnd,
    ),
    type: "image/png",
    problem: "Pixels",
  },
];

const encrypted: Refused[] = [
  {
    input: "a PDF with an encryption entry",
    bytes: pdf({
      extra: "trailer\n<< /Encrypt 5 0 R >>\n",
    }),
    type: "application/pdf",
    problem: "Encrypted",
  },
  {
    input: "a PDF that writes letters of the encryption entry as numbers",
    bytes: pdf({
      extra: "trailer\n<< /Encr#79p#74 5 0 R >>\n",
    }),
    type: "application/pdf",
    problem: "Encrypted",
  },
  {
    input: "a PDF that only mentions /Encrypt in a comment",
    bytes: pdf({
      extra: "% the name /Encrypt\n",
    }),
    type: "application/pdf",
    problem: "Encrypted",
  },
];

describe(
  "inspectInput",
  /** Judge the bytes of one input before they are stored. */
  function describeInspection() {
    it.each(accepted)("accepts $input with its facts", inspectsAccepted);

    it.each(wrongType)("refuses $input as Type", inspectsRefused);

    it.each(tooLarge)("refuses $input as Size", inspectsRefused);

    it.each(tooManyPixels)("refuses $input as Pixels", inspectsRefused);

    it.each(encrypted)("refuses $input as Encrypted", inspectsRefused);
  },
);

/** Describe a damaged PNG. Its accepted neighbour is the plain PNG. */
function damagedPng(input: string, bytes: Buffer): Refused {
  return {
    input,
    bytes,
    type: "image/png",
    problem: "Damaged",
  };
}

/** Describe a damaged JPEG. Its accepted neighbour is the plain JPEG. */
function damagedJpeg(input: string, bytes: Buffer): Refused {
  return {
    input,
    bytes,
    type: "image/jpeg",
    problem: "Damaged",
  };
}

/** Describe a damaged PDF. Its accepted neighbour is the plain PDF. */
function damagedPdf(input: string, content: string): Refused {
  return {
    input,
    bytes: Buffer.from(content),
    type: "application/pdf",
    problem: "Damaged",
  };
}

const damaged: Refused[] = [
  // The header chunk ends at byte 33; its last byte belongs to the CRC.
  damagedPng("a PNG with a wrong header CRC", flipped(png(), 32)),
  damagedPng("a PNG with a wrong end CRC", flipped(png(), -1)),
  damagedPng("a PNG cut in the middle", png().subarray(0, Math.floor(png().length / 2))),
  damagedPng("a PNG without image data", pngOf(pngHeader, pngEnd)),
  damagedPng(
    "a PNG with image data that do not inflate",
    pngOf(pngHeader, chunk("IDAT", Buffer.from("not a deflate stream")), pngEnd),
  ),
  damagedPng(
    "a PNG with image data that inflate over 64 MiB",
    pngOf(pngHeader, chunk("IDAT", deflateSync(Buffer.alloc(67_108_865))), pngEnd),
  ),
  damagedPng("a PNG with bytes after IEND", Buffer.concat([png(), Buffer.from([0])])),
  damagedPng("a PNG without IEND", pngOf(pngHeader, pngData)),
  damagedPng(
    "a PNG whose first chunk is not IHDR",
    pngOf(chunk("paDd", Buffer.alloc(1)), pngHeader, pngData, pngEnd),
  ),
  damagedPng(
    "a PNG with an IHDR of 14 bytes",
    pngOf(chunk("IHDR", Buffer.concat([header(4, 3), Buffer.from([0])])), pngData, pngEnd),
  ),
  // Structure is judged before the pixels.
  damagedPng(
    "a PNG 2001 wide with bytes after IEND",
    Buffer.concat([
      png({
        width: 2001,
      }),
      Buffer.from([0]),
    ]),
  ),
  damagedJpeg("a JPEG without an end marker", jpeg().subarray(0, -2)),
  damagedJpeg(
    "a JPEG 2001 wide without an end marker",
    jpeg({
      width: 2001,
    }).subarray(0, -2),
  ),
  damagedJpeg(
    "a JPEG with a segment that leaves the file",
    Buffer.concat([jpegStart, Buffer.from([0xff, 0xe0, 0xff, 0xff]), jpeg().subarray(2)]),
  ),
  damagedJpeg(
    "a JPEG of height 0",
    jpeg({
      height: 0,
    }),
  ),
  damagedJpeg("a JPEG without a frame header", Buffer.concat([jpegStart, scan, jpegEnd])),
  damagedJpeg("a JPEG without a scan", Buffer.concat([jpegStart, frame(0xc0, 4, 3), jpegEnd])),
  damagedPdf("a PDF without %%EOF", `${pdfBody(1)}startxref\n9\n`),
  damagedPdf("a PDF without startxref", `${pdfBody(1)}%%EOF\n`),
  damagedPdf("a PDF with %%EOF far from its end", `${pdfBody(1)}${pdfTrailer}${" ".repeat(1024)}`),
  damagedPdf(
    "a PDF with startxref far from its end",
    `${pdfBody(1)}startxref\n9\n%${"x".repeat(1024)}\n%%EOF\n`,
  ),
  // The end of the file is judged before the encryption entry.
  damagedPdf("an encrypted PDF without %%EOF", `${pdfBody(1)}/Encrypt 5 0 R\nstartxref\n9\n`),
];

describe(
  "inspectInput of damaged bytes",
  /** A broken structure is refused before it is stored. */
  function describeDamage() {
    it.each(damaged)("refuses $input as Damaged", inspectsRefused);
  },
);
