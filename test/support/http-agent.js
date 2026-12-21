// Supertest starts a server on a fresh ephemeral port per request and closes
// it afterwards. Two things can send that request to the wrong process:
// - Node's global agent keeps sockets alive, so when the OS hands the port
//   to a later test's server, a pooled socket can still point at the old one.
// - Supertest listens on every interface but connects to 127.0.0.1. On macOS
//   another local process (a browser, a dev server) can hold 127.0.0.1 on the
//   same port, and the more specific address wins: a 404 from someone else.
//   When the server listens on IPv6 it is reached over ::1 instead, which an
//   IPv4 listener cannot intercept.
// Tests that load supertest get one connection per request. The hook runs
// only when supertest loads, so other test files start as fast as before.
import { registerHooks } from "node:module";

const LOOPBACK = "return protocol + '://127.0.0.1:' + port + path;";

registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (!url.endsWith("/node_modules/supertest/lib/test.js")) return result;
    const source = String(result.source);
    if (!source.includes(LOOPBACK)) {
      throw new Error("supertest changed how it connects; update test/support/http-agent.js");
    }
    return {
      ...result,
      source:
        'require("node:http").globalAgent = new (require("node:http").Agent)({ keepAlive: false });\n' +
        source.replace(
          LOOPBACK,
          "return protocol + (app.address().family === 'IPv6' ? '://[::1]:' : '://127.0.0.1:') + port + path;",
        ),
    };
  },
});
