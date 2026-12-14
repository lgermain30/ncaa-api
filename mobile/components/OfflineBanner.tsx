import { useSyncExternalStore } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { getOfflineSince, subscribeOffline } from '@/lib/saved';

const TAB_BAR_HEIGHT = 56;

function asOfLabel(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'earlier';
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString()
    ? time
    : `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}, ${time}`;
}

/** Floating notice shown while any screen is showing the phone's saved copy instead of live data. */
export function OfflineBanner() {
  const since = useSyncExternalStore(subscribeOffline, getOfflineSince, getOfflineSince);
  const insets = useSafeAreaInsets();
  if (!since) return null;
  return (
    <View pointerEvents="none" style={[styles.wrap, { bottom: insets.bottom + TAB_BAR_HEIGHT + 8 }]}>
      <Text style={styles.text} accessibilityRole="alert">
        {`Can't reach CLN · showing saved data from ${asOfLabel(since)}`}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { position: 'absolute', left: 12, right: 12, alignItems: 'center' },
  text: {
    backgroundColor: '#111827',
    color: '#fff',
    fontSize: 13,
    fontWeight: '600',
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 16,
    overflow: 'hidden',
  },
});
