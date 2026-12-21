import zlib from "node:zlib";

const COMPRESSIBLE_TYPE = /^(?:text\/|application\/(?:json|javascript)|application\/[\w.+-]+\+json)/i;

/**
 * Compresses buffered responses (res.send, res.json, res.render). Streamed
 * responses such as the MCP transport write directly and pass through.
 */
export function compressResponses({ threshold = 1024 } = {}) {
  return function compressionMiddleware(request, response, next) {
    const send = response.send;
    response.send = function sendCompressed(body) {
      if (
        (typeof body !== "string" && !Buffer.isBuffer(body)) ||
        request.method === "HEAD" ||
        response.get("Content-Encoding")
      ) {
        return send.call(this, body);
      }
      if (typeof body === "string") {
        if (!response.get("Content-Type")) response.type("html");
        const type = response.get("Content-Type");
        if (!/charset=/i.test(type)) {
          response.set("Content-Type", `${type}; charset=utf-8`);
        }
      }
      const raw = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
      if (
        raw.length < threshold ||
        !COMPRESSIBLE_TYPE.test(response.get("Content-Type") ?? "")
      ) {
        return send.call(this, body);
      }
      response.vary("Accept-Encoding");
      const encoding = request.acceptsEncodings("br", "gzip", "identity");
      if (encoding === "br") {
        response.set("Content-Encoding", "br");
        return send.call(
          this,
          zlib.brotliCompressSync(raw, {
            params: {
              [zlib.constants.BROTLI_PARAM_QUALITY]: 5,
              [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
            },
          }),
        );
      }
      if (encoding === "gzip") {
        response.set("Content-Encoding", "gzip");
        return send.call(this, zlib.gzipSync(raw, { level: 6 }));
      }
      return send.call(this, body);
    };
    next();
  };
}
