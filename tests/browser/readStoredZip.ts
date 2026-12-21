import { crc32 as computeCrc32 } from "node:zlib";
import { expect } from "vitest";

const LOCAL_FILE_HEADER = 0x04034b50;
const CENTRAL_DIRECTORY_HEADER = 0x02014b50;
const END_OF_CENTRAL_DIRECTORY = 0x06054b50;

interface ParsedZipEntry {
  name: string;
  content: Buffer;
  crc32: number;
  localDate: number;
  centralDate: number;
}

function findEndOfCentralDirectory(zip: Buffer): number {
  for (let offset = zip.length - 22; offset >= 0; offset -= 1) {
    if (zip.readUInt32LE(offset) === END_OF_CENTRAL_DIRECTORY) {
      return offset;
    }
  }
  throw new Error("End of central directory not found.");
}

export function readStoredZip(zip: Buffer): ParsedZipEntry[] {
  const eocdOffset = findEndOfCentralDirectory(zip);
  const entryCount = zip.readUInt16LE(eocdOffset + 10);
  const centralOffset = zip.readUInt32LE(eocdOffset + 16);
  const entries: ParsedZipEntry[] = [];
  let centralCursor = centralOffset;

  for (let index = 0; index < entryCount; index += 1) {
    expect(zip.readUInt32LE(centralCursor)).toBe(CENTRAL_DIRECTORY_HEADER);
    const method = zip.readUInt16LE(centralCursor + 10);
    const centralDate = zip.readUInt16LE(centralCursor + 14);
    const crc32 = zip.readUInt32LE(centralCursor + 16);
    const compressedSize = zip.readUInt32LE(centralCursor + 20);
    const uncompressedSize = zip.readUInt32LE(centralCursor + 24);
    const nameLength = zip.readUInt16LE(centralCursor + 28);
    const extraLength = zip.readUInt16LE(centralCursor + 30);
    const commentLength = zip.readUInt16LE(centralCursor + 32);
    const localOffset = zip.readUInt32LE(centralCursor + 42);
    const nameStart = centralCursor + 46;
    const name = zip.subarray(nameStart, nameStart + nameLength).toString("utf8");

    expect(method).toBe(0);
    expect(compressedSize).toBe(uncompressedSize);
    expect(zip.readUInt32LE(localOffset)).toBe(LOCAL_FILE_HEADER);
    expect(zip.readUInt16LE(localOffset + 8)).toBe(0);
    const localDate = zip.readUInt16LE(localOffset + 12);
    const localNameLength = zip.readUInt16LE(localOffset + 26);
    const localExtraLength = zip.readUInt16LE(localOffset + 28);
    expect(
      zip.subarray(localOffset + 30, localOffset + 30 + localNameLength).toString("utf8"),
    ).toBe(name);
    const contentStart = localOffset + 30 + localNameLength + localExtraLength;
    const content = zip.subarray(contentStart, contentStart + uncompressedSize);
    expect(zip.readUInt32LE(localOffset + 14)).toBe(crc32);
    expect(computeCrc32(content)).toBe(crc32);
    entries.push({ name, content, crc32, localDate, centralDate });

    centralCursor = nameStart + nameLength + extraLength + commentLength;
  }

  expect(centralCursor).toBe(eocdOffset);
  return entries;
}
