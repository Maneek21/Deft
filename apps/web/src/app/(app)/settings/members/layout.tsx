import { AdminOnlyRoute } from './admin-only-route';

export const metadata = { title: 'People' };

export default function MembersLayout({ children }: { children: React.ReactNode }) {
  return <AdminOnlyRoute>{children}</AdminOnlyRoute>;
}
