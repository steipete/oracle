import { afterEach, expect, it, vi } from "vitest";
import { fetchGeminiAccessToken } from "../../src/gemini-web/client.js";

afterEach(() => {
  vi.restoreAllMocks();
});

it("rejects the Google sign-in page even though it carries a token", async () => {
  const response = new Response('<html>"SNlM0e":"signin-page-token"</html>', { status: 200 });
  Object.defineProperty(response, "url", {
    value: "https://accounts.google.com/v3/signin/identifier",
  });
  vi.spyOn(globalThis, "fetch").mockResolvedValue(response);

  await expect(fetchGeminiAccessToken({ "__Secure-1PSID": "psid" })).rejects.toThrow(
    /redirected to Google sign-in/,
  );
});

it("sends OSID to Gemini itself", async () => {
  const fetchMock = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response('<html>"SNlM0e":"token"</html>', { status: 200 }));

  await fetchGeminiAccessToken({ "__Secure-1PSID": "psid", OSID: "gemini-only" });

  expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({
    cookie: "__Secure-1PSID=psid; OSID=gemini-only",
  });
});
