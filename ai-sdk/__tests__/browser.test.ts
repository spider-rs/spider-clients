import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { generateText, isStepCount } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import {
  spiderBrowser,
  spiderTools,
  type SpiderBrowserSession,
  type SpiderBrowserSessionOptions,
} from "../src/index.js";
import { OBSERVE_EXPRESSION } from "../src/browser.js";

const execOpts = { toolCallId: "call-1", messages: [] } as never;

/** A fake session that records every call. */
function fakeSession(overrides: Partial<SpiderBrowserSession["page"]> = {}) {
  const log: string[] = [];
  let url = "about:blank";
  const session: SpiderBrowserSession = {
    goto: async (next) => {
      log.push(`goto ${next}`);
      url = next;
    },
    close: async () => {
      log.push("close");
    },
    page: {
      url: async () => url,
      title: async () => "Example",
      content: async () => "<html><body>Hello</body></html>",
      screenshot: async () => "aGVsbG8=",
      evaluate: async (expression) => {
        if (expression === OBSERVE_EXPRESSION) {
          return JSON.stringify(
            Array.from({ length: 5 }, (_, i) => ({
              selector: `#el-${i}`,
              tag: "a",
              type: "",
              text: `Link ${i}`,
              ariaLabel: "",
              placeholder: "",
              href: `https://example.com/${i}`,
            })),
          );
        }
        log.push(`evaluate ${expression}`);
        return expression.includes("innerText") ? "Hello" : { a: 1 };
      },
      click: async (selector) => {
        log.push(`click ${selector}`);
      },
      fill: async (selector, value) => {
        log.push(`fill ${selector}=${value}`);
      },
      press: async (key) => {
        log.push(`press ${key}`);
      },
      waitForSelector: async (selector, timeoutMs) => {
        log.push(`wait ${selector} ${timeoutMs}`);
      },
      ...overrides,
    },
  };
  return { session, log };
}

function connector(session: SpiderBrowserSession) {
  const opened: SpiderBrowserSessionOptions[] = [];
  const connect = async (options: SpiderBrowserSessionOptions) => {
    opened.push(options);
    return session;
  };
  return { connect, opened };
}

function exec<I, O>(t: unknown, input: I): Promise<O> {
  return (t as { execute: (input: I, options: never) => Promise<O> }).execute(input, execOpts);
}

let savedKey: string | undefined;
beforeEach(() => {
  savedKey = process.env.SPIDER_API_KEY;
  delete process.env.SPIDER_API_KEY;
});
afterEach(() => {
  if (savedKey === undefined) delete process.env.SPIDER_API_KEY;
  else process.env.SPIDER_API_KEY = savedKey;
});

describe("spiderBrowser session", () => {
  it("refuses to open without a key and never connects", async () => {
    const { session } = fakeSession();
    const c = connector(session);
    const { tools } = spiderBrowser({ connect: c.connect });
    await assert.rejects(() => exec(tools.browser_open, { url: "https://example.com" }), /needs an API key/);
    assert.equal(c.opened.length, 0);
  });

  it("opens once, passes session options and reuses the session", async () => {
    const { session, log } = fakeSession();
    const c = connector(session);
    process.env.SPIDER_API_KEY = "env-key";
    const { tools } = spiderBrowser({ connect: c.connect, session: { country: "US", stealth: 2 } });

    const first = await exec(tools.browser_open, { url: "https://example.com/a" });
    await exec(tools.browser_open, { url: "https://example.com/b" });

    assert.deepEqual(first, { url: "https://example.com/a", title: "Example" });
    assert.deepEqual(c.opened, [{ country: "US", stealth: 2, apiKey: "env-key" }]);
    assert.deepEqual(log, ["goto https://example.com/a", "goto https://example.com/b"]);
  });

  it("tells the model to open a page before any other browser tool", async () => {
    const { session } = fakeSession();
    const { tools } = spiderBrowser({ connect: connector(session).connect, apiKey: "k" });
    await assert.rejects(() => exec(tools.browser_click, { selector: "a" }), /Call browser_open/);
    await assert.rejects(() => exec(tools.browser_content, {}), /Call browser_open/);
  });

  it("closes the session once and opens a new one afterwards", async () => {
    const { session, log } = fakeSession();
    const c = connector(session);
    const browser = spiderBrowser({ connect: c.connect, apiKey: "k" });

    assert.equal(await browser.close(), false);
    await exec(browser.tools.browser_open, { url: "https://example.com" });
    assert.deepEqual(await exec(browser.tools.browser_close, {}), { closed: true });
    assert.deepEqual(await exec(browser.tools.browser_close, {}), { closed: false });
    await exec(browser.tools.browser_open, { url: "https://example.com" });
    assert.equal(await browser.close(), true);

    assert.equal(c.opened.length, 2);
    assert.equal(log.filter((l) => l === "close").length, 2);
  });

  it("retries the connect after a failed one", async () => {
    const { session } = fakeSession();
    let attempts = 0;
    const { tools } = spiderBrowser({
      apiKey: "k",
      connect: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("socket refused");
        return session;
      },
    });
    await assert.rejects(() => exec(tools.browser_open, { url: "https://example.com" }), /socket refused/);
    await exec(tools.browser_open, { url: "https://example.com" });
    assert.equal(attempts, 2);
  });
});

describe("spiderBrowser tools", () => {
  async function opened(options: Parameters<typeof spiderBrowser>[0] = {}, overrides = {}) {
    const fake = fakeSession(overrides);
    const browser = spiderBrowser({ apiKey: "k", connect: connector(fake.session).connect, ...options });
    await exec(browser.tools.browser_open, { url: "https://example.com" });
    fake.log.length = 0;
    return { ...fake, ...browser };
  }

  it("observe lists elements, drops empty fields and honors maxElements", async () => {
    const { tools } = await opened({ maxElements: 2 });
    const out = await exec<object, { total: number; elements: Record<string, string>[] }>(tools.browser_observe, {});
    assert.equal(out.total, 5);
    assert.deepEqual(out.elements, [
      { selector: "#el-0", tag: "a", text: "Link 0", href: "https://example.com/0" },
      { selector: "#el-1", tag: "a", text: "Link 1", href: "https://example.com/1" },
    ]);
  });

  it("click, fill, press and wait_for call the page", async () => {
    const { tools, log } = await opened();
    await exec(tools.browser_click, { selector: "#go" });
    await exec(tools.browser_fill, { selector: "#q", value: "rust" });
    await exec(tools.browser_press, { key: "Enter" });
    await exec(tools.browser_wait_for, { selector: ".results" });
    await exec(tools.browser_wait_for, { selector: ".results", timeout_ms: 500 });
    assert.deepEqual(log, [
      "click #go",
      "fill #q=rust",
      "press Enter",
      "wait .results 10000",
      "wait .results 500",
    ]);
  });

  it("content returns visible text by default and HTML on request", async () => {
    const { tools } = await opened();
    assert.deepEqual(await exec(tools.browser_content, {}), {
      url: "https://example.com",
      title: "Example",
      content: "Hello",
    });
    const html = await exec<object, { content: string }>(tools.browser_content, { format: "html" });
    assert.equal(html.content, "<html><body>Hello</body></html>");
  });

  it("content is cut to maxContentChars and says so", async () => {
    const { tools } = await opened({ maxContentChars: 3 });
    const out = await exec<object, { content: string; truncated?: boolean }>(tools.browser_content, {});
    assert.equal(out.content, "Hel");
    assert.equal(out.truncated, true);
  });

  it("evaluate returns the value and cuts long results", async () => {
    const { tools } = await opened({ maxContentChars: 4 });
    assert.deepEqual(await exec(tools.browser_evaluate, { expression: "1" }), {
      result: '{"a"',
      truncated: true,
    });
    const wide = await opened();
    assert.deepEqual(await exec(wide.tools.browser_evaluate, { expression: "1" }), { result: { a: 1 } });
  });

  it("disableEvaluate leaves the tool out", () => {
    const { tools } = spiderBrowser({ apiKey: "k", disableEvaluate: true });
    assert.equal("browser_evaluate" in tools, false);
    assert.equal(Object.keys(tools).length, 9);
    assert.equal(Object.keys(spiderBrowser({ apiKey: "k" }).tools).length, 10);
  });

  it("screenshot returns base64 PNG and an image part for the model", async () => {
    const { tools } = await opened();
    const out = await exec<object, { mediaType: string; data: string }>(tools.browser_screenshot, {});
    assert.equal(out.mediaType, "image/png");
    assert.equal(out.data, "aGVsbG8=");

    const toModelOutput = (tools.browser_screenshot as unknown as { toModelOutput: (arg: unknown) => unknown })
      .toModelOutput;
    assert.deepEqual(toModelOutput({ toolCallId: "c", input: {}, output: out }), {
      type: "content",
      value: [
        { type: "text", text: "Screenshot of https://example.com" },
        { type: "image-data", data: "aGVsbG8=", mediaType: "image/png" },
      ],
    });
    // AI SDK 5 passes the output itself.
    assert.deepEqual((toModelOutput(out) as { value: { type: string }[] }).value[1].type, "media");
  });
});

describe("spiderBrowser with generateText", () => {
  it("runs beside the API tools and feeds results back to the model", async () => {
    const { session, log } = fakeSession();
    const browser = spiderBrowser({ apiKey: "k", connect: connector(session).connect });
    const usage = {
      inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    };
    const step = (toolName: string, input: object, id: string) => ({
      content: [{ type: "tool-call" as const, toolCallId: id, toolName, input: JSON.stringify(input) }],
      finishReason: { unified: "tool-calls" as const, raw: undefined },
      usage,
      warnings: [],
    });
    const model = new MockLanguageModelV4({
      doGenerate: [
        step("browser_open", { url: "https://example.com" }, "c1"),
        step("browser_click", { selector: "#el-0" }, "c2"),
        step("browser_screenshot", {}, "c3"),
        {
          content: [{ type: "text", text: "Done." }],
          finishReason: { unified: "stop", raw: undefined },
          usage,
          warnings: [],
        },
      ],
    });

    const result = await generateText({
      model,
      prompt: "Open example.com and click the first link.",
      tools: { ...spiderTools({ apiKey: "k" }), ...browser.tools },
      stopWhen: isStepCount(5),
    });
    await browser.close();

    assert.equal(result.text, "Done.");
    assert.deepEqual(log, ["goto https://example.com", "click #el-0", "close"]);
    assert.deepEqual(result.steps[0].toolResults[0].output, { url: "https://example.com", title: "Example" });
  });
});
