import { redirect } from 'next/navigation';

// The old setup wizard is retired: its invite step created no invites and its
// finish step sent a field the API refuses. New workspaces start on the
// dashboard; invites are made in Settings → People.
export default function SetupRedirect() {
  redirect('/dashboard');
}
