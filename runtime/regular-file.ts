import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

/** The largest file that is read, in bytes. */
const sizeLimit = 1024 * 1024;

/** Return the announced size in bytes. Refuse anything but a regular file within the limit. */
function announcedSize(descriptor: number) {
  const info = fstatSync(descriptor);

  if (!info.isFile()) {
    throw new Error("Not a regular file");
  }

  if (info.size > sizeLimit) {
    throw new Error("Oversized file");
  }

  return info.size;
}

/** Read until the buffer is full or the file ends, and return the number of bytes. */
function fillBuffer(descriptor: number, buffer: Buffer) {
  let length = 0;

  while (length < buffer.length) {
    const count = readSync(descriptor, buffer, length, buffer.length - length, null);

    if (count === 0) {
      return length;
    }

    length += count;
  }

  return length;
}

/** Read the bytes of an open file, and refuse a file that is longer than it announced. */
function readAnnounced(descriptor: number) {
  const size = announcedSize(descriptor);

  // The spare byte shows that a file has grown, without reading the rest of it.
  const buffer = Buffer.alloc(size + 1);

  const length = fillBuffer(descriptor, buffer);

  if (length > size) {
    throw new Error("File longer than announced");
  }

  return buffer.subarray(0, length);
}

/**
 * Read a whole regular file of at most 1 MiB. It cannot wait for a pipe or read without an end.
 * It follows links, because OpenCode does.
 * @param path Path of the file.
 * @returns The exact bytes.
 * @throws The unchanged system failure, for example `ENOENT`, which can name the path. Any other
 * refusal is an `Error` without the path.
 */
export function readRegularFile(path: string): Buffer {
  // Opening a named pipe without this flag waits for a writer.
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);

  try {
    return readAnnounced(descriptor);
  } finally {
    closeSync(descriptor);
  }
}
