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
  /** Extra `SpiderBrowser` options for each session, such as `{ country: "US", stealth: 2 }`. */
  session?: Omit<SpiderBrowserSessionOptions, "apiKey">;
  /** Cut page text, HTML and evaluate results to this many characters. Defaults to 20,000. */
  maxContentChars?: number;
  /** Largest number of elements `browser_observe` returns. Defaults to 60. */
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

async function defaultConnect(options: SpiderBrowserSessionOptions): Promise<SpiderBrowserSession> {
  // A variable specifier keeps bundlers and the type checker from requiring the optional package.
  const specifier = "spider-browser";
  let mod: { SpiderBrowser?: new (o: SpiderBrowserSessionOptions) => SpiderBrowserSession & { init(): Promise<void> } };
  try {
    mod = await import(specifier);
  } catch {
    throw new Error(
      "The Spider browser tools need the spider-browser package. Run: npm install spider-browser",
    );
  }
  if (!mod.SpiderBrowser) {
    throw new Error("The installed spider-browser package has no SpiderBrowser export. Update it to 0.3.0 or newer.");
  }
  const browser = new mod.SpiderBrowser({ logLevel: "silent", ...options });
  await browser.init();
  return browser;
}

/**
 * Runs in the page. Lists visible links, buttons and form fields, and gives each
 * one a selector that matches that element only: its id when the id is unique,
 * otherwise an nth-of-type path from the nearest ancestor with a unique id.
 * Returns JSON text so the value survives both browser protocols unchanged.
 */
export const OBSERVE_EXPRESSION = `(() => {
  const esc = (s) => (window.CSS && CSS.escape ? CSS.escape(s) : s.replace(/[^a-zA-Z0-9_-]/g, "\\\\$&"));
  const uniqueId = (el) => el.id && document.querySelectorAll("#" + esc(el.id)).length === 1;
  const path = (el) => {
    const parts = [];
    for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
      if (uniqueId(node)) { parts.unshift("#" + esc(node.id)); break; }
      const tag = node.tagName.toLowerCase();
      if (tag === "html" || tag === "body") { parts.unshift(tag); break; }
      let n = 1;
      for (let s = node.previousElementSibling; s; s = s.previousElementSibling) {
        if (s.tagName === node.tagName) n += 1;
      }
      parts.unshift(tag + ":nth-of-type(" + n + ")");
    }
    return parts.join(" > ");
  };
  const short = (s) => (s || "").replace(/\\s+/g, " ").trim().slice(0, 80);
  const query = "a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=tab], [role=menuitem], [role=checkbox], [contenteditable=true]";
  const out = [];
  for (const el of document.querySelectorAll(query)) {
    const box = el.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) continue;
    const style = getComputedStyle(el);
    if (style.visibility === "hidden" || style.display === "none") continue;
    out.push({
      selector: path(el),
      tag: el.tagName.toLowerCase(),
      type: el.getAttribute("type") || "",
      text: short(el.innerText || el.value || ""),
      ariaLabel: short(el.getAttribute("aria-label")),
      placeholder: short(el.getAttribute("placeholder")),
      href: el.tagName === "A" ? el.href : "",
    });
  }
  return JSON.stringify(out);
})()`;

function parseElements(raw: unknown): SpiderBrowserElement[] {
  const value = typeof raw === "string" ? (JSON.parse(raw) as unknown) : raw;
  return Array.isArray(value)
    ? (value as SpiderBrowserElement[]).filter((e) => e && typeof e.selector === "string")
    : [];
}

function cut(text: string, max: number): { text: string; truncated: boolean } {
  return text.length > max ? { text: text.slice(0, max), truncated: true } : { text, truncated: false };
}

const selectorInput = z
  .string()
  .min(1)
  .describe("CSS selector of the element. browser_observe lists selectors for the current page.");

/**
 * Browser tools for one Spider cloud browser session.
 *
 * The session opens on the first `browser_open` call and stays open across
 * tool calls, so the model can click, type and read over several steps.
 * Call `close()` when the run ends. The session bills while it is open.
 */
export function spiderBrowser(options: SpiderBrowserToolsOptions = {}) {
  const maxChars = options.maxContentChars ?? 20_000;
  const maxElements = options.maxElements ?? 60;
  const connect = options.connect ?? defaultConnect;
  let session: Promise<SpiderBrowserSession> | undefined;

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

  const close = async (): Promise<boolean> => {
    const pending = session;
    session = undefined;
    if (!pending) return false;
    const browser = await pending.catch(() => undefined);
    if (!browser) return false;
    await browser.close();
    return true;
  };

  const where = async (browser: SpiderBrowserSession) => ({
    url: await browser.page.url(),
    title: await browser.page.title(),
  });

  const tools = {
    browser_open: tool({
      description:
        "Open a URL in a cloud browser and keep the page open for the other browser tools. Starts the session on first use, and navigates the same session after that. Use it for pages that need clicks, typing or a login flow. To only read a page, use scrape.",
      inputSchema: z.object({
        url: z.string().url().describe("Absolute URL to open, starting with http:// or https://"),
      }),
      execute: async ({ url }) => {
        const browser = await open();
        await browser.goto(url);
        return where(browser);
      },
    }),

    browser_observe: tool({
      description:
        "List the interactive elements on the current page: links, buttons and inputs, each with a CSS selector. Call it before browser_click or browser_fill to get a selector that exists.",
      inputSchema: z.object({}),
      execute: async () => {
        const browser = await current();
        const elements = parseElements(await browser.page.evaluate(OBSERVE_EXPRESSION));
        return {
          ...(await where(browser)),
          total: elements.length,
          elements: elements.slice(0, maxElements).map((e) => {
            const out: Record<string, string> = { selector: e.selector };
            for (const key of ["tag", "type", "text", "ariaLabel", "placeholder", "href"] as const) {
              const value = e[key];
              if (typeof value === "string" && value !== "") out[key] = value;
            }
            return out;
          }),
        };
      },
    }),

    browser_click: tool({
      description: "Click an element on the current page. Returns the URL and title after the click.",
      inputSchema: z.object({ selector: selectorInput }),
      execute: async ({ selector }) => {
        const browser = await current();
        await browser.page.click(selector);
        return where(browser);
      },
    }),

    browser_fill: tool({
      description:
        "Type a value into an input, textarea or select on the current page, replacing what is there. Follow with browser_press Enter or a click to submit.",
      inputSchema: z.object({
        selector: selectorInput,
        value: z.string().describe("The text to enter."),
      }),
      execute: async ({ selector, value }) => {
        const browser = await current();
        await browser.page.fill(selector, value);
        return { filled: selector };
      },
    }),

    browser_press: tool({
      description: "Press one key in the current page, for example Enter, Tab, Escape or ArrowDown.",
      inputSchema: z.object({
        key: z.string().min(1).describe("Key name, for example Enter."),
      }),
      execute: async ({ key }) => {
        const browser = await current();
        await browser.page.press(key);
        return where(browser);
      },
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
          .describe("How long to wait, in milliseconds. Defaults to 10000."),
      }),
      execute: async ({ selector, timeout_ms }) => {
        const browser = await current();
        await browser.page.waitForSelector(selector, timeout_ms ?? 10_000);
        return { found: selector };
      },
    }),

    browser_content: tool({
      description:
        "Read the current page. text returns the visible text, which suits most uses. html returns the rendered HTML.",
      inputSchema: z.object({
        format: z.enum(["text", "html"]).optional().describe("Defaults to text."),
      }),
      execute: async ({ format }) => {
        const browser = await current();
        const raw =
          format === "html"
            ? await browser.page.content()
            : await browser.page.evaluate("document.body ? document.body.innerText : ''");
        const { text, truncated } = cut(typeof raw === "string" ? raw : String(raw ?? ""), maxChars);
        return { ...(await where(browser)), content: text, ...(truncated ? { truncated: true } : {}) };
      },
    }),

    browser_screenshot: tool({
      description:
        "Take a PNG screenshot of the current page. Use it when the layout or an image matters and the text is not enough.",
      inputSchema: z.object({}),
      execute: async () => {
        const browser = await current();
        return { ...(await where(browser)), mediaType: "image/png", data: await browser.page.screenshot() };
      },
      // AI SDK 5 passes the output itself. AI SDK 6 and 7 pass { toolCallId, input, output }.
      toModelOutput: ((arg: unknown) => {
        const wrapped = typeof arg === "object" && arg !== null && "toolCallId" in arg && "output" in arg;
        const output = (wrapped ? (arg as { output: unknown }).output : arg) as {
          url?: string;
          mediaType: string;
          data: string;
        };
        return {
          type: "content",
          value: [
            { type: "text", text: `Screenshot of ${output.url ?? "the current page"}` },
            { type: wrapped ? "image-data" : "media", data: output.data, mediaType: output.mediaType },
          ],
        };
      }) as never,
    }),

    browser_evaluate: tool({
      description:
        "Run a JavaScript expression in the current page and return its result. Use it to read values the other tools do not expose.",
      inputSchema: z.object({
        expression: z.string().min(1).describe("A JavaScript expression, for example document.title."),
      }),
      execute: async ({ expression }) => {
        const browser = await current();
        const result = await browser.page.evaluate(expression);
        if (typeof result === "string") {
          const { text, truncated } = cut(result, maxChars);
          return { result: text, ...(truncated ? { truncated: true } : {}) };
        }
        const serialized = JSON.stringify(result);
        if (serialized !== undefined && serialized.length > maxChars) {
          return { result: serialized.slice(0, maxChars), truncated: true };
        }
        return { result: result ?? null };
      },
    }),

    browser_close: tool({
      description: "Close the browser session. Call it when the browser work is finished.",
      inputSchema: z.object({}),
      execute: async () => ({ closed: await close() }),
    }),
  };

  type Tools = Omit<typeof tools, "browser_evaluate"> & Partial<Pick<typeof tools, "browser_evaluate">>;
  const out: Tools = { ...tools };
  if (options.disableEvaluate) delete out.browser_evaluate;
  return { tools: out, close };
}
