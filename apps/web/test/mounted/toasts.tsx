'use client';

// What the app's layout shows beside every page: the toasts that chat says things in. In its own corner here, so the
// chat page under test keeps its layout.
import { createRoot } from 'react-dom/client';
import { Toasts } from '@/components/toast';

const place = document.createElement('div');
place.setAttribute('style', 'position:fixed;right:0;bottom:0;z-index:60');
document.body.append(place);
createRoot(place).render(<Toasts />);
