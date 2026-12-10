// Leave five seconds for hook output and connector cleanup before Medulla stops the process.
const seconds = Number(process.env.MEDULLA_TIMEOUT_S);
if (process.env.MEDULLA_TIMEOUT_S && (!Number.isFinite(seconds) || seconds <= 0)) {
  throw new Error('MEDULLA_TIMEOUT_S must be a positive number');
}
const deadline = process.env.MEDULLA_TIMEOUT_S ? Date.now() + Math.max(0, seconds * 1000 - 5000) : Infinity;
let budget;
export function joppaBudgetSignal(signal) {
  if (deadline === Infinity) return signal;
  if (!budget) {
    const error = Object.assign(new Error('JOPPA_BUDGET_EXHAUSTED: no MCP time remains before the Medulla deadline'),
      {code: 'JOPPA_BUDGET_EXHAUSTED'});
    const controller = new AbortController();
    const left = Math.max(0, deadline - Date.now());
    if (!left) controller.abort(error);
    else {
      const timer = setTimeout(() => controller.abort(error), left);
      timer.unref();
    }
    budget = controller.signal;
  }
  budget.throwIfAborted();
  return signal ? AbortSignal.any([budget, signal]) : budget;
}
