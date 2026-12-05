/**
 * KubeTEE zero data retention: every request runs as ZDR, whatever the caller
 * asks. KubeTEE offers no retaining tier, so a caller cannot opt out, and the
 * work the service starts itself (robots.txt and sitemap fetches) is ZDR too.
 */
import type { DefaultModules } from "./defaults";
import type { PolicyModule } from "./modules";
import type { BaseRequestContext } from "./request-context";

/** Wraps a policy so every context it returns has `zeroDataRetention: true`. */
function kubeteeZeroDataRetentionPolicy(
  base: PolicyModule<BaseRequestContext>,
): PolicyModule<BaseRequestContext> {
  const policy: PolicyModule<BaseRequestContext> = {
    async admit(input) {
      const admission = await base.admit(input);
      if (!admission.ok) {
        return admission;
      }
      return {
        ...admission,
        ctx: { ...admission.ctx, zeroDataRetention: true },
      };
    },
    system(purpose, parent) {
      return { ...base.system(purpose, parent), zeroDataRetention: true };
    },
    async context(input) {
      const result = base.context
        ? await base.context(input)
        : {
            ok: true as const,
            ctx: { teamId: input.caller.teamId, zeroDataRetention: true },
          };
      if (!result.ok) {
        return result;
      }
      return { ...result, ctx: { ...result.ctx, zeroDataRetention: true } };
    },
  };
  if (base.admitScrapeUrl !== undefined) {
    policy.admitScrapeUrl = base.admitScrapeUrl.bind(base);
  }
  return policy;
}

/** Replaces the policy slot of `base` with the forced-ZDR policy. */
export function kubeteeZeroDataRetentionModules(
  base: DefaultModules,
): DefaultModules {
  return { ...base, policy: kubeteeZeroDataRetentionPolicy(base.policy) };
}
