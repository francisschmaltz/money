import { migrate } from "../db/migrate.js";
import { createPglitePool } from "../db/pglite.js";
import { createRuntime } from "../runtime.js";
import { createInsightService } from "../services/insightService.js";
import { RecurringService } from "../services/recurringDetector.js";
import { seedDemo } from "./seed.js";

const templates = new Map();

// Starts the process clock at `iso` and lets it run from there, so a demo
// started for screenshots shows the same dates every time. PGlite reads
// the same clock, so SQL's now() and current_date follow it too.
function pinClock(iso) {
  const RealDate = globalThis.Date;
  const offset = Date.parse(iso) - RealDate.now();
  class DemoDate extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : [RealDate.now() + offset]));
    }

    static now() {
      return RealDate.now() + offset;
    }
  }
  globalThis.Date = DemoDate;
}

async function seededTemplate(config, scenario) {
  const pool = await createPglitePool();
  await migrate(pool);
  const runtime = createRuntime(config, { pool });
  await seedDemo(pool, {
    scenario,
    repository: runtime.repository,
    planningService: runtime.planningService,
    recurringService: new RecurringService({ repository: runtime.repository }),
    insightService: createInsightService({
      repository: runtime.repository,
      narrativeService: runtime.narrativeService,
      baseUrl: config.mcp.cardBaseUrl,
    }),
  });
  // Keep the bytes, not the database: an open PGlite holds the process
  // open for Postgres's idle timers.
  const dump = await pool.db.dumpDataDir("none");
  await pool.end();
  return dump;
}

/**
 * The real runtime over an in-process PGlite holding a seeded demo
 * household. Each scenario is seeded once per process; every runtime loads
 * its own copy, so writes in one never leak into another.
 */
export async function createDemoRuntime(config, { scenario = config.demoScenario } = {}) {
  if (config.demoNow && !templates.size) pinClock(config.demoNow);
  if (!templates.has(scenario)) {
    templates.set(scenario, seededTemplate(config, scenario));
  }
  const pool = await createPglitePool({
    loadDataDir: await templates.get(scenario),
  });
  return createRuntime(config, { pool });
}
