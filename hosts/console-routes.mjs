const aliases = {update_pipeline:'pipeline', dry_run:'dry-run', update_workflow:'workflow', workflow_dry_run:'workflow/dry-run'};

export const operationToApiPath = name => aliases[name] ?? name.replace('_','/');
export const operationHttpMethod = name => ['update_status','update_guide','runtime_version_status','active_jobs_poll','codex_projects','project_list','state','quota','failover_status'].includes(name) ? 'GET' : 'POST';
export const MUTATING_OPERATIONS = new Set([
  'update_check','update_preferences',
  'quick_review','quota_change','desktop_draft','subscription_save','subscription_update','subscription_refresh','subscription_finish',
  'budget_configure','budget_reconcile','zombie_cleanup','failover_restore_primary','failover_decide',
  'update_pipeline','update_workflow','prompt_save','prompt_reset','handoff_publish','handoff_claim',
  'handoff_complete','handoff_ai_draft','save_custom_model','model_catalog','model_diagnostics','model_probe','model_provider_import','connectivity_probe',
]);
