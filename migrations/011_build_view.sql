ALTER TABLE plugin_azure_devops_4c61b1230e.build ADD COLUMN IF NOT EXISTS build_number text, ADD COLUMN IF NOT EXISTS definition_name text, ADD COLUMN IF NOT EXISTS queue_time timestamptz, ADD COLUMN IF NOT EXISTS start_time timestamptz;
CREATE INDEX IF NOT EXISTS build_recent ON plugin_azure_devops_4c61b1230e.build (company_id, fetched_at DESC);
