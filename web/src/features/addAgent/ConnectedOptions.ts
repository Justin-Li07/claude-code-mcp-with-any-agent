import { useEffect, useMemo } from 'react';
import type { Api } from '../../api/client';
import type { AppController } from '../../state/appController';
import { AgentOptionsController, type AgentOptionsDeps } from './optionsController';

export function agentOptionsDeps(api: Api, app: AppController): AgentOptionsDeps {
  return {
    get: () => api.agentOptions(),
    refresh: () => api.refreshAgentOptions(),
    subscribe: (cb) => {
      const offEvents = app.subscribeEvents((e) => {
        if (e.type === 'agent-options.updated') cb(e.options);
      });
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

export function useAgentOptionsController(api: Api, app: AppController): AgentOptionsController {
  const c = useMemo(() => new AgentOptionsController(agentOptionsDeps(api, app)), [api, app]);
  useEffect(() => {
    c.start();
    return () => c.stop();
  }, [c]);
  return c;
}
