import { AppDateReminders } from '@/components/apps/app-date-reminders';

export const metadata = { title: 'Reminders' };

export default async function AppRemindersPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return <AppDateReminders slug={decodeURIComponent(slug)} />;
}
