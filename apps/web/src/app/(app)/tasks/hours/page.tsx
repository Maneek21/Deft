import { Suspense } from 'react';
import { HoursPage } from '@/components/hours-page';

export const metadata = { title: 'Hours' };

export default function Page() {
  return <Suspense><HoursPage /></Suspense>;
}
