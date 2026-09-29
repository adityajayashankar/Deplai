-- Make DeplAI Agent an explicit paid Starter and Pro entitlement in the
-- persisted marketing catalog. Runtime enforcement remains server-side.
USE deplai;

UPDATE billing_plans
SET
  description = 'Build with DeplAI Agent, then move from repo connect to approved AWS deploy in one workflow',
  features_json = '["DeplAI Agent: build and iterate full-stack applications","Security Agent: SAST, dependency scans, and AI remediation","Terraform generation with plan review before every apply","DeplAI-managed LLMs — no vendor API keys required","Unlimited projects and deployment pipelines","Organization workspace to share with collaborators","Email support when something blocks your release"]'
WHERE id = 'starter_20';

UPDATE billing_plans
SET
  description = 'For teams that need DeplAI Agent, design iteration, fix velocity, and deploy confidence in one place',
  features_json = '["Everything in Starter","DeplAI Agent: build and iterate full-stack applications","UI/UX customizer for safe, frontend-only design changes","Guided vulnerability fixes with human review gates","Traffic-aware AWS cost estimates before infrastructure applies","Priority support for production incidents","Organization roles, teams, and shared billing context"]'
WHERE id = 'pro_50';
