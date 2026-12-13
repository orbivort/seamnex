/**
 * One validator for the two hostnames a production install has to name.
 *
 * Both renderers (`edge-routes.mjs`, `realm.mjs`) fail the same way if the value is wrong, and the
 * failure is expensive to diagnose: `Host(\`https://app.example.com\`)` matches nothing, and a
 * `redirect_uri` with a scheme in the wrong place is rejected by Keycloak at sign-in rather than at
 * install. Naming the variable is the whole point of checking here.
 */

/** @returns {string} The host, trimmed, or throws with the variable that has to change. */
export function assertHostname(value, variable) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(
      `${variable} is empty: a production install needs a hostname (for example app.example.com)`,
    );
  }
  const host = value.trim();
  if (host.includes('://') || /[/\\:?#\s`'"]/.test(host)) {
    throw new Error(
      `${variable} must be a bare hostname (app.example.com), not a URL or a path — found ${JSON.stringify(value)}`,
    );
  }
  if (!host.includes('.')) {
    throw new Error(
      `${variable} must be a fully qualified name with at least one dot — found ${JSON.stringify(value)}`,
    );
  }
  // One label at a time, and character-by-character rather than with one pattern: the equivalent
  // single expression nests a quantifier inside a repeated group, which is the shape a backtracking
  // engine can be made to chew on, and the loop also enforces the 63-octet limit a pattern cannot.
  for (const label of host.split('.')) {
    const valid =
      label.length > 0 &&
      label.length <= 63 &&
      /^[a-z0-9-]+$/i.test(label) &&
      !label.startsWith('-') &&
      !label.endsWith('-');
    if (!valid) {
      throw new Error(
        `${variable} has an invalid label ${JSON.stringify(label)} — found ${JSON.stringify(value)}`,
      );
    }
  }
  return host;
}
