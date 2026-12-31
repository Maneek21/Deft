import { and, desc, eq, gte, inArray, ne, or, sql } from 'drizzle-orm';
import {
  automationRuns,
  events,
  meetingBriefs,
  notifications,
  messages,
  orgs,
  orgMembers,
  projects,
  spaceMembers,
  spaces,
  tasks,
  users,
} from '@deft/db/schema';
import { db } from './db.js';
import { claimAutomationRun, failAutomationRun, updateAutomationRun } from './automation-runs.js';
import { meetingPrepRunKey } from './automation-schedule.js';
import {
  meetingPrepDraftSchema,
  parseGroundedDraft,
  renderMeetingPrepDraft,
  type MeetingPrepDraft,
} from './automation-synthesis.js';
import { runAgentQuery } from './agent-runner.js';
import { resolveReasonProvider } from './org-ai-config.js';
import { createNotificationIfAllowed } from './notification-policy.js';
import { getActiveOrgMembership } from './org-membership.js';
import { visibleTaskCondition } from './task-visibility.js';
import { knownToOrganizerSql } from './event-people.js';
import { previousMeetingNotes, type PreviousMeetingNotes } from './meeting-notes.js';
import { readablePrepSources } from './meeting-prep-access.js';
import { documentRoleFor } from './document-access.js';
import { messagePreviewTexts } from './message-preview-text.js';
import { emitVisibleNotification } from './notification-delivery.js';
import { emitToUser } from '../socket.js';
import { eventOn, type SeriesDay } from './event-repeat.js';

type MeetingEvidence = {
  source_id: string;
  kind: 'event' | 'task' | 'message' | 'document';
  text: string;
};

/** A document the briefing cites (M2). */
export type MeetingPrepCitation = { type: 'document'; id: string; title: string };

/**
 * The briefing's part from the last meeting notes (M2): their title and up
 * to 1,500 characters of their current text, read for the recipient.
 */
function renderPreviousNotes(notes: PreviousMeetingNotes | null): string {
  if (!notes) return '';
  const lines = notes.excerpt.split('\n').map((line) => line.trim()).filter(Boolean);
  return ['', '', `**Last meeting notes: ${notes.title.trim() || 'Untitled'}**`, ...lines].join('\n');
}

const DRAFT_SECTIONS = ['agenda', 'decisions', 'updates'] as const;

/**
 * The draft as the run details keep it once the notes were evidence (rule
 * C4, M2): an item that cites them may quote them, so it is stored as
 * `{ document_id, content_omitted: true }`, never with its text.
 */
function draftForStorage(draft: MeetingPrepDraft, notes: PreviousMeetingNotes | null): Record<string, unknown> {
  if (!notes) return draft;
  const sourceId = `document:${notes.id}`;
  return Object.fromEntries(DRAFT_SECTIONS.map((section) => [section, draft[section].map((item) => (
    item.source_ids.includes(sourceId) ? { document_id: notes.id, content_omitted: true } : item))]));
}

type Attendee = { email: string; displayName?: string };

function normalizedAttendees(metadata: unknown): Attendee[] {
  if (!metadata || typeof metadata !== 'object') return [];
  const value = (metadata as Record<string, unknown>).attendees;
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return [];
    const email = (entry as Record<string, unknown>).email;
    const displayName = (entry as Record<string, unknown>).displayName;
    if (typeof email !== 'string' || !email.trim()) return [];
    return [{ email: email.trim().toLowerCase(), displayName: typeof displayName === 'string' ? displayName : undefined }];
  });
}

/** The prep made of its sources, without a model. */
function fallbackMeetingPrep(evidence: MeetingEvidence[]): { draft: MeetingPrepDraft; generator: 'fallback'; model: null } {
  const tasksOnly = evidence.filter((item) => item.kind === 'task').slice(0, 4);
  const messagesOnly = evidence.filter((item) => item.kind === 'message').slice(0, 3);
  const toItems = (items: MeetingEvidence[]) => items.map((item) => ({
    text: item.text,
    source_ids: [item.source_id],
  }));
  return {
    draft: {
      agenda: toItems(tasksOnly.slice(0, 3)),
      decisions: [],
      updates: toItems(messagesOnly.length > 0 ? messagesOnly : tasksOnly.slice(3, 4)),
    },
    generator: 'fallback',
    model: null,
  };
}

async function gatherMeetingEvidence(meeting: {
  id: string;
  org_id: string;
  user_id: string;
  title: string | null;
  timestamp: Date;
  metadata: unknown;
}) {
  const attendees = normalizedAttendees(meeting.metadata);
  const attendeeEmails = attendees.map((attendee) => attendee.email);
  const attendeeUsers = attendeeEmails.length === 0 ? [] : await db
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .innerJoin(orgMembers, and(
      eq(orgMembers.user_id, users.id),
      eq(orgMembers.org_id, meeting.org_id),
      eq(orgMembers.is_active, true),
    ))
    .where(and(
      inArray(sql`lower(btrim(${users.email}))`, attendeeEmails),
      or(eq(users.id, meeting.user_id), knownToOrganizerSql(sql`${meeting.user_id}`, sql`${meeting.org_id}`, users.id)),
    ));
  const attendeeUserIds = attendeeUsers.map((user) => user.id);

  const evidence: MeetingEvidence[] = [{
    source_id: `event:${meeting.id}`,
    kind: 'event',
    text: `${meeting.title || 'Upcoming meeting'} starts at ${meeting.timestamp.toISOString()}${attendees.length ? ` with ${attendees.map((a) => a.displayName || a.email).join(', ')}` : ''}.`,
  }];

  if (attendeeUserIds.length > 0) {
    const attendeeTasks = await db
      .select({
        id: tasks.id,
        title: tasks.title,
        number: tasks.number,
        prefix: projects.prefix,
        status: tasks.status,
        priority: tasks.priority,
        owner: users.name,
      })
      .from(tasks)
      .innerJoin(projects, eq(tasks.project_id, projects.id))
      .leftJoin(users, eq(tasks.assignee_id, users.id))
      .where(and(
        eq(tasks.org_id, meeting.org_id),
        eq(tasks.is_deleted, false),
        visibleTaskCondition(meeting.user_id),
        inArray(tasks.assignee_id, attendeeUserIds),
        sql`${tasks.status} NOT IN ('done', 'cancelled')`,
      ))
      .orderBy(tasks.priority, desc(tasks.updated_at))
      .limit(16);
    for (const task of attendeeTasks) {
      evidence.push({
        source_id: `task:${task.id}`,
        kind: 'task',
        text: `${task.prefix}-${task.number} ${task.title} is ${task.status.replaceAll('_', ' ')} (${task.priority})${task.owner ? ` with ${task.owner}` : ''}.`,
      });
    }

    // Only read messages from channels the brief recipient is in, and only
    // messages authored by attendees in the same org. Direct and group
    // messages, and conversations with an agent, stay out.
    const recipientSpaces = await db.select({ space_id: spaceMembers.space_id })
      .from(spaceMembers)
      .innerJoin(spaces, and(
        eq(spaceMembers.space_id, spaces.id),
        eq(spaces.org_id, meeting.org_id),
        inArray(spaces.type, ['public', 'private']),
      ))
      .where(eq(spaceMembers.user_id, meeting.user_id));
    const allowedSpaceIds = recipientSpaces.map((row) => row.space_id);
    if (allowedSpaceIds.length > 0) {
      const since = new Date(meeting.timestamp.getTime() - 48 * 60 * 60_000);
      const recentMessages = await db
        .select({
          id: messages.id,
          content: messages.content,
          author: users.name,
          space_name: spaces.name,
        })
        .from(messages)
        .innerJoin(users, eq(messages.user_id, users.id))
        .innerJoin(spaces, eq(messages.space_id, spaces.id))
        .where(and(
          eq(messages.org_id, meeting.org_id),
          eq(messages.is_deleted, false),
          inArray(messages.user_id, attendeeUserIds),
          inArray(messages.space_id, allowedSpaceIds),
          gte(messages.created_at, since),
        ))
        .orderBy(desc(messages.created_at))
        .limit(12);
      if (recentMessages.length > 0) {
        // A brief is stored: a mention stays its kind ("@Task"), since a name is only looked up for whoever reads it, when they read it.
        const previews = await messagePreviewTexts(
          { orgId: meeting.org_id, userId: meeting.user_id },
          recentMessages.map((message) => message.content),
          240,
          async () => [],
        );
        for (const [at, message] of recentMessages.entries()) {
          evidence.push({
            source_id: `message:${message.id}`,
            kind: 'message',
            text: `${message.author} in #${message.space_name}: ${previews[at] ?? ''}`,
          });
        }
      }
    }
  }

  if (meeting.title) {
    const words = meeting.title.split(/\s+/).map((word) => word.replace(/[^a-z0-9]/gi, ''))
      .filter((word) => word.length > 3).slice(0, 5);
    if (words.length > 0) {
      const related = await db.select({
        id: tasks.id,
        title: tasks.title,
        number: tasks.number,
        prefix: projects.prefix,
        status: tasks.status,
        priority: tasks.priority,
      }).from(tasks)
        .innerJoin(projects, eq(tasks.project_id, projects.id))
        .where(and(
          eq(tasks.org_id, meeting.org_id),
          eq(tasks.is_deleted, false),
          visibleTaskCondition(meeting.user_id),
          sql`(${sql.join(words.map((word) => sql`lower(${tasks.title}) LIKE ${`%${word.toLowerCase()}%`}`), sql` OR `)})`,
        )).limit(10);
      const existingIds = new Set(evidence.map((item) => item.source_id));
      for (const task of related) {
        if (existingIds.has(`task:${task.id}`)) continue;
        evidence.push({
          source_id: `task:${task.id}`,
          kind: 'task',
          text: `${task.prefix}-${task.number} ${task.title} is ${task.status.replaceAll('_', ' ')} (${task.priority}).`,
        });
      }
    }
  }
  return evidence;
}

async function synthesizeMeetingPrep(
  orgId: string,
  orgName: string,
  userId: string,
  evidence: MeetingEvidence[],
) {
  const provider = await resolveReasonProvider(orgId);
  if (!provider.apiKey && provider.provider !== 'ollama') {
    return fallbackMeetingPrep(evidence);
  }
  try {
    const response = await runAgentQuery({
      orgId,
      orgName,
      userId,
      mode: 'chat_mention',
      skipVerification: true,
      maxIterations: 2,
      // The brief is written from the prepared, recipient-filtered evidence
      // alone: the unattended run reads and writes nothing on its own.
      toolPolicy: 'none',
      systemPromptOverride: 'You are Defty preparing a meeting brief for this user. Use only the supplied, permission-filtered evidence. Do not infer private context, invent decisions, or call tools. Return JSON only.',
      content: `Return JSON only with keys agenda, decisions, updates. Each value is an array of {"text": string, "source_ids": string[]}. Return at most 4 items per key, keep each text under 180 characters, and cite at least one supplied source per item. Leave decisions empty when evidence does not show one is needed.\n\nEvidence:\n${JSON.stringify(evidence)}`,
    });
    return {
      draft: parseGroundedDraft(
        response.text,
        meetingPrepDraftSchema,
        new Set(evidence.map((item) => item.source_id)),
        { sectionLimits: { agenda: 4, decisions: 4, updates: 4 }, evidenceText: evidence.map((item) => item.text).join(' ') },
      ),
      generator: 'agent' as const,
      model: response.model,
    };
  } catch (error) {
    console.error('[meeting-prep-automation] Grounded synthesis failed; using fallback:');
    return fallbackMeetingPrep(evidence);
  }
}

/** The brief of a meeting, once per start. `day`: which date of a repeating event it is. */
export async function generateMeetingPrep(eventId: string, day?: SeriesDay) {
  const [row] = await db.select({
    id: events.id,
    org_id: events.org_id,
    user_id: events.user_id,
    title: events.title,
    timestamp: events.timestamp,
    metadata: events.metadata,
    org_name: orgs.name,
  }).from(events)
    .innerJoin(orgs, eq(events.org_id, orgs.id))
    .where(eq(events.id, eventId)).limit(1);
  const meeting = row && (day ? eventOn(row, day) : { ...row, event_date: undefined });
  if (!meeting?.user_id) throw new Error('Meeting or recipient not found');
  const recipientId = meeting.user_id;

  // Briefs are prepared for, and handed to, active members of the meeting's
  // workspace only.
  const notActive = { brief: null, run: null, alreadyExisted: false, skipped: 'recipient_not_active' as const };
  if (!await getActiveOrgMembership(meeting.org_id, recipientId)) return notActive;

  const claim = await claimAutomationRun({
    orgId: meeting.org_id,
    kind: 'meeting_prep',
    subjectId: meeting.id,
    userId: meeting.user_id,
    idempotencyKey: meetingPrepRunKey(meeting.id, meeting.timestamp),
    scheduledFor: meeting.timestamp,
    context: { event_title: meeting.title, event_timestamp: meeting.timestamp.toISOString() },
  });
  // Membership is read again after the claim: a removal that lands while the
  // run is claimed stops both the cached return and evidence gathering.
  const stillActive = await getActiveOrgMembership(meeting.org_id, recipientId);
  if (!claim.claimed) {
    if (!stillActive) return notActive;
    const [existing] = await db.select().from(meetingBriefs)
      .where(and(
        eq(meetingBriefs.org_id, meeting.org_id),
        eq(meetingBriefs.event_id, meeting.id),
        eq(meetingBriefs.user_id, recipientId),
      )).limit(1);
    return { brief: existing ?? null, run: claim.run, alreadyExisted: true };
  }

  if (!stillActive) {
    await failAutomationRun(claim.run.id, 'recipient_not_active');
    return notActive;
  }

  try {
    await updateAutomationRun(claim.run.id, { status: 'gathering_context', startedAt: new Date() });
    const evidence = await gatherMeetingEvidence({ ...meeting, user_id: meeting.user_id });
    // The last notes linked to an earlier meeting of the same title that the
    // recipient (never the notes' creator) can open, cited by reference (M2).
    const notes = await previousMeetingNotes(meeting, recipientId);
    if (notes) {
      evidence.push({ source_id: `document:${notes.id}`, kind: 'document', text: `Notes from the last meeting, "${notes.title}": ${notes.excerpt}` });
    }
    const synthesis = await synthesizeMeetingPrep(meeting.org_id, meeting.org_name, meeting.user_id, evidence);
    const written = evidence.filter((item) => item.kind !== 'document');
    // The brief is stored only while the recipient's active membership row is
    // held, so a removal cannot commit between the check and the write. Rows
    // are locked user first, then membership, the same order member removal uses.
    const delivery = await db.transaction(async (tx) => {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, recipientId)).for('key share');
      const [membership] = await tx.select({ id: orgMembers.id }).from(orgMembers).where(and(
        eq(orgMembers.org_id, meeting.org_id),
        eq(orgMembers.user_id, recipientId),
        eq(orgMembers.is_active, true),
      )).for('share');
      if (!membership) return null;
      // The notes are read again for the recipient after synthesis, just before
      // delivery (M2): one who lost them meanwhile gets the briefing made of
      // its other sources, since any item of a model may carry their words.
      const cited = notes !== null && await documentRoleFor(recipientId, meeting.org_id, notes.id, tx) !== null;
      const { draft, generator, model } = notes && !cited ? fallbackMeetingPrep(written) : synthesis;
      const briefText = renderMeetingPrepDraft(meeting.title || 'Upcoming meeting', draft) + (cited ? renderPreviousNotes(notes) : '');
      const citations: MeetingPrepCitation[] = cited ? [{ type: 'document', id: notes!.id, title: notes!.title }] : [];
      const [row] = await tx.insert(meetingBriefs).values({
        org_id: meeting.org_id,
        user_id: recipientId,
        event_id: meeting.id,
        brief_text: briefText,
      }).onConflictDoUpdate({
        target: [meetingBriefs.event_id, meetingBriefs.user_id],
        set: { brief_text: briefText, updated_at: new Date() },
        setWhere: eq(meetingBriefs.org_id, meeting.org_id),
      }).returning();
      if (!row) throw new Error('Meeting brief for this event belongs to another workspace');
      // D09: a failed run is reclaimed with the same run id. A retry of a run
      // that already has a notice makes no second one; two attempts at the
      // same moment can.
      const [alreadyNotified] = await tx.select({ id: notifications.id }).from(notifications).where(and(
        eq(notifications.org_id, meeting.org_id),
        eq(notifications.user_id, recipientId),
        sql`${notifications.metadata}->>'automation_run_id' = ${claim.run.id}`,
      )).limit(1);
      // The brief has one writer, whose citations and sources are those of its
      // text: GET /api/calendar/briefs goes by them.
      await tx.update(automationRuns).set({ result_entity_id: null }).where(and(
        eq(automationRuns.org_id, meeting.org_id),
        eq(automationRuns.kind, 'meeting_prep'),
        eq(automationRuns.result_entity_id, row.id),
        ne(automationRuns.id, claim.run.id),
      ));
      await tx.update(automationRuns).set({
        result_entity_id: row.id,
        generator,
        // Run details carry the notes by reference only (rule C4): neither the
        // notes' text nor a draft item that cites them is kept.
        output: { draft: draftForStorage(draft, notes), evidence: written, model, citations },
      }).where(eq(automationRuns.id, claim.run.id));
      return { brief: row, briefText, generator, citations, alreadyNotified };
    });
    const brief = delivery?.brief ?? null;
    if (!delivery || !brief || !await getActiveOrgMembership(meeting.org_id, recipientId)) {
      await failAutomationRun(claim.run.id, 'recipient_not_active');
      return notActive;
    }

    const { briefText, generator, citations, alreadyNotified } = delivery;
    // Asked right before each thing that carries the text.
    const readable = async () => (!citations[0] || await documentRoleFor(recipientId, meeting.org_id, citations[0].id) !== null)
      && (await readablePrepSources(recipientId, meeting.org_id, [written]))[0]!;
    const notification = alreadyNotified || !await readable() ? null : await createNotificationIfAllowed({
      org_id: meeting.org_id,
      user_id: meeting.user_id,
      type: 'system',
      title: `Meeting prep: ${meeting.title || 'Upcoming meeting'}`,
      body: briefText,
      link: '/calendar',
      // A cited document is named as `document_id`, so the notification is
      // listed and counted only while the recipient can open it (F9's rule,
      // nativeNotificationAccessSql).
      metadata: {
        event_id: meeting.id, automation_run_id: claim.run.id, generator, citations,
        prep_sources: [...new Set(written.map((item) => item.source_id))],
        ...(citations[0] ? { document_id: citations[0].id } : {}),
      },
    }, { channel: 'calendar' });
    if (notification && await readable()) await emitVisibleNotification(notification);
    if (await readable()) emitToUser(meeting.org_id, meeting.user_id, 'meeting-brief:new', {
      event_id: meeting.id,
      ...(day ? { event_date: day.date } : {}),
      event_title: meeting.title,
      brief_text: briefText,
      generator,
      citations,
    });

    const run = await updateAutomationRun(claim.run.id, {
      status: 'delivered',
      completedAt: new Date(),
    });
    return { brief, run, alreadyExisted: false, citations };
  } catch (error) {
    await failAutomationRun(claim.run.id, error);
    throw error;
  }
}
