import { randomBytes } from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as path from "path";
import { appFolder, engine } from "./engine";

/**
 * The diagram application as a read-only web page on this machine, for agents with a browser tool. The address holds a
 * random key, belongs to one state of one diagram, and works for 15 minutes. It never carries the token of the gateway.
 */

const ROUTE = "/diagram/view/";
const LIFETIME_MS = 15 * 60_000;

interface Preview {
  document: string;
  info: { id: string; project: string; revision: number };
  elements: string[];
  until: number;
}

const previews = new Map<string, Preview>();

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};

function sweep(): void {
  for (const [key, { until }] of previews) if (until < Date.now()) previews.delete(key);
}

export function createPreview(port: number, preview: Omit<Preview, "until">): string {
  sweep();
  const key = randomBytes(24).toString("hex");
  previews.set(key, { ...preview, until: Date.now() + LIFETIME_MS });
  return `http://127.0.0.1:${port}${ROUTE}${key}/`;
}

/** JSON that can stand inside of a script. */
const inScript = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

/** Takes the place of the extension: gives the application its diagram, and lets the browser save an export. */
const hostScript = ({ document, info, elements }: Preview) => `
(() => {
  const say = (message) => window.postMessage({ channel: "arc-host", api: ${engine().versions().hostApi}, ...message }, location.origin);
  const answer = (id, isDone) => say({ type: "answer", id, isDone });
  let state;
  const elementIds = ${inScript(elements)};
  window.acquireVsCodeApi = () => ({
    getState: () => state,
    // The application keeps its place for the first time when it is on the screen.
    setState: (next) => {
      if (!state && elementIds.length) say({ type: "command", command: { name: "show", elementIds } });
      state = next;
    },
    postMessage: (message) => {
      if (message.type === "ready") {
        say({ type: "init", settings: {}, ideTheme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light", isReadOnly: true,
          document: ${inScript(document)}, info: ${inScript(info)} });
      } else if (message.type === "save-file") {
        const link = Object.assign(document.createElement("a"), { href: URL.createObjectURL(new Blob([message.data], { type: message.mime })), download: message.name });
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 60000);
        answer(message.id, true);
      } else if (message.type === "copy-text") {
        navigator.clipboard.writeText(message.text).then(() => answer(message.id, true), () => answer(message.id, false));
      } else if (message.type === "pick-file") {
        answer(message.id, false);
      }
    },
  });
})();`;

/** Answers a request for a preview. False when the address is not one. */
export function servePreview(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  const url = (req.url ?? "").split("?")[0];
  if (!url.startsWith(ROUTE)) return false;
  const deny = (status: number, text: string) => {
    res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" }).end(text);
    return true;
  };
  // Another website could let its own name point to 127.0.0.1 and read the page through it.
  if (!/^(127\.0\.0\.1|localhost):\d+$/.test(String(req.headers.host ?? ""))) return deny(403, "Forbidden");
  if (req.method !== "GET" && req.method !== "HEAD") return deny(405, "Method not allowed");
  sweep();
  const [key, ...rest] = url.slice(ROUTE.length).split("/");
  const preview = previews.get(key);
  if (!preview) return deny(404, "This preview has ended. Ask for a new one with open_diagram.");

  let name: string;
  try {
    name = decodeURIComponent(rest.join("/")) || "index.html";
  } catch {
    return deny(400, "Bad request");
  }
  const root = appFolder();
  const file = path.resolve(root, name);
  if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return deny(404, "Not found");
  let data: string | Buffer = fs.readFileSync(file);
  const headers: Record<string, string> = {
    "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  };
  if (name === "index.html") {
    const nonce = randomBytes(16).toString("base64");
    headers["Content-Security-Policy"] =
      `default-src 'none'; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src blob:; font-src 'self' data:; connect-src 'self' data: blob:; worker-src blob:; frame-ancestors 'none'; base-uri 'none'`;
    data = data.toString("utf8").replace("</head>", () => `<script nonce="${nonce}">${hostScript(preview)}</script></head>`);
  }
  res.writeHead(200, headers).end(req.method === "HEAD" ? undefined : data);
  return true;
}
