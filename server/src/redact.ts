/**
 * Redact bearer tokens from a request URL before error logging:
 *  - a `/r/<token>` page path becomes `/r/[redacted]` — origin-form and
 *    proxy-style absolute-form targets (`http://host/r/<token>`) alike,
 *    stopping at the next `/`, `?`, or `#` so the query stays untouched by
 *    the path rule;
 *  - `?token=...` / `&token=...` query values become `token=[redacted]`.
 * The route, other query params, and the failure detail survive; the
 * credential never reaches the log.
 */
export function redactTokenQuery(rawUrl: string): string {
  return rawUrl
    .replace(/\/r\/[^/?#]+/g, "/r/[redacted]")
    .replace(/([?&]token=)[^&#]*/gi, "$1[redacted]");
}
