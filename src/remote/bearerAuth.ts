import { timingSafeEqual } from "node:crypto";

// Preserve exact JS string equality, including lone surrogates, while comparing
// equal-length headers in constant time. UTF-8 would collapse distinct surrogates.
export function isAuthorizedBearer(header: string | undefined, token: string): boolean {
  const received = Buffer.from(header ?? "", "utf16le");
  const expected = Buffer.from(`Bearer ${token}`, "utf16le");
  if (received.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(received, expected);
}
