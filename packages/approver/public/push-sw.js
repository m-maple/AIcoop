/*
 * 承認アプリの Service Worker に足す、プッシュ通知の受け取り（5.8 の5、5.9 の6）。
 * workbox の importScripts で読み込む（vite.config.ts）。
 *
 * 中継が送る中身は {"title":"AIcoop","body":"承認待ちが N 件あります"} だけ（内容は含まない）。
 * 読めないものは決まった文で出す。押すと承認アプリのホームを開く。
 */
self.addEventListener("push", (event) => {
  let body = "承認待ちがあります";
  try {
    const data = event.data ? event.data.json() : null;
    if (
      data &&
      typeof data.body === "string" &&
      /^承認待ちが \d{1,4} 件あります$/.test(data.body)
    ) {
      body = data.body;
    }
  } catch {
    // 決まった文のまま
  }
  event.waitUntil(
    self.registration.showNotification("AIcoop", {
      body,
      icon: "icon.svg",
      tag: "aicoop-pending",
      renotify: true,
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL("#/home", self.registration.scope).href;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if (client.url.startsWith(self.registration.scope) && "focus" in client) {
          client.navigate(url);
          return client.focus();
        }
      }
      return self.clients.openWindow(url);
    }),
  );
});
