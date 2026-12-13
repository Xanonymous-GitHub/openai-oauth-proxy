import type { AccountState } from "../codex/account.js";
import type { PlanType } from "../codex/generated/PlanType.js";

// `satisfies Record<PlanType, true>` makes tsc fail when Codex adds or removes
// a plan, instead of the admin contract silently rejecting it at runtime.
const PLAN_TYPE_KEYS = {
  free: true,
  go: true,
  plus: true,
  pro: true,
  prolite: true,
  promax: true,
  team: true,
  self_serve_business_prolite: true,
  self_serve_business_usage_based: true,
  business: true,
  ent26: true,
  hc_consumption: true,
  law: true,
  finserv: true,
  enterprise_cbp_automation: true,
  enterprise_cbp_usage_based: true,
  enterprise: true,
  edu: true,
  edu_plus: true,
  edu_pro: true,
  sci: true,
  sci_plus: true,
  unknown: true,
} satisfies Record<PlanType, true>;

const PLAN_TYPES: ReadonlySet<string> = new Set(Object.keys(PLAN_TYPE_KEYS));

export interface AdminResponse {
  state: AccountState;
  csrfToken: string;
  error?: "authentication_required";
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function accountState(value: unknown): AccountState | null {
  if (!record(value) || typeof value.type !== "string") return null;
  if (value.type === "checking" || value.type === "signed_out") {
    return { type: value.type };
  }
  if (
    value.type === "ready" &&
    (typeof value.email === "string" || value.email === null) &&
    typeof value.planType === "string" &&
    PLAN_TYPES.has(value.planType)
  ) {
    return {
      type: value.type,
      email: value.email,
      planType: value.planType as PlanType,
    };
  }
  if (
    value.type === "login_pending" &&
    typeof value.loginId === "string" &&
    typeof value.verificationUrl === "string" &&
    typeof value.userCode === "string"
  ) {
    return {
      type: value.type,
      loginId: value.loginId,
      verificationUrl: value.verificationUrl,
      userCode: value.userCode,
    };
  }
  if (value.type === "error" && value.code === "authentication_required") {
    return { type: value.type, code: value.code };
  }
  return null;
}

export function parseAdminResponse(value: unknown): AdminResponse | null {
  if (!record(value) || typeof value.csrfToken !== "string") return null;
  if (value.error !== undefined && value.error !== "authentication_required") {
    return null;
  }
  const state = accountState(value.state);
  if (!state) return null;
  return value.error === "authentication_required"
    ? { state, csrfToken: value.csrfToken, error: value.error }
    : { state, csrfToken: value.csrfToken };
}
