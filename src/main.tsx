import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import {installChunkErrorRecovery} from './utils/chunkRecovery';
import './index.css';

installChunkErrorRecovery(window);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
