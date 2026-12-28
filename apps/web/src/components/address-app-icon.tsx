import { Mail, type LucideIcon } from 'lucide-react';
import type { AddressApp } from '@deft/shared/address-apps';

/** The icon that the list of apps at their own address names for each. */
export const ADDRESS_APP_ICONS: Record<AddressApp['icon'], LucideIcon> = { mail: Mail };
