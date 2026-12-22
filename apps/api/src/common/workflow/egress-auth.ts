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
 *
 * Every entry names a credential the deployment already holds, so registering a product is a
 * statement about that product rather than a new secret to invent:
 *
 *   - `basic` with a fixed `username` — the product's administrator identity is fixed and only the
 *     password is configuration (EspoCRM's `admin`, Frappe's site `Administrator`);
 *   - `basic` with a `usernameVariable` — the login name is per-instance configuration (Mautic);
 *   - `bearer` — a token registered on the instance under a stable secret name (OpenProject);
 *   - `session` — the product issues no token, so the broker signs in and carries the cookie
 *     (OrangeHRM) or session token (Metabase) it receives. Guard 5 reads this kind as "not a
 *     machine credential", so such a product is a workflow **source** and never a write target.
 */
export const EGRESS_AUTH: Readonly<Record<string, EgressAuth>> = {
  // EspoCRM answers `200` to `Authorization: Basic` for its administrator (measured on the running
  // instance); it has no API-key equivalent on a fresh install.
  'D01-01': { kind: 'basic', username: 'admin', passwordSecret: 'ESPOCRM_ADMIN_PASSWORD' },
  /*
   * Mautic's REST API takes the administrator's login pair (`MAUTIC_ADMIN_USERNAME` /
   * `MAUTIC_ADMIN_PASSWORD`) as HTTP Basic, measured on the running 7.2.2 instance. The render set
   * writes `api_enabled` and `api_enable_basic_auth`, because both are off by default and every
   * call is refused twice until they are set.
   */
  'D02-01': {
    kind: 'basic',
    usernameVariable: 'MAUTIC_ADMIN_USERNAME',
    passwordSecret: 'MAUTIC_ADMIN_PASSWORD',
  },
  /*
   * Frappe's REST layer decodes `Authorization: Basic` as base64(`api_key:api_secret`), not as the
   * site user's login pair (`frappe.auth.validate_auth_via_api_keys`). The D06-01 bootstrap
   * therefore gives `Administrator` the API key `Administrator` and its encrypted API secret equal
   * to `ERPNEXT_ADMIN_PASSWORD` on every start; the fixed `username` below is that API key and
   * `passwordSecret` is the API secret. A site without that pair answers every Basic call `401`.
   */
  'D06-01': { kind: 'basic', username: 'Administrator', passwordSecret: 'ERPNEXT_ADMIN_PASSWORD' },
  // OrangeHRM's API takes the same session cookie the UI does. There is no token to hold, so the
  // broker signs in as the administrator the installer already created — which is precisely why a
  // write to it stays W3: the broker would be acting as a person.
  'D07-01': {
    kind: 'session',
    login: 'orangehrm',
    usernameVariable: 'ORANGEHRM_ADMIN_USERNAME',
    passwordSecret: 'ORANGEHRM_ADMIN_PASSWORD',
  },
  'D09-01': { kind: 'bearer', tokenSecret: 'product_api_token' },
  /*
   * Metabase's open-source edition issues no API keys (they are a Pro/Enterprise feature), so the
   * only machine credential is an administrator login pair, exchanged for a session at
   * `POST /api/session`. Both halves are instance secrets: the administrator is created through the
   * product's `/setup` after the deployment, so no environment variable can carry it.
   */
  'D11-01': {
    kind: 'session',
    login: 'metabase',
    usernameSecret: 'MB_ADMIN_EMAIL',
    passwordSecret: 'MB_ADMIN_PASSWORD',
  },
};

export type EgressAuth =
  | { readonly kind: 'basic'; readonly username: string; readonly passwordSecret: string }
  | {
      readonly kind: 'basic';
      readonly usernameVariable: string;
      readonly passwordSecret: string;
    }
  | {
      readonly kind: 'session';
      readonly login: 'orangehrm';
      readonly usernameVariable: string;
      readonly passwordSecret: string;
    }
  | {
      readonly kind: 'session';
      readonly login: 'metabase';
      readonly usernameSecret: string;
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
