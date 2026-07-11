import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { LightClientProvider } from './state/LightClientProvider';
import { registerServiceWorker } from './pwa';
import './styles.css';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <LightClientProvider>
      <App />
    </LightClientProvider>
  </React.StrictMode>,
);

registerServiceWorker();
