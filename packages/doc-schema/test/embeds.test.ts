import assert from 'node:assert/strict';
import test from 'node:test';
import * as Y from 'yjs';
import {
  applyJsonToYDoc, blockHash, embedFromAddress, embedFromRef, embedOfNode, htmlToJson, jsonToHtml, jsonToMarkdown, jsonToText, jsonToYDoc,
  markdownToJson, removeFileImageSources, withoutFileImageSources, yDocToJson,
} from '../src/index';
import { EMBED_FRAME_ORIGINS, embedFrame, embedLabel, embedLink, embedNode, embedRef } from '../src/embeds';

const KEY = 'AbCdEfGhIjKlMnOpQrStUv';
const VIDEO = 'dQw4w9WgXcQ';
const LOOM = '0123456789abcdef0123456789abcdef';
const doc = (...content: object[]) => ({ type: 'doc', content });
const embed = (ref: string, name: string | null = null) => ({ type: 'image', attrs: { src: `deft-embed:${ref}`, alt: name, title: null, fileId: null, id: 'e1' } });
const refOf = (address: string) => { const found = embedFromAddress(address); return found && embedRef(found); };

test('an address of a Figma file, prototype or board, a YouTube video or a Loom video gives its site and id', () => {
  const cases: Array<[string, string]> = [
    [`https://www.figma.com/design/${KEY}/Checkout?node-id=1-2&t=abc`, `figma/design/${KEY}`],
    [`https://www.figma.com/file/${KEY}/Checkout`, `figma/design/${KEY}`],
    [`https://figma.com/proto/${KEY}/Flow?page-id=0%3A1`, `figma/proto/${KEY}`],
    [`https://www.figma.com/board/${KEY}`, `figma/board/${KEY}`],
    [`https://www.youtube.com/watch?v=${VIDEO}`, `youtube/${VIDEO}`],
    [`https://www.youtube.com/watch?list=PL1&v=${VIDEO}&t=1m30s`, `youtube/${VIDEO}/90`],
    [`https://m.youtube.com/watch?v=${VIDEO}&t=0`, `youtube/${VIDEO}`],
    [`https://youtu.be/${VIDEO}?si=tracking&t=42`, `youtube/${VIDEO}/42`],
    [`https://www.youtube.com/shorts/${VIDEO}`, `youtube/${VIDEO}`],
    [`https://www.youtube.com/live/${VIDEO}?start=5`, `youtube/${VIDEO}/5`],
    [`https://www.youtube-nocookie.com/embed/${VIDEO}?start=5`, `youtube/${VIDEO}/5`],
    [`https://www.loom.com/share/${LOOM}?sid=x`, `loom/${LOOM}`],
    [`https://loom.com/share/${LOOM}?t=61`, `loom/${LOOM}/61`],
    [`  youtu.be/${VIDEO}  `, `youtube/${VIDEO}`],
  ];
  for (const [address, ref] of cases) assert.equal(refOf(address), ref, address);
});

test('any other address, and one dressed up as these, gives nothing', () => {
  for (const address of [
    '', 'hello', 'https://example.com/', 'https://vimeo.com/1234',
    'https://www.figma.com/', `https://www.figma.com/slides/${KEY}`, 'https://www.figma.com/design/short', `https://www.figma.com/@${KEY}`,
    `https://www.figma.com/design/${KEY}/branch/${KEY}x/Name`,
    `https://figma.com.evil.example/design/${KEY}`, `https://evil.example/https://figma.com/design/${KEY}`, `https://www.figma.com@evil.example/design/${KEY}`,
    `https://user:pw@www.figma.com/design/${KEY}`, `https://www.figma.com:8443/design/${KEY}`, `javascript:https://www.figma.com/design/${KEY}`,
    `ftp://youtu.be/${VIDEO}`, `https://youtu.be/${VIDEO}x`, `https://www.youtube.com/watch?v=${VIDEO}"onload=x`, 'https://www.youtube.com/@channel',
    'https://www.youtube.com/playlist?list=PL1', `https://www.loom.com/share/${LOOM}0`, `https://www.loom.com/share/folder/${LOOM}`,
    `<iframe src="https://www.youtube.com/embed/${VIDEO}"></iframe>`, `see https://youtu.be/${VIDEO}`, `https://youtu.be/${VIDEO}\nhttps://youtu.be/${VIDEO}`,
  ]) assert.equal(embedFromAddress(address), null, address);
});

test('a stored reference is read only in its one exact form', () => {
  for (const ref of [`figma/design/${KEY}`, `figma/proto/${KEY}`, `figma/board/${KEY}`, `youtube/${VIDEO}`, `youtube/${VIDEO}/90`, `loom/${LOOM}/5`]) {
    assert.equal(embedRef(embedFromRef(`deft-embed:${ref}`)!), ref);
  }
  for (const src of [
    null, 5, '', `figma/design/${KEY}`, `deft-embed:figma/file/${KEY}`, `deft-embed:figma/design/${KEY}/90`, `deft-embed:figma/design/${KEY}?x=1`,
    `deft-embed:youtube/${VIDEO}/0`, `deft-embed:youtube/${VIDEO}/01`, `deft-embed:youtube/${VIDEO}/-1`, `deft-embed:youtube/${VIDEO}/1234567`,
    `deft-embed:youtube/${VIDEO}\n`, `Deft-Embed:youtube/${VIDEO}`, ` deft-embed:youtube/${VIDEO}`, `deft-embed:https://youtu.be/${VIDEO}`,
    `deft-embed:loom/../${LOOM}`, `deft-embed:vimeo/${VIDEO}`, `deft-embed:constructor/${VIDEO}`,
  ]) assert.equal(embedFromRef(src), null, String(src));
});

test('the frame and the link are built from the site and the id, on the listed addresses only', () => {
  const of = (ref: string) => embedFromRef(`deft-embed:${ref}`)!;
  const frames: Array<[string, string, string]> = [
    [`figma/design/${KEY}`, `https://embed.figma.com/design/${KEY}?embed-host=deft`, `https://www.figma.com/design/${KEY}`],
    [`figma/board/${KEY}`, `https://embed.figma.com/board/${KEY}?embed-host=deft`, `https://www.figma.com/board/${KEY}`],
    [`youtube/${VIDEO}/90`, `https://www.youtube-nocookie.com/embed/${VIDEO}?start=90`, `https://www.youtube.com/watch?v=${VIDEO}&t=90s`],
    [`youtube/${VIDEO}`, `https://www.youtube-nocookie.com/embed/${VIDEO}`, `https://www.youtube.com/watch?v=${VIDEO}`],
    [`loom/${LOOM}/5`, `https://www.loom.com/embed/${LOOM}?t=5`, `https://www.loom.com/share/${LOOM}?t=5`],
  ];
  for (const [ref, src, link] of frames) {
    const frame = embedFrame(of(ref));
    assert.equal(frame.src, src);
    assert.equal(embedLink(of(ref)), link);
    assert.ok((EMBED_FRAME_ORIGINS as readonly string[]).includes(new URL(frame.src).origin));
    assert.deepEqual(embedFromAddress(link), of(ref), 'the link reads back as the same thing');
    assert.doesNotMatch(frame.sandbox, /top-navigation|allow-modals|allow-downloads/);
  }
  assert.equal(embedFrame(of(`youtube/${VIDEO}`)).sandbox, 'allow-scripts allow-same-origin');
  assert.deepEqual([...EMBED_FRAME_ORIGINS], ['https://embed.figma.com', 'https://www.youtube-nocookie.com', 'https://www.loom.com']);
  assert.equal(embedLabel(of(`figma/proto/${KEY}`)), 'Figma prototype');
});

test('every conversion keeps a good reference and drops a bad one, whatever wrote it', () => {
  const good = embed(`youtube/${VIDEO}/90`, 'Demo');
  const bad = { type: 'image', attrs: { src: 'deft-embed:youtube/https://evil.example', alt: 'x', title: 'https://evil.example', fileId: null, id: 'b1' } };
  const titled = { ...good, attrs: { ...good.attrs, id: 't1', title: 'https://youtu.be/pasted' } };
  const source = doc(good, bad, titled) as never;
  const check = (json: { content?: Array<{ attrs?: Record<string, unknown> }> }) => {
    assert.deepEqual(json.content!.map((node) => [node.attrs!.src, node.attrs!.alt, node.attrs!.title]), [
      [good.attrs.src, 'Demo', null], [null, 'x', null], [good.attrs.src, 'Demo', null],
    ]);
  };
  check(withoutFileImageSources(source));
  check(yDocToJson(jsonToYDoc(source)));
  const target = jsonToYDoc(doc({ type: 'paragraph' }) as never);
  applyJsonToYDoc(target, source);
  check(yDocToJson(target));
  // A live document a client wrote to directly.
  const live = new Y.Doc();
  live.getXmlFragment('default').insert(0, [good, bad, titled].map((node) => {
    const element = new Y.XmlElement('image');
    for (const [name, value] of Object.entries(node.attrs)) if (value !== null) element.setAttribute(name, value);
    return element;
  }));
  assert.equal(removeFileImageSources(live), 2);
  assert.equal(removeFileImageSources(live), 0);
  check(yDocToJson(live));
  // An image from another site and an image of a Deft file are as before.
  const others = doc({ type: 'image', attrs: { src: 'https://x.example/a.png', alt: null, title: 'T', fileId: null, id: 'o' } }) as never;
  assert.equal(withoutFileImageSources(others), others);
});

test('text, Markdown and HTML hold a plain link with the name', () => {
  const link = `https://www.youtube.com/watch?v=${VIDEO}&t=90s`;
  const named = doc(embed(`youtube/${VIDEO}/90`, 'Demo [1]\nof *it*')) as never;
  assert.equal(jsonToText(named), `Demo [1] of *it*: ${link}`);
  assert.equal(jsonToText(doc(embed(`figma/design/${KEY}`)) as never), `Figma file: https://www.figma.com/design/${KEY}`);
  const markdown = jsonToMarkdown(named);
  assert.doesNotMatch(markdown, /deft-embed|!\[/);
  const read = markdownToJson(markdown);
  assert.equal(read.content!.length, 1);
  assert.equal(read.content![0]!.type, 'paragraph', 'a link in Markdown stays a link');
  assert.equal(read.content![0]!.content!.map((node) => node.text).join(''), 'Demo [1] of *it*');
  assert.equal(read.content![0]!.content![0]!.marks![0]!.attrs!.href, link);

  const html = jsonToHtml(named);
  assert.match(html, /^<p [^>]*><a href="https:\/\/www\.youtube\.com\/watch\?v=dQw4w9WgXcQ&amp;t=90s"[^>]*>Demo \[1\] of \*it\*<\/a><\/p>$/);
  assert.doesNotMatch(html, /<img|<iframe|deft-embed:/);
  // Read back by Deft it is the same block; the name's spacing apart.
  assert.equal(htmlToJson(html).json.content![0]!.attrs!.src, `deft-embed:youtube/${VIDEO}/90`);
  // The mark alone never makes one: a wrong reference is an ordinary paragraph.
  const forged = htmlToJson('<p data-deft-embed="youtube/https://evil.example"><a href="https://evil.example">x</a></p>').json;
  assert.equal(forged.content![0]!.type, 'paragraph');
  assert.equal(htmlToJson(`<p><a href="https://youtu.be/${VIDEO}">x</a></p>`).json.content![0]!.type, 'paragraph');
});

test('a changed start time or name is a changed block', () => {
  assert.notEqual(blockHash(embed(`youtube/${VIDEO}`) as never), blockHash(embed(`youtube/${VIDEO}/5`) as never));
  assert.notEqual(blockHash(embed(`youtube/${VIDEO}`, 'a') as never), blockHash(embed(`youtube/${VIDEO}`, 'b') as never));
});

test('an embed uses only the block type and attributes older pages know, so they keep it', () => {
  const node = embedNode(embedFromRef(`deft-embed:figma/design/${KEY}`)!, 'Checkout');
  assert.equal(node.type, 'image');
  assert.deepEqual(Object.keys(node.attrs).sort(), ['alt', 'src']);
  assert.deepEqual(embedOfNode(node as never), { embed: embedFromRef(`deft-embed:figma/design/${KEY}`), name: 'Checkout' });
  assert.equal(embedOfNode({ type: 'image', attrs: { ...node.attrs, fileId: 'f1' } }), null);
  assert.equal(embedOfNode({ type: 'paragraph' }), null);
});
