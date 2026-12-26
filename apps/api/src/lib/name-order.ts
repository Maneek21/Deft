import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';

/**
 * A name's place in a sorted list goes by its first characters, so a list
 * takes the same time to sort however long its names are. Names that begin
 * alike need a second key (the id) after this one.
 */
export const NAME_ORDER_CHARACTERS = 100;

export function nameOrderSql(name: SQLWrapper): SQL {
  return sql`left(${name}, ${sql.raw(String(NAME_ORDER_CHARACTERS))})`;
}

/** The same start of a name already read, for a cursor compared with `lower(nameOrderSql(...))`. */
export function nameOrderValue(name: string): string {
  return Array.from(name.slice(0, NAME_ORDER_CHARACTERS * 2)).slice(0, NAME_ORDER_CHARACTERS).join('').toLowerCase();
}
