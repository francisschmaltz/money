import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { iconStylesheet } from "./icons.js";

const appRoot = fileURLToPath(new URL("./", import.meta.url));
const projectRoot = fileURLToPath(new URL("../", import.meta.url));

const CONTENT_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
};
const COMPRESSIBLE = new Set([".css", ".js", ".svg"]);
const IMMUTABLE = "public, max-age=31536000, immutable";
const REVALIDATE = "public, max-age=0, must-revalidate";

export const ASSET_FILES = Object.freeze({
  "/css/money.css": path.join(appRoot, "public/css/money.css"),
  "/js/theme.js": path.join(appRoot, "public/js/theme.js"),
  "/js/charts.js": path.join(appRoot, "public/js/charts.js"),
  "/js/money.js": path.join(appRoot, "public/js/money.js"),
  "/js/transactions.js": path.join(appRoot, "public/js/transactions.js"),
  "/vendor/chart/chart.umd.js": path.join(
    projectRoot,
    "node_modules/chart.js/dist/chart.umd.js",
  ),
  // Built once at boot from the icons the source uses.
  "/css/icons.css": iconStylesheet,
});

const ENCODINGS = ["br", "gzip"];
const brotliAsync = promisify(zlib.brotliCompress);
const gzipAsync = promisify(zlib.gzip);

function brotliOptions(body, quality) {
  return {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: quality,
      [zlib.constants.BROTLI_PARAM_SIZE_HINT]: body.length,
    },
  };
}

// Fast enough to run inline (~7 ms for the largest file).
function compressNow(body, encoding) {
  return encoding === "br"
    ? zlib.brotliCompressSync(body, brotliOptions(body, 9))
    : zlib.gzipSync(body, { level: 6 });
}

// Best ratio, built off the request path.
function compressBest(body, encoding) {
  return encoding === "br"
    ? brotliAsync(body, brotliOptions(body, 11))
    : gzipAsync(body, { level: 9 });
}

/**
 * Serves a fixed set of static files from memory with content-hashed URLs.
 * An entry is a file path, or a function that builds the body once.
 * A request carrying the current hash is cached for a year; anything else
 * revalidates. Compressed variants are built once per file version.
 */
export function createAssetRegistry({
  files = ASSET_FILES,
  reloadOnChange = false,
} = {}) {
  const loaded = new Map();

  function load(urlPath) {
    const file = files[urlPath];
    if (!file) return null;
    const cached = loaded.get(urlPath);
    const generated = typeof file === "function";
    if (cached && (generated || !reloadOnChange)) return cached;
    const { mtimeMs = 0, size = 0 } = generated ? {} : statSync(file);
    if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
      return cached;
    }
    const body = generated ? Buffer.from(file()) : readFileSync(file);
    const extension = path.extname(urlPath);
    const asset = {
      body,
      size,
      mtimeMs,
      hash: createHash("sha256").update(body).digest("base64url").slice(0, 12),
      type: CONTENT_TYPES[extension] ?? "application/octet-stream",
      compressible: COMPRESSIBLE.has(extension),
      variants: new Map(),
    };
    loaded.set(urlPath, asset);
    if (asset.compressible) {
      for (const encoding of ENCODINGS) {
        compressBest(body, encoding).then(
          (compressed) => asset.variants.set(encoding, compressed),
          () => {},
        );
      }
    }
    return asset;
  }

  function variant(asset, encoding) {
    return asset.variants.get(encoding) ?? compressNow(asset.body, encoding);
  }

  function url(urlPath) {
    const asset = load(urlPath);
    if (!asset) throw new Error(`Unknown asset: ${urlPath}`);
    return `${urlPath}?v=${asset.hash}`;
  }

  function middleware(request, response, next) {
    if (request.method !== "GET" && request.method !== "HEAD") return next();
    const asset = load(request.path);
    if (!asset) return next();

    const encoding = asset.compressible
      ? request.acceptsEncodings("br", "gzip", "identity") || "identity"
      : "identity";
    response.set({
      "Content-Type": asset.type,
      "Cache-Control": request.query.v === asset.hash ? IMMUTABLE : REVALIDATE,
      ETag: `"${asset.hash}-${encoding}"`,
    });
    if (asset.compressible) response.vary("Accept-Encoding");
    if (request.fresh) return response.status(304).end();

    const body = encoding === "identity" ? asset.body : variant(asset, encoding);
    if (encoding !== "identity") response.set("Content-Encoding", encoding);
    response.set("Content-Length", String(body.length));
    return request.method === "HEAD" ? response.end() : response.end(body);
  }

  for (const urlPath of Object.keys(files)) load(urlPath);
  return { url, middleware };
}
