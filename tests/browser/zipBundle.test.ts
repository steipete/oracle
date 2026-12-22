import { describe, expect, test } from "vitest";
import { createStoredZip } from "../../src/browser/zipBundle.js";

import { readStoredZip } from "./readStoredZip.js";

const ZIP_DOS_DATE_1980_01_01 = 0x0021;

describe("createStoredZip", () => {
  test("writes the standard CRC-32 check value in both headers", () => {
    const zip = createStoredZip([{ path: "digits.txt", content: "123456789" }]);
    expect(readStoredZip(zip)[0]?.crc32).toBe(0xcbf43926);
  });

  test("creates a readable stored ZIP with text and binary entries", () => {
    const zip = createStoredZip([
      { path: "src/a.ts", content: "alpha" },
      { path: "assets/logo.bin", content: Buffer.from([0, 1, 2, 255]) },
    ]);

    const entries = readStoredZip(zip);
    expect(entries.map((entry) => entry.name)).toEqual(["src/a.ts", "assets/logo.bin"]);
    expect(entries[0]?.content.toString("utf8")).toBe("alpha");
    expect(Array.from(entries[1]?.content ?? [])).toEqual([0, 1, 2, 255]);
    entries.forEach((entry) => {
      expect(entry.localDate).toBe(ZIP_DOS_DATE_1980_01_01);
      expect(entry.centralDate).toBe(ZIP_DOS_DATE_1980_01_01);
    });
  });

  test("normalizes unsafe paths and preserves unique names", () => {
    const zip = createStoredZip([
      { path: "../secret.txt", content: "secret" },
      { path: "/abs/file.txt", content: "absolute" },
      { path: "C:\\repo\\same.txt", content: "windows" },
      { path: "C:/repo/same.txt", content: "duplicate" },
    ]);

    expect(readStoredZip(zip).map((entry) => entry.name)).toEqual([
      "secret.txt",
      "abs/file.txt",
      "repo/same.txt",
      "repo/same-2.txt",
    ]);
  });

  test("rejects ZIP32 entry count overflow", () => {
    const entries = Array.from({ length: 0x10000 }, (_, index) => ({
      path: `file-${index}.txt`,
      content: "",
    }));

    expect(() => createStoredZip(entries)).toThrow(/too many files/i);
  });

  test("rejects file names that cannot fit in ZIP16 headers", () => {
    const tooLongName = `${"a".repeat(0x10000)}.txt`;

    expect(() => createStoredZip([{ path: tooLongName, content: "" }])).toThrow(
      /file name exceeds ZIP16/i,
    );
  });
});
