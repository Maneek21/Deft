'use client';

import type { SpaceDocsTab as SpaceDocsTabComponent } from './documents/space-docs-tab';
import type { TaskFromChat as TaskFromChatComponent } from './task-from-chat';
import type { ComponentProps } from 'react';
import { SkeletonRows } from './documents/skeleton-rows';
import { partOnDemand } from '@/lib/load-part';

// Parts of a chat that most visits never open, fetched when they are.

/** The Docs tab. While it is fetched it shows the rows it shows while its list loads. */
export const SpaceDocsTab = partOnDemand<ComponentProps<typeof SpaceDocsTabComponent>>(
  () => import('./documents/space-docs-tab').then((part) => part.SpaceDocsTab),
  <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2 md:px-4"><SkeletonRows /></div>,
);

/** Stands where the form says that it loads its projects (task-from-chat.tsx). */
export const TaskFormOnItsWay = (
  <div role="status" className="fixed inset-x-0 top-4 z-50 mx-auto w-fit rounded-lg bg-[var(--surface-container)] px-4 py-2 text-sm shadow-md">Opening the task form…</div>
);

/** The New task form over a chat. */
export const TaskFromChat = partOnDemand<ComponentProps<typeof TaskFromChatComponent>>(
  () => import('./task-from-chat').then((part) => part.TaskFromChat),
  TaskFormOnItsWay,
);
