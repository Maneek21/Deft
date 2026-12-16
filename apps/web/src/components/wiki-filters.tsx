/** The one filter row of the Knowledge list (170): the search, the kind of page and who it is for. */
import { MenuSelect } from '@/components/controls/menu-select';
import { WIKI_TYPES, WIKI_TYPE_VISUALS } from '@/components/wiki-marks';

export const WIKI_TYPE_FILTERS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'all', label: 'All types' },
  ...WIKI_TYPES.map((type) => ({ value: type, label: WIKI_TYPE_VISUALS[type].plural })),
];

/** What each scope is called wherever Knowledge shows it: the filter, the create form and the Ask menu. */
export const WIKI_SCOPE_NAMES = { org: 'Company memory', space: 'Channel context', user: 'Personal' } as const;

export const WIKI_SCOPE_FILTERS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'all', label: 'All scopes' },
  { value: 'org', label: WIKI_SCOPE_NAMES.org },
  { value: 'space', label: WIKI_SCOPE_NAMES.space },
  { value: 'user', label: WIKI_SCOPE_NAMES.user },
];

export function WikiFilters({ search, onSearch, type, onType, scope, onScope }: {
  search: string; onSearch: (value: string) => void;
  type: string; onType: (value: string) => void;
  scope: string; onScope: (value: string) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <input
        value={search}
        onChange={(event) => onSearch(event.target.value)}
        placeholder="Search Knowledge"
        aria-label="Search Knowledge"
        title="Search returns results across all types — clear the search to refine by type."
        className="deft-input !w-auto flex-1 basis-40 md:max-w-72"
      />
      <div data-wiki-menus className="flex items-center gap-2">
        <MenuSelect variant="filter" active={type !== 'all'} ariaLabel="Type" value={type} options={WIKI_TYPE_FILTERS} onChange={onType} menuWidth={200} />
        <MenuSelect variant="filter" active={scope !== 'all'} ariaLabel="Scope" value={scope} options={WIKI_SCOPE_FILTERS} onChange={onScope} menuWidth={180} />
      </div>
    </div>
  );
}
