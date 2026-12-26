CREATE TABLE IF NOT EXISTS plugin_azure_devops_4c61b1230e.pr_author (
  company_id uuid NOT NULL,
  org text NOT NULL CHECK (length(org) BETWEEN 1 AND 100),
  project_id text NOT NULL CHECK (length(project_id) BETWEEN 1 AND 100),
  repo_id text NOT NULL CHECK (length(repo_id) BETWEEN 1 AND 100),
  pr_id integer NOT NULL CHECK (pr_id > 0),
  author_agent_id uuid NOT NULL,
  recorded_at timestamptz NOT NULL,
  PRIMARY KEY (company_id, org, project_id, repo_id, pr_id)
);
