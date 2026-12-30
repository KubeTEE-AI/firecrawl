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
import type { ServiceConfig } from "./service";
import { kubeteeClientFieldsExtension } from "./service/kubetee-client-fields";
import {
  kubeteeMeteredModules,
  kubeteeMeteringExtension,
} from "./service/kubetee-metering";
import { kubeteeZeroDataRetentionModules } from "./service/kubetee-zdr";

/**
 * What the service of every process role is made of. KubeTEE fork: responses
 * report the credits a call is worth (`creditsUsed`), every request runs with
 * zero data retention, and some fields of hosted clients are ignored.
 */
export function serviceConfig() {
  return {
    modules: kubeteeZeroDataRetentionModules(
      kubeteeMeteredModules(defaultModules()),
    ),
    extensions: [kubeteeMeteringExtension, kubeteeClientFieldsExtension],
  } satisfies ServiceConfig;
}

/** Builds the service and starts one of its process roles in this process. */
export function startRole(role: string): Promise<void> {
  return run(createService(serviceConfig(), coreParts()), role, __filename);
}

if (require.main === module) {
  const [role = ""] = process.argv.splice(2, 1);
  void startRole(role);
}
