// A browser for the appearance tests, in this process: happy-dom (which @deft/doc-schema already depends on), a
// device whose light or dark preference the test sets, and storage that can be blocked.
import { createRequire } from 'node:module';

const docSchema = createRequire(new URL('../../../../packages/doc-schema/package.json', import.meta.url));
const { Window } = docSchema('happy-dom') as { Window: new (options: { url: string }) => any };

export type Page = {
  window: any;
  html: HTMLElement;
  classes(): string;
  attribute(name: string): string | null;
  stored(key: string): string | null;
  /** Another tab wrote this: the value is in storage, and this tab gets the event. */
  otherTab(key: string, value: string | null): void;
  /** The device switches between light and dark. */
  deviceDark(dark: boolean): void;
  /** Storage refuses every read and write from now on. */
  blockStorage(): void;
  /** Storage is full: it can be read and emptied, and nothing more can be written. */
  fillStorage(): void;
  /** Makes this page's `window`, `document` and storage the current ones again (for tests with two tabs). */
  activate(): void;
  /** Gives this page the `storage` events for what other tabs have written since it last looked, or the first `limit` of them. */
  deliver(limit?: number): void;
  /** Those events never reach this page. */
  miss(): void;
  close(): void;
};

type Written = { key: string | null; oldValue: string | null; newValue: string | null };

/** The browser's storage as two tabs share it: a write by one is an event, later, for the other. */
export function sharedStorage() {
  return { tabs: [] as Written[][], real: null as any };
}

/** Sets this process's `window`, `document`, `localStorage` and `matchMedia` to a new page's. */
export function openPage({ dark = false, path = '/chat', shared }: {
  dark?: boolean; path?: string; shared?: ReturnType<typeof sharedStorage>;
} = {}): Page {
  const window = new Window({ url: `https://deft.test${path}` });
  let prefersDark = dark;
  const deviceListeners = new Set<() => void>();
  const matchMedia = (query: string) => ({
    get matches() { return query === '(prefers-color-scheme: dark)' ? prefersDark : !prefersDark; },
    addEventListener: (_type: string, listener: () => void) => { deviceListeners.add(listener); },
    removeEventListener: (_type: string, listener: () => void) => { deviceListeners.delete(listener); },
  });
  const real = shared ? (shared.real ??= window.localStorage) : window.localStorage;
  const unseen: Written[] = [];
  shared?.tabs.push(unseen);
  const write = (key: string, change: () => void) => {
    const oldValue = real.getItem(key);
    change();
    const newValue = real.getItem(key);
    if (newValue === oldValue) return;
    for (const tab of shared?.tabs ?? []) if (tab !== unseen) tab.push({ key, oldValue, newValue });
  };
  let full = false;
  let blocked = false;
  const refuse = () => { throw new window.DOMException('The operation is insecure.', 'SecurityError'); };
  const storage = {
    getItem: (key: string) => (blocked ? refuse() : real.getItem(key)),
    setItem: (key: string, value: string) => (blocked || full ? refuse() : write(key, () => real.setItem(key, value))),
    removeItem: (key: string) => (blocked ? refuse() : write(key, () => real.removeItem(key))),
    clear() {
      if (blocked) refuse();
      real.clear();
      for (const tab of shared?.tabs ?? []) if (tab !== unseen) tab.push({ key: null, oldValue: null, newValue: null });
    },
  };

  const globals: Record<string, unknown> = {
    window, self: window, document: window.document, localStorage: storage, sessionStorage: window.sessionStorage, matchMedia,
    HTMLElement: window.HTMLElement, getComputedStyle: window.getComputedStyle.bind(window),
    MutationObserver: window.MutationObserver, Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const activate = () => {
    for (const [key, value] of Object.entries(globals)) {
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    }
  };
  activate();
  const storageEvent = ({ key, oldValue, newValue }: Written) => {
    const event = new window.Event('storage');
    Object.defineProperties(event, {
      key: { value: key }, oldValue: { value: oldValue }, newValue: { value: newValue }, storageArea: { value: storage },
    });
    window.dispatchEvent(event);
  };

  const html = window.document.documentElement as HTMLElement;
  return {
    window,
    html,
    classes: () => html.getAttribute('class') ?? '',
    attribute: (name) => html.getAttribute(name),
    stored: (key) => real.getItem(key),
    otherTab(key, value) {
      const oldValue = real.getItem(key);
      if (value === null) real.removeItem(key);
      else real.setItem(key, value);
      storageEvent({ key, oldValue, newValue: value });
    },
    activate,
    deliver(limit = Infinity) {
      for (const written of unseen.splice(0, limit)) storageEvent(written);
    },
    miss() { unseen.length = 0; },
    deviceDark(value) {
      prefersDark = value;
      for (const listener of [...deviceListeners]) listener();
    },
    blockStorage() { blocked = true; },
    fillStorage() { full = true; },
    close() {
      window.close();
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}
