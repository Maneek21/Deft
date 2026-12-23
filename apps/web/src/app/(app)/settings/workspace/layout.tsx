import { AdminOnlyRoute } from '../members/admin-only-route';

export const metadata = { title: 'Workspace' };

export default function WorkspaceLayout({ children }: { children: React.ReactNode }) {
  return <AdminOnlyRoute>{children}</AdminOnlyRoute>;
}
