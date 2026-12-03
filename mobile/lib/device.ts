import Constants from 'expo-constants';
import { Platform } from 'react-native';
import { setAppHeaders } from './api';
import { kv } from './kv';

/** Random id kept on this phone so the server can count active devices; no account or personal data. */
const randomId = () =>
  Array.from({ length: 16 }, () => Math.floor(Math.random() * 36).toString(36)).join('');

function deviceId(): string {
  try {
    let id = kv.get('device_id');
    if (!id) {
      id = randomId();
      kv.set('device_id', id);
    }
    return id;
  } catch {
    // Storage unavailable (e.g. web preview without SharedArrayBuffer): one-off id for this session.
    return randomId();
  }
}

export function installAppHeaders() {
  setAppHeaders({
    'x-cln-device': deviceId(),
    'x-cln-app': `${Platform.OS}/${Constants.expoConfig?.version ?? '0'}`,
  });
}
