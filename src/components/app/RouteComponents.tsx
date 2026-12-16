import { Outlet } from '@tanstack/react-router';
import { ChemistryDialogHost } from '@/features/chemistry/host';
import { AnalyticsRoot } from './AnalyticsRoot';
import { AppShell } from './AppShell';
import { AuthGate } from './AuthProvider';

export function RootRoute() {
  return (
    <>
      <AnalyticsRoot />
      <Outlet />
      <ChemistryDialogHost />
      {/* <TanStackRouterDevtools /> */}
    </>
  );
}

export function AuthShellRoute() {
  return (
    <AuthGate>
      <AppShell />
    </AuthGate>
  );
}
