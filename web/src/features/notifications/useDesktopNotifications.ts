import { useEffect } from 'react';
import { useServices } from '../../state/hooks';
import { NotificationWatcher } from './watcher';

export function useDesktopNotifications() {
  const { app } = useServices();
  useEffect(() => {
    const watcher = new NotificationWatcher(app);
    watcher.start();
    return () => watcher.dispose();
  }, [app]);
}
