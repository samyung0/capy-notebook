import { useSyncExternalStore } from 'react';

const subscribe = () => () => {};
/** False in the server HTML and the matching hydration pass. Already true
 * for ordinary client-only renders, including the signed-in app. */
export function useHydrated() {
  return useSyncExternalStore(
    subscribe,
    () => true,
    () => false
  );
}
