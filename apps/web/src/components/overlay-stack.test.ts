import assert from 'node:assert/strict';
import test from 'node:test';
import { createOverlayStack, type OverlayLayer } from './overlay-primitives';

// The stack behind useOverlayDismiss (plan U8, nested overlays): the newest
// open overlay is on top; only it handles Escape; a pointerdown closes a layer
// only when it lands outside that layer and every layer above it.

type FakeNode = { id: string; inside: Set<string> };
/** A layer whose DOM "contains" the node ids given. */
function layer(name: string, contains: string[], options: { closeOnOutside?: boolean; closeOnEscape?: boolean } = {}) {
  const closed: string[] = [];
  const element = { contains: (node: FakeNode) => contains.includes(node.id) };
  const entry: OverlayLayer = {
    config: {
      onClose: () => closed.push(name),
      refs: [{ current: element as unknown as HTMLElement }],
      closeOnOutside: options.closeOnOutside ?? true,
      closeOnEscape: options.closeOnEscape ?? true,
    },
  };
  return { entry, closed, name };
}
const node = (id: string) => ({ id, inside: new Set<string>() }) as unknown as Node;
const names = (layers: OverlayLayer[], all: Array<ReturnType<typeof layer>>) =>
  layers.map((l) => all.find((a) => a.entry === l)!.name);

test('Escape goes only to the top layer, and to none when the top ignores Escape', () => {
  const stack = createOverlayStack();
  const dialog = layer('dialog', ['dialog-panel'], { closeOnOutside: false });
  const menu = layer('menu', ['menu-panel', 'trigger']);
  stack.push(dialog.entry);
  stack.push(menu.entry);
  assert.equal(stack.escapeTarget(), menu.entry);
  stack.remove(menu.entry);
  assert.equal(stack.escapeTarget(), dialog.entry);
  const sticky = layer('sticky', ['sticky-panel'], { closeOnEscape: false });
  stack.push(sticky.entry);
  assert.equal(stack.escapeTarget(), null, 'the top layer ignores Escape: nothing below closes either');
  stack.remove(sticky.entry);
  stack.remove(dialog.entry);
  assert.equal(stack.escapeTarget(), null);
  assert.equal(stack.size(), 0);
});

test('pushing a layer again moves it, without duplicating it; removing an absent one is harmless', () => {
  const stack = createOverlayStack();
  const a = layer('a', []);
  const b = layer('b', []);
  stack.push(a.entry);
  stack.push(b.entry);
  stack.push(a.entry);
  assert.equal(stack.size(), 2);
  assert.equal(stack.escapeTarget(), a.entry);
  stack.remove(layer('other', []).entry);
  assert.equal(stack.size(), 2);
});

test('a parent that registers after its child (React runs child effects first) goes in below it', () => {
  const stack = createOverlayStack();
  const page = layer('page-menu', ['page-menu-panel']);
  const dialog = layer('dialog', ['dialog-panel'], { closeOnOutside: false });
  const menu = layer('menu', ['menu-panel']);
  const submenu = layer('submenu', ['submenu-panel']);
  menu.entry.parent = dialog.entry;
  submenu.entry.parent = menu.entry;
  const all = [page, dialog, menu, submenu];
  stack.push(page.entry);
  // The dialog opens with its menu (and that menu's submenu) already open: the children register first.
  stack.push(submenu.entry);
  stack.push(menu.entry);
  stack.push(dialog.entry);
  assert.deepEqual(names([...stack.order()], all), ['page-menu', 'dialog', 'menu', 'submenu']);
  assert.equal(stack.escapeTarget(), submenu.entry, 'Escape goes to the innermost open overlay');
  // A layer with no relation to the others still goes on top.
  const toast = layer('toast', []);
  stack.push(toast.entry);
  assert.deepEqual(names([...stack.order()], [...all, toast]), ['page-menu', 'dialog', 'menu', 'submenu', 'toast']);
});

test('a pointerdown closes a layer only outside it and outside every layer above it', () => {
  const stack = createOverlayStack();
  const dialog = layer('dialog', ['dialog-panel', 'trigger'], { closeOnOutside: false });
  const page = layer('page-menu', ['page-menu-panel']);
  const menu = layer('menu', ['menu-panel', 'trigger']);
  const all = [dialog, page, menu];
  // A page-level menu under a dialog under a menu (the order they opened in).
  stack.push(page.entry);
  stack.push(dialog.entry);
  stack.push(menu.entry);
  // Choosing an option in the top menu: nothing closes.
  assert.deepEqual(names(stack.outsideTargets(node('menu-panel')), all), []);
  // Inside the dialog but outside its menu: only the menu closes.
  assert.deepEqual(names(stack.outsideTargets(node('dialog-panel')), all), ['menu']);
  // Outside everything (the backdrop): every layer that closes on outside clicks, top first.
  assert.deepEqual(names(stack.outsideTargets(node('backdrop')), all), ['menu', 'page-menu']);
});
