import { useEffect, useMemo } from 'react';
import type { Api } from '../../api/client';
import type { AppController } from '../../state/appController';
import { GrokConnectionController, type GrokConnectionDeps } from './connectionController';

/** Deps for the Grok Bot connection from the REST client and the app-wide live feed. */
export function grokConnectionDeps(api: Api, app: AppController): GrokConnectionDeps {
  return {
    get: () => api.grokbotConnection(),
    turnOn: (b) => api.grokbotConnectionOn(b),
    turnOff: () => api.grokbotConnectionOff(),
    newPassword: () => api.grokbotNewPassword(),
    setAutoStart: (v) => api.grokbotSetAutoStart(v),
    authorization: () => api.grokbotAuthorization(),
    setNgrokToken: (text) => api.grokbotSetNgrokToken(text),
    deleteNgrokToken: () => api.grokbotDeleteNgrokToken(),
    subscribe: (cb) => {
      const offEvents = app.subscribeEvents((e) => {
        if (e.type === 'grokbot.connection') cb(e.connection);
      });
      // After the live feed reconnects, events may have been missed: fetch again.
      let last = app.store.get().conn;
      const offStore = app.store.subscribe(() => {
        const conn = app.store.get().conn;
        if (conn === 'live' && last !== 'live') cb(null);
        last = conn;
      });
      return () => {
        offEvents();
        offStore();
      };
    },
  };
}

/** One controller for a screen, shared by the connection part and the Grok Bot cards. */
export function useGrokConnectionController(api: Api, app: AppController): GrokConnectionController {
  const c = useMemo(() => new GrokConnectionController(grokConnectionDeps(api, app)), [api, app]);
  useEffect(() => {
    c.start();
    return () => c.stop();
  }, [c]);
  return c;
}
