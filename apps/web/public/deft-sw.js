// Calls an open page has already rung for (src/lib/call-ring.ts), the last fifty, and the id of the person they rang for.
const rang = new Set();
let rangFor;
function keepRang(tag) {
  rang.delete(tag);
  rang.add(tag);
  if (rang.size > 50) rang.delete(rang.values().next().value);
}
// The next person is rung for anew, and sees no call of the one before.
function forgetCalls(event) {
  rang.clear();
  rangFor = undefined;
  event.waitUntil(self.registration.getNotifications().then((shown) => {
    for (const alert of shown) if (alert.tag?.startsWith('huddle-')) alert.close();
  }).catch(() => {}));
}
self.addEventListener('message', (event) => {
  const { type, tag, person } = event.data ?? {};
  // The session of the page has ended.
  if (type === 'deft-calls-forget') forgetCalls(event);
  if (type !== 'deft-calls-for' && type !== 'deft-call-rang') return;
  if (typeof person === 'string') {
    if (rangFor && rangFor !== person) forgetCalls(event);
    rangFor = person;
  }
  if (type === 'deft-call-rang' && typeof tag === 'string') keepRang(tag);
});

// The browser may have stopped this worker since the page rang: every open page is asked, for a moment.
async function hasRung(tag) {
  if (rang.has(tag)) return true;
  if (typeof tag !== 'string' || !tag.startsWith('huddle-')) return false;
  try {
    const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (!pages.length) return false;
    const ports = [];
    let timer;
    const answer = await new Promise((resolve) => {
      let waiting = pages.length;
      const no = () => { waiting -= 1; if (!waiting) resolve(false); };
      timer = setTimeout(() => resolve(false), 500);
      for (const page of pages) {
        const { port1, port2 } = new MessageChannel();
        ports.push(port1);
        port1.onmessage = (event) => { if (event.data === true) resolve(true); else no(); };
        try { page.postMessage({ type: 'deft-call-rang?', tag }, [port2]); } catch { no(); }
      }
    });
    clearTimeout(timer);
    for (const port of ports) port.close();
    if (answer) keepRang(tag);
    return answer;
  } catch {
    return false;
  }
}

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = {};
  }
  event.waitUntil(hasRung(payload.tag).then((silent) => self.registration.showNotification(payload.title || 'Deft', {
    body: payload.body || 'Open Deft to review.',
    icon: '/brand/deft-icon.png',
    badge: '/brand/deft-icon.png',
    tag: payload.tag || 'deft-attention',
    renotify: false,
    silent,
    data: { url: payload.url || '/inbox?lane=needs_you' },
  })));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || '/inbox?lane=needs_you', self.location.origin).href;
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
    for (const client of clients) {
      if ('focus' in client) {
        client.navigate(target);
        return client.focus();
      }
    }
    return self.clients.openWindow(target);
  }));
});
