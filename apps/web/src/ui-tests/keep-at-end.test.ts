import assert from 'node:assert/strict';
import test from 'node:test';
import { createEndKeeper } from '../lib/keep-at-end';

/** A scrolling list as the browser keeps it: the place never goes past the end. */
function list(height: number, view = 600) {
  let top = 0;
  const state = {
    clientHeight: view,
    scrollHeight: height,
    get scrollTop() { return top; },
    set scrollTop(next: number) { top = Math.max(0, Math.min(next, Math.max(0, state.scrollHeight - state.clientHeight))); },
  };
  return state;
}
const away = (l: ReturnType<typeof list>) => l.scrollHeight - l.scrollTop - l.clientHeight;

test('a conversation opens at its newest message and stays there while cards and pictures arrive', () => {
  const l = list(2000);
  const keeper = createEndKeeper(() => l);
  keeper.open(true);
  assert.equal(away(l), 0);
  l.scrollHeight += 245; // waiting approvals, a moment later
  keeper.resized();
  assert.equal(away(l), 0);
  l.clientHeight -= 80; // the message box grew
  keeper.resized();
  assert.equal(away(l), 0);
});

test('a person who scrolls up is left where they are', () => {
  const l = list(2000);
  const keeper = createEndKeeper(() => l);
  keeper.open(true);
  l.scrollTop -= 120;
  keeper.scrolled();
  const place = l.scrollTop;
  l.scrollHeight += 245;
  assert.equal(keeper.resized(), 365, 'and the list still knows how far away the end is');
  assert.equal(l.scrollTop, place);
});

test('back at the end, or sent there, it stays at the end again', () => {
  const l = list(2000);
  const keeper = createEndKeeper(() => l);
  keeper.open(true);
  l.scrollTop -= 300;
  keeper.scrolled();
  l.scrollTop = l.scrollHeight;
  keeper.scrolled();
  l.scrollHeight += 100;
  keeper.resized();
  assert.equal(away(l), 0);
  l.scrollTop -= 300;
  keeper.scrolled();
  keeper.toEnd();
  l.scrollHeight += 100;
  keeper.resized();
  assert.equal(away(l), 0);
});

test('pressing something in the list does not move it: what opens there opens in place', () => {
  const l = list(2000);
  const keeper = createEndKeeper(() => l);
  keeper.open(true);
  const place = l.scrollTop;
  keeper.pressed();
  l.scrollHeight += 400; // Details
  keeper.resized();
  assert.equal(l.scrollTop, place);
});

test('a link to one message is not pulled to the end', () => {
  const l = list(2000);
  const keeper = createEndKeeper(() => l);
  keeper.open(false);
  l.scrollHeight += 245;
  keeper.resized();
  assert.equal(l.scrollTop, 0);
});

test('a smooth scroll on its way to the end does not count as the person leaving it', () => {
  const l = list(2000);
  const keeper = createEndKeeper(() => l);
  keeper.open(false);
  keeper.toEnd();
  l.scrollTop = 500;
  keeper.scrolled();
  l.scrollHeight += 245;
  keeper.resized();
  assert.equal(away(l), 0);
});

test('a list that is not on the screen (the Docs tab) is left alone, and is at its end when it comes back', () => {
  const l = list(2000);
  const keeper = createEndKeeper(() => l);
  keeper.open(true);
  l.clientHeight = 0; l.scrollHeight = 0; l.scrollTop = 0;
  keeper.scrolled();
  keeper.resized();
  l.clientHeight = 600; l.scrollHeight = 2100;
  keeper.resized();
  assert.equal(away(l), 0);
});

/** A message `below` the top of what the list holds. */
const held = (l: ReturnType<typeof list>, message: { below: number }) => () => message.below - l.scrollTop;

test('a message held in its place stands still while pictures above it load, until the person scrolls', () => {
  const l = list(5000);
  const keeper = createEndKeeper(() => l);
  keeper.open(false);
  const message = { below: 2000 };
  l.scrollTop = 1800;
  keeper.hold(held(l, message));
  for (const picture of [240, 300]) {
    message.below += picture;
    l.scrollHeight += picture;
    keeper.resized();
    keeper.scrolled(); // what the list's own move is heard as
    assert.equal(message.below - l.scrollTop, 200);
  }
  // The browser may keep the place itself: nothing is left to do.
  message.below += 100; l.scrollHeight += 100; l.scrollTop += 100;
  keeper.resized();
  assert.equal(message.below - l.scrollTop, 200);
  l.scrollTop -= 90; // by the scroll bar or the keyboard
  keeper.scrolled();
  const place = l.scrollTop;
  message.below += 240; l.scrollHeight += 240;
  keeper.resized();
  assert.equal(l.scrollTop, place, 'nothing pulls the person back');
});

test('the wheel, a press, the end and a message that is gone each let go of what is held', () => {
  for (const leave of [
    (keeper: ReturnType<typeof createEndKeeper>) => keeper.wheeled(),
    (keeper: ReturnType<typeof createEndKeeper>) => keeper.pressed(),
    (keeper: ReturnType<typeof createEndKeeper>, message: { below: number }) => { message.below = NaN; },
  ]) {
    const l = list(5000);
    const keeper = createEndKeeper(() => l);
    const message = { below: 2000 };
    l.scrollTop = 1800;
    keeper.hold(() => (Number.isNaN(message.below) ? null : message.below - l.scrollTop));
    leave(keeper, message);
    message.below += 240; l.scrollHeight += 240;
    keeper.resized();
    assert.equal(l.scrollTop, 1800);
  }
  const l = list(5000);
  const keeper = createEndKeeper(() => l);
  l.scrollTop = 1800;
  keeper.hold(held(l, { below: 2000 }));
  keeper.toEnd();
  l.scrollHeight += 240;
  keeper.resized();
  assert.equal(away(l), 0);
});

test('a person at the end is there also after pressing something, and not once they scrolled up', () => {
  const l = list(2000);
  const keeper = createEndKeeper(() => l);
  keeper.open(true);
  assert.equal(keeper.atEnd(), true);
  keeper.pressed();
  assert.equal(keeper.atEnd(), true);
  l.scrollTop -= 60;
  keeper.scrolled();
  assert.equal(keeper.atEnd(), false);
});
