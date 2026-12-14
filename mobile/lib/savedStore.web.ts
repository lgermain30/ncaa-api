import { setSavedStorage } from './saved';

export function installSavedStorage() {
  if (typeof localStorage === 'undefined') return;
  setSavedStorage({
    get: (key) => localStorage.getItem(key),
    set: (key, value) => localStorage.setItem(key, value),
    remove: (key) => localStorage.removeItem(key),
  });
}
