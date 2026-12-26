import { AddressAppPage } from '@/components/address-app-shell';

export const metadata = { title: 'App' };

// An app at its own address (docs/apps-on-your-own-server.md). It needs no feature flag, unlike the other pages here.
export default async function Page({ params }: { params: Promise<{ app: string }> }) {
  const { app } = await params;
  return <AddressAppPage id={app} />;
}
