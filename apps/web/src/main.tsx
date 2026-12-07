import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App, prefetchHomeSession } from './App';
import { registerServiceWorker } from './lib/sw-register';
import './styles/fonts.css';
import { installNativeNavigationBridge } from './player/native-bridge';
import { installNativeAuthBridge } from './auth/native-auth-bridge';
import { applyReadingFont, loadSettings } from './reader/settings';
import './styles/base.css';
import './styles/components.css';
import './styles/app.css';
import './styles/note-media.css';
import './styles/live.css';
import './styles/formats.css';
import './styles/landing.css';

if (window.location.pathname === '/') prefetchHomeSession();
// The reading face this device's reader chose, for the book's words outside its pages (D371).
applyReadingFont(loadSettings());

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

registerServiceWorker();
// A no-op outside the iOS app (D134).
installNativeNavigationBridge();
// A no-op outside the iOS app (D178): installed before any page could ask for a native sign-in.
installNativeAuthBridge();
