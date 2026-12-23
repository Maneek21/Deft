// A person's own sections for the channels in their side menu. Every read and
// write names the workspace and the person: nobody else's can be reached.
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { spaceMembers, spaces } from '@deft/db/schema';
import { spaceSectionChannels, spaceSections } from '@deft/db/space-sections';
import { db } from './db.js';
import { boundedTextIdSchema, postgresTextSchema } from './input-text.js';

export const MAX_SPACE_SECTIONS = 20;
export const MAX_SECTION_NAME = 40;
/** The name of the list below the sections, which a section can't have too. */
const DEFAULT_LIST_NAME = 'spaces';

export type SpaceSection = { id: string; name: string; is_open: boolean; space_ids: string[] };
type Owner = { orgId: string; userId: string };
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export class SpaceSectionError extends Error {
  constructor(message: string, readonly code: string, readonly status: 404 | 409) { super(message); }
}
const noSection = () => new SpaceSectionError('Section not found', 'NOT_FOUND', 404);
const noChannel = () => new SpaceSectionError('Channel not found', 'NOT_FOUND', 404);
const nameTaken = () => new SpaceSectionError('There is already a section with this name.', 'NAME_TAKEN', 409);

/** As sent, spaces and all: far more than a name needs, so a long text is refused before it is cleaned. */
const MAX_RAW_NAME = 500;

const nameSchema = postgresTextSchema.max(MAX_RAW_NAME)
  .transform((value) => value.normalize('NFC').replace(/\s+/gu, ' ').trim())
  .refine((value) => value.length > 0 && [...value].length <= MAX_SECTION_NAME);
export const createSectionSchema = z.strictObject({ name: nameSchema, space_id: boundedTextIdSchema.optional() });
export const updateSectionSchema = z.strictObject({ name: nameSchema.optional(), is_open: z.boolean().optional() })
  .refine((value) => value.name !== undefined || value.is_open !== undefined);
export const orderSectionsSchema = z.strictObject({ ids: z.array(boundedTextIdSchema).max(MAX_SPACE_SECTIONS) });
export const placeChannelSchema = z.strictObject({ section_id: boundedTextIdSchema.nullable() });

const own = ({ orgId, userId }: Owner) => and(eq(spaceSections.org_id, orgId), eq(spaceSections.user_id, userId));
const ownPlace = ({ orgId, userId }: Owner) => and(eq(spaceSectionChannels.org_id, orgId), eq(spaceSectionChannels.user_id, userId));

/** One person's changes run one after the other, so the limit and the order hold when two arrive at once. */
function change<T>(owner: Owner, work: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`deft-space-sections:${owner.orgId}:${owner.userId}`}, 0))`);
    return work(tx);
  });
}

/** The person's sections in their order, each with the live channels in it. */
export async function listSpaceSections(owner: Owner): Promise<SpaceSection[]> {
  const rows = await db.select({ id: spaceSections.id, name: spaceSections.name, is_open: spaceSections.is_open, space_id: spaces.id }).from(spaceSections)
    .leftJoin(spaceSectionChannels, and(ownPlace(owner), eq(spaceSectionChannels.section_id, spaceSections.id)))
    .leftJoin(spaces, and(eq(spaces.id, spaceSectionChannels.space_id), eq(spaces.org_id, owner.orgId), eq(spaces.is_archived, false)))
    .where(own(owner)).orderBy(asc(spaceSections.position), asc(spaceSections.created_at), asc(spaceSections.id), asc(spaces.id));
  const sections = new Map<string, SpaceSection>();
  for (const { space_id, ...section } of rows) {
    if (!sections.has(section.id)) sections.set(section.id, { ...section, space_ids: [] });
    if (space_id) sections.get(section.id)!.space_ids.push(space_id);
  }
  return [...sections.values()];
}

/** Refuses a name another of the person's sections has, in any capitals (space_sections_name_key), or the list below has. */
async function requireFreeName(tx: Tx, owner: Owner, name: string, exceptId?: string) {
  if (name.toLowerCase() === DEFAULT_LIST_NAME) throw nameTaken();
  const [same] = await tx.select({ id: spaceSections.id }).from(spaceSections)
    .where(and(own(owner), sql`lower(${spaceSections.name}) = lower(${name})`, exceptId ? sql`${spaceSections.id} <> ${exceptId}` : undefined)).limit(1);
  if (same) throw nameTaken();
}

/** Puts a channel the person is in into a section of theirs. The membership row is held, so leaving waits and then takes the place with it. */
async function place(tx: Tx, { orgId, userId }: Owner, spaceId: string, sectionId: string) {
  const [seat] = await tx.select({ id: spaceMembers.id }).from(spaceMembers)
    .innerJoin(spaces, eq(spaces.id, spaceMembers.space_id))
    .where(and(eq(spaceMembers.space_id, spaceId), eq(spaceMembers.user_id, userId), eq(spaces.org_id, orgId),
      eq(spaces.is_archived, false), inArray(spaces.type, ['public', 'private'])))
    .for('key share', { of: spaceMembers }).limit(1);
  if (!seat) throw noChannel();
  await tx.insert(spaceSectionChannels).values({ org_id: orgId, user_id: userId, space_id: spaceId, section_id: sectionId })
    .onConflictDoUpdate({ target: [spaceSectionChannels.space_id, spaceSectionChannels.user_id], set: { section_id: sectionId, updated_at: new Date() } });
}

export function createSpaceSection(owner: Owner, input: z.infer<typeof createSectionSchema>): Promise<SpaceSection> {
  return change(owner, async (tx) => {
    await requireFreeName(tx, owner, input.name);
    const [held] = await tx.select({ count: sql<number>`count(*)::int`, last: sql<number>`coalesce(max(${spaceSections.position}), 0)::int` })
      .from(spaceSections).where(own(owner));
    if (held!.count >= MAX_SPACE_SECTIONS) {
      throw new SpaceSectionError(`You can have up to ${MAX_SPACE_SECTIONS} sections. Delete one first.`, 'TOO_MANY_SECTIONS', 409);
    }
    const [section] = await tx.insert(spaceSections)
      .values({ org_id: owner.orgId, user_id: owner.userId, name: input.name, position: held!.last + 1 })
      .returning({ id: spaceSections.id, name: spaceSections.name, is_open: spaceSections.is_open });
    if (input.space_id) await place(tx, owner, input.space_id, section!.id);
    return { ...section!, space_ids: input.space_id ? [input.space_id] : [] };
  });
}

export function updateSpaceSection(owner: Owner, id: string, input: z.infer<typeof updateSectionSchema>): Promise<void> {
  return change(owner, async (tx) => {
    const [section] = await tx.select({ id: spaceSections.id }).from(spaceSections).where(and(own(owner), eq(spaceSections.id, id))).limit(1);
    if (!section) throw noSection();
    if (input.name !== undefined) await requireFreeName(tx, owner, input.name, id);
    await tx.update(spaceSections).set(input).where(and(own(owner), eq(spaceSections.id, id)));
  });
}

/** `ids` is every section of the person's once, in the new order; a list made before another change is refused. */
export function orderSpaceSections(owner: Owner, ids: string[]): Promise<void> {
  return change(owner, async (tx) => {
    const held = await tx.select({ id: spaceSections.id }).from(spaceSections).where(own(owner));
    if (held.length !== ids.length || !held.every((section) => ids.includes(section.id))) {
      throw new SpaceSectionError('Your sections changed in the meantime. Try again.', 'SECTIONS_CHANGED', 409);
    }
    await tx.update(spaceSections).set({ position: sql`array_position(${sql.param(ids)}::text[], ${spaceSections.id})` }).where(own(owner));
  });
}

/** Its channels are in no section afterwards: their rows go with it. */
export function deleteSpaceSection(owner: Owner, id: string): Promise<void> {
  return change(owner, async (tx) => {
    const gone = await tx.delete(spaceSections).where(and(own(owner), eq(spaceSections.id, id))).returning({ id: spaceSections.id });
    if (!gone.length) throw noSection();
  });
}

/** Moves a channel to a section, or out of the one it is in (null). */
export function placeChannel(owner: Owner, spaceId: string, sectionId: string | null): Promise<void> {
  return change(owner, async (tx) => {
    if (sectionId === null) {
      await tx.delete(spaceSectionChannels).where(and(ownPlace(owner), eq(spaceSectionChannels.space_id, spaceId)));
      return;
    }
    const [section] = await tx.select({ id: spaceSections.id }).from(spaceSections).where(and(own(owner), eq(spaceSections.id, sectionId))).limit(1);
    if (!section) throw noSection();
    await place(tx, owner, spaceId, sectionId);
  });
}
