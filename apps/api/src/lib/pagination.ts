import { z } from 'zod';

const maxLimit = 100;
// Keep (page - 1) * limit within a signed integer for every supported limit.
const maxPage = Math.floor(2_147_483_647 / maxLimit) + 1;
const decimal = z.string().regex(/^\d+$/);
const positive = z.number().int().positive();
const page = decimal.transform(Number).pipe(positive.max(maxPage));

export const decisionPagination = z.object({
  page,
  limit: decimal.transform(Number).pipe(positive.max(maxLimit)),
});

// Older Knowledge links tolerate bad values and cap large page sizes.
export const knowledgePage = page.catch(1);
export const knowledgeLimit = decimal.transform(value => Math.min(Number(value), maxLimit))
  .pipe(positive).catch(50);
