import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import CameraPage from './pages/Camera';
import HomePage from './pages/Home';
import HistoryPage from './pages/History';
import LoginPage from './pages/Login';
import WatchPage from './pages/Watch';
import { NotificationEvent } from './ui/ActivityTimeline';
import './styles.css';

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('/sw.js');
  });
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<HomePage />} />
        <Route path="/login" element={<LoginPage />} />
        <Route path="/activity" element={<NotificationEvent />} />
        <Route path="/history" element={<HistoryPage />} />
        <Route path="/camera" element={<CameraPage />} />
        <Route path="/watch" element={<WatchPage />} />
      </Routes>
    </BrowserRouter>
  </StrictMode>,
);
