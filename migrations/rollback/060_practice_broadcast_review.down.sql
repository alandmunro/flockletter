BEGIN;
WITH removed AS (
  DELETE FROM flockletter_customer_jobs.texting_settings s
  WHERE s.key='mock_owner_review_threshold' AND s.workspace_id IS NULL
    AND s.revision=1 AND s.value='500'::jsonb
    AND (SELECT actor_id FROM flockletter_customer_jobs.texting_setting_changes c
         WHERE c.key=s.key AND c.workspace_id IS NULL ORDER BY at DESC LIMIT 1)='migration:060'
  RETURNING key,value
)
INSERT INTO flockletter_customer_jobs.texting_setting_changes(key,old_value,actor_id,interface,reason)
SELECT key,value,'rollback:060','migration','Remove unchanged WF-5 practice default.' FROM removed;
COMMIT;
