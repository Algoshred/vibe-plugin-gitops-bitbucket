import { afterEach, describe, expect, test, mock } from "bun:test";

import { BitbucketProvider } from "../src/provider.js";

function setupMockFetch(
  handler: (url: string) => { status?: number; body?: unknown },
) {
  const original = globalThis.fetch;
  globalThis.fetch = mock(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input.toString();
    const r = handler(url);
    return new Response(JSON.stringify(r.body ?? {}), {
      status: r.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

const stubHost = {
  storage: {
    get: async () => null,
    set: async () => {},
    delete: async () => true,
  },
} as never;

describe("BitbucketProvider", () => {
  let restore = () => {};
  afterEach(() => restore());

  test("validates via /user", async () => {
    restore = setupMockFetch((url) => {
      if (url.endsWith("/user")) return { body: { username: "vignesh" } };
      return { body: {} };
    });
    const p = new BitbucketProvider(stubHost);
    await p.saveCredentials({ kind: "pat", token: "vignesh:abc123" });
    const v = await p.validateCredentials();
    expect(v.ok).toBe(true);
    expect(v.account).toBe("vignesh");
  });

  test("honours meta.baseUrl override (self-hosted / replay)", async () => {
    const seen: string[] = [];
    restore = setupMockFetch((url) => {
      seen.push(url);
      if (url.endsWith("/user")) return { body: { username: "vignesh" } };
      return { body: {} };
    });
    const p = new BitbucketProvider(stubHost);
    await p.saveCredentials({
      kind: "pat",
      token: "vignesh:abc",
      meta: { baseUrl: "http://localhost:8771/2.0" },
    });
    await p.validateCredentials();
    expect(
      seen.some((u) => u.startsWith("http://localhost:8771/2.0/user")),
    ).toBe(true);
    expect(seen.some((u) => u.startsWith("https://api.bitbucket.org"))).toBe(
      false,
    );
  });

  test("listRepos maps values[]", async () => {
    restore = setupMockFetch(() => ({
      body: {
        values: [
          {
            full_name: "vignesh/example",
            is_private: false,
            mainbranch: { name: "main" },
            language: "TypeScript",
            links: { html: { href: "https://bitbucket.org/vignesh/example" } },
            created_on: "2026-01-01T00:00:00Z",
            updated_on: "2026-05-20T00:00:00Z",
          },
        ],
      },
    }));
    const p = new BitbucketProvider(stubHost);
    await p.saveCredentials({ kind: "pat", token: "vignesh:abc" });
    const page = await p.listRepos({ org: "vignesh", limit: 5 });
    expect(page.items[0]?.fqn).toBe("vignesh/example");
    expect(page.items[0]?.provider).toBe("bitbucket");
    expect(page.items[0]?.visibility).toBe("public");
  });

  test("BOFF-17639: rejects cross-origin, non-HTTPS, and malformed pagination cursors before attaching credentials", async () => {
    const fetchedUrls: string[] = [];
    restore = setupMockFetch((url) => {
      fetchedUrls.push(url);
      return {
        body: {
          values: [],
          next: "https://api.bitbucket.org/2.0/repositories/vignesh?page=2",
        },
      };
    });
    const p = new BitbucketProvider(stubHost);
    await p.saveCredentials({ kind: "pat", token: "vignesh:synth-secret" });

    // Legitimate opaque cursor round-trip works and never exposes raw URL.
    const page1 = await p.listRepos({ org: "vignesh" });
    expect(page1.nextCursor).toBeDefined();
    expect(page1.nextCursor?.startsWith("v1.")).toBe(true);
    expect(page1.nextCursor).not.toContain("https://");

    fetchedUrls.length = 0;
    await p.listRepos({ cursor: page1.nextCursor });
    expect(fetchedUrls).toEqual([
      "https://api.bitbucket.org/2.0/repositories/vignesh?page=2",
    ]);

    // Malicious cursors MUST be rejected BEFORE fetch() is invoked.
    fetchedUrls.length = 0;
    const tamperedOpaque =
      "v1." +
      Buffer.from("https://evil.example/steal", "utf-8").toString("base64url");
    for (const badCursor of [
      "https://evil.example/steal",
      "http://api.bitbucket.org/2.0/repositories/vignesh?page=2",
      "//evil.example/steal",
      "https://api.bitbucket.org@evil.example/2.0/repositories",
      "https://api.bitbucket.org/other-path",
      "file:///etc/passwd",
      tamperedOpaque,
    ]) {
      await expect(p.listRepos({ cursor: badCursor })).rejects.toThrow();
    }
    expect(fetchedUrls).toHaveLength(0);
  });
});
