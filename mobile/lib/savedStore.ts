import Storage from 'expo-sqlite/kv-store';

import { setSavedStorage } from './saved';

export function installSavedStorage() {
  setSavedStorage({
    get: (key) => Storage.getItemSync(key),
    set: (key, value) => Storage.setItemSync(key, value),
    remove: (key) => {
      Storage.removeItemSync(key);
    },
  });
}
