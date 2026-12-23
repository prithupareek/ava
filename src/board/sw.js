// Runs on the phone when a notification arrives. The words were sealed on the owner's Mac for this device alone.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("push", (e) => {
  let d = { t: "New message", b: "" };
  try { d = e.data.json(); } catch (_) {}
  const jobs = [self.registration.showNotification(d.t, { body: d.b, tag: d.k || undefined, icon: "/icon-192.png" })];
  if (d.n && self.navigator.setAppBadge) jobs.push(self.navigator.setAppBadge(d.n).catch(() => {}));
  e.waitUntil(Promise.all(jobs));
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((open) => {
    const w = open[0];
    if (!w) return self.clients.openWindow("/#chat");
    w.postMessage("chat");
    return w.focus();
  }));
});
