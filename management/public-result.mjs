// Publish only fields with a defined public meaning. Command-specific payloads
// need their own schemas before they can be added here.
const kinds = new Set(['usage', 'refused', 'locked', 'unsupported', 'auth', 'provider', 'partial']);
export function publicResult(value) {
  if (!value || ![0, 1, 2, 3].includes(value.code) || value.ok !== (value.code === 0)) return null;
  const result = { code: value.code, ok: value.ok };
  if (value.code !== 0) result.error = { kind: kinds.has(value.error?.kind) ? value.error.kind : 'execution' };
  return result;
}

// The words of the steps of a site add, in the order of the steps. #4326 exports
// the same list as MADE_STEPS. A hosted service must not import that module.
export const addSteps = Object.freeze(['probe', 'reservation', 'database', 'bucket', 'kv', 'packs', 'script',
  'route', 'install']);
const addStates = ['completed', 'refused', 'failed', 'partial', 'unknown'];

// The stored result of a site add: the site, a state word and step words, and
// nothing else. value is { steps }. Returns null if a step is not in the list.
export function addResult(site, state, value) {
  const steps = value?.steps;
  if (!value || Object.keys(value).length !== 1 || !Array.isArray(steps) || new Set(steps).size !== steps.length ||
    !steps.every(step => addSteps.includes(step))) return null;
  return { site, state, steps: addSteps.filter(step => steps.includes(step)) };
}

// A result that was stored by addResult, checked again. Returns null if not.
export function publicAddResult(value) {
  if (!value || Object.keys(value).length !== 3 || typeof value.site !== 'string' ||
    !addStates.includes(value.state)) return null;
  return addResult(value.site, value.state, { steps: value.steps });
}
