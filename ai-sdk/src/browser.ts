import * as ai from "ai";
import { tool } from "ai";
import { z } from "zod";

/** One interactive element, as `browser_observe` reports it. */
export interface SpiderBrowserElement {
  selector: string;
  tag?: string;
  type?: string;
  text?: string;
  ariaLabel?: string;
  placeholder?: string;
  href?: string;
  [key: string]: unknown;
}

/**
 * The part of a `spider-browser` session these tools call. A `SpiderBrowser`
 * from the `spider-browser` package satisfies it.
 */
export interface SpiderBrowserSession {
  /** False once the socket has dropped. The tools then forget the session. */
  readonly connected?: boolean;
  goto(url: string): Promise<void>;
  close(): Promise<void>;
  page: {
    url(): Promise<string>;
    title(): Promise<string>;
    content(): Promise<string>;
    screenshot(): Promise<string>;
    evaluate(expression: string): Promise<unknown>;
    click(selector: string): Promise<void>;
    fill(selector: string, value: string): Promise<void>;
    select(selector: string, value: string): Promise<void>;
    press(key: string): Promise<void>;
    waitForSelector(selector: string, timeoutMs?: number): Promise<void>;
  };
}

/** Options passed to `new SpiderBrowser()` when a session opens. */
export interface SpiderBrowserSessionOptions {
  apiKey: string;
  browser?: "auto" | "chrome" | "firefox";
  stealth?: number;
  country?: string;
  captcha?: "off" | "detect" | "solve";
  record?: boolean;
  logLevel?: string;
  [key: string]: unknown;
}

export interface SpiderBrowserToolsOptions {
  /** Spider API key. Defaults to the `SPIDER_API_KEY` environment variable. A browser session needs a key. */
  apiKey?: string;
  /**
   * Extra `SpiderBrowser` options for each session, such as `{ country: "US", stealth: 2 }`.
   * `logLevel` defaults to "silent". spider-browser applies it to every session in the process.
   */
  session?: Omit<SpiderBrowserSessionOptions, "apiKey">;
  /** Cut page text, HTML and evaluate results to this many characters. Defaults to 20,000. */
  maxContentChars?: number;
  /** Largest number of elements `browser_observe` returns in one call. Defaults to 60. */
  maxElements?: number;
  /** Leave out `browser_evaluate`, so the model cannot run its own JavaScript in the page. */
  disableEvaluate?: boolean;
  /**
   * Open a session yourself. The default imports `spider-browser`, creates a
   * `SpiderBrowser` and calls `init()`. Use it for tests or a custom client.
   */
  connect?: (options: SpiderBrowserSessionOptions) => Promise<SpiderBrowserSession>;
}

function readEnvKey(): string | undefined {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return env?.SPIDER_API_KEY || undefined;
}

type SpiderBrowserModule = {
  SpiderBrowser?: new (o: SpiderBrowserSessionOptions) => SpiderBrowserSession & { init(): Promise<void> };
};

async function defaultConnect(options: SpiderBrowserSessionOptions): Promise<SpiderBrowserSession> {
  // A variable specifier keeps the type checker and bundlers from requiring the optional package.
  const specifier = "spider-browser";
  let mod: SpiderBrowserModule;
  try {
    mod = (await import(/* webpackIgnore: true */ /* @vite-ignore */ specifier)) as SpiderBrowserModule;
  } catch (cause) {
    const code = (cause as { code?: string } | null)?.code;
    const message = cause instanceof Error ? cause.message : String(cause);
    const missing =
      (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") && message.includes("spider-browser");
    throw new Error(
      missing
        ? "The Spider browser tools need the spider-browser package. Run: npm install spider-browser"
        : `The spider-browser package failed to load: ${message}`,
      { cause },
    );
  }
  if (!mod.SpiderBrowser) {
    throw new Error("The installed spider-browser package has no SpiderBrowser export. Update it to 0.3.0 or newer.");
  }
  const browser = new mod.SpiderBrowser({ logLevel: "silent", ...options });
  try {
    await browser.init();
  } catch (error) {
    // init() can fail after the socket opens. Close it so the session does not stay open and billed.
    await browser.close().catch(() => undefined);
    throw error;
  }
  return browser;
}

/**
 * Builds the script `browser_observe` runs in the page. It lists visible links,
 * buttons and form fields and gives each one a selector that matches that
 * element only: its id when the id is unique, otherwise an nth-of-type path
 * from the nearest ancestor with a unique id. It stops at `limit` elements
 * after skipping `offset`, and returns JSON text so the value survives both
 * browser protocols unchanged.
 */
export function observeExpression(limit: number, offset = 0): string {
  return `(() => {
  try {
    const esc = (s) => (window.CSS && CSS.escape ? CSS.escape(s) : s.replace(/[^a-zA-Z0-9_-]/g, "\\\\$&"));
    const idOf = (el) => (typeof el.id === "string" ? el.id : "");
    const uniqueId = (el) => idOf(el) !== "" && document.querySelectorAll("#" + esc(idOf(el))).length === 1;
    const path = (el) => {
      const parts = [];
      for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
        if (uniqueId(node)) { parts.unshift("#" + esc(idOf(node))); break; }
        const tag = node.localName;
        if (tag === "html" || tag === "body") { parts.unshift(tag); break; }
        let n = 1;
        for (let s = node.previousElementSibling; s; s = s.previousElementSibling) {
          if (s.localName === tag) n += 1;
        }
        parts.unshift(esc(tag) + ":nth-of-type(" + n + ")");
      }
      return parts.join(" > ");
    };
    const short = (s) => (typeof s === "string" ? s : "").replace(/\\s+/g, " ").trim().slice(0, 80);
    const query = "a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=tab], [role=menuitem], [role=checkbox], [contenteditable=true]";
    const limit = ${Math.max(1, Math.floor(limit))};
    const offset = ${Math.max(0, Math.floor(offset))};
    const elements = [];
    let total = 0;
    for (const el of document.querySelectorAll(query)) {
      const box = el.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) continue;
      const style = getComputedStyle(el);
      if (style.visibility === "hidden" || style.display === "none") continue;
      total += 1;
      if (total <= offset || elements.length >= limit) continue;
      elements.push({
        selector: path(el),
        tag: el.localName,
        type: el.getAttribute("type") || "",
        text: short(el.innerText || el.value),
        ariaLabel: short(el.getAttribute("aria-label")),
        placeholder: short(el.getAttribute("placeholder")),
        href: el.localName === "a" ? String(el.href) : "",
      });
    }
    return JSON.stringify({ total, elements });
  } catch (error) {
    return JSON.stringify({ error: String(error) });
  }
})()`;
}

/** Wraps a model-written expression so a throw comes back as an error instead of an empty value. */
function guarded(expression: string): string {
  return `(() => { try { return JSON.stringify({ value: (${expression}) }); } catch (error) { return JSON.stringify({ error: String(error) }); } })()`;
}

function parseJson(raw: unknown): Record<string, unknown> {
  if (typeof raw === "string") {
    try {
      const value = JSON.parse(raw) as unknown;
      if (value && typeof value === "object") return value as Record<string, unknown>;
    } catch {
      // fall through
    }
  }
  return {};
}

function cut(text: string, max: number): { text: string; truncated: boolean } {
  return text.length > max ? { text: text.slice(0, max), truncated: true } : { text, truncated: false };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const selectorInput = z
  .string()
  .min(1)
  .describe("CSS selector of the element. browser_observe lists selectors for the current page.");

// AI SDK 7 takes a file part for images and warns on the older "image-data" part.
const AI_SDK_7 = "isStepCount" in ai;

/**
 * Browser tools for one Spider cloud browser session.
 *
 * The session opens on the first `browser_open` call and stays open across
 * tool calls, so the model can click, type and read over several steps.
 * Tool calls run one at a time, in the order the model made them.
 * Call `close()` when the run ends. The session bills while it is open.
 */
export function spiderBrowser(options: SpiderBrowserToolsOptions = {}) {
  const maxChars = options.maxContentChars ?? 20_000;
  const maxElements = options.maxElements ?? 60;
  const connect = options.connect ?? defaultConnect;
  let session: Promise<SpiderBrowserSession> | undefined;
  let queue: Promise<unknown> = Promise.resolve();

  // The AI SDK runs the tool calls of one step in parallel. One page cannot take
  // a fill, a second fill and a click at once, so every call waits for the one before it.
  const inOrder = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  const open = (): Promise<SpiderBrowserSession> => {
    if (!session) {
      const apiKey = options.apiKey ?? readEnvKey();
      if (!apiKey) {
        return Promise.reject(
          new Error(
            "The Spider browser needs an API key. Set SPIDER_API_KEY or pass apiKey. Get one at https://spider.cloud/api-keys.",
          ),
        );
      }
      const pending = connect({ ...options.session, apiKey });
      session = pending;
      // A failed connect must not poison later calls.
      pending.catch(() => {
        if (session === pending) session = undefined;
      });
    }
    return session;
  };

  const current = (): Promise<SpiderBrowserSession> => {
    if (!session) {
      return Promise.reject(new Error("No browser session is open. Call browser_open with a URL first."));
    }
    return session;
  };

  const closeNow = async (): Promise<boolean> => {
    const pending = session;
    session = undefined;
    if (!pending) return false;
    const browser = await pending.catch(() => undefined);
    if (!browser) return false;
    await browser.close();
    return true;
  };

  /** Run one tool call against the session, after the calls before it. */
  const withSession = <T>(
    get: () => Promise<SpiderBrowserSession>,
    work: (browser: SpiderBrowserSession) => Promise<T>,
  ): Promise<T> =>
    inOrder(async () => {
      const pending = get();
      const browser = await pending;
      try {
        return await work(browser);
      } catch (error) {
        if (browser.connected === false && session === pending) {
          session = undefined;
          await browser.close().catch(() => undefined);
          throw new Error("The browser session ended. Call browser_open to start a new one.", { cause: error });
        }
        throw error;
      }
    });

  /** URL and title. A click can start a navigation, so one failed read is retried. */
  const where = async (browser: SpiderBrowserSession) => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return { url: await browser.page.url(), title: await browser.page.title() };
      } catch (error) {
        if (attempt >= 2) throw error;
        await sleep(300);
      }
    }
  };

  /** The element's tag name, or a clear error when the selector matches nothing. */
  const tagOf = async (browser: SpiderBrowserSession, selector: string): Promise<string> => {
    const found = parseJson(
      await browser.page.evaluate(guarded(`(document.querySelector(${JSON.stringify(selector)}) || {}).localName || ""`)),
    );
    if (typeof found.error === "string") throw new Error(`Invalid selector ${selector}: ${found.error}`);
    if (typeof found.value !== "string" || found.value === "") {
      throw new Error(`No element matches ${selector}. Call browser_observe to list the selectors on this page.`);
    }
    return found.value;
  };

  const tools = {
    browser_open: tool({
      description:
        "Open a URL in a cloud browser and keep the page open for the other browser tools. Starts the session on first use, and navigates the same session after that. Use it for pages that need clicks, typing or a login flow. To only read a page, use scrape.",
      inputSchema: z.object({
        url: z.string().url().describe("Absolute URL to open, starting with http:// or https://"),
      }),
      execute: ({ url }) =>
        withSession(open, async (browser) => {
          await browser.goto(url);
          return where(browser);
        }),
    }),

    browser_observe: tool({
      description:
        "List the interactive elements on the current page: links, buttons and inputs, each with a CSS selector. Call it before browser_click or browser_fill to get a selector that exists.",
      inputSchema: z.object({
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Skip this many elements. Use it when total is larger than the number returned."),
      }),
      execute: ({ offset }) =>
        withSession(current, async (browser) => {
          const seen = parseJson(await browser.page.evaluate(observeExpression(maxElements, offset ?? 0)));
          if (typeof seen.error === "string") throw new Error(`browser_observe failed in the page: ${seen.error}`);
          const elements = Array.isArray(seen.elements) ? (seen.elements as SpiderBrowserElement[]) : [];
          return {
            ...(await where(browser)),
            total: typeof seen.total === "number" ? seen.total : elements.length,
            elements: elements
              .filter((e) => e && typeof e.selector === "string")
              .slice(0, maxElements)
              .map((e) => {
                const out: Record<string, string> = { selector: e.selector };
                for (const key of ["tag", "type", "text", "ariaLabel", "placeholder", "href"] as const) {
                  const value = e[key];
                  if (typeof value === "string" && value !== "") out[key] = value;
                }
                return out;
              }),
          };
        }),
    }),

    browser_click: tool({
      description: "Click an element on the current page. Returns the URL and title after the click.",
      inputSchema: z.object({ selector: selectorInput }),
      execute: ({ selector }) =>
        withSession(current, async (browser) => {
          await tagOf(browser, selector);
          await browser.page.click(selector);
          return where(browser);
        }),
    }),

    browser_fill: tool({
      description:
        "Enter a value into a field on the current page. For an input or textarea it replaces the text. For a select it picks the option with that value. Follow with browser_press Enter or a click to submit.",
      inputSchema: z.object({
        selector: selectorInput,
        value: z.string().describe("The text to enter, or the option value for a select."),
      }),
      execute: ({ selector, value }) =>
        withSession(current, async (browser) => {
          if ((await tagOf(browser, selector)) === "select") {
            await browser.page.select(selector, value);
          } else {
            await browser.page.fill(selector, value);
          }
          return { filled: selector };
        }),
    }),

    browser_press: tool({
      description: "Press one key in the current page, for example Enter, Tab, Escape or ArrowDown.",
      inputSchema: z.object({
        key: z.string().min(1).describe("Key name, for example Enter."),
      }),
      execute: ({ key }) =>
        withSession(current, async (browser) => {
          await browser.page.press(key);
          return where(browser);
        }),
    }),

    browser_wait_for: tool({
      description:
        "Wait until an element appears on the current page. Use it after a click that loads new content.",
      inputSchema: z.object({
        selector: selectorInput,
        timeout_ms: z
          .number()
          .int()
          .min(100)
          .max(30_000)
          .optional()
          .describe("About how long to wait, in milliseconds. Defaults to 10000."),
      }),
      execute: ({ selector, timeout_ms }) =>
        withSession(current, async (browser) => {
          await browser.page.waitForSelector(selector, timeout_ms ?? 10_000);
          return { found: selector };
        }),
    }),

    browser_content: tool({
      description:
        "Read the current page. text returns the visible text, which suits most uses. html returns the rendered HTML.",
      inputSchema: z.object({
        format: z.enum(["text", "html"]).optional().describe("Defaults to text."),
      }),
      execute: ({ format }) =>
        withSession(current, async (browser) => {
          const raw =
            format === "html"
              ? await browser.page.content()
              : await browser.page.evaluate("document.body ? document.body.innerText : ''");
          const { text, truncated } = cut(typeof raw === "string" ? raw : String(raw ?? ""), maxChars);
          return { ...(await where(browser)), content: text, ...(truncated ? { truncated: true } : {}) };
        }),
    }),

    browser_screenshot: tool({
      description:
        "Take a PNG screenshot of the current page. Use it when the layout or an image matters and the text is not enough.",
      inputSchema: z.object({}),
      execute: () =>
        withSession(current, async (browser) => ({
          ...(await where(browser)),
          mediaType: "image/png",
          data: await browser.page.screenshot(),
        })),
      // AI SDK 5 passes the output itself. AI SDK 6 and 7 pass { toolCallId, input, output }.
      // The image part has a different shape in each major version, so the type is checked by the tests.
      toModelOutput: ((arg: unknown) => {
        const wrapped = typeof arg === "object" && arg !== null && "toolCallId" in arg && "output" in arg;
        const output = (wrapped ? (arg as { output: unknown }).output : arg) as {
          url?: string;
          mediaType: string;
          data: string;
        };
        const image = !wrapped
          ? { type: "media", data: output.data, mediaType: output.mediaType }
          : AI_SDK_7
            ? { type: "file", mediaType: output.mediaType, data: { type: "data", data: output.data } }
            : { type: "image-data", data: output.data, mediaType: output.mediaType };
        return {
          type: "content",
          value: [{ type: "text", text: `Screenshot of ${output.url ?? "the current page"}` }, image],
        };
      }) as never,
    }),

    browser_evaluate: tool({
      description:
        "Evaluate one JavaScript expression in the current page and return its value. Use it to read values the other tools do not expose. Promises are not awaited.",
      inputSchema: z.object({
        expression: z.string().min(1).describe("A JavaScript expression, for example document.title."),
      }),
      execute: ({ expression }) =>
        withSession(current, async (browser) => {
          const out = parseJson(await browser.page.evaluate(guarded(expression)));
          if (typeof out.error === "string") throw new Error(`The expression threw in the page: ${out.error}`);
          const result = out.value ?? null;
          const serialized = typeof result === "string" ? result : JSON.stringify(result);
          if (serialized.length > maxChars) {
            return { result: serialized.slice(0, maxChars), truncated: true };
          }
          return { result };
        }),
    }),

    browser_close: tool({
      description: "Close the browser session. Call it when the browser work is finished.",
      inputSchema: z.object({}),
      execute: () => inOrder(async () => ({ closed: await closeNow() })),
    }),
  };

  type Tools = Omit<typeof tools, "browser_evaluate"> & Partial<Pick<typeof tools, "browser_evaluate">>;
  const out: Tools = { ...tools };
  if (options.disableEvaluate) delete out.browser_evaluate;
  return {
    tools: out,
    /** Close the session, after any tool calls still running. Resolves true when a session was closed. */
    close: () => inOrder(closeNow),
  };
}
