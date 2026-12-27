import { useEffect, useMemo } from 'react';
import type { Api } from '../../api/client';
import type { AppController } from '../../state/appController';
import { GrokConnectionController, type GrokConnectionDeps } from './connectionController';
import { GrokPairingController, localPairingMemory, type GrokPairingDeps } from './pairingController';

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

/** Called with null after the live feed reconnects. Returns the unsubscribe function. */
function onReconnect(app: AppController, cb: () => void): () => void {
  let last = app.store.get().conn;
  return app.store.subscribe(() => {
    const conn = app.store.get().conn;
    if (conn === 'live' && last !== 'live') cb();
    last = conn;
  });
}

/** Deps for adding a Grok Bot by one message (contract v1.22). */
export function grokPairingDeps(api: Api, app: AppController): GrokPairingDeps {
  return {
    getInvite: () => api.grokbotInvite(),
    openInvite: () => api.grokbotOpenInvite(),
    closeInvite: () => api.grokbotCloseInvite(),
    listPending: () => api.grokbotPending(),
    paste: (id, text) => api.grokbotPaste(id, text),
    allow: (id, name) => api.grokbotAllow(id, name),
    refuse: (id) => api.grokbotRefuse(id),
    subscribe: (cb) => {
      const offEvents = app.subscribeEvents((e) => {
        if (e.type === 'grokbot.invite') cb({ type: 'invite', invite: e.invite });
        else if (e.type === 'grokbot.pending') cb({ type: 'pending', pending: e.pending });
        else if (e.type === 'grokbot.pending.deleted') cb({ type: 'deleted', id: e.id });
      });
      const offStore = onReconnect(app, () => cb(null));
      return () => {
        offEvents();
        offStore();
      };
    },
  };
}

export function useGrokPairingController(api: Api, app: AppController, connection: GrokConnectionController): GrokPairingController {
  const c = useMemo(() => new GrokPairingController(grokPairingDeps(api, app), connection, Date.now, localPairingMemory()), [api, app, connection]);
  useEffect(() => {
    c.start();
    return () => c.stop();
  }, [c]);
  return c;
}
