import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG } from '../../../config/config.module';
import type { AppConfig } from '../../../config/config';
import { projectName } from '../../../common/docker/naming';
import { redactValue } from '../../../common/logging/masking';
import { SECRETS_SERVICE, type SecretsService } from '../../m15-secrets/secrets.contract';
import type {
  CreatedProductUser,
  FoundProductUser,
  ProductApiResult,
  ProductProvisioningAdapter,
  ProductProvisioningTarget,
} from '../provisioning-adapter';
import {
  withAtomicCrmDatabase,
  type AtomicCrmDatabaseClient,
  type AtomicCrmDatabaseConfig,
} from './atomic-crm-db';
import { atomicCrmEmail } from './atomic-crm-login';

/**
 * ADR-BE-22 §Credentials — D01-03 Atomic CRM 2.0.0 provisioning on the pinned Supabase schema.
 *
 * Atomic CRM's product model puts the sign-in identity in GoTrue (`auth.users` + the email
 * `auth.identities` row) and the sales profile in `public.sales`; the unmodified
 * `handle_new_user()` trigger creates that profile when a GoTrue user is inserted. The platform
 * has the instance's database credential (`ATOMIC_CRM_DB_PASSWORD`) and no service-role key, and
 * the bundled `users` function requires SMTP for its invitation mail. Provisioning therefore writes
 * the same rows GoTrue's admin createUser and Atomic CRM's invitation flow write, in one
 * transaction:
 *
 *   1. insert the `public.user_invitations` row the latest trigger requires (it deletes the row and
 *      raises "Sign up is not allowed" without it);
 *   2. insert `auth.users` with the email confirmed, bcrypt password and non-null GoTrue token
 *      columns (`''`, matching GoTrue's own rows — NULL made GoTrue 500 on password grant);
 *   3. insert the email identity and let Atomic CRM's trigger create the non-administrator sales row;
 *   4. refuse if the product has no administrator yet, so a platform mapping can never become the
 *      first administrator.
 *
 * Reset and disable update those rows in place: rotation changes `encrypted_password` and drops
 * GoTrue sessions (so refresh tokens from the retired credential cannot mint a new access token);
 * disabling sets the 10-year ban Atomic CRM's own user editor uses and flips the sales profile's
 * `disabled` flag. Neither deletes the row, preserving the product's per-user history.
 */

const DB_PASSWORD_VARIABLE = 'ATOMIC_CRM_DB_PASSWORD';
const DB_PORT = 5432;
const DB_DATABASE = 'postgres';
const DB_USER = 'postgres';
const DB_CONTAINER_SUFFIX = '-db-1';
const DISABLED_BAN_INTERVAL = '10 years';

const ZERO_INSTANCE_ID = '00000000-0000-0000-0000-000000000000';

type DatabaseReady = { readonly ok: true; readonly value: AtomicCrmDatabaseConfig };
type DatabaseFailure = { readonly ok: false; readonly status: number; readonly detail: string };

@Injectable()
export class AtomicCrmApiClient implements ProductProvisioningAdapter {
  readonly name = 'atomic-crm';
  readonly credentialKind = 'password' as const;
  readonly passwordVariables = {
    username: 'ATOMIC_CRM_ADMIN_EMAIL',
    password: 'ATOMIC_CRM_ADMIN_PASSWORD',
  };

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(SECRETS_SERVICE) private readonly secrets: SecretsService,
  ) {}

  async createUser(
    target: ProductProvisioningTarget,
    user: {
      readonly login: string;
      readonly password: string;
      readonly firstName: string;
      readonly lastName: string;
      readonly email: string | null;
    },
  ): Promise<ProductApiResult<CreatedProductUser>> {
    const database = await this.database(target);
    if (!database.ok) return database;

    const email = atomicCrmEmail(user.login, target.publicOrigin);
    if (email.length === 0 || email.length > 255) {
      return { ok: false, status: 0, detail: 'the derived product email is not a valid address' };
    }
    const userId = randomUUID();

    try {
      return await withAtomicCrmDatabase(database.value, async (client) => {
        await client.query('BEGIN');
        try {
          const administrator = await client.query<{ has_admin: boolean }>(
            `SELECT EXISTS (SELECT 1 FROM public.sales WHERE administrator = true) AS has_admin`,
          );
          if (administrator.rows[0]?.has_admin !== true) {
            await client.query('ROLLBACK');
            return {
              ok: false,
              status: 0,
              detail: 'the product has no administrator account; refusing to create the first one',
            };
          }

          await client.query(`INSERT INTO public.user_invitations (user_id) VALUES ($1::uuid)`, [
            userId,
          ]);
          await client.query(
            `INSERT INTO auth.users (
               instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
               confirmation_token, recovery_token, email_change_token_new, email_change,
               email_change_token_current, phone_change, phone_change_token,
               reauthentication_token, raw_app_meta_data, raw_user_meta_data,
               created_at, updated_at, is_sso_user, is_anonymous
             ) VALUES (
               $1::uuid, $2::uuid, 'authenticated', 'authenticated', $3,
               extensions.crypt($4, extensions.gen_salt('bf', 10)), now(),
               '', '', '', '', '', '', '', '',
               '{"provider":"email","providers":["email"]}'::jsonb,
               jsonb_build_object(
                 'first_name', $5::text,
                 'last_name', $6::text,
                 'email_verified', true
               ),
               now(), now(), false, false
             )`,
            [ZERO_INSTANCE_ID, userId, email, user.password, user.firstName, user.lastName],
          );
          await client.query(
            `INSERT INTO auth.identities (
               id, user_id, identity_data, provider, provider_id,
               last_sign_in_at, created_at, updated_at
             ) VALUES (
               gen_random_uuid(), $1::uuid,
               jsonb_build_object(
                 'sub', $1::text,
                 'email', $2::text,
                 'email_verified', true,
                 'phone_verified', false
               ),
               'email', $1::text, now(), now(), now()
             )`,
            [userId, email],
          );

          const profile = await client.query<{ administrator: boolean }>(
            `SELECT administrator FROM public.sales WHERE user_id = $1::uuid`,
            [userId],
          );
          if (profile.rows.length === 0) {
            await client.query('ROLLBACK');
            return {
              ok: false,
              status: 0,
              detail: 'the product did not create a sales profile for the account',
            };
          }
          if (profile.rows[0]?.administrator !== false) {
            await client.query('ROLLBACK');
            return {
              ok: false,
              status: 0,
              detail: 'the product would make this account an administrator; refusing it',
            };
          }

          await client.query('COMMIT');
          return { ok: true, value: { id: userId, login: user.login } };
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
      });
    } catch (error) {
      return databaseFailure(error, database.value.password);
    }
  }

  async resetPassword(
    target: ProductProvisioningTarget,
    userId: string,
    password: string,
  ): Promise<ProductApiResult<null>> {
    return this.writePassword(target, userId, password);
  }

  async disableUser(
    target: ProductProvisioningTarget,
    userId: string,
  ): Promise<ProductApiResult<null>> {
    const database = await this.database(target);
    if (!database.ok) return database;

    try {
      return await withAtomicCrmDatabase(database.value, async (client) => {
        await client.query('BEGIN');
        try {
          const updated = await client.query<{ id: string }>(
            `UPDATE auth.users
                SET banned_until = now() + $2::interval, updated_at = now()
              WHERE id = $1::uuid AND deleted_at IS NULL
              RETURNING id::text AS id`,
            [userId, DISABLED_BAN_INTERVAL],
          );
          if (updated.rows.length === 0) {
            await client.query('ROLLBACK');
            return { ok: false, status: 404, detail: 'the product account does not exist' };
          }
          await client.query(`DELETE FROM auth.sessions WHERE user_id = $1::uuid`, [userId]);
          await client.query(`UPDATE public.sales SET disabled = true WHERE user_id = $1::uuid`, [
            userId,
          ]);
          await client.query('COMMIT');
          return { ok: true, value: null };
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
      });
    } catch (error) {
      return databaseFailure(error, database.value.password);
    }
  }

  async findUserByLogin(
    target: ProductProvisioningTarget,
    login: string,
  ): Promise<ProductApiResult<FoundProductUser | null>> {
    const database = await this.database(target);
    if (!database.ok) return database;

    const email = atomicCrmEmail(login, target.publicOrigin);
    try {
      return await withAtomicCrmDatabase(database.value, async (client) => {
        const found = await client.query<{ id: string; administrator: boolean }>(
          `SELECT u.id::text AS id, COALESCE(s.administrator, false) AS administrator
             FROM auth.users u
             LEFT JOIN public.sales s ON s.user_id = u.id
            WHERE lower(u.email) = lower($1)
              AND u.deleted_at IS NULL
              AND u.is_sso_user = false
            LIMIT 1`,
          [email],
        );
        const row = found.rows[0];
        return {
          ok: true,
          value: row === undefined ? null : { id: row.id, admin: row.administrator === true },
        };
      });
    } catch (error) {
      return databaseFailure(error, database.value.password);
    }
  }

  private async writePassword(
    target: ProductProvisioningTarget,
    userId: string,
    password: string,
  ): Promise<ProductApiResult<null>> {
    const database = await this.database(target);
    if (!database.ok) return database;

    try {
      return await withAtomicCrmDatabase(database.value, async (client) => {
        await client.query('BEGIN');
        try {
          const account = await this.accountForUpdate(client, userId);
          if (!account.ok) {
            await client.query('ROLLBACK');
            return account;
          }
          const updated = await client.query<{ id: string }>(
            `UPDATE auth.users
                SET encrypted_password = extensions.crypt($2, extensions.gen_salt('bf', 10)),
                    email_confirmed_at = COALESCE(email_confirmed_at, now()),
                    updated_at = now()
              WHERE id = $1::uuid AND deleted_at IS NULL
              RETURNING id::text AS id`,
            [userId, password],
          );
          if (updated.rows.length === 0) {
            await client.query('ROLLBACK');
            return { ok: false, status: 404, detail: 'the product account does not exist' };
          }
          await client.query(`DELETE FROM auth.sessions WHERE user_id = $1::uuid`, [userId]);
          await client.query('COMMIT');
          return { ok: true, value: null };
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
      });
    } catch (error) {
      return databaseFailure(error, database.value.password);
    }
  }

  private async accountForUpdate(
    client: AtomicCrmDatabaseClient,
    userId: string,
  ): Promise<ProductApiResult<null>> {
    const account = await client.query<{ administrator: boolean }>(
      `SELECT COALESCE(s.administrator, false) AS administrator
         FROM auth.users u
         LEFT JOIN public.sales s ON s.user_id = u.id
        WHERE u.id = $1::uuid AND u.deleted_at IS NULL`,
      [userId],
    );
    if (account.rows.length === 0) {
      return { ok: false, status: 404, detail: 'the product account does not exist' };
    }
    if (account.rows[0]?.administrator === true) {
      return {
        ok: false,
        status: 0,
        detail: 'the product account has administrator rights and is not re-passworded',
      };
    }
    return { ok: true, value: null };
  }

  private async database(
    target: ProductProvisioningTarget,
  ): Promise<DatabaseReady | DatabaseFailure> {
    const wrong = wrongCredential(target);
    if (wrong !== null) return { ok: false, status: 0, detail: wrong };

    const slug = slugOf(target);
    if (slug === null) {
      return { ok: false, status: 0, detail: 'the product target carries no reachable slug' };
    }
    const instanceId = target.instanceId;
    if (instanceId === undefined || instanceId.length === 0) {
      return { ok: false, status: 0, detail: 'the product target names no instance' };
    }

    const secret = await this.secrets
      .find('instance', instanceId, DB_PASSWORD_VARIABLE)
      .catch(() => null);
    if (secret === null) {
      return {
        ok: false,
        status: 0,
        detail: `the instance database credential (${DB_PASSWORD_VARIABLE}) is not configured`,
      };
    }
    const password = await this.secrets
      .open(secret.id, `relay provisioning on ${instanceId}`, {
        scope: 'instance',
        ownerId: instanceId,
      })
      .catch(() => null);
    if (password === null) {
      return {
        ok: false,
        status: 0,
        detail: 'the instance database credential could not be opened',
      };
    }

    return {
      ok: true,
      value: {
        // Container name, not the compose alias `db`: the platform may be attached to several
        // instance networks at once and `db` is not unique across them.
        host: `${projectName(slug)}${DB_CONTAINER_SUFFIX}`,
        port: DB_PORT,
        database: DB_DATABASE,
        user: DB_USER,
        password,
        timeoutMs: this.config.SEAMNEX_RELAY_HTTP_TIMEOUT_MS,
      },
    };
  }
}

function wrongCredential(target: ProductProvisioningTarget): string | null {
  return target.credential.kind === 'password'
    ? null
    : 'this client takes an administrator login pair, and the target carried a token';
}

function slugOf(target: ProductProvisioningTarget): string | null {
  try {
    const host = new URL(target.origin).hostname;
    return host.length === 0 ? null : host;
  } catch {
    return null;
  }
}

function databaseFailure(error: unknown, password: string): ProductApiResult<never> {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code ?? '')
      : '';
  if (code === '23505') {
    return {
      ok: false,
      status: 409,
      detail: 'the product already has an account with this email',
    };
  }
  const raw = error instanceof Error ? error.message : String(error);
  const detail = redactValue(raw, password).slice(0, 300);
  return {
    ok: false,
    status: 0,
    detail: `the product database could not complete the operation: ${detail}`,
  };
}
