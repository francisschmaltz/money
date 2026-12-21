// Node's global agent keeps sockets alive. Supertest starts a server on a
// fresh ephemeral port per request and closes it afterwards; when the OS
// hands that port to a later test's server, a pooled socket can still point
// at the old one, so the request reaches the wrong app (404) or hangs up.
// Tests that load supertest get one connection per request. The hook runs
// only when supertest loads, so other test files start as fast as before.
import { registerHooks } from "node:module";

registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (!url.endsWith("/node_modules/supertest/lib/test.js")) return result;
    return {
      ...result,
      source:
        'require("node:http").globalAgent = new (require("node:http").Agent)({ keepAlive: false });\n' +
        String(result.source),
    };
  },
});
