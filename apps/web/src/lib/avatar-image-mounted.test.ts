import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// The real avatarDataUrl in Chromium: a profile request is refused over 64 KB, so whatever photo is
// chosen has to come out small enough to save, still showing the middle of the picture.
const require = createRequire(fileURLToPath(new URL('../../package.json', import.meta.url)));
const { chromium } = require('playwright');
const { build } = require('esbuild');

test('a photo of any size comes out small enough to save', { timeout: 60_000 }, async (t) => {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL('./avatar-image.ts', import.meta.url))],
    bundle: true, write: false, platform: 'browser', format: 'iife', globalName: 'AvatarImage',
  });
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}),
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<!doctype html>');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.addScriptTag({
    content: `
      // Red, green and blue thirds under noise, which no encoder makes small.
      window.photo = async (width, height, type, noise = true) => {
        const canvas = Object.assign(document.createElement('canvas'), { width, height });
        const context = canvas.getContext('2d');
        ['#f00', '#0f0', '#00f'].forEach((color, i) => { context.fillStyle = color; context.fillRect(i * width / 3, 0, width / 3 + 1, height); });
        if (noise) {
          const pixels = context.getImageData(0, 0, width, height);
          for (let i = 0; i < pixels.data.length; i++) if (i % 4 !== 3) pixels.data[i] = pixels.data[i] * 0.6 + Math.random() * 100;
          context.putImageData(pixels, 0, 0);
        }
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, type, 0.95));
        return new File([blob], 'photo', { type });
      };
      window.look = async (url) => {
        const image = new Image(); image.src = url; await image.decode();
        const canvas = Object.assign(document.createElement('canvas'), { width: image.naturalWidth, height: image.naturalHeight });
        const context = canvas.getContext('2d'); context.drawImage(image, 0, 0);
        const at = (x, y) => Array.from(context.getImageData(x, y, 1, 1).data);
        return { width: canvas.width, height: canvas.height, corners: [at(4, 4), at(canvas.width - 5, canvas.height - 5)] };
      };
      window.save = async (file) => {
        const url = await AvatarImage.avatarDataUrl(file);
        return { type: url.slice(5, url.indexOf(';')), length: url.length, fileSize: file.size, ...(await look(url)) };
      };
      window.refusal = (file) => AvatarImage.avatarDataUrl(file).then(() => 'accepted', (error) => error.message);
    `,
  });
  // The fullest profile the API takes, as the settings page sends it (keywords twice), in a script of three bytes a letter.
  const long = (letters: number) => '語'.repeat(letters);
  const keywords = Array.from({ length: 30 }, () => long(48));
  const fullProfile = {
    name: long(120), title: long(160), timezone: 'America/Argentina/ComodRivadavia', profile_summary: long(1200),
    expertise_tags: Array.from({ length: 20 }, () => long(48)), notification_keywords: keywords, notification_preferences: { keywords },
  };
  const fits = (length: number) => assert.ok(Buffer.byteLength(JSON.stringify(fullProfile)) + length < 64 * 1024 - 1000, `${length} characters`);

  await t.test('a large wide photo becomes a 256 px square of its middle', async () => {
    const saved = await page.evaluate('photo(3000, 1000, "image/jpeg").then(save)');
    assert.ok(saved.fileSize > 1_000_000, `a real phone-sized file: ${saved.fileSize}`);
    fits(saved.length);
    assert.deepEqual([saved.type, saved.width, saved.height], ['image/webp', 256, 256]);
    for (const [red, green, blue] of saved.corners) assert.ok(green > red + 40 && green > blue + 40, `the middle is green: ${red},${green},${blue}`);
  });

  await t.test('a tall photo and a noisy PNG fit too', async () => {
    for (const photo of ['photo(900, 2400, "image/png")', 'photo(256, 256, "image/png")']) {
      const saved = await page.evaluate(`${photo}.then(save)`);
      fits(saved.length);
      assert.deepEqual([saved.width, saved.height], [256, 256]);
    }
  });

  await t.test('a small file is kept exactly as it is', async () => {
    const same = await page.evaluate(`(async () => {
      const file = await photo(90, 60, 'image/png', false);
      const kept = await (await fetch(await AvatarImage.avatarDataUrl(file))).arrayBuffer();
      return [file.size < 30000, new Uint8Array(kept).join() === new Uint8Array(await file.arrayBuffer()).join()];
    })()`);
    assert.deepEqual(same, [true, true]);
  });

  await t.test('a browser that cannot write WebP gets a JPEG, with white where the photo is see-through', async () => {
    const saved = await page.evaluate(`(async () => {
      const real = HTMLCanvasElement.prototype.toBlob;
      const canvas = Object.assign(document.createElement('canvas'), { width: 1200, height: 1200 });
      const context = canvas.getContext('2d');
      for (let i = 0; i < 4000; i++) { context.fillStyle = 'hsl(' + Math.random() * 360 + ' 80% 50%)'; context.fillRect(300 + Math.random() * 600, 300 + Math.random() * 600, 9, 9); }
      const file = new File([await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'))], 'logo', { type: 'image/png' });
      HTMLCanvasElement.prototype.toBlob = function (done, type, quality) { return real.call(this, done, type === 'image/webp' ? 'image/png' : type, quality); };
      try { return await save(file); } finally { HTMLCanvasElement.prototype.toBlob = real; }
    })()`);
    assert.ok(saved.fileSize > 30_000);
    fits(saved.length);
    assert.equal(saved.type, 'image/jpeg');
    for (const corner of saved.corners) assert.deepEqual(corner, [255, 255, 255, 255]);
  });

  await t.test('a photo whose see-through part is too detailed for WebP becomes a JPEG', async () => {
    const saved = await page.evaluate(`(async () => {
      const canvas = Object.assign(document.createElement('canvas'), { width: 256, height: 256 });
      const context = canvas.getContext('2d');
      const pixels = context.createImageData(256, 256);
      for (let i = 0; i < pixels.data.length; i++) pixels.data[i] = Math.random() * 256;
      context.putImageData(pixels, 0, 0);
      return save(new File([await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'))], 'smoke', { type: 'image/png' }));
    })()`);
    fits(saved.length);
    assert.equal(saved.type, 'image/jpeg');
  });

  await t.test('a file that is not a picture is refused in words', async () => {
    assert.equal(await page.evaluate(`refusal(new File(['notes'], 'a.txt', { type: 'text/plain' }))`), 'Choose an image file for your avatar.');
    assert.equal(await page.evaluate(`refusal(new File(['x'.repeat(50000)], 'a.png', { type: 'image/png' }))`), 'Could not read that image.');
    assert.equal(await page.evaluate(`refusal(new File([new Uint8Array(20000001)], 'a.png', { type: 'image/png' }))`), 'Avatar image must be under 20MB.');
  });
});
