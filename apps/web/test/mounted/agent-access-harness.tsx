/**
 * The "What this employee can do" page (Settings, AI employees, an employee, Access) inside the Settings area's
 * own stylesheet (settings.module.css, applied by settings/layout.tsx), for the mounted layout test. The page is
 * the real one; only its data sources are stand-ins (test/mounted/agent-access-stubs.ts).
 */
import React from 'react';
import { createRoot } from 'react-dom/client';
import styles from '../../src/app/(app)/settings/settings.module.css';
import EmployeeAccessPage from '../../src/app/(app)/settings/agent-employees/[id]/access/page';

createRoot(document.getElementById('root')!).render(
  <div className={styles.settings} style={{ background: 'var(--surface)', minHeight: '100vh' }}>
    <EmployeeAccessPage />
  </div>,
);
