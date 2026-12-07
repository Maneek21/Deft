/**
 * The status rules dialog of an App's record type, as an owner or admin opens it from the App page, for the
 * mounted layout test. The record type is made up: one status field, two person fields and two date fields, so
 * every select of the "Add a rule" form has something to offer.
 */
import React from 'react';
import { createRoot } from 'react-dom/client';
import { ModuleStatusRulesDialog } from '../../src/components/modules/module-status-rules-dialog';
import type { ModuleCollection, ModuleInstallation } from '../../src/lib/modules';

const field = (key: string, label: string, type: string, options: { value: string; label: string }[] = []) => ({
  key, label, type, required: false, description: null, options, multiple: false,
  targetCollection: null, targetModuleId: null, targetResourceType: null,
});

const collection = {
  key: 'releases',
  name: 'Releases',
  fields: [
    field('name', 'Name', 'text'),
    field('stage', 'Stage', 'single_select', [
      { value: 'planned', label: 'Planned' },
      { value: 'in_review', label: 'In review' },
      { value: 'shipped', label: 'Shipped' },
    ]),
    field('release_owner', 'Release owner', 'member'),
    field('reviewer', 'Reviewer', 'member'),
    field('shipped_on', 'Shipped on', 'date'),
    field('review_started_at', 'Review started at', 'datetime'),
  ],
} as unknown as ModuleCollection;

const installedModule = { slug: 'releases' } as unknown as ModuleInstallation;

createRoot(document.getElementById('root')!).render(
  <div className="p-4" style={{ background: 'var(--surface)', minHeight: '100vh' }}>
    <ModuleStatusRulesDialog installedModule={installedModule} collection={collection} />
  </div>,
);
