import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createApi } from './api/client';
import { App } from './App';
import { AppController } from './state/appController';
import { ServicesContext, type Services } from './state/hooks';
import './styles/theme.css';
import './styles/app.css';

function wsUrl(roomId?: string) {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const q = roomId ? `?roomId=${encodeURIComponent(roomId)}` : '';
  return `${proto}//${window.location.host}/ws${q}`;
}

const api = createApi();
const app = new AppController(api, wsUrl());
app.start();
const services: Services = { api, app, roomDeps: { api, wsUrl } };

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ServicesContext.Provider value={services}>
      <App />
    </ServicesContext.Provider>
  </StrictMode>,
);
