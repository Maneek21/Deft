import { BrandSlash } from './brand/brand-slash';

/** A record's key, such as BCN-17: the same small tag in chat, search, tasks and alerts. */
export function RecordKey({ value, className = '' }: { value: string; className?: string }) {
  return (
    <span className={`deft-key inline-block shrink-0 whitespace-nowrap rounded-[var(--radius-sm)] bg-[var(--surface-container-high)] px-[5px] py-0.5 font-mono font-medium text-[var(--on-surface-variant)]${className ? ` ${className}` : ''}`}>{value}</span>
  );
}

/** A name (a project, a folder), or a record's key, which shows as a RecordKey. */
export type RecordPathPart = string | { key: string };

/**
 * Where a record lives: Beacon / BCN-17. The slash between the parts is the logo's, and is silent: a screen reader hears
 * a list of two. A long name is cut short, with the whole of it in its tooltip; a key never is.
 */
export function RecordPath({ parts, className = '' }: { parts: ReadonlyArray<RecordPathPart>; className?: string }) {
  return (
    // role="list": Safari stops calling a list without bullets a list.
    <ol role="list" className={`m-0 inline-flex min-w-0 max-w-full list-none items-center gap-1.5 p-0${className ? ` ${className}` : ''}`}>
      {parts.map((part, index) => (
        <li key={index} className={`flex items-center gap-1.5 ${typeof part === 'string' ? 'min-w-0' : 'shrink-0'}`}>
          {index > 0 && <BrandSlash className="h-[0.75em] shrink-0 text-[var(--outline)]" />}
          {typeof part === 'string' ? <span className="truncate" title={part}>{part}</span> : <RecordKey value={part.key} />}
        </li>
      ))}
    </ol>
  );
}
