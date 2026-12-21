import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import request from "supertest";

import { createApp } from "../app/app.js";
import { loadConfig } from "../app/config.js";
import { createDemoFinanceService } from "../app/services/demoFinanceService.js";
import { createDemoAppearancePreferenceService } from "../app/services/appearancePreferenceService.js";

// superagent decodes gzip and brotli; keep the decoded bytes as a Buffer.
function rawBody(response, callback) {
  const chunks = [];
  response.on("data", (chunk) => chunks.push(chunk));
  response.on("end", () => callback(null, Buffer.concat(chunks)));
}

const wireBytes = (response) => Number(response.headers["content-length"]);

function demoApp() {
  const config = loadConfig(
    { NODE_ENV: "test", AUTH_MODE: "mock", DEMO_MODE: "true" },
    [],
  );
  return createApp({
    config,
    financeService: createDemoFinanceService(),
    appearancePreferenceService: createDemoAppearancePreferenceService(),
  });
}

async function page(agent, path) {
  const response = await agent
    .get(path)
    .set("Accept-Encoding", "br")
    .buffer(true)
    .parse(rawBody)
    .expect(200);
  return { response, html: response.body.toString("utf8") };
}

test("pages reference content-hashed assets and load charts only where drawn", async () => {
  const agent = request.agent(demoApp());
  const dashboard = await page(agent, "/");
  assert.equal(dashboard.response.headers["content-encoding"], "br");
  assert.equal(dashboard.response.headers["cache-control"], "private, no-cache");
  assert.ok(wireBytes(dashboard.response) < dashboard.html.length / 4);
  assert.match(dashboard.html, /\/css\/money\.css\?v=[\w-]{12}"/);
  assert.match(dashboard.html, /\/js\/money\.js\?v=[\w-]{12}"/);
  assert.match(dashboard.html, /\/vendor\/chart\/chart\.umd\.js\?v=/);

  const insights = await page(agent, "/insights");
  assert.doesNotMatch(insights.html, /chart\.umd\.js|\/js\/charts\.js/);
  assert.doesNotMatch(insights.html, /\/js\/transactions\.js/);
});

test("hashed assets are immutable, compressed, and revalidate by ETag", async () => {
  const app = demoApp();
  const { html } = await page(request.agent(app), "/");
  const url = html.match(/\/js\/money\.js\?v=[\w-]{12}/)[0];
  const source = await readFile("app/public/js/money.js");

  const compressed = await request(app)
    .get(url)
    .set("Accept-Encoding", "br, gzip")
    .buffer(true)
    .parse(rawBody)
    .expect(200);
  assert.equal(compressed.headers["cache-control"], "public, max-age=31536000, immutable");
  assert.equal(compressed.headers["content-encoding"], "br");
  assert.match(compressed.headers.vary, /Accept-Encoding/);
  assert.ok(wireBytes(compressed) < source.length / 4);
  assert.deepEqual(compressed.body, source);

  await request(app)
    .get(url)
    .set("Accept-Encoding", "br, gzip")
    .set("If-None-Match", compressed.headers.etag)
    .expect(304);

  const unversioned = await request(app)
    .get("/js/money.js")
    .set("Accept-Encoding", "identity")
    .buffer(true)
    .parse(rawBody)
    .expect(200);
  assert.equal(unversioned.headers["cache-control"], "public, max-age=0, must-revalidate");
  assert.equal(unversioned.headers["content-encoding"], undefined);
  assert.deepEqual(unversioned.body, source);

  await request(app).get("/js/unknown.js").expect(404);
});

test("JSON responses compress above the threshold and small ones pass through", async () => {
  const app = demoApp();
  const small = await request(app)
    .get("/health/live")
    .set("Accept-Encoding", "gzip")
    .expect(200);
  assert.equal(small.headers["content-encoding"], undefined);
  assert.deepEqual(small.body, { status: "ok" });

  const agent = request.agent(app);
  await page(agent, "/");
  const large = await agent
    .get("/api/v1/transactions?limit=50")
    .set("Accept-Encoding", "gzip")
    .buffer(true)
    .parse(rawBody)
    .expect(200);
  assert.equal(large.headers["content-encoding"], "gzip");
  assert.match(large.headers["content-type"], /application\/json; charset=utf-8/);
  assert.ok(wireBytes(large) < large.body.length / 2);
  assert.ok(Array.isArray(JSON.parse(large.body).data.transactions));
});
