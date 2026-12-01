import { configureWebAlerts } from '@/lib/web-alerts';
import { Suspense, useEffect } from 'react';
import { ActivityIndicator, View } from 'react-native';
import { Stack } from 'expo-router';
import { SQLiteProvider, type SQLiteDatabase } from 'expo-sqlite';
import { StatusBar } from 'expo-status-bar';
import * as SystemUI from 'expo-system-ui';
import { DataProvider } from '@/lib/data';
import { migrate } from '@/lib/database';
import { initializeAccount, isAccountEdition } from '@/lib/identity-account';
import { AccountBoundary } from '@/ui/account-boundary';
import { configureNotifications } from '@/lib/notifications';
import { WorkoutTimerProvider } from '@/lib/workout-timer';
import { useTheme } from '@/ui/theme';

configureWebAlerts();
configureNotifications();

async function initializeDatabase(db: SQLiteDatabase) { await migrate(db); await initializeAccount(db); }

export default function RootLayout() {
  const { c, scheme } = useTheme();
  useEffect(() => { SystemUI.setBackgroundColorAsync(c.bg).catch(() => {}); }, [c.bg]);
  return <Suspense fallback={<View style={{ flex: 1, backgroundColor: c.bg, justifyContent: 'center' }}><ActivityIndicator color={c.accent} /></View>}>
    <SQLiteProvider databaseName={isAccountEdition() ? ":memory:" : "lianji.db"} onInit={initializeDatabase} useSuspense>
      <AccountBoundary>
      <DataProvider>
        <WorkoutTimerProvider>
          <StatusBar style={scheme === 'dark' ? 'light' : 'dark'} />
          <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: c.bg } }}>
            <Stack.Screen name="(tabs)" />
            <Stack.Screen name="workout" options={{ gestureEnabled: true }} />
            <Stack.Screen name="plan-editor" />
            <Stack.Screen name="training-schedule" />
            <Stack.Screen name="history/[id]" />
            <Stack.Screen name="history/edit/[id]" />
            <Stack.Screen name="nutrition" />
          </Stack>
        </WorkoutTimerProvider>
      </DataProvider>
      </AccountBoundary>
    </SQLiteProvider>
  </Suspense>;
}
