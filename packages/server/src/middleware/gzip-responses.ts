import type { RequestHandler } from "express";
import { gzip } from "node:zlib";

/** Bodies smaller than this go as they are: gzip saves little on them. */
export const GZIP_MIN_BYTES = 16 * 1024;

/**
 * Level 1. On a 5.4 MB trace outline of 10,000 spans it gives 0.36 MB in
 * about 30 ms; levels 4 to 6 give 0.29–0.35 MB in 78–92 ms. The
 * compression runs on libuv's thread pool, not the event loop.
 */
export const GZIP_LEVEL = 1;

/**
 * Gzips a response body of GZIP_MIN_BYTES or more when the client accepts
 * gzip. Express's res.json ends in res.send, so wrapping send covers every
 * JSON answer: the trace list, a trace with or without payloads, the
 * cassette and the diff. Left as they are:
 * - HEAD requests;
 * - a response that already has a Content-Encoding;
 * - a body that is neither a string nor a Buffer, or has no Content-Type
 *   yet (res.send would pick one from the body's type, which a Buffer changes);
 * - a client that does not ask for gzip. No Accept-Encoding means identity
 *   here, as Python's urllib sends ("Accept-Encoding: identity"), which
 *   does not decompress.
 * Every response it sees carries Vary: Accept-Encoding, since its encoding
 * depends on that header. If gzip fails, the body goes uncompressed.
 */
export function gzipResponses(minBytes = GZIP_MIN_BYTES, level = GZIP_LEVEL): RequestHandler {
  return (request, response, next) => {
    const send = response.send.bind(response);
    response.send = (body?: unknown) => {
      response.vary("Accept-Encoding");
      const bytes = typeof body === "string" ? Buffer.from(body) : Buffer.isBuffer(body) ? body : null;
      if (
        bytes === null ||
        bytes.length < minBytes ||
        request.method === "HEAD" ||
        response.getHeader("Content-Encoding") !== undefined ||
        response.getHeader("Content-Type") === undefined ||
        request.acceptsEncodings("gzip", "identity") !== "gzip"
      ) {
        return send(body);
      }
      gzip(bytes, { level }, (error, compressed) => {
        if (error !== null) {
          send(body);
          return;
        }
        // Content-Type is set, so send keeps it for a Buffer.
        response.setHeader("Content-Encoding", "gzip");
        send(compressed);
      });
      return response;
    };
    next();
  };
}
