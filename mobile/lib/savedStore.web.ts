import { setSavedStorage } from './saved';

export function installSavedStorage() {
  try {
    if (typeof localStorage === 'undefined') return;
    setSavedStorage({
      get: (key) => localStorage.getItem(key),
      set: (key, value) => localStorage.setItem(key, value),
      remove: (key) => localStorage.removeItem(key),
    });
  } catch {
    // site storage blocked: run without saved copies
  }
}
