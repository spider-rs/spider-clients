import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { generateText, isStepCount } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import {
  spiderBrowser,
  spiderTools,
  type SpiderBrowserSession,
  type SpiderBrowserSessionOptions,
} from "../src/index.js";
import { observeExpression } from "../src/browser.js";

const execOpts = { toolCallId: "call-1", messages: [] } as never;

/** A small stand-in for the DOM, enough to run the in-page scripts for real. */
class FakeElement {
  parentElement: FakeElement | null = null;
  children: FakeElement[] = [];
  innerText = "";
  value = "";
  hidden = false;
  constructor(
    readonly localName: string,
    readonly attrs: Record<string, string> = {},
  ) {}
  get nodeType() {
    return 1;
  }
  get id() {
    return this.attrs.id ?? "";
  }
  get href() {
    return this.attrs.href ? `https://example.com${this.attrs.href}` : "";
  }
  get previousElementSibling(): FakeElement | null {
    const siblings = this.parentElement?.children ?? [];
    return siblings[siblings.indexOf(this) - 1] ?? null;
  }
  getAttribute(name: string) {
    return this.attrs[name] ?? null;
  }
  getBoundingClientRect() {
    return this.hidden ? { width: 0, height: 0 } : { width: 10, height: 10 };
  }
  add(child: FakeElement, text = "") {
    child.parentElement = this;
    child.innerText = text;
    this.children.push(child);
    return child;
  }
  all(): FakeElement[] {
    return this.children.flatMap((c) => [c, ...c.all()]);
  }
}

function fakePage() {
  const body = new FakeElement("body");
  const nav = body.add(new FakeElement("nav"));
  const home = nav.add(new FakeElement("a", { href: "/" }), "Home");
  const travel = nav.add(new FakeElement("a", { href: "/travel" }), "  Travel\n books ");
  const ghost = nav.add(new FakeElement("a", { href: "/ghost" }), "Hidden");
  ghost.hidden = true;
  const form = body.add(new FakeElement("form", { id: "search" }));
  const query = form.add(new FakeElement("input", { type: "text", placeholder: "Search" }));
  const sort = form.add(new FakeElement("select", { id: "sort" }));
  const go = form.add(new FakeElement("button", { type: "submit", "aria-label": "Run search" }), "Go");
  const interactive = [home, travel, ghost, query, sort, go];

  /** Resolves the selectors the tools and tests use: #id, body, and nth-of-type paths. */
  const resolve = (selector: string): FakeElement[] => {
    let scope: FakeElement[] = [];
    for (const [i, part] of selector.split(" > ").entries()) {
      const nth = /^(.+):nth-of-type\((\d+)\)$/.exec(part);
      const pool = i === 0 ? [body, ...body.all()] : scope.flatMap((s) => s.children);
      scope = pool.filter((el) => {
        if (part.startsWith("#")) return el.id === part.slice(1);
        if (!nth) return el.localName === part;
        if (el.localName !== nth[1]) return false;
        const same = (el.parentElement?.children ?? []).filter((c) => c.localName === el.localName);
        return same.indexOf(el) + 1 === Number(nth[2]);
      });
    }
    return scope;
  };

  const document = {
    body: { innerText: "Hello page" },
    title: "Example",
    querySelectorAll: (selector: string) => (selector.startsWith("a[href]") ? interactive : resolve(selector)),
    querySelector: (selector: string) => {
      if (selector === "!!bad") throw new Error("not a valid selector");
      return resolve(selector)[0] ?? null;
    },
  };
  const context = vm.createContext({
    document,
    window: {},
    getComputedStyle: () => ({ visibility: "visible", display: "block" }),
  });
  return { evaluate: (expression: string) => vm.runInContext(expression, context) as unknown, resolve, travel };
}

/** A fake session whose evaluate runs the expression against the fake page. */
function fakeSession(overrides: Partial<SpiderBrowserSession["page"]> = {}) {
  const log: string[] = [];
  const page = fakePage();
  let url = "about:blank";
  const state = { connected: true };
  const session: SpiderBrowserSession = {
    get connected() {
      return state.connected;
    },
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
      evaluate: async (expression) => page.evaluate(expression),
      click: async (selector) => {
        log.push(`click ${selector}`);
      },
      fill: async (selector, value) => {
        log.push(`fill ${selector}=${value}`);
      },
      select: async (selector, value) => {
        log.push(`select ${selector}=${value}`);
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
  return { session, log, page, state };
}

function connector(session: SpiderBrowserSession) {
  const opened: SpiderBrowserSessionOptions[] = [];
  const connect = async (options: SpiderBrowserSessionOptions) => {
    opened.push(options);
    return session;
  };
  return { connect, opened };
}

function exec<O = unknown>(t: unknown, input: object): Promise<O> {
  return (t as { execute: (input: object, options: never) => Promise<O> }).execute(input, execOpts);
}

async function opened(
  options: Parameters<typeof spiderBrowser>[0] = {},
  overrides: Partial<SpiderBrowserSession["page"]> = {},
) {
  const fake = fakeSession(overrides);
  const browser = spiderBrowser({ apiKey: "k", connect: connector(fake.session).connect, ...options });
  await exec(browser.tools.browser_open, { url: "https://example.com" });
  fake.log.length = 0;
  return { ...fake, ...browser };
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
    const c = connector(fakeSession().session);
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
    const { tools } = spiderBrowser({ connect: connector(fakeSession().session).connect, apiKey: "k" });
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

  it("close during a pending connect closes the session when it arrives", async () => {
    const { session, log } = fakeSession();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const browser = spiderBrowser({
      apiKey: "k",
      connect: async () => {
        await gate;
        return session;
      },
    });
    const opening = exec(browser.tools.browser_open, { url: "https://example.com" });
    const closing = browser.close();
    release();
    assert.equal(await closing, true);
    await opening;
    assert.ok(log.includes("close"));
  });

  it("runs the tool calls of one step in order, not interleaved", async () => {
    const order: string[] = [];
    const slow = (name: string, ms: number) => async (selector: string) => {
      order.push(`${name} start ${selector}`);
      await new Promise((resolve) => setTimeout(resolve, ms));
      order.push(`${name} end ${selector}`);
    };
    const { tools } = await opened({}, { fill: slow("fill", 20), click: slow("click", 1) });

    await Promise.all([
      exec(tools.browser_fill, { selector: "#search > input:nth-of-type(1)", value: "a" }),
      exec(tools.browser_fill, { selector: "#sort", value: "b" }).catch(() => undefined),
      exec(tools.browser_click, { selector: "#search > button:nth-of-type(1)" }),
    ]);

    assert.deepEqual(order, [
      "fill start #search > input:nth-of-type(1)",
      "fill end #search > input:nth-of-type(1)",
      "click start #search > button:nth-of-type(1)",
      "click end #search > button:nth-of-type(1)",
    ]);
  });

  it("a failed call does not block the calls after it", async () => {
    const { tools, log } = await opened();
    await Promise.all([
      assert.rejects(() => exec(tools.browser_click, { selector: "#missing" }), /No element matches #missing/),
      exec(tools.browser_press, { key: "Enter" }),
    ]);
    assert.deepEqual(log, ["press Enter"]);
  });

  it("forgets a session whose socket dropped and says how to recover", async () => {
    const { tools, state, log } = await opened(
      {},
      {
        press: async () => {
          throw new Error("socket closed");
        },
      },
    );
    state.connected = false;
    await assert.rejects(() => exec(tools.browser_press, { key: "Enter" }), /session ended. Call browser_open/);
    assert.deepEqual(log, ["close"]);
    await assert.rejects(() => exec(tools.browser_content, {}), /No browser session is open/);
  });

  it("names the missing package when spider-browser is not installed", async (t) => {
    const optional = "spider-browser";
    const installed = await import(optional).then(
      () => true,
      () => false,
    );
    if (installed) return t.skip("spider-browser is installed here");
    const { tools } = spiderBrowser({ apiKey: "k" });
    await assert.rejects(
      () => exec(tools.browser_open, { url: "https://example.com" }),
      /npm install spider-browser/,
    );
  });
});

describe("browser_observe", () => {
  it("runs in the page and gives every visible element a selector that matches only it", async () => {
    const { tools, page } = await opened();
    const out = await exec<{ total: number; elements: Record<string, string>[] }>(tools.browser_observe, {});

    assert.equal(out.total, 5);
    assert.deepEqual(out.elements, [
      { selector: "body > nav:nth-of-type(1) > a:nth-of-type(1)", tag: "a", text: "Home", href: "https://example.com/" },
      {
        selector: "body > nav:nth-of-type(1) > a:nth-of-type(2)",
        tag: "a",
        text: "Travel books",
        href: "https://example.com/travel",
      },
      { selector: "#search > input:nth-of-type(1)", tag: "input", type: "text", placeholder: "Search" },
      { selector: "#sort", tag: "select" },
      {
        selector: "#search > button:nth-of-type(1)",
        tag: "button",
        type: "submit",
        text: "Go",
        ariaLabel: "Run search",
      },
    ]);
    for (const e of out.elements) assert.equal(page.resolve(e.selector).length, 1, e.selector);
    assert.equal(page.resolve(out.elements[1].selector)[0], page.travel);
  });

  it("caps the list in the page and pages with offset", async () => {
    const { tools } = await opened({ maxElements: 2 });
    const first = await exec<{ total: number; elements: { selector: string }[] }>(tools.browser_observe, {});
    const second = await exec<{ total: number; elements: { selector: string }[] }>(tools.browser_observe, {
      offset: 2,
    });
    assert.equal(first.total, 5);
    assert.equal(first.elements.length, 2);
    assert.deepEqual(
      second.elements.map((e) => e.selector),
      ["#search > input:nth-of-type(1)", "#sort"],
    );
  });

  it("reports a script failure instead of an empty page", async () => {
    const { tools } = await opened({}, { evaluate: async () => JSON.stringify({ error: "TypeError: boom" }) });
    await assert.rejects(() => exec(tools.browser_observe, {}), /failed in the page: TypeError: boom/);
  });

  it("builds a script that parses for any limit and offset", () => {
    for (const [limit, offset] of [[60, 0], [1, 500], [0.4, -3]] as const) {
      assert.doesNotThrow(() => new vm.Script(observeExpression(limit, offset)));
    }
  });
});

describe("browser tools", () => {
  it("click, press and wait_for call the page", async () => {
    const { tools, log } = await opened();
    await exec(tools.browser_click, { selector: "#sort" });
    await exec(tools.browser_press, { key: "Enter" });
    await exec(tools.browser_wait_for, { selector: ".results" });
    await exec(tools.browser_wait_for, { selector: ".results", timeout_ms: 500 });
    assert.deepEqual(log, ["click #sort", "press Enter", "wait .results 10000", "wait .results 500"]);
  });

  it("fill types into a field and picks an option on a select", async () => {
    const { tools, log } = await opened();
    await exec(tools.browser_fill, { selector: "#search > input:nth-of-type(1)", value: "rust" });
    await exec(tools.browser_fill, { selector: "#sort", value: "price" });
    assert.deepEqual(log, ["fill #search > input:nth-of-type(1)=rust", "select #sort=price"]);
  });

  it("fill and click fail when the selector matches nothing or is invalid", async () => {
    const { tools, log } = await opened();
    await assert.rejects(
      () => exec(tools.browser_fill, { selector: "#nope", value: "x" }),
      /No element matches #nope. Call browser_observe/,
    );
    await assert.rejects(() => exec(tools.browser_click, { selector: "!!bad" }), /Invalid selector !!bad/);
    assert.deepEqual(log, []);
  });

  it("content returns visible text by default and HTML on request", async () => {
    const { tools } = await opened();
    assert.deepEqual(await exec(tools.browser_content, {}), {
      url: "https://example.com",
      title: "Example",
      content: "Hello page",
    });
    const html = await exec<{ content: string }>(tools.browser_content, { format: "html" });
    assert.equal(html.content, "<html><body>Hello</body></html>");
  });

  it("content is cut to maxContentChars and says so", async () => {
    const { tools } = await opened({ maxContentChars: 3 });
    assert.deepEqual(await exec(tools.browser_content, {}), {
      url: "https://example.com",
      title: "Example",
      content: "Hel",
      truncated: true,
    });
  });

  it("evaluate returns values, cuts long ones and reports a throw", async () => {
    const { tools } = await opened();
    assert.deepEqual(await exec(tools.browser_evaluate, { expression: "document.title" }), { result: "Example" });
    assert.deepEqual(await exec(tools.browser_evaluate, { expression: "({ a: [1, 2] })" }), {
      result: { a: [1, 2] },
    });
    assert.deepEqual(await exec(tools.browser_evaluate, { expression: "undefined" }), { result: null });
    await assert.rejects(
      () => exec(tools.browser_evaluate, { expression: "missing.value" }),
      /threw in the page: ReferenceError/,
    );

    const small = await opened({ maxContentChars: 4 });
    assert.deepEqual(await exec(small.tools.browser_evaluate, { expression: "document.title" }), {
      result: "Exam",
      truncated: true,
    });
  });

  it("disableEvaluate leaves the tool out", () => {
    const { tools } = spiderBrowser({ apiKey: "k", disableEvaluate: true });
    assert.equal("browser_evaluate" in tools, false);
    assert.equal(Object.keys(tools).length, 9);
    assert.equal(Object.keys(spiderBrowser({ apiKey: "k" }).tools).length, 10);
  });

  it("screenshot returns base64 PNG and the image part each AI SDK version takes", async () => {
    const { tools } = await opened();
    const out = await exec<{ mediaType: string; data: string }>(tools.browser_screenshot, {});
    assert.equal(out.mediaType, "image/png");
    assert.equal(out.data, "aGVsbG8=");

    const toModelOutput = (tools.browser_screenshot as unknown as { toModelOutput: (arg: unknown) => unknown })
      .toModelOutput;
    // The tests run against AI SDK 7, which takes a file part.
    assert.deepEqual(toModelOutput({ toolCallId: "c", input: {}, output: out }), {
      type: "content",
      value: [
        { type: "text", text: "Screenshot of https://example.com" },
        { type: "file", mediaType: "image/png", data: { type: "data", data: "aGVsbG8=" } },
      ],
    });
    // AI SDK 5 passes the output itself and takes a media part.
    assert.deepEqual((toModelOutput(out) as { value: unknown[] }).value[1], {
      type: "media",
      data: "aGVsbG8=",
      mediaType: "image/png",
    });
  });
});

describe("spiderBrowser with generateText", () => {
  it("runs beside the API tools and sends the screenshot to the model as an image", async () => {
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
        step("browser_click", { selector: "#sort" }, "c2"),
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
      prompt: "Open example.com and click the sort box.",
      tools: { ...spiderTools({ apiKey: "k" }), ...browser.tools },
      stopWhen: isStepCount(5),
    });
    await browser.close();

    assert.equal(result.text, "Done.");
    assert.deepEqual(log, ["goto https://example.com", "click #sort", "close"]);
    assert.deepEqual(result.steps[0].toolResults[0].output, { url: "https://example.com", title: "Example" });

    // The last model call carries the screenshot as an image file part, with no deprecation warning.
    const lastPrompt = JSON.stringify(model.doGenerateCalls[3].prompt);
    assert.ok(lastPrompt.includes('"mediaType":"image/png"'), lastPrompt.slice(0, 300));
    assert.ok(lastPrompt.includes("aGVsbG8="));
    assert.equal(JSON.stringify(result.steps.flatMap((s) => s.warnings ?? [])).includes("image-data"), false);
  });
});
