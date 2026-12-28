import { usePathname } from 'next/navigation';
import Chat from '../../src/app/(app)/chat/page';
import Knowledge from '../../src/app/(app)/knowledge/page';
import Profile from '../../src/app/(app)/settings/profile/page';
import Tasks from '../../src/app/(app)/tasks/page';

/** Pages where something can wait to be saved, and the password form, each at its own address. */
export default function LogOutPages() {
  const at = usePathname();
  return at.startsWith('/settings') ? <Profile /> : at.startsWith('/knowledge') ? <Knowledge /> : at.startsWith('/chat') ? <Chat /> : <Tasks />;
}
