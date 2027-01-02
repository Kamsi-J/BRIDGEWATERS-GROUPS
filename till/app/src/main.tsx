import { createRoot } from 'react-dom/client';
// The group's fonts, bundled with the app so the till looks right with no internet.
import '@fontsource/geist-sans/400.css';
import '@fontsource/geist-sans/500.css';
import '@fontsource/geist-sans/600.css';
import '@fontsource/cormorant-garamond/500.css';
import '@fontsource/cormorant-garamond/600.css';
import { App } from './ui/App';
import './ui/styles.css';
import { WEB } from './web';

createRoot(document.getElementById('root')!).render(<App />);

// Web till: the staff portal's service worker keeps every till file so it opens with no internet.
if (WEB && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' })
      .then(() => navigator.serviceWorker.ready)
      .then((reg) => reg.active?.postMessage('cache-till'))
      .catch(() => {});
  });
}
