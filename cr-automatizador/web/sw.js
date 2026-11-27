// Service worker mínimo: permite instalar CR Automatizador como aplicación.
// No guarda caché: siempre se sirve la versión actual desde el servidor.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
