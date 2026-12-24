'use client';

// The Tasks page at its address and nothing at any other one, so that a test can leave it.
import { usePathname } from 'next/navigation';
import TasksPage from '@/app/(app)/tasks/page';

export default function TasksAndElsewhere() {
  return usePathname().startsWith('/tasks') ? <TasksPage /> : <h1>Another page</h1>;
}
