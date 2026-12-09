/**
 * How the platform authenticates to one product on a workflow's behalf.
 *
 * This is product knowledge (which header the product honours, which variable holds the login), and
 * it lives in `common/` rather than beside the broker for one reason: two callers ask about it. The
 * egress service applies the credential; authoring has to refuse a bounded write against a product
 * whose only credential would be an interactive session (ADR-BE-45 guard 5). A second copy of this
 * map is how the two answers would diverge.
 *
 * A product with no entry is refused rather than called anonymously — an unauthenticated POST would
 * be a silent, misleading `401` in the run panel instead of an operator-facing statement.
 */
export const EGRESS_AUTH: Readonly<Record<string, EgressAuth>> = {
  // EspoCRM answers `200` to `Authorization: Basic` for its administrator (measured on the running
  // instance); it has no API-key equivalent on a fresh install.
  'D01-01': { kind: 'basic', username: 'admin', passwordSecret: 'ESPOCRM_ADMIN_PASSWORD' },
  // OrangeHRM's API takes the same session cookie the UI does. There is no token to hold, so the
  // broker signs in as the administrator the installer already created — which is precisely why a
  // write to it stays W3: the broker would be acting as a person.
  'D07-01': {
    kind: 'session',
    usernameVariable: 'ORANGEHRM_ADMIN_USERNAME',
    passwordSecret: 'ORANGEHRM_ADMIN_PASSWORD',
  },
  'D09-01': { kind: 'bearer', tokenSecret: 'product_api_token' },
};

export type EgressAuth =
  | { readonly kind: 'basic'; readonly username: string; readonly passwordSecret: string }
  | {
      readonly kind: 'session';
      readonly usernameVariable: string;
      readonly passwordSecret: string;
    }
  | { readonly kind: 'bearer'; readonly tokenSecret: string };

/** The strategy's kind, or `null` when the product declares none. */
export function egressAuthKind(entryKey: string): EgressAuth['kind'] | null {
  return EGRESS_AUTH[entryKey]?.kind ?? null;
}

/** Whether the product has no egress credential at all — a refusal at validation, not on first run. */
export function egressAuthMissing(entryKey: string): boolean {
  return EGRESS_AUTH[entryKey] === undefined;
}
