import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createApi } from './api/client';
import { browserSession } from './api/session';
import { App } from './App';
import { AppController } from './state/appController';
import { ServicesContext, type Services } from './state/hooks';
import { takeSignInCode } from './state/signIn';
import './styles/theme.css';
import './styles/app.css';

function wsUrl(roomId?: string) {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const q = roomId ? `?roomId=${encodeURIComponent(roomId)}` : '';
  return `${proto}//${window.location.host}/ws${q}`;
}

// Take the sign-in code out of the address bar before the hash router reads it. It is never stored.
const signInCode = takeSignInCode();
// eslint-disable-next-line prefer-const
let app: AppController;
const api = createApi({ session: browserSession(), onSignedOut: () => app.signedOut() });
app = new AppController(api, wsUrl());
app.start({ signInCode });
// A link pasted into a tab that is already open changes only the fragment, with no reload.
// Registered before React mounts, so it strips the code before the router's own listener runs.
window.addEventListener('hashchange', () => {
  const code = takeSignInCode();
  if (code !== null) app.signInFromLink(code);
});
const services: Services = { api, app, roomDeps: { api, wsUrl, onConnectionLost: () => void app.recheck(), onSignedOut: () => app.signedOut() } };

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ServicesContext.Provider value={services}>
      <App />
    </ServicesContext.Provider>
  </StrictMode>,
);
