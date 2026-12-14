'use client';

// The chat page harness (defty-chat-harness.tsx) with the session the mocked
// auth reports ('mounted-session') made the active cache scope, as the real
// AuthProvider makes it: document cards load only for the active session.
// Nothing reads the scope until a card is fetched, long after this runs.
import { setActiveSessionCacheScope } from '@/lib/session-cache';
import './defty-chat-harness';
import './toasts';

setActiveSessionCacheScope('mounted-session');
