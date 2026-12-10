-- No operator login, cross-tenant reads or caller-chosen balance comparisons.
-- The staging runtime can ask only whether a fixed sandbox envelope has room.
BEGIN;
DO $setup$
BEGIN
  IF current_database() <> 'flockletter_staging' THEN RETURN; END IF;
  IF current_user <> 'flockletter_staging_migrator' THEN
    RAISE EXCEPTION 'Dedicated staging migration role required';
  END IF;
  EXECUTE $ddl$
    CREATE OR REPLACE FUNCTION public.flockletter_staging_office_capacity(launch boolean)
    RETURNS boolean LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path=pg_catalog AS $body$
    DECLARE liability bigint;
    BEGIN
      IF current_database() <> 'flockletter_staging' OR session_user <> 'flockletter_staging_runtime'
        OR NOT EXISTS (SELECT FROM pg_locks WHERE locktype='advisory' AND pid=pg_backend_pid()
          AND classid=804461792 AND objid=56 AND objsubid=2 AND mode='ExclusiveLock' AND granted)
      THEN RETURN false; END IF;
      liability := flockletter_retention_control.gift_funding_liability();
      -- Reserve headroom for the full $5 pilot even for smaller launches.
      RETURN liability BETWEEN 0 AND CASE WHEN launch THEN 9500 ELSE 10000 END;
    END $body$
  $ddl$;
  REVOKE ALL ON FUNCTION public.flockletter_staging_office_capacity(boolean) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION public.flockletter_staging_office_capacity(boolean) TO flockletter_staging_runtime;
END $setup$;
COMMIT;
