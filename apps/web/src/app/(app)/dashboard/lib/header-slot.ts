import { createContext } from 'react';

/** The place beside a card's title, for a small control of the card's own. Null outside a card and while arranging. */
export const HeaderSlot = createContext<HTMLElement | null>(null);
