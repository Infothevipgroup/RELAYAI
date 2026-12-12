export class UsageLimitError extends Error {
  constructor(kind = "usage", retryAt = null) {
    super(kind === "balance"
      ? "This connection reported a balance or spend limit. Your prompt is saved."
      : "This connection reached a usage limit. Your prompt is saved.");
    this.name = "UsageLimitError";
    this.kind = kind;
    this.retryAt = retryAt;
  }
}

function retryTime(value) {
  if (!value) return null;
  const now = Date.now();
  const date = /^\d+(?:\.\d+)?$/.test(value) ? now + Number(value) * 1000 : Date.parse(value);
  return Number.isFinite(date) && date > now && date < 8.64e15 ? date : null;
}

export function asUsageLimit(status, details, retryAfter) {
  const error = details?.error ?? details;
  const code = typeof error?.code === "string" ? error.code.toLowerCase() : "";
  const type = typeof error?.type === "string" ? error.type.toLowerCase() : "";
  const message = typeof error?.message === "string" ? error.message : "";
  const retryAt = retryTime(retryAfter);
  if (code === "subscription_sharing_usage_unavailable") return null;
  const balance = ["insufficient_quota", "insufficient_balance", "contract_spend_limit_reached", "billing_hard_limit_reached", "credit_balance_exhausted"];
  if (status === 402 || balance.includes(code) || balance.includes(type)
      || /credit balance (?:is )?too low|insufficient (?:account )?(?:balance|credits)|monthly spend cap/i.test(message)) {
    return new UsageLimitError("balance", retryAt);
  }
  if (status === 429 || [
    "subscription_sharing_usage_limit_exceeded", "rate_limit_exceeded", "usage_limit_exceeded",
    "quota_exceeded", "resource_exhausted",
  ].includes(code) || type === "rate_limit_error") {
    return new UsageLimitError("usage", retryAt);
  }
  return null;
}
