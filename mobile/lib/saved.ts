/**
 * Last-known-good copies of API responses, kept on the phone so screens can show
 * the last data they loaded (labelled with its time) when the server can't be reached.
 * Storage is injected at app start (lib/savedStore.ts) so this module stays testable.
 */
export interface SavedStorage {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
}

const PREFIX = 'saved:';
const INDEX_KEY = 'saved-index';
const MAX_ENTRIES = 150;
const MAX_BYTES = 2_000_000;

let storage: SavedStorage | null = null;
const lastWritten = new Map<string, string>();

export function setSavedStorage(s: SavedStorage | null) {
  storage = s;
  lastWritten.clear();
}

function readIndex(s: SavedStorage): Record<string, number> {
  try {
    return JSON.parse(s.get(INDEX_KEY) ?? '{}') as Record<string, number>;
  } catch {
    return {};
  }
}

/** Saves `value` for `key`, dropping the oldest copies beyond MAX_ENTRIES. Never throws. */
export function saveCopy(key: string, value: unknown) {
  const s = storage;
  if (!s) return;
  try {
    const json = JSON.stringify({ savedAt: new Date().toISOString(), value });
    if (json.length > MAX_BYTES) return;
    const body = JSON.stringify(value);
    if (lastWritten.get(key) === body) return;
    s.set(PREFIX + key, json);
    lastWritten.set(key, body);
    const index = readIndex(s);
    index[key] = Date.now();
    const keys = Object.keys(index).sort((a, b) => index[b] - index[a]);
    for (const old of keys.slice(MAX_ENTRIES)) {
      s.remove(PREFIX + old);
      lastWritten.delete(old);
      delete index[old];
    }
    s.set(INDEX_KEY, JSON.stringify(index));
  } catch {
    // a full or unavailable store only loses the offline copy
  }
}

export function loadCopy<T>(key: string): { savedAt: string; value: T } | null {
  try {
    const raw = storage?.get(PREFIX + key);
    return raw ? (JSON.parse(raw) as { savedAt: string; value: T }) : null;
  } catch {
    return null;
  }
}

/** When the newest data on screen is a saved copy: the time that copy was current, else null. */
let offlineSince: string | null = null;
const listeners = new Set<() => void>();

function setOffline(v: string | null) {
  if (v === offlineSince) return;
  offlineSince = v;
  for (const l of listeners) l();
}

export const markOnline = () => setOffline(null);
export const markOffline = (asOf: string) => setOffline(asOf);
export const getOfflineSince = () => offlineSince;
export function subscribeOffline(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}
