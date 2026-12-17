import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert";
import { Spider } from "../src";

// No network: these read the body the client would send.
describe("search parameters", () => {
  const realFetch = globalThis.fetch;
  let body: Record<string, unknown>;

  beforeEach(() => {
    globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
      body = JSON.parse(init.body);
      return new Response("[]", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const client = new Spider({ apiKey: "test" });

  test("takes return_format and other scrape options at the top level", async () => {
    await client.search("spiders", {
      search_limit: 2,
      fetch_page_content: true,
      return_format: "markdown",
      request: "smart",
    });
    assert.deepStrictEqual(body, {
      search: "spiders",
      search_limit: 2,
      fetch_page_content: true,
      return_format: "markdown",
      request: "smart",
    });
  });

  test("sends the deprecated base at the top level, and a direct value wins", async () => {
    await client.search("spiders", {
      base: { return_format: "text", readability: true },
      return_format: "markdown",
    });
    assert.deepStrictEqual(body, {
      search: "spiders",
      return_format: "markdown",
      readability: true,
    });
  });
});
