-- 0043 rollback: invariant 4 goes back to `scoped`-only, and the grant table is dropped.
--
-- Grants are not migrated anywhere: they are an authorisation fact that only this rule makes
-- meaningful. Removing the rule removes the authority, and any write scope minted under it is
-- revoked rather than left live — a rollback of a rule is not a statement that the writes it allowed
-- were safe.

UPDATE credential_scope
   SET revoked_at = now()
 WHERE mode = 'write'
   AND revoked_at IS NULL
   AND seamnex_effective_granularity(instance_id) = 'account';

DROP FUNCTION IF EXISTS seamnex_granted_operations(uuid);

DROP TABLE IF EXISTS operation_write_grant;

-- The 0017 definition, restored verbatim.
CREATE OR REPLACE FUNCTION seamnex_credential_scope_mode() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  granularity text;
BEGIN
  IF NEW.mode = 'write' AND NEW.revoked_at IS NULL THEN
    granularity := seamnex_effective_granularity(NEW.instance_id);
    IF granularity <> 'scoped' THEN
      RAISE EXCEPTION 'credential_scope.mode=write requires credential_granularity = ''scoped'' (credential granularity is %)', granularity
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
