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
