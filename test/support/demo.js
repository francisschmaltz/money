import { loadConfig } from "../../app/config.js";
import { createDemoRuntime } from "../../app/demo/index.js";
import { freshnessLabel } from "../../app/dates.js";

export const DEMO_VIEWER = Object.freeze({
  id: "demo-user",
  name: "Demo User",
  email: "demo@example.com",
  initials: "DU",
  is_admin: true,
  isAdmin: true,
});

export function demoConfig(environment = {}) {
  return loadConfig({
    NODE_ENV: "test",
    DEMO_MODE: "true",
    AUTH_MODE: "mock",
    DATABASE_URL: "",
    ...environment,
  });
}

/**
 * The real runtime (services, repositories, read cache) over a private
 * copy of the seeded demo database. The seed runs once per process and
 * each call clones it, so tests can write freely.
 */
export async function demoServices(
  context,
  { scenario = "default", config = demoConfig() } = {},
) {
  const runtime = await createDemoRuntime(config, { scenario });
  context.after(() => runtime.close());
  return runtime;
}

/**
 * The model the web router renders for `view`, from the real services over
 * the seeded demo. Pass `test` itself for a module-level model.
 */
export async function demoPage(context, view, query = {}, options = {}) {
  const { financeService } = await demoServices(context, options);
  const model = await financeService.getPageData(view, {
    query,
    user: { id: "demo-user" },
  });
  if (model?.freshnessSource) {
    model.freshness = freshnessLabel(model.freshnessSource);
  }
  return { viewer: DEMO_VIEWER, ...model };
}
