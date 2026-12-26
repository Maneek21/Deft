'use client';

import Link from 'next/link';
import { Clock } from 'lucide-react';
import { useAuth } from '@/lib/auth-context';

/** Beside the task views: the page with the hours written down on tasks. Guests have none. */
export function HoursLink() {
  const { user } = useAuth();
  if (!user || user.role === 'guest') return null;
  return (
    <Link href="/tasks/hours" className="deft-pill flex-shrink-0">
      <Clock size={13} aria-hidden="true" />
      Hours
    </Link>
  );
}
