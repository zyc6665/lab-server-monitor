/** Device-only display preferences and opt-in account names. */
export function loadPreference(key: string): string {
  try { return localStorage.getItem('liaolab:' + key) ?? ''; }
  catch { return ''; }
}

export function savePreference(key: string, value: string): void {
  try {
    if (value) localStorage.setItem('liaolab:' + key, value);
    else localStorage.removeItem('liaolab:' + key);
  } catch { /* The current session remains usable with read-only storage. */ }
}
