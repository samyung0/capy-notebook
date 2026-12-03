import { Component, type ReactNode } from 'react';
import { showErrorToast } from '@/api/queryClient';
import { errorKind } from '@/lib/errors';
import { toastOffline } from './WorkspaceHealth';

interface Props {
  children: ReactNode;
  onClose: () => void;
  open: boolean;
}

/**
 * A workspace dialog whose code could not load (it loads at idle, 2026-12-03)
 * closes with the page's offline toast or the update toast, as Add file's
 * pickers do, and leaves the page as it was. It tries again as it next opens;
 * the browser keeps a failed load until a reload.
 */
export class DialogCodeBoundary extends Component<Props, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    if (errorKind(error) === 'offline') toastOffline();
    else showErrorToast(error);
    this.props.onClose();
  }

  componentDidUpdate(previous: Props) {
    if (this.state.failed && this.props.open && !previous.open)
      this.setState({ failed: false });
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}
