/**
 * Registers the PWA service worker (production builds only; the dev server
 * does not serve sw.js from the module graph). BASE_URL keeps registration
 * correct when the static bundle is hosted from a sub-path.
 */
export function registerServiceWorker(): void {
  if (!import.meta.env.PROD) return;
  if (!('serviceWorker' in navigator)) return;
  const register = () => {
    navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(() => {
      // Offline/installed behavior is progressive enhancement; the app works without it.
    });
  };
  // The entry module can finish after `load` (it awaits the secp256k1 WASM), so a
  // listener alone would never fire; register immediately once the page has loaded.
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
}
