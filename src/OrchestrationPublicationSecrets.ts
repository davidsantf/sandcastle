/**
 * Secret-shaped content the host refuses to publish to GitHub, whatever its
 * source (captured feedback, validation logs or worker output). Publication
 * fails closed instead of silently redacting.
 */
const publishableSecret =
  /gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|Bearer [A-Za-z0-9._-]{20,}|-----BEGIN .*PRIVATE KEY/;

export const containsPublishableSecret = (text: string): boolean =>
  publishableSecret.test(text);
