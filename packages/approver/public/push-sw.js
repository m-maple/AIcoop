/*
 * 承認アプリの Service Worker に足す、プッシュ通知の受け取り（5.8 の5、5.9 の6、D-161）。
 * workbox の importScripts で読み込む（vite.config.ts）。
 *
 * 中継が送る中身は {"title":"AIcoop","body":"承認待ちが N 件あります"} か
 * {"title":"AIcoop","body":"会話に新しい発言が N 件あります"} だけ（内容は含まない）。
 * 決まった2つの形のほかは、決まった文で出す。承認待ちを押すとホーム、会話を押すと会話の一覧を開く。
 */
const PENDING = /^承認待ちが \d{1,4} 件あります$/;
const CHAT = /^会話に新しい発言が \d{1,4} 件あります$/;

self.addEventListener("push", (event) => {
  let body = "承認待ちがあります";
  let chat = false;
  try {
    const data = event.data ? event.data.json() : null;
    if (data && typeof data.body === "string") {
      if (PENDING.test(data.body)) {
        body = data.body;
      } else if (CHAT.test(data.body)) {
        body = data.body;
        chat = true;
      }
    }
  } catch {
    // 決まった文のまま
  }
  event.waitUntil(
    self.registration.showNotification("AIcoop", {
      body,
      icon: "icon.svg",
      // 承認待ちと会話の知らせは、別々に出す（片方でもう片方を消さない）
      tag: chat ? "aicoop-chat" : "aicoop-pending",
      renotify: true,
      data: { route: chat ? "#/chat" : "#/home" },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const route =
    event.notification.data && event.notification.data.route === "#/chat" ? "#/chat" : "#/home";
  const url = new URL(route, self.registration.scope).href;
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
