// The names of the two variables that tell a hosted service which store it writes (#3866).
export const STORE_ID_VAR = 'PF_MANAGEMENT_STORE_ID';
export const GENERATION_VAR = 'PF_MANAGEMENT_GENERATION';

// The mark of the settings that a copy of the service runs with, so that a reply shows which version sent it
// (#4076). The store ID is a random UUID, so the mark tells a stranger only that the settings are other ones than
// before. Another form of store ID could be guessed, so it gets no mark.
export const MARK_HEADER = 'x-pagefeather-settings';
export async function settingsMark({ storeId, generation, writes }) {
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(storeId ?? '')) return null;
  const text = `${storeId}/${generation}/${writes ? 'on' : 'off'}`;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...digest.slice(0, 6)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
