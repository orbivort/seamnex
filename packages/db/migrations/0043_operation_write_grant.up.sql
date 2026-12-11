-- 0043 — bounded writes: write authority becomes a grant on (instance, operation) (ADR-BE-45).
--
-- Until now invariant 4 admitted a write scope only for a `scoped` product, because C-11's guarantee
-- rests on the credential being bounded to an operation. An `account` product cannot narrow what it
-- issues, so the platform either refuses the write or bounds something else: the **request**. This
-- migration records the human half of that bargain — a named grant per operation — and relaxes the
-- invariant to admit an `account` write only where every operation in the scope has one.
--
-- Three deliberate properties:
--
--   * Fail closed. `none`, an undeclared granularity, and an `account` write with any ungranted
--     operation are all refused, so the database cannot be talked into a scope the broker would not
--     honour.
--   * The grant is per instance, not per entry key. Two deployments of one product can have
--     different owners, budgets and risk acceptance, and revoking one leaves the other alone.
--   * Revocation is an UPDATE. A rule that refused `revoked_at` would make the repair impossible,
--     which is why the predicate keeps `revoked_at IS NULL`.
--
-- The digest is checked at the broker, not here: `fields_digest` is the SHA-256 of the catalogue's
-- canonical `write` descriptor, and SQL cannot reproduce a JavaScript canonical form. The column
-- still takes a length CHECK so a placeholder cannot be stored and then trusted.

CREATE TABLE operation_write_grant (
  instance_id uuid NOT NULL REFERENCES instance (id) ON DELETE CASCADE,
  operation text NOT NULL,
  granted_by text NOT NULL,
  -- The same floor the break-glass and native-floor records use: a decision nobody can read back is
  -- indistinguishable from a silent exception.
  justification text NOT NULL,
  -- SHA-256 hex of the granted write descriptor; a catalogue change invalidates the grant.
  fields_digest text NOT NULL,
  max_per_hour integer NOT NULL DEFAULT 60,
  granted_at timestamptz NOT NULL DEFAULT now(),
  -- The planned review, not the last review: a deadline is what an operator can act on.
  review_at timestamptz,
  revoked_at timestamptz,
  PRIMARY KEY (instance_id, operation, granted_at),
  CONSTRAINT operation_write_grant_digest CHECK (char_length(fields_digest) = 64),
  CONSTRAINT operation_write_grant_budget CHECK (max_per_hour > 0 AND max_per_hour <= 3600),
  CONSTRAINT operation_write_grant_justification CHECK (char_length(btrim(justification)) >= 20)
);

-- One live grant per operation. The partial index is also what `seamnex_granted_operations` scans.
CREATE UNIQUE INDEX operation_write_grant_live
  ON operation_write_grant (instance_id, operation)
  WHERE revoked_at IS NULL;

GRANT SELECT, INSERT, UPDATE ON operation_write_grant TO seamnex_app;

COMMENT ON TABLE operation_write_grant IS
  'ADR-BE-45 per-operation write grants for account-wide products; a catalogue change invalidates one by digest.';

-- ---------------------------------------------------------------------------------------------
-- One resolver, so the trigger, the registry projection and the application cannot disagree.
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION seamnex_granted_operations(p_instance_id uuid) RETURNS text[]
LANGUAGE sql
STABLE
AS $$
  SELECT coalesce(array_agg(g.operation ORDER BY g.operation), '{}'::text[])
    FROM operation_write_grant g
   WHERE g.instance_id = p_instance_id
     AND g.revoked_at IS NULL;
$$;

-- ---------------------------------------------------------------------------------------------
-- Invariant 4, restated: an active write scope needs a credential that is bounded — by the product
-- (`scoped`), or by the platform through a grant on every operation it names (`account`, ADR-BE-45).
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION seamnex_credential_scope_mode() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  granularity text;
  ungranted text;
BEGIN
  IF NEW.mode <> 'write' OR NEW.revoked_at IS NOT NULL THEN
    RETURN NEW;
  END IF;

  granularity := seamnex_effective_granularity(NEW.instance_id);

  IF granularity = 'scoped' THEN
    RETURN NEW;
  END IF;

  IF granularity = 'account' THEN
    IF coalesce(array_length(NEW.operations, 1), 0) = 0 THEN
      RAISE EXCEPTION 'credential_scope.mode=write for an account-wide product needs the operation it is bounded to'
        USING ERRCODE = 'check_violation';
    END IF;

    SELECT op INTO ungranted
      FROM unnest(NEW.operations) AS op
     WHERE op <> ALL (seamnex_granted_operations(NEW.instance_id))
     LIMIT 1;

    IF ungranted IS NULL THEN
      RETURN NEW;
    END IF;

    RAISE EXCEPTION 'credential_scope.mode=write for an account-wide product needs a live grant for every operation (missing: %)', ungranted
      USING ERRCODE = 'check_violation';
  END IF;

  -- Unknown, undeclared, or `none`: the product exposes nothing the platform can honestly bound.
  RAISE EXCEPTION 'credential_scope.mode=write requires a brokered credential (credential granularity is %)', granularity
    USING ERRCODE = 'check_violation';
END
$$;
