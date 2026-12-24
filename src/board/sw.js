// Runs on the phone, beside the page. It opens the page from the phone's own copy, so nothing waits for the
// Mac to be reached; the page then asks the Mac how things stand, and fetches a newer copy of itself when there is one.
const KEPT = "page", FILES = /^\/(icon(-192|-512)?\.png|fonts\/[a-z0-9-]+\.woff2)$/;
const have = async (name) => (await caches.open(KEPT)).match(name, { ignoreVary: true });
// Only the thing itself is kept, never a refusal.
async function get(name, request) {
  const got = await fetch(request);
  if (got.ok) await (await caches.open(KEPT)).put(name, got.clone()).catch(() => {});
  return got;
}
/** Every opening also asks, behind the page, whether there is a newer one, so a kept copy that went wrong lasts one opening. */
async function newer(copy) {
  const got = await get("/", new Request("/", { cache: "no-store", headers: { "If-None-Match": copy.headers.get("ETag") || "" } }));
  if (got.status === 403) await caches.delete(KEPT);
}
self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url), page = u.pathname === "/";
  if (e.request.method !== "GET" || u.origin !== self.location.origin || !(page ? e.request.mode === "navigate" : FILES.test(u.pathname))) return;
  const copy = have(u.pathname).catch(() => undefined);
  e.respondWith(copy.then((c) => c || get(u.pathname, e.request)));
  if (page) e.waitUntil(copy.then((c) => c && newer(c)).catch(() => {}));
});
self.addEventListener("install", (e) => { self.skipWaiting(); e.waitUntil(get("/", new Request("/", { cache: "no-store" })).catch(() => {})); });
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
// A notification. Its words were sealed on the owner's Mac for this device alone.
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
