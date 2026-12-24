// What the phone stories share: a look at a screen as a finger would, room for a keyboard, and files made here.
import { crc32 } from 'node:zlib';
import { API, Session } from './lib.mjs';

/** Runs in the page: what on the screen, or in the window on top of it, is too wide, too small, hidden or cut off. */
const faults = () => {
  const found = [];
  const [w, h] = [innerWidth, innerHeight];
  const wide = Math.max(document.documentElement.scrollWidth, document.body.scrollWidth);
  if (wide > w + 1) found.push(`the page is ${wide} px wide`);
  const name = (el) => `"${(el.getAttribute('aria-label') || el.labels?.[0]?.innerText || el.innerText || el.placeholder || el.tagName).replace(/\s+/g, ' ').trim().slice(0, 40)}"`;
  const onTop = [...document.querySelectorAll('[role=dialog],[role=menu]')].filter((el) => el.getBoundingClientRect().width > 0).at(-1);
  const scope = onTop ?? document.body;
  const cut = (el, x, y) => { for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) { const s = getComputedStyle(n), b = n.getBoundingClientRect(); if ((s.overflowY !== 'visible' && (y < b.top || y > b.bottom)) || (s.overflowX !== 'visible' && (x < b.left || x > b.right))) return true; } return false; };
  const scrolls = (el) => { for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) if (/auto|scroll/.test(getComputedStyle(n).overflowX) && n.scrollWidth > n.clientWidth + 1) return true; return false; };
  for (const el of scope.querySelectorAll('button, a[href], input:not([type=hidden], [type=file]), select, textarea, summary, [role=tab], [role^=menuitem], [role=option], [role=switch]')) {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    if ((r.right > w + 1 || r.left < -1) && !scrolls(el)) found.push(`${name(el)} is off the screen`);
    const field = /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) && !/^(checkbox|radio|range|color)$/.test(el.type);
    if (field && Number.parseFloat(getComputedStyle(el).fontSize) < 16) found.push(`${name(el)} has text under 16 px`);
    const [x, y] = [r.x + r.width / 2, r.y + r.height / 2];
    // Only what is whole on the screen and clear of the app's bar is pressed, and a link inside a sentence is as high as its line.
    if (el.disabled || y < (onTop ? 24 : 96) || y > h - 24 || x < 0 || x > w || cut(el, x, y - 22) || cut(el, x, y + 22) || (el.tagName === 'A' && getComputedStyle(el).display === 'inline')) continue;
    const mine = (at) => { const hit = document.elementFromPoint(x, at); return hit && (el === hit || el.contains(hit) || (hit.closest('label')?.contains(el) ?? false)); };
    if (!mine(y)) continue;
    let room = 1;
    while (room < 40 && mine(y - room / 2) && mine(y + room / 2)) room += 1;
    if (room < 36) found.push(`${name(el)} has ${room} px to press`);
  }
  return [...new Set(found)];
};

/** For a story: `await fits(page, 'Share outside')`. `but` names what is known, and why it stays. */
export const fitsWith = (check) => (page, what, but = []) => check(`${what}: nothing is too wide, too small or cut off`, async () => {
  await page.waitForTimeout(300);
  const found = (await page.evaluate(faults)).filter((one) => !but.some((known) => one.includes(known)));
  if (found.length) throw new Error(found.slice(0, 6).join('; '));
});

/** Runs `act` in a window as low as it is over an open keyboard. */
export async function keyboard(page, act) {
  const size = page.viewportSize();
  await page.setViewportSize({ width: size.width, height: size.height - 300 });
  await act();
  await page.setViewportSize(size);
}
/** Turns the phone on its side for `act`. */
export async function sideways(page, act) {
  const size = page.viewportSize();
  await page.setViewportSize({ width: 844, height: 390 });
  await act();
  await page.setViewportSize(size);
}
/** Whether all of an element is on the screen. */
export const whole = async (locator) => { const box = await locator.boundingBox(); const { width, height } = locator.page().viewportSize(); return !!box && box.x >= 0 && box.y >= 0 && box.x + box.width <= width + 1 && box.y + box.height <= height + 1; };

/** The part of an email's link after `#mail=`. */
export const mailed = (one) => one.token.split('.').map((part) => Buffer.from(part, 'base64url').toString('hex')).join('.');

/** Puts a file in a drive as one of the company's people. */
export async function putFile(person, drive, name, body, type = 'text/csv') {
  const session = await new Session(person).login();
  const answer = await fetch(`${API}/api/drive-files?drive_id=${drive}`, { method: 'POST', body, headers: { authorization: `Bearer ${session.access}`, 'content-type': type, 'content-length': String(body.length), 'x-deft-file-name': encodeURIComponent(name) } });
  if (!answer.ok) throw new Error(`The upload answered ${answer.status}`);
  return (await answer.json()).file.id;
}

/** A zip of { name: text }, stored without compression. */
export function zip(files) {
  const [parts, list] = [[], []];
  let at = 0;
  for (const [name, text] of Object.entries(files)) {
    const [path, data, facts, place] = [Buffer.from(name), Buffer.from(text), Buffer.alloc(26), Buffer.alloc(14)];
    facts.writeUInt16LE(20, 0); facts.writeUInt16LE(0x800, 2); facts.writeUInt16LE(0x5a21, 8);
    facts.writeUInt32LE(crc32(data), 10); facts.writeUInt32LE(data.length, 14); facts.writeUInt32LE(data.length, 18); facts.writeUInt16LE(path.length, 22);
    place.writeUInt32LE(at, 10);
    parts.push(Buffer.from('PK\x03\x04'), facts, path, data);
    list.push(Buffer.from('PK\x01\x02\x14\x00', 'latin1'), facts, place, path);
    at += 30 + path.length + data.length;
  }
  const names = Buffer.concat(list);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  end.writeUInt16LE(list.length / 4, 8); end.writeUInt16LE(list.length / 4, 10); end.writeUInt32LE(names.length, 12); end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, names, end]);
}
