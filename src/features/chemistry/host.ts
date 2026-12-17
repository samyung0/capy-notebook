import type { ReactElement } from 'react';
import { create } from 'zustand';

// The dialog itself (and its renderers) load only on request.
export const useChemistryDialog = create<{ dialog: ReactElement | null }>(
  () => ({ dialog: null })
);
export function ChemistryDialogHost() {
  return useChemistryDialog((state) => state.dialog);
}
