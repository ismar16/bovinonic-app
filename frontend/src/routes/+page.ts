// The service worker uses / as the shell for every offline navigation.
// Generate its HTML at build time so Workbox can precache it along with the app.
// SSR stays disabled in +layout.ts: user and farm data load only on the device.
export const prerender = true;
