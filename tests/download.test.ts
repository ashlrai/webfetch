import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DownloadError, downloadImage } from "../packages/core/src/download.ts";
import { bytesResponse, stubFetcher } from "./stub-fetcher.ts";

/** Mock DNS: every hostname resolves to a public address. No real lookups in tests. */
const resolver = async (_host: string) => [{ address: "93.184.215.14", family: 4 as const }];

const cacheDir = mkdtempSync(join(tmpdir(), "wf-"));

test("downloads + hashes + caches", async () => {
  const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8]);
  const fetcher = stubFetcher([{ match: () => true, handler: async () => bytesResponse(bytes) }]);
  const r = await downloadImage("https://example.com/x.jpg", { fetcher, cacheDir, resolver });
  expect(r.bytes.byteLength).toBe(bytes.byteLength);
  expect(r.mime).toBe("image/jpeg");
  expect(r.sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(r.cachedPath).toContain(cacheDir);
});

test("rejects non-image content-type", async () => {
  const fetcher = stubFetcher([
    {
      match: () => true,
      handler: async () =>
        new Response("nope", { status: 200, headers: { "content-type": "text/html" } }),
    },
  ]);
  await expect(
    downloadImage("https://images.example.com/y", { fetcher, cacheDir, resolver }),
  ).rejects.toBeInstanceOf(DownloadError);
});

test("enforces byte cap", async () => {
  const big = new Uint8Array(1024);
  const fetcher = stubFetcher([{ match: () => true, handler: async () => bytesResponse(big) }]);
  await expect(
    downloadImage("https://images.example.com/y", { fetcher, cacheDir, resolver, maxBytes: 100 }),
  ).rejects.toBeInstanceOf(DownloadError);
});

test("blocks private and non-http URLs before fetching", async () => {
  const fetcher = stubFetcher([
    { match: () => true, handler: async () => bytesResponse(new Uint8Array([1])) },
  ]);
  await expect(
    downloadImage("http://169.254.169.254/latest", { fetcher, cacheDir, resolver }),
  ).rejects.toThrow("host blocked by policy");
  await expect(
    downloadImage("file:///tmp/image.jpg", { fetcher, cacheDir, resolver }),
  ).rejects.toThrow("disallowed url scheme");
});

test("blocks redirects to private hosts", async () => {
  const fetcher = stubFetcher([
    {
      match: (u) => u === "https://example.com/start",
      handler: async () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/latest" },
        }),
    },
  ]);
  await expect(
    downloadImage("https://example.com/start", { fetcher, cacheDir, resolver }),
  ).rejects.toThrow("host blocked by policy");
});

test("enforces redirect hop limit", async () => {
  const fetcher = stubFetcher([
    {
      match: () => true,
      handler: async (u) =>
        new Response(null, {
          status: 302,
          headers: { location: `${u}/next` },
        }),
    },
  ]);
  await expect(
    downloadImage("https://example.com/start", { fetcher, cacheDir, resolver, maxRedirects: 1 }),
  ).rejects.toThrow("too many redirects");
});
