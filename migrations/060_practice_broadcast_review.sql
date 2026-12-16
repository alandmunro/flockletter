BEGIN;
-- WF-5 public practice default. Never overwrite an operator setting.
WITH seeded AS (
  INSERT INTO flockletter_customer_jobs.texting_settings(key,workspace_id,value)
  VALUES ('mock_owner_review_threshold',NULL,'500'::jsonb)
  ON CONFLICT DO NOTHING RETURNING key,value
)
INSERT INTO flockletter_customer_jobs.texting_setting_changes(key,new_value,actor_id,interface,reason)
SELECT key,value,'migration:060','migration','WF-5 public practice broadcast default.' FROM seeded;
COMMIT;
