import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

import express, { type RequestHandler, type Router } from "express";

/**
 * The trace viewer is a static build (packages/web/dist) that talks only to
 * this server, so its policy allows its own origin and nothing else:
 *
 * - script-src and style-src 'self': the build has no inline scripts or
 *   styles (React sets element styles through the CSSOM, which CSP allows),
 *   so markup injected through a payload could not run code.
 * - connect-src 'self': even injected code could not send the API key to
 *   another host.
 * - img-src 'self': no data: URIs (the build inlines no assets) and no
 *   images from payload URLs.
 * - frame-ancestors 'none' with X-Frame-Options for older browsers: no
 *   clickjacking.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

/**
 * Sent with every response, API included: they cost nothing on JSON and
 * keep a browser from sniffing a payload into HTML or leaking the URL.
 */
export const securityHeaders: RequestHandler = (_request, response, next) => {
  response.setHeader("Content-Security-Policy", CONTENT_SECURITY_POLICY);
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Frame-Options", "DENY");
  next();
};

/** Paths that belong to the API: never answered with the UI. */
const API_PREFIXES = ["/v1", "/api", "/otlp", "/health", "/healthz", "/runs"];

/** Pages that anyone with the link can open. A search engine that found one would show it to everyone. */
const SHARED_RUNS = "/shared/";

/**
 * What a chat shows below such a link. The same for every link, so that it
 * says neither whose run it is nor whether the link still works.
 */
const PREVIEW = [
  '<meta name="description" content="Every step of an AI agent’s run: what it was asked, what it called, and where it went wrong.">',
  '<meta property="og:site_name" content="Reincarn8">',
  '<meta property="og:title" content="A run in Reincarn8">',
  '<meta property="og:description" content="Every step of an AI agent’s run: what it was asked, what it called, and where it went wrong.">',
].join("");

export function isApiPath(requestPath: string): boolean {
  return API_PREFIXES.some((prefix) => requestPath === prefix || requestPath.startsWith(`${prefix}/`));
}

/**
 * Whether the client asked for a page. `req.accepts("html")` would also
 * match `*\/*`, which curl and fetch send, so an API typo would get HTML.
 */
export function wantsHtml(acceptHeader: string | undefined): boolean {
  return acceptHeader !== undefined && acceptHeader.toLowerCase().includes("text/html");
}

/** The default build location, from src/web or dist/web alike. */
export function defaultUiDir(): string {
  return path.resolve(__dirname, "..", "..", "..", "web", "dist");
}

/** The UI directory to serve, or null when there is no build in it. */
export function findUiDir(configured: string | undefined = process.env.REINCARN8_UI_DIR): {
  dir: string;
  built: boolean;
} {
  const dir = configured !== undefined && configured !== "" ? path.resolve(configured) : defaultUiDir();
  return { dir, built: existsSync(path.join(dir, "index.html")) };
}

/**
 * Serves the built UI: its files, and index.html for any other page a
 * browser asks for (GET or HEAD outside the API, with an Accept header
 * that names text/html), so /traces/... links work on reload. A shared run's
 * page is for any Accept header: a chat that looks for a preview sends `*\/*`.
 */
export function createUiRouter(uiDir: string): Router {
  const router = express.Router();
  const indexFile = path.join(uiDir, "index.html");

  router.use(
    express.static(uiDir, {
      index: false,
      redirect: false,
      setHeaders(response, filePath) {
        // Vite puts a content hash in every file name under assets/.
        const hashed = path.relative(uiDir, filePath).split(path.sep)[0] === "assets";
        response.setHeader("Cache-Control", hashed ? "public, max-age=31536000, immutable" : "no-cache");
      },
    }),
  );

  router.use(async (request, response, next) => {
    const isShared = request.path.startsWith(SHARED_RUNS);
    if (
      (request.method !== "GET" && request.method !== "HEAD") ||
      isApiPath(request.path) ||
      !(isShared || wantsHtml(request.headers.accept))
    ) {
      next();
      return;
    }
    response.setHeader("Cache-Control", "no-cache");
    if (isShared) {
      response.setHeader("X-Robots-Tag", "noindex");
      const page = await readFile(indexFile, "utf8");
      response.type("html").send(page.replace("</head>", `${PREVIEW}</head>`));
      return;
    }
    response.sendFile(indexFile, (error) => {
      if (error !== undefined && !response.headersSent) {
        next(error);
      }
    });
  });

  return router;
}

/** Text for an HTML page. */
function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/**
 * Without a UI build: a page a browser asks for gets a short page saying
 * how to build it (404, so nothing caches it as the viewer), not the API's
 * JSON 404. Anything else falls through to that 404, as before.
 */
export function createUiNotBuiltRouter(uiDir: string): Router {
  const router = express.Router();
  const page = [
    "<!DOCTYPE html>",
    '<html lang="en">',
    '<head><meta charset="utf-8"><title>Reincarn8: the web UI isn\'t built</title></head>',
    "<body>",
    "<h1>The web UI isn't built</h1>",
    "<p>Run <code>npm run build</code> in the repository, then restart the server.</p>",
    `<p>The server looked for it in <code>${escapeHtml(uiDir)}</code>. The API works without it.</p>`,
    "</body>",
    "</html>",
    "",
  ].join("\n");
  router.use((request, response, next) => {
    if ((request.method !== "GET" && request.method !== "HEAD") || isApiPath(request.path) || !wantsHtml(request.headers.accept)) {
      next();
      return;
    }
    response.status(404).setHeader("Cache-Control", "no-store");
    response.type("html").send(page);
  });
  return router;
}
