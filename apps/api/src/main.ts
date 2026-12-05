/*
 * The entry point of every process: `node dist/src/main.js <role> [arguments]`.
 *
 * The role name is taken out of `process.argv`, so a role sees the same
 * arguments whichever file its process was started from.
 *
 * This file and what it imports load nothing with a side effect, so the first
 * code a process runs is still its role's own module.
 */
import { coreParts, createService, defaultModules, run } from "./service";
import type { DefaultModules } from "./service";
import { kubeteeMeteredModules } from "./service/kubetee-metering";
import { kubeteeZeroDataRetentionModules } from "./service/kubetee-zdr";

/**
 * The module slots of every process role. KubeTEE fork: billing reports
 * Firecrawl credits (`creditsUsed`) for the gateway to price, the job store
 * keeps per-request credit totals for crawl and batch-scrape status, and every
 * request runs with zero data retention.
 */
export function serviceModules(): DefaultModules {
  return kubeteeZeroDataRetentionModules(
    kubeteeMeteredModules(defaultModules()),
  );
}

/** Builds the service and starts one of its process roles in this process. */
export function startRole(role: string): Promise<void> {
  return run(
    createService({ modules: serviceModules() }, coreParts()),
    role,
    __filename,
  );
}

if (require.main === module) {
  const [role = ""] = process.argv.splice(2, 1);
  void startRole(role);
}
