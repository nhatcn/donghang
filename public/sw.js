// Minimal Service Worker để hỗ trợ cài đặt PWA (giữ dữ liệu luôn trực tiếp từ server)
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(self.clients.claim());
});
