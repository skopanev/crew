// Optional recovery for consecutive workflow deadlines. Project stages stay in config.
import {supportsOvertimeRecovery} from './workflow-config.mjs';
export const OVERTIME_FIELD = 'crew_overtime';
export const OVERTIME_CONTEXT_CHANGED = 'OVERTIME_CONTEXT_CHANGED';
const need = (ok, message) => { if (!ok) throw new Error('OVERTIME_REQUEUE: ' + message); };
export function overtimePolicy(config) {
  const value = config.overtimeRequeue;
  if (value === undefined || value === false) return null;
  need(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => ['limit', 'stage'].includes(key)) &&
    Number.isSafeInteger(value.limit) && value.limit > 0 && typeof value.stage === 'string' &&
    value.stage.length > 0 && value.stage.trim() === value.stage &&
    [config.joppa?.filter?.data?.stage].flat().includes(value.stage) && value.stage !== config.FAILED_TASK_STAGE,
  'configure a positive limit and a stage selected by joppa.filter');
  need(config.discardFailedWorktree === true, 'enable discardFailedWorktree for a fresh checkout after saved recovery');
  need(supportsOvertimeRecovery(config.workflow), 'update the configured workflow with the overtime recovery hooks');
  return value;
}
export function overtimeState(object) {
  const value = object.document?.data?.[OVERTIME_FIELD];
  if (value === undefined || value === null) return null;
  need(typeof value === 'object' && !Array.isArray(value) && Number.isSafeInteger(value.count) && value.count >= 0,
    'Task overtime counter is invalid');
  return value;
}
export function overtimeTerminalFields(run, object) {
  if (run.overtimeRecord?.task === object.address) return {[OVERTIME_FIELD]: run.overtimeRecord};
  const previous = overtimeState(object);
  return previous?.count ? {[OVERTIME_FIELD]: {...previous, count: 0, requeued: false}} : {};
}
export const overtimeContexts = contexts => (contexts || []).map(item => `${item.address}=${item.digest}`).sort().join(',');
