import { useState } from 'react';

/** True from the first render `open` is true: a panel or dialog whose code
 * loads on first open mounts then and stays mounted, keeping its state and
 * its closing animation as before. */
export function useOpenedOnce(open: boolean): boolean {
  const [opened, setOpened] = useState(open);
  if (open && !opened) setOpened(true);
  return opened || open;
}
