DO $rollback$
BEGIN
  IF current_database() = 'flockletter_staging' AND current_user = 'flockletter_staging_migrator' THEN
    DROP FUNCTION IF EXISTS public.flockletter_staging_office_capacity(boolean);
  END IF;
END $rollback$;
