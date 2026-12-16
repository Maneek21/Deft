import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isKnowledgePageTooLong,
  isTaskCommentTooLong,
  KNOWLEDGE_PAGE_TOO_LONG_ERROR,
  MAX_KNOWLEDGE_PAGE_LENGTH,
  MAX_TASK_COMMENT_LENGTH,
  TASK_COMMENT_TOO_LONG_ERROR,
} from '../src/message-limits.js';

test('task comment limit allows 50,000 characters and refuses one more', () => {
  assert.equal(MAX_TASK_COMMENT_LENGTH, 50_000);
  assert.equal(TASK_COMMENT_TOO_LONG_ERROR, 'Comment is too long (50,000 characters max).');
  assert.equal(isTaskCommentTooLong('a'.repeat(50_000)), false);
  assert.equal(isTaskCommentTooLong('a'.repeat(50_001)), true);
  assert.equal(isTaskCommentTooLong(undefined), false);
  assert.equal(isTaskCommentTooLong(null), false);
});

test('Knowledge page limit allows 500,000 characters and permits editing an over-limit page without growing it', () => {
  assert.equal(MAX_KNOWLEDGE_PAGE_LENGTH, 500_000);
  assert.equal(KNOWLEDGE_PAGE_TOO_LONG_ERROR, 'Page is too long (500,000 characters max).');
  assert.equal(isKnowledgePageTooLong('a'.repeat(500_000)), false);
  assert.equal(isKnowledgePageTooLong('a'.repeat(500_001)), true);
  assert.equal(isKnowledgePageTooLong(undefined, 'a'.repeat(500_100)), false);
  assert.equal(isKnowledgePageTooLong('a'.repeat(500_100), 'a'.repeat(500_100)), false);
  assert.equal(isKnowledgePageTooLong('a'.repeat(500_099), 'a'.repeat(500_100)), false);
  assert.equal(isKnowledgePageTooLong('a'.repeat(500_101), 'a'.repeat(500_100)), true);
  assert.equal(isKnowledgePageTooLong('a'.repeat(500_001), 'a'.repeat(499_999)), true);
});
