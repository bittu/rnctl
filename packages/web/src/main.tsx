import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { Splash } from './Logo';
import './index.css';

const container = document.getElementById('root');
if (!container) throw new Error('Missing #root element');

createRoot(container).render(
  <React.StrictMode>
    <App />
    <Splash />
  </React.StrictMode>,
);
