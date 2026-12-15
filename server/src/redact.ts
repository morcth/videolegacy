/**
 * Redact bearer tokens from a request URL before error logging:
 *  - a `/r/<token>` page path becomes `/r/[redacted]`;
 *  - `?token=...` / `&token=...` query values become `token=[redacted]`.
 * The route, other query params, and the failure detail survive; the
 * credential never reaches the log.
 */
export function redactTokenQuery(rawUrl: string): string {
  return rawUrl
    .replace(/^\/r\/[^/?#]+/, "/r/[redacted]")
    .replace(/([?&]token=)[^&#]*/gi, "$1[redacted]");
}
