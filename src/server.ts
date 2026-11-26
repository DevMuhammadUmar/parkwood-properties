import "./lib/error-capture";

import { consumeLastCapturedError } from "./lib/error-capture";
import { renderErrorPage } from "./lib/error-page";

type ServerEntry = {
  fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response> | Response;
};

let serverEntryPromise: Promise<ServerEntry> | undefined;

async function getServerEntry(): Promise<ServerEntry> {
  if (!serverEntryPromise) {
    serverEntryPromise = import("@tanstack/react-start/server-entry").then(
      (m) => (m.default ?? m) as ServerEntry,
    );
  }
  return serverEntryPromise;
}

// h3 swallows in-handler throws into a normal 500 Response with body
// {"unhandled":true,"message":"HTTPError"} — try/catch alone never fires for those.
async function normalizeCatastrophicSsrResponse(response: Response): Promise<Response> {
  if (response.status < 500) return response;
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return response;

  const body = await response.clone().text();
  if (!isH3SwallowedErrorBody(body)) return response;

  console.error(consumeLastCapturedError() ?? new Error(`h3 swallowed SSR error: ${body}`));
  return new Response(renderErrorPage(), {
    status: 500,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function isH3SwallowedErrorBody(body: string): boolean {
  try {
    const payload = JSON.parse(body) as { unhandled?: unknown; message?: unknown };
    return payload.unhandled === true && payload.message === "HTTPError";
  } catch {
    return false;
  }
}

const CANONICAL_HOST = "parkwoodproperties.ae";
const REDIRECT_HOSTS = new Set([CANONICAL_HOST, `www.${CANONICAL_HOST}`]);

function getEffectiveProtocol(request: Request, url: URL): string {
  const forwardedProto = request.headers
    .get("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  if (forwardedProto === "http" || forwardedProto === "https") {
    return forwardedProto;
  }

  const cfVisitor = request.headers.get("cf-visitor");
  if (cfVisitor) {
    try {
      const parsed = JSON.parse(cfVisitor) as { scheme?: unknown };
      if (parsed.scheme === "http" || parsed.scheme === "https") {
        return parsed.scheme;
      }
    } catch {
      // Ignore malformed cf-visitor header
    }
  }

  return url.protocol.replace(":", "").toLowerCase();
}

function getEffectiveHost(request: Request, url: URL): string {
  const rawHost =
    request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() ||
    request.headers.get("host")?.trim() ||
    url.hostname;
  return rawHost.replace(/:\d+$/, "").toLowerCase();
}

function getCanonicalRedirect(request: Request): Response | null {
  if (request.method !== "GET" && request.method !== "HEAD") return null;

  const url = new URL(request.url);
  const host = getEffectiveHost(request, url);
  const proto = getEffectiveProtocol(request, url);
  const isProductionDomain = REDIRECT_HOSTS.has(host);

  let shouldRedirect = false;

  // Enforce single-hop HTTPS + non-www canonical host for parkwoodproperties.ae and www.parkwoodproperties.ae
  if (isProductionDomain && (host !== CANONICAL_HOST || proto !== "https")) {
    url.protocol = "https:";
    url.hostname = CANONICAL_HOST;
    url.port = "";
    shouldRedirect = true;
  }

  // Permanently strip non-root trailing slashes (/about/ -> /about) in the same hop
  if (url.pathname.length > 1 && url.pathname.endsWith("/")) {
    url.pathname = url.pathname.replace(/\/+$/, "") || "/";
    if (isProductionDomain) {
      url.protocol = "https:";
      url.hostname = CANONICAL_HOST;
      url.port = "";
    }
    shouldRedirect = true;
  }

  if (!shouldRedirect) return null;

  // For local/dev hosts, keep relative Location path+query; for production domain, emit full canonical URL
  const location = isProductionDomain ? url.toString() : `${url.pathname}${url.search}`;

  return new Response(null, {
    status: 301,
    headers: {
      location,
      "cache-control": "public, max-age=3600",
    },
  });
}

export default {
  async fetch(request: Request, env: unknown, ctx: unknown) {
    try {
      const redirect = getCanonicalRedirect(request);
      if (redirect) return redirect;

      const handler = await getServerEntry();
      const response = await handler.fetch(request, env, ctx);
      const normalized = await normalizeCatastrophicSsrResponse(response);

      const url = new URL(request.url);
      const headers = new Headers(normalized.headers);
      let headersModified = false;

      if (url.pathname === "/__forms.html") {
        headers.set("x-robots-tag", "noindex, nofollow");
        headersModified = true;
      }

      // Enable HSTS ONLY after verifying valid SSL certificates on BOTH parkwoodproperties.ae and www.parkwoodproperties.ae:
      // const host = getEffectiveHost(request, url);
      // const proto = getEffectiveProtocol(request, url);
      // if (host === CANONICAL_HOST && proto === "https") {
      //   headers.set("strict-transport-security", "max-age=31536000; includeSubDomains");
      //   headersModified = true;
      // }

      if (headersModified) {
        return new Response(normalized.body, {
          status: normalized.status,
          statusText: normalized.statusText,
          headers,
        });
      }

      return normalized;
    } catch (error) {
      console.error(error);
      return new Response(renderErrorPage(), {
        status: 500,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
  },
};
