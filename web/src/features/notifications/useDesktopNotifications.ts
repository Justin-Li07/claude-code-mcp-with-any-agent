import { useEffect } from 'react';
import { useServices } from '../../state/hooks';
import { NotificationWatcher } from './watcher';

export function useDesktopNotifications() {
  const { app, api } = useServices();
  useEffect(() => {
    const watcher = new NotificationWatcher(app, api);
    watcher.start();
    return () => watcher.dispose();
  }, [app, api]);
}
