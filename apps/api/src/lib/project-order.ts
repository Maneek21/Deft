import { asc } from 'drizzle-orm';
import { projects } from '@deft/db/schema';

/** The order a list of projects is shown in, the same in the side menu, on Home and in every picker: oldest first. */
export const projectOrder = [asc(projects.created_at), asc(projects.id)];
