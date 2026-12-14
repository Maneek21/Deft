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
  close(): void;
};

/** Sets this process's `window`, `document`, `localStorage` and `matchMedia` to a new page's. */
export function openPage({ dark = false, path = '/chat' }: { dark?: boolean; path?: string } = {}): Page {
  const window = new Window({ url: `https://deft.test${path}` });
  let prefersDark = dark;
  const deviceListeners = new Set<() => void>();
  const matchMedia = (query: string) => ({
    get matches() { return query === '(prefers-color-scheme: dark)' ? prefersDark : !prefersDark; },
    addEventListener: (_type: string, listener: () => void) => { deviceListeners.add(listener); },
    removeEventListener: (_type: string, listener: () => void) => { deviceListeners.delete(listener); },
  });
  const real = window.localStorage;
  let blocked = false;
  const refuse = () => { throw new window.DOMException('The operation is insecure.', 'SecurityError'); };
  const storage = {
    getItem: (key: string) => (blocked ? refuse() : real.getItem(key)),
    setItem: (key: string, value: string) => (blocked ? refuse() : real.setItem(key, value)),
    removeItem: (key: string) => (blocked ? refuse() : real.removeItem(key)),
  };

  const globals: Record<string, unknown> = {
    window, document: window.document, localStorage: storage, sessionStorage: window.sessionStorage, matchMedia,
    HTMLElement: window.HTMLElement, getComputedStyle: window.getComputedStyle.bind(window),
    MutationObserver: window.MutationObserver, Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }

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
      const event = new window.Event('storage');
      Object.defineProperties(event, {
        key: { value: key }, oldValue: { value: oldValue }, newValue: { value }, storageArea: { value: storage },
      });
      window.dispatchEvent(event);
    },
    deviceDark(value) {
      prefersDark = value;
      for (const listener of [...deviceListeners]) listener();
    },
    blockStorage() { blocked = true; },
    close() {
      window.close();
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}
