'use client';

import { SegmentedTabs } from './segmented-tabs';

/** A page's sections, as the shared tabs. Each form stays mounted, so switching sections keeps what was typed. */
export function SettingsSectionNav<T extends string>({
  label,
  sections,
  value,
  onChange,
}: {
  label: string;
  sections: readonly { id: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
}) {
  return <SegmentedTabs label={label} items={sections} value={value} onChange={onChange} className="mb-6" />;
}
