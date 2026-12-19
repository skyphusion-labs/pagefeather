// Publish only fields with a defined public meaning. Command-specific payloads
// need their own schemas before they can be added here.
const kinds = new Set(['usage', 'refused', 'locked', 'unsupported', 'auth', 'provider', 'partial']);
export function publicResult(value) {
  if (!value || ![0, 1, 2, 3].includes(value.code) || value.ok !== (value.code === 0)) return null;
  const result = { code: value.code, ok: value.ok };
  if (value.code !== 0) result.error = { kind: kinds.has(value.error?.kind) ? value.error.kind : 'execution' };
  return result;
}
