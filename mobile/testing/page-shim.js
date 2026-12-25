// Test use only, put into each page by helper.mjs. It tells the helper what the page sees, so a test can check it from
// outside, and has buttons for what no page of an empty workspace offers. Notifications are the web app's own.
(() => {
  if (window.top !== window) return;
  const post = (path, body) => fetch(path, { method: 'POST', body: JSON.stringify(body) }).catch(() => {});
  let error = null;
  let pushState = null;

  const run = async (work) => {
    error = null;
    try { await work(); } catch (reason) { error = { code: reason?.code ?? null, message: reason?.message ?? String(reason) }; }
    await readState();
  };
  const readState = async () => {
    if (!window.deftApp) return;
    pushState = await window.deftApp.call('push.state').catch((reason) => ({ error: reason?.code }));
  };

  const taps = []; // Which of these buttons were really pressed.
  const button = (label, top, work) => {
    const element = document.createElement('button');
    element.textContent = label;
    element.style.cssText = `position:fixed;right:4px;top:${top}px;z-index:99999;font:12px sans-serif;padding:8px;`
      + 'background:#fff;color:#000;border:1px solid #000;border-radius:6px';
    element.addEventListener('click', () => { taps.push(label); work(); });
    document.body.appendChild(element);
    return element;
  };
  // The events a page hears around printing, as in a browser.
  const printed = [];
  for (const name of ['beforeprint', 'afterprint']) addEventListener(name, () => printed.push(name));
  // One item, by the web app's own function for it.
  const printItem = async () => {
    if (!window.printTestItem) await new Promise((done, failed) => {
      document.head.append(Object.assign(document.createElement('script'), { src: '/__test/print-item.js', onload: done, onerror: () => failed(new Error('no print-item.js')) }));
    });
    window.printTestItem({ format: 'html', content: '<table><tr><th>Loaf</th><th>Price</th></tr><tr><td>Rye</td><td>4.50</td></tr></table>' }, 'Price list',
      [{ label: 'From', value: 'Example Bakery' }]);
  };

  // Files as the web app makes them. The iPhone's journey uses these.
  let files = 0; // how often the button was really pressed
  const moreButtons = () => [
    button('Test file', 300, () => {
      const url = URL.createObjectURL(new Blob(['2 loaves of rye\n1 sourdough\n'], { type: 'text/plain' }));
      const link = Object.assign(document.createElement('a'), { href: url, download: 'Shopping list.txt', rel: 'noopener' });
      document.body.appendChild(link);
      link.click();
      link.remove();
      files += 1;
      setTimeout(() => URL.revokeObjectURL(url), 0);
    }),
    button('Test print', 340, () => window.print()),
    linkFrame(380),
    button('Test print item', 430, () => run(printItem)),
  ];
  // The person's own tap on a link in a frame.
  const linkFrame = (top) => {
    const frame = document.createElement('iframe');
    frame.title = 'Test frame';
    frame.style.cssText = `position:fixed;right:4px;top:${top}px;z-index:99999;width:130px;height:44px;border:1px solid #000;background:#fff`;
    frame.srcdoc = '<body style="margin:0"><a href="https://localhost:4020/" target="_blank" style="display:block;padding:12px;font:12px sans-serif">Test frame link</a>';
    document.body.appendChild(frame);
    return frame;
  };
  // What the Android app adds to its web view: files the page made, printing, and choosing a picture.
  let chosen = null;
  const madeFile = (text, set) => { // As Deft does it: a link that is never in the page, withdrawn at once.
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    Object.assign(link, set);
    link.click();
    URL.revokeObjectURL(link.href);
  };
  const onThenOff = async () => {
    const { applicationServerKey } = await (await fetch('/__test/setup')).json();
    const on = window.deftApp.call('push.enable', { applicationServerKey });
    await window.deftApp.call('push.disable');
    await on;
  };
  const androidButtons = () => [
    button('Test on then off', 300, () => run(onThenOff)),
    button('Test download', 340, () => madeFile('One loaf of bread.\n'.repeat(50_000), { download: 'prices:may.txt' })),
    button('Test open file', 380, () => madeFile('A note to look at.', { target: '_blank' })),
    button('Test print', 420, () => window.print()),
    button('Test other form', 460, () => {
      const form = Object.assign(document.createElement('form'), { method: 'post', action: 'http://localhost:4020/form' });
      form.append(Object.assign(document.createElement('input'), { name: 'secret', value: 'bread' }));
      document.body.append(form);
      form.submit();
    }),
    button('Test photo', 500, () => {
      const input = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/*' });
      input.onchange = () => { chosen = { type: input.files[0]?.type, size: input.files[0]?.size }; };
      input.click();
    }),
    button('Test print item', 540, () => run(printItem)),
  ];

  let shown = [];
  const drawButtons = () => {
    // Only while signed in, on the start page, so they are never over the message box.
    const wanted = Boolean(window.deftApp) && location.pathname === '/dashboard';
    if (wanted && !shown.some((element) => element.isConnected)) {
      shown = [
        button('Test bad key', 220, () => run(() => window.deftApp.call('push.enable', { applicationServerKey: 'AAAA' }))),
        button('Test other site', 260, () => { location.href = '/__test/away'; }),
        ...(window.deftApp.platform === 'android' ? androidButtons() : []),
      ];
      if (window.deftApp.platform === 'ios') shown.push(...moreButtons());
    } else if (!wanted) {
      shown.forEach((element) => element.remove());
      shown = [];
    }
  };

  // A frame inside the page must have neither the bridge nor a way to the native side.
  const probeFrame = () => {
    const frame = document.createElement('iframe');
    frame.style.display = 'none';
    document.body.appendChild(frame);
    const inside = frame.contentWindow;
    const result = { bridge: Boolean(inside.deftApp), answer: 'none' };
    const send = (answer) => { result.answer = answer; void post('/__test/frame', result); };
    const native = inside.webkit?.messageHandlers?.deftNative;
    if (native) {
      native.postMessage({ method: 'push.state' }).then((reply) => send(JSON.stringify(reply)), () => send('refused'));
    } else if (inside.deftNative) {
      inside.deftNative.onmessage = (event) => send(String(event.data));
      inside.deftNative.postMessage(JSON.stringify({ id: 1, method: 'push.state' }));
      setTimeout(() => { if (result.answer === 'none') send('silence'); }, 1500);
    } else {
      send('no native side');
    }
  };

  let last = '';
  const report = () => {
    drawButtons();
    const box = document.querySelector('.deft-composer-editor')?.getBoundingClientRect();
    const view = window.visualViewport;
    const now = {
      path: location.pathname + location.search,
      bridge: window.deftApp ? { version: window.deftApp.version, platform: window.deftApp.platform } : null,
      seen: document.visibilityState,
      dark: matchMedia('(prefers-color-scheme: dark)').matches,
      innerHeight: window.innerHeight,
      visible: view ? { top: Math.round(view.offsetTop), height: Math.round(view.height) } : null,
      composer: box ? { top: Math.round(box.top), bottom: Math.round(box.bottom) } : null,
      push: pushState,
      printed,
      taps,
      files,
      error,
      ...(window.deftApp?.platform === 'android' ? { chosen, loaded: performance.timeOrigin, words: document.body.innerText.slice(0, 6000) } : {}),
    };
    const text = JSON.stringify(now);
    if (text !== last) { last = text; void post('/__test/page', now); }
  };
  const follow = async () => {
    const answer = await fetch('/__test/next').then((reply) => reply.json()).catch(() => null);
    if (answer?.path) location.href = answer.path;
  };
  addEventListener('DOMContentLoaded', () => {
    void readState();
    if (window.deftApp) probeFrame();
    document.addEventListener('visibilitychange', report);
    setInterval(report, 400);
    setInterval(readState, 1000);
    setInterval(follow, 1000);
  });
})();
