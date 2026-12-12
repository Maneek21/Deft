import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { ThreadMessageContent } from './thread-panel';

test('thread replies keep broadcasts plain and preserve person mentions and task links', () => {
  const content = '@all @here <@person|Noah> CRM-7';
  const reply = renderToStaticMarkup(<ThreadMessageContent content={content} broadcasts={false} />);
  assert.match(reply, /<p>@all @here /);
  assert.match(reply, />@Noah<\/span>/);
  assert.match(reply, /href="\/tasks\?task=CRM-7"/);
  const parent = renderToStaticMarkup(<ThreadMessageContent content={content} broadcasts />);
  assert.match(parent, />@here<\/span>/);
});
