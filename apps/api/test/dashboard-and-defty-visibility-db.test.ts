import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import pg from 'pg';
import { Hono } from 'hono';
import { processTestDatabaseUrl } from './fixtures/safe-test-database-target.js';

after(async () => {
  const { closeDb } = await import('../src/lib/db.js');
  await closeDb();
});

test('dashboard recent_decisions and attention enforce visibleWikiPageCondition for members, guests and authors', async () => {
  assert.ok(processTestDatabaseUrl(), 'matching explicit disposable test database required');
  const { dashboardRoutes } = await import('../src/routes/dashboard.js');
  const { decisionRoutes } = await import('../src/routes/decisions.js');

  const c = new pg.Client({ connectionString: process.env.DEFT_TEST_DATABASE_URL });
  await c.connect();
  const run = randomUUID().slice(0, 8);
  const org = randomUUID();
  const owner = randomUUID();
  const member = randomUUID();
  const guest = randomUUID();
  const privateRoom = randomUUID();
  const archivedRoom = randomUUID();

  const orgDecision = randomUUID();
  const personalDecision = randomUUID();
  const spaceDecision = randomUUID();
  const emailUserDecision = randomUUID();
  const appCaptureDecision = randomUUID();
  const appTransferArchivedDecision = randomUUID();
  const emailOrgDecision = randomUUID();

  const people: Array<[string, 'owner' | 'member' | 'guest']> = [
    [owner, 'owner'],
    [member, 'member'],
    [guest, 'guest'],
  ];

  const pageSpecs: Array<{
    id: string;
    scope: 'org' | 'user' | 'space';
    spaceId: string | null;
    createdVia: string | null;
    title: string;
    slug: string;
    summary: string;
    content: string;
  }> = [
    {
      id: orgDecision,
      scope: 'org',
      spaceId: null,
      createdVia: null,
      title: `ORG-DECISION-TITLE-${run}`,
      slug: `org-decision-slug-${run}`,
      summary: `ORG-DECISION-SUMMARY-${run}`,
      content: `Org decision body ${run}`,
    },
    {
      id: personalDecision,
      scope: 'user',
      spaceId: null,
      createdVia: null,
      title: `PERSONAL-SECRET-TITLE-${run}`,
      slug: `personal-secret-slug-${run}`,
      summary: `PERSONAL-SECRET-SUMMARY-${run}`,
      content: `Personal secret body ${run}`,
    },
    {
      id: spaceDecision,
      scope: 'space',
      spaceId: privateRoom,
      createdVia: null,
      title: `PRIVATE-ROOM-SECRET-TITLE-${run}`,
      slug: `private-room-secret-slug-${run}`,
      summary: `PRIVATE-ROOM-SECRET-SUMMARY-${run}`,
      content: `Private room secret body ${run}`,
    },
    {
      id: emailUserDecision,
      scope: 'user',
      spaceId: null,
      createdVia: 'email_knowledge_auto',
      title: `EMAIL-USER-SECRET-TITLE-${run}`,
      slug: `email-user-secret-slug-${run}`,
      summary: `EMAIL-USER-SECRET-SUMMARY-${run}`,
      content: `Email routed personal body ${run}`,
    },
    {
      id: appCaptureDecision,
      scope: 'space',
      spaceId: privateRoom,
      createdVia: 'app_integration_capture',
      title: `APP-CAPTURE-SECRET-TITLE-${run}`,
      slug: `app-capture-secret-slug-${run}`,
      summary: `APP-CAPTURE-SECRET-SUMMARY-${run}`,
      content: `App routed private space body ${run}`,
    },
    {
      id: appTransferArchivedDecision,
      scope: 'space',
      spaceId: archivedRoom,
      createdVia: 'app_integration_transfer',
      title: `APP-TRANSFER-ARCHIVED-TITLE-${run}`,
      slug: `app-transfer-archived-slug-${run}`,
      summary: `APP-TRANSFER-ARCHIVED-SUMMARY-${run}`,
      content: `App transfer archived body ${run}`,
    },
    {
      id: emailOrgDecision,
      scope: 'org',
      spaceId: null,
      createdVia: 'email_knowledge_auto',
      title: `EMAIL-ORG-ROUTED-TITLE-${run}`,
      slug: `email-org-routed-slug-${run}`,
      summary: `EMAIL-ORG-ROUTED-SUMMARY-${run}`,
      content: `Email routed org-scope body ${run}`,
    },
  ];

  try {
    await c.query('INSERT INTO orgs(id, name, slug) VALUES($1, $2, $3)', [org, `VisOrg-${run}`, `vis-org-${run}`]);
    for (const [id, role] of people) {
      await c.query("INSERT INTO users(id, email, name) VALUES($1, $2, $3)", [id, `${role}-${run}@vis.test`, `User ${role} ${run}`]);
      await c.query(
        'INSERT INTO org_members(id, org_id, user_id, role, is_active) VALUES($1, $2, $3, $4, true)',
        [randomUUID(), org, id, role],
      );
    }

    await c.query(
      "INSERT INTO spaces(id, org_id, name, type, created_by, is_archived) VALUES($1, $2, $3, 'private', $4, false)",
      [privateRoom, org, `private-room-${run}`, owner],
    );
    await c.query(
      "INSERT INTO spaces(id, org_id, name, type, created_by, is_archived) VALUES($1, $2, $3, 'private', $4, true)",
      [archivedRoom, org, `archived-room-${run}`, owner],
    );
    await c.query('INSERT INTO space_members(id, space_id, user_id) VALUES($1, $2, $3)', [randomUUID(), privateRoom, owner]);
    await c.query('INSERT INTO space_members(id, space_id, user_id) VALUES($1, $2, $3)', [randomUUID(), archivedRoom, owner]);

    for (const p of pageSpecs) {
      await c.query(
        `INSERT INTO wiki_pages(id, org_id, title, slug, summary, content, type, scope, user_id, space_id, created_via, is_deleted)
         VALUES($1, $2, $3, $4, $5, $6, 'decision', $7, $8, $9, $10, false)`,
        [p.id, org, p.title, p.slug, p.summary, p.content, p.scope, owner, p.spaceId, p.createdVia],
      );
    }

    const hiddenFromNonOwner = pageSpecs.filter((p) => p.id !== orgDecision);

    for (const [id, role] of people) {
      const app = new Hono();
      app.use('*', async (ctx, next) => {
        ctx.set('user', { id, role, org_id: org, email: `${role}-${run}@vis.test` } as never);
        await next();
      });
      app.route('/dashboard', dashboardRoutes);
      app.route('/decisions', decisionRoutes);

      const dashRes = await app.request('/dashboard');
      assert.equal(dashRes.status, 200);
      const dashboard = (await dashRes.json()) as any;

      const decRes = await app.request('/decisions');
      assert.equal(decRes.status, 200);
      const decisions = (await decRes.json()) as any;

      // A guest reads no company (org) page that did not come out of one of
      // their own rooms, so the org decision is hidden from them too.
      const expected = (
        id === owner
          ? [orgDecision, personalDecision, spaceDecision, emailUserDecision, appCaptureDecision]
          : id === guest ? [] : [orgDecision]
      ).sort();

      assert.deepEqual(
        dashboard.recent_decisions.map((d: any) => d.id).sort(),
        expected,
        `${role}: recent_decisions`,
      );
      assert.deepEqual(
        decisions.decisions.map((d: any) => d.id).sort(),
        expected,
        `${role}: /decisions parity`,
      );

      const attentionDecisionIds = dashboard.attention
        .filter((a: any) => a.kind === 'recent_decision')
        .map((a: any) => a.wiki_page_id);
      for (const attId of attentionDecisionIds) {
        assert.ok(expected.includes(attId), `${role}: attention decision ${attId} must be visible`);
      }

      const rawPayload = JSON.stringify(dashboard);
      if (id !== owner) {
        const hidden = id === guest ? pageSpecs : hiddenFromNonOwner;
        for (const secret of hidden) {
          assert.ok(!rawPayload.includes(secret.id), `${role}: leaked id of ${secret.slug}`);
          assert.ok(!rawPayload.includes(secret.title), `${role}: leaked title of ${secret.slug}`);
          assert.ok(!rawPayload.includes(secret.slug), `${role}: leaked slug of ${secret.slug}`);
          assert.ok(!rawPayload.includes(secret.summary), `${role}: leaked summary of ${secret.slug}`);
        }
        assert.equal(
          dashboard.recent_decisions.some((d: any) => d.id === orgDecision),
          id !== guest,
          `${role}: org decision visible only to a full member`,
        );
      } else {
        assert.ok(!rawPayload.includes(appTransferArchivedDecision), 'owner: archived routed decision must not appear');
        assert.ok(!rawPayload.includes(emailOrgDecision), 'owner: org-scoped routed email decision must not appear');
      }
    }
  } finally {
    try {
      await c.query('DELETE FROM wiki_pages WHERE org_id = $1', [org]);
      await c.query('DELETE FROM space_members WHERE space_id = ANY($1::text[])', [[privateRoom, archivedRoom]]);
      await c.query('DELETE FROM spaces WHERE org_id = $1', [org]);
      await c.query('DELETE FROM org_members WHERE org_id = $1', [org]);
      await c.query('DELETE FROM orgs WHERE id = $1', [org]);
      await c.query('DELETE FROM users WHERE id = ANY($1::text[])', [[owner, member, guest]]);
    } finally {
      await c.end();
    }
  }
});

test('dashboard my-insights excludes left and archived spaces and respects people visibility', async () => {
  assert.ok(processTestDatabaseUrl(), 'matching explicit disposable test database required');
  const { dashboardRoutes } = await import('../src/routes/dashboard.js');

  const c = new pg.Client({ connectionString: process.env.DEFT_TEST_DATABASE_URL });
  await c.connect();
  const run = randomUUID().slice(0, 8);
  const org = randomUUID();
  const guest = randomUUID();
  const sharer = randomUUID();
  const stranger = randomUUID();
  const removed = randomUUID();
  const member = randomUUID();

  const sharedRoom = randomUUID();
  const leftRoom = randomUUID();
  const archivedRoom = randomUUID();

  const sharedRoomName = `shared-active-room-${run}`;
  const leftRoomName = `left-secret-room-${run}`;
  const archivedRoomName = `archived-secret-room-${run}`;

  const sharerName = `Sam Sharer ${run}`;
  const strangerName = `Stella Stranger ${run}`;
  const removedName = `Remy Removed ${run}`;

  try {
    await c.query('INSERT INTO orgs(id, name, slug) VALUES($1, $2, $3)', [org, `InsOrg-${run}`, `ins-org-${run}`]);
    const userSpecs: Array<[string, string, string, boolean]> = [
      [guest, `Gus Guest ${run}`, 'guest', true],
      [sharer, sharerName, 'member', true],
      [stranger, strangerName, 'member', true],
      [removed, removedName, 'member', false],
      [member, `Mel Member ${run}`, 'member', true],
    ];
    for (const [id, name, role, active] of userSpecs) {
      await c.query('INSERT INTO users(id, email, name) VALUES($1, $2, $3)', [id, `${id}@ins.test`, name]);
      await c.query(
        'INSERT INTO org_members(id, org_id, user_id, role, is_active) VALUES($1, $2, $3, $4, $5)',
        [randomUUID(), org, id, role, active],
      );
    }

    await c.query(
      `INSERT INTO spaces(id, org_id, name, type, created_by, is_archived) VALUES
        ($1, $4, $5, 'private', $7, false),
        ($2, $4, $6, 'private', $7, false),
        ($3, $4, $8, 'private', $7, true)`,
      [sharedRoom, leftRoom, archivedRoom, org, sharedRoomName, leftRoomName, sharer, archivedRoomName],
    );

    // Guest is currently a member of sharedRoom and archivedRoom, but NOT leftRoom.
    await c.query('INSERT INTO space_members(id, space_id, user_id) VALUES($1, $2, $3)', [randomUUID(), sharedRoom, guest]);
    await c.query('INSERT INTO space_members(id, space_id, user_id) VALUES($1, $2, $3)', [randomUUID(), sharedRoom, sharer]);
    await c.query('INSERT INTO space_members(id, space_id, user_id) VALUES($1, $2, $3)', [randomUUID(), sharedRoom, removed]);
    await c.query('INSERT INTO space_members(id, space_id, user_id) VALUES($1, $2, $3)', [randomUUID(), archivedRoom, guest]);

    // Guest sent recent messages in all three spaces (including leftRoom before leaving).
    for (const roomId of [sharedRoom, leftRoom, archivedRoom]) {
      await c.query(
        'INSERT INTO messages(id, org_id, space_id, user_id, content, created_at, updated_at) VALUES($1, $2, $3, $4, $5, NOW(), NOW())',
        [randomUUID(), org, roomId, guest, `hello in ${roomId}`],
      );
    }

    // Interactions: stranger and removed have higher scores than sharer to ensure filtering happens before LIMIT 5.
    const insertInteraction = async (a: string, b: string, score: number, count: number) => {
      const [uA, uB] = a < b ? [a, b] : [b, a];
      await c.query(
        `INSERT INTO people_interactions(id, org_id, user_a_id, user_b_id, interaction_count, recency_weighted_score, last_interaction_at)
         VALUES($1, $2, $3, $4, $5, $6, NOW())`,
        [randomUUID(), org, uA, uB, count, score],
      );
    };
    await insertInteraction(guest, stranger, 99.0, 50);
    await insertInteraction(guest, removed, 80.0, 40);
    await insertInteraction(guest, sharer, 12.0, 6);
    await insertInteraction(member, stranger, 25.0, 10);

    // Guest request (even if session claims role='member', DB org_members role='guest' governs).
    const guestApp = new Hono();
    guestApp.use('*', async (ctx, next) => {
      ctx.set('user', { id: guest, role: 'member', org_id: org, email: `${guest}@ins.test` } as never);
      await next();
    });
    guestApp.route('/dashboard', dashboardRoutes);

    const guestRes = await guestApp.request('/dashboard/my-insights');
    assert.equal(guestRes.status, 200);
    const guestInsights = (await guestRes.json()) as any;
    const guestPayload = JSON.stringify(guestInsights);

    assert.deepEqual(guestInsights.activity.spaces_active, [sharedRoomName], 'guest sees only active member space');
    assert.ok(!guestPayload.includes(leftRoomName), 'guest must not see space they left');
    assert.ok(!guestPayload.includes(archivedRoomName), 'guest must not see archived space');

    assert.deepEqual(
      guestInsights.top_collaborators.map((col: any) => col.name),
      [sharerName],
      'guest sees only visible active collaborators',
    );
    assert.ok(!guestPayload.includes(strangerName), 'guest must not see stranger name');
    assert.ok(!guestPayload.includes(removedName), 'guest must not see removed member name');

    // Regular member still sees active org members in top_collaborators.
    const memberApp = new Hono();
    memberApp.use('*', async (ctx, next) => {
      ctx.set('user', { id: member, role: 'member', org_id: org, email: `${member}@ins.test` } as never);
      await next();
    });
    memberApp.route('/dashboard', dashboardRoutes);

    const memberRes = await memberApp.request('/dashboard/my-insights');
    assert.equal(memberRes.status, 200);
    const memberInsights = (await memberRes.json()) as any;
    assert.deepEqual(
      memberInsights.top_collaborators.map((col: any) => col.name),
      [strangerName],
      'member still sees active org collaborator',
    );
  } finally {
    try {
      await c.query('DELETE FROM people_interactions WHERE org_id = $1', [org]);
      await c.query('DELETE FROM messages WHERE org_id = $1', [org]);
      await c.query('DELETE FROM space_members WHERE space_id = ANY($1::text[])', [[sharedRoom, leftRoom, archivedRoom]]);
      await c.query('DELETE FROM spaces WHERE org_id = $1', [org]);
      await c.query('DELETE FROM org_members WHERE org_id = $1', [org]);
      await c.query('DELETE FROM orgs WHERE id = $1', [org]);
      await c.query('DELETE FROM users WHERE id = ANY($1::text[])', [[guest, sharer, stranger, removed, member]]);
    } finally {
      await c.end();
    }
  }
});

test('Defty resolvePendingActionTargets respects visibleWikiPageCondition for wiki_write and decision actions', async () => {
  assert.ok(processTestDatabaseUrl(), 'matching explicit disposable test database required');
  const { resolvePendingActionTargets } = await import('../src/workers/handlers/agent-reply.js');

  const c = new pg.Client({ connectionString: process.env.DEFT_TEST_DATABASE_URL });
  await c.connect();
  const run = randomUUID().slice(0, 8);
  const org = randomUUID();
  const owner = randomUUID();
  const member = randomUUID();
  const publicRoom = randomUUID();
  const privateRoom = randomUUID();
  const project = randomUUID();
  const visibleTask = randomUUID();

  const orgPage = {
    id: randomUUID(),
    slug: `defty-org-dec-${run}`,
    title: `Defty Org Decision ${run}`,
    content: `Org decision content ${run}`,
  };
  const personalPage = {
    id: randomUUID(),
    slug: `defty-personal-sec-${run}`,
    title: `SECRET-PERSONAL-PAGE-TITLE-${run}`,
    content: `TOP-SECRET-PERSONAL-BODY-${run}`,
  };
  const privateSpacePage = {
    id: randomUUID(),
    slug: `defty-space-sec-${run}`,
    title: `SECRET-PRIVATE-SPACE-TITLE-${run}`,
    content: `TOP-SECRET-SPACE-BODY-${run}`,
  };
  const emailRoutedPage = {
    id: randomUUID(),
    slug: `defty-email-sec-${run}`,
    title: `SECRET-EMAIL-ROUTED-TITLE-${run}`,
    content: `TOP-SECRET-EMAIL-BODY-${run}`,
  };

  try {
    await c.query('INSERT INTO orgs(id, name, slug) VALUES($1, $2, $3)', [org, `DeftyOrg-${run}`, `defty-org-${run}`]);
    for (const [id, role] of [[owner, 'owner'], [member, 'member']] as const) {
      await c.query('INSERT INTO users(id, email, name) VALUES($1, $2, $3)', [id, `${id}@defty.test`, `Defty ${role}`]);
      await c.query(
        'INSERT INTO org_members(id, org_id, user_id, role, is_active) VALUES($1, $2, $3, $4, true)',
        [randomUUID(), org, id, role],
      );
    }

    await c.query(
      "INSERT INTO spaces(id, org_id, name, type, created_by) VALUES($1, $3, 'general', 'public', $4), ($2, $3, 'secret', 'private', $4)",
      [publicRoom, privateRoom, org, owner],
    );
    await c.query('INSERT INTO space_members(id, space_id, user_id) VALUES($1, $2, $3)', [randomUUID(), publicRoom, owner]);
    await c.query('INSERT INTO space_members(id, space_id, user_id) VALUES($1, $2, $3)', [randomUUID(), publicRoom, member]);
    await c.query('INSERT INTO space_members(id, space_id, user_id) VALUES($1, $2, $3)', [randomUUID(), privateRoom, owner]);

    await c.query(
      'INSERT INTO projects(id, org_id, name, prefix, lead_id, task_counter) VALUES($1, $2, $3, $4, $5, 1)',
      [project, org, `Proj ${run}`, `P${run.slice(0, 4).toUpperCase()}`, owner],
    );
    await c.query(
      "INSERT INTO tasks(id, org_id, project_id, number, title, status, priority, created_by) VALUES($1, $2, $3, 1, 'Visible Task', 'todo', 'p2', $4)",
      [visibleTask, org, project, owner],
    );

    await c.query(
      `INSERT INTO wiki_pages(id, org_id, title, slug, summary, content, type, scope, user_id, space_id, created_via, is_deleted) VALUES
        ($1, $2, $3, $4, $3, $5, 'decision', 'org', $6, NULL, NULL, false),
        ($7, $2, $8, $9, $8, $10, 'decision', 'user', $6, NULL, NULL, false),
        ($11, $2, $12, $13, $12, $14, 'decision', 'space', $6, $15, NULL, false),
        ($16, $2, $17, $18, $17, $19, 'decision', 'space', $6, $15, 'email_knowledge_auto', false)`,
      [
        orgPage.id, org, orgPage.title, orgPage.slug, orgPage.content, owner,
        personalPage.id, personalPage.title, personalPage.slug, personalPage.content,
        privateSpacePage.id, privateSpacePage.title, privateSpacePage.slug, privateSpacePage.content, privateRoom,
        emailRoutedPage.id, emailRoutedPage.title, emailRoutedPage.slug, emailRoutedPage.content,
      ],
    );

    const hiddenPages = [personalPage, privateSpacePage, emailRoutedPage];

    for (const hidden of hiddenPages) {
      // 1. wiki_write update by slug must fail via not-found path and never leak title or content.
      const bySlug = await resolvePendingActionTargets(org, member, publicRoom, [
        {
          action: 'wiki_write',
          params: {
            slug: hidden.slug,
            content: 'Member appended note',
            requested_wiki_update_operation: 'append',
            requested_wiki_write_mode: 'update',
          },
        },
      ]);
      assert.equal(bySlug.actions.length, 0, `${hidden.slug}: update must not resolve`);
      assert.ok(
        bySlug.warnings.some((w) => w.includes(`I could not find wiki page "${hidden.slug}".`)),
        `${hidden.slug}: must use standard not-found warning, got ${JSON.stringify(bySlug.warnings)}`,
      );
      assert.ok(!JSON.stringify(bySlug).includes(hidden.title), `${hidden.slug}: must not leak hidden title`);
      assert.ok(!JSON.stringify(bySlug).includes(hidden.content), `${hidden.slug}: must not leak hidden body`);

      // 2. wiki_write by title (create/default mode) must NOT match or merge hidden page content.
      const byTitle = await resolvePendingActionTargets(org, member, publicRoom, [
        {
          action: 'wiki_write',
          params: {
            title: hidden.title,
            content: 'Fresh member content',
            requested_wiki_update_operation: 'append',
          },
        },
      ]);
      for (const act of byTitle.actions) {
        assert.notEqual(act.params.wiki_write_mode, 'update', `${hidden.slug}: must not update hidden page`);
        assert.equal(act.params.resolved_wiki_page_id, undefined, `${hidden.slug}: must not resolve hidden page id`);
        assert.ok(
          !String(act.params.content ?? '').includes(hidden.content),
          `${hidden.slug}: must not merge hidden page body`,
        );
      }

      // 3. mark_decision_implemented on hidden decision must fail not-found and never copy title.
      const markDec = await resolvePendingActionTargets(org, member, publicRoom, [
        { action: 'mark_decision_implemented', params: { decision_id: hidden.id } },
      ]);
      assert.equal(markDec.actions.length, 0, `${hidden.slug}: mark_decision_implemented must not resolve`);
      assert.ok(
        markDec.warnings.some((w) => w.includes('I could not find that active decision in this workspace.')),
        `${hidden.slug}: decision not-found warning expected`,
      );
      assert.ok(!JSON.stringify(markDec).includes(hidden.title), `${hidden.slug}: must not copy hidden decision title`);

      // 4. link_decision_to_tasks on hidden decision must fail not-found and never copy title.
      const linkDec = await resolvePendingActionTargets(org, member, publicRoom, [
        { action: 'link_decision_to_tasks', params: { decision_id: hidden.id, task_ids: [visibleTask] } },
      ]);
      assert.equal(linkDec.actions.length, 0, `${hidden.slug}: link_decision_to_tasks must not resolve`);
      assert.ok(!JSON.stringify(linkDec).includes(hidden.title), `${hidden.slug}: must not copy hidden decision title`);
    }

    // Positive controls: visible org page still resolves for wiki_write and decision actions.
    const visibleWrite = await resolvePendingActionTargets(org, member, publicRoom, [
      {
        action: 'wiki_write',
        params: {
          slug: orgPage.slug,
          content: 'Member appended visible note',
          requested_wiki_update_operation: 'append',
          requested_wiki_write_mode: 'update',
        },
      },
    ]);
    assert.equal(visibleWrite.actions.length, 1);
    assert.equal(visibleWrite.actions[0].params.resolved_wiki_page_id, orgPage.id);
    assert.equal(visibleWrite.actions[0].params.wiki_write_mode, 'update');

    const visibleDec = await resolvePendingActionTargets(org, member, publicRoom, [
      { action: 'mark_decision_implemented', params: { decision_id: orgPage.id } },
    ]);
    assert.equal(visibleDec.actions.length, 1);
    assert.equal(visibleDec.actions[0].params.resolved_decision_title, orgPage.title);

    // Non-widening guard: an author who left a private room must still be blocked from
    // updating a space-scoped page in that room via Defty wiki_write.
    await c.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [privateRoom, owner]);
    const departedAuthorWrite = await resolvePendingActionTargets(org, owner, publicRoom, [
      {
        action: 'wiki_write',
        params: {
          slug: privateSpacePage.slug,
          content: 'Departed author edit',
          requested_wiki_update_operation: 'append',
          requested_wiki_write_mode: 'update',
        },
      },
    ]);
    assert.equal(departedAuthorWrite.actions.length, 0, 'departed space-page author must not update space page');
    assert.ok(!JSON.stringify(departedAuthorWrite).includes(privateSpacePage.title), 'must not leak space page title');
  } finally {
    try {
      await c.query('DELETE FROM wiki_pages WHERE org_id = $1', [org]);
      await c.query('DELETE FROM tasks WHERE org_id = $1', [org]);
      await c.query('DELETE FROM projects WHERE org_id = $1', [org]);
      await c.query('DELETE FROM space_members WHERE space_id = ANY($1::text[])', [[publicRoom, privateRoom]]);
      await c.query('DELETE FROM spaces WHERE org_id = $1', [org]);
      await c.query('DELETE FROM org_members WHERE org_id = $1', [org]);
      await c.query('DELETE FROM orgs WHERE id = $1', [org]);
      await c.query('DELETE FROM users WHERE id = ANY($1::text[])', [[owner, member]]);
    } finally {
      await c.end();
    }
  }
});

test('MCP platform_context, memory_recall and memory_list enforce employee wiki visibility', async () => {
  assert.ok(processTestDatabaseUrl(), 'matching explicit disposable test database required');
  const { platformContext, _clearPlatformContextCache } = await import('../src/lib/mcp-tools/context.js');
  const { memoryRecall, memoryList } = await import('../src/lib/mcp-tools/memory.js');

  const c = new pg.Client({ connectionString: process.env.DEFT_TEST_DATABASE_URL });
  await c.connect();
  const run = randomUUID().slice(0, 8);
  const queryTerm = `xvis${run.replace(/[^a-z0-9]/gi, '')}`;
  const org = randomUUID();
  const owner = randomUUID();
  const empUser = randomUUID();
  const empId = randomUUID();
  const publicRoom = randomUUID();
  const privateRoom = randomUUID();
  const triggerMsgId = randomUUID();

  const hiddenPages = [
    {
      id: randomUUID(),
      title: `ORIGIN-PERSONAL-SECRET-${queryTerm}`,
      slug: `origin-personal-${run}`,
      scope: 'user',
      userId: owner,
      spaceId: null,
      originSpaceId: publicRoom,
      createdVia: null,
      agentEmployeeId: null,
    },
    {
      id: randomUUID(),
      title: `ORIGIN-PRIVATE-SPACE-SECRET-${queryTerm}`,
      slug: `origin-private-space-${run}`,
      scope: 'space',
      userId: owner,
      spaceId: privateRoom,
      originSpaceId: publicRoom,
      createdVia: null,
      agentEmployeeId: null,
    },
    {
      id: randomUUID(),
      title: `ROUTED-EMAIL-ORG-SECRET-${queryTerm}`,
      slug: `routed-email-org-${run}`,
      scope: 'org',
      userId: owner,
      spaceId: null,
      originSpaceId: null,
      createdVia: 'email_knowledge_auto',
      agentEmployeeId: null,
    },
    {
      id: randomUUID(),
      title: `ROUTED-EMAIL-UNJOINED-SPACE-SECRET-${queryTerm}`,
      slug: `routed-email-space-${run}`,
      scope: 'space',
      userId: owner,
      spaceId: publicRoom,
      originSpaceId: publicRoom,
      createdVia: 'email_knowledge_auto',
      agentEmployeeId: null,
    },
    {
      id: randomUUID(),
      title: `HUMAN-OWNED-ATTRIBUTED-SECRET-${queryTerm}`,
      slug: `human-owned-attr-${run}`,
      scope: 'user',
      userId: owner,
      spaceId: null,
      originSpaceId: null,
      createdVia: null,
      agentEmployeeId: empId,
    },
  ];

  const visibleOrgPage = {
    id: randomUUID(),
    title: `VISIBLE-ORG-KNOWLEDGE-${queryTerm}`,
    slug: `visible-org-${run}`,
  };
  const empOwnMemoryPage = {
    id: randomUUID(),
    title: `EMP-OWN-MEMORY-${queryTerm}`,
    slug: `emp-own-${run}`,
  };
  // Non-widening guard: a user-scoped email page owned by the employee's shadow user
  // with agent_employee_id IS NULL was never returned by platform_context without space_id.
  const shadowUserEmailPage = {
    id: randomUUID(),
    title: `SHADOW-USER-EMAIL-SECRET-${queryTerm}`,
    slug: `shadow-user-email-${run}`,
  };

  try {
    await c.query('INSERT INTO orgs(id, name, slug) VALUES($1, $2, $3)', [org, `McpVis-${run}`, `mcp-vis-${run}`]);
    await c.query('INSERT INTO users(id, email, name, kind, is_agent) VALUES($1, $2, $3, $4, $5)', [owner, `owner-${run}@mcpvis.test`, 'Owner', 'human', false]);
    await c.query('INSERT INTO users(id, email, name, kind, is_agent) VALUES($1, $2, $3, $4, $5)', [empUser, `emp-${run}@mcpvis.test`, 'Agent Emp', 'agent', true]);
    await c.query('INSERT INTO org_members(id, org_id, user_id, role, is_active) VALUES($1, $2, $3, $4, true)', [randomUUID(), org, owner, 'owner']);
    await c.query('INSERT INTO org_members(id, org_id, user_id, role, is_active) VALUES($1, $2, $3, $4, true)', [randomUUID(), org, empUser, 'member']);

    await c.query(
      `INSERT INTO agent_employees(id, org_id, user_id, name, slug, role, system_prompt, trust_level, is_byoa, is_active, created_by)
       VALUES($1, $2, $3, 'Vis Emp', $4, 'custom', 'test', 'standard', true, true, $5)`,
      [empId, org, empUser, `vis-emp-${run}`, owner],
    );

    await c.query(
      "INSERT INTO spaces(id, org_id, name, type, created_by) VALUES($1, $3, 'pub-room', 'public', $4), ($2, $3, 'priv-room', 'private', $4)",
      [publicRoom, privateRoom, org, owner],
    );
    await c.query('INSERT INTO space_members(id, space_id, user_id) VALUES($1, $2, $3)', [randomUUID(), privateRoom, owner]);
    await c.query(
      'INSERT INTO messages(id, org_id, space_id, user_id, content, created_at, updated_at) VALUES($1, $2, $3, $4, $5, NOW(), NOW())',
      [triggerMsgId, org, publicRoom, owner, queryTerm],
    );

    for (const p of hiddenPages) {
      await c.query(
        `INSERT INTO wiki_pages(id, org_id, title, slug, summary, content, type, scope, user_id, space_id, origin_space_id, created_via, agent_employee_id, confidence, is_deleted)
         VALUES($1, $2, $3, $4, $5, $6, 'fact', $7, $8, $9, $10, $11, $12, 0.99, false)`,
        [p.id, org, p.title, p.slug, `Summary ${p.title}`, `Body ${p.title}`, p.scope, p.userId, p.spaceId, p.originSpaceId, p.createdVia, p.agentEmployeeId],
      );
    }
    await c.query(
      `INSERT INTO wiki_pages(id, org_id, title, slug, summary, content, type, scope, user_id, confidence, is_deleted)
       VALUES($1, $2, $3, $4, $5, $6, 'fact', 'org', $7, 0.85, false)`,
      [visibleOrgPage.id, org, visibleOrgPage.title, visibleOrgPage.slug, `Summary ${visibleOrgPage.title}`, `Body ${visibleOrgPage.title}`, owner],
    );
    await c.query(
      `INSERT INTO wiki_pages(id, org_id, title, slug, summary, content, type, scope, user_id, agent_employee_id, created_via, confidence, is_deleted)
       VALUES($1, $2, $3, $4, $5, $6, 'fact', 'user', NULL, $7, 'hermes_memory_sync', 0.9, false)`,
      [empOwnMemoryPage.id, org, empOwnMemoryPage.title, empOwnMemoryPage.slug, `Summary ${empOwnMemoryPage.title}`, `Body ${empOwnMemoryPage.title}`, empId],
    );
    await c.query(
      `INSERT INTO wiki_pages(id, org_id, title, slug, summary, content, type, scope, user_id, agent_employee_id, created_via, confidence, is_deleted)
       VALUES($1, $2, $3, $4, $5, $6, 'fact', 'user', $7, NULL, 'email_knowledge_auto', 0.99, false)`,
      [shadowUserEmailPage.id, org, shadowUserEmailPage.title, shadowUserEmailPage.slug, `Summary ${shadowUserEmailPage.title}`, `Body ${shadowUserEmailPage.title}`, empUser],
    );

    await c.query(
      `UPDATE wiki_pages SET search_vector =
         setweight(to_tsvector('english', COALESCE(title, '')), 'A') ||
         setweight(to_tsvector('english', COALESCE(summary, '')), 'B') ||
         setweight(to_tsvector('english', COALESCE(content, '')), 'C')
       WHERE org_id = $1`,
      [org],
    );

    const ctx = {
      org_id: org,
      employee_id: empId,
      employee_slug: `vis-emp-${run}`,
      trust_level: 'standard' as const,
    };

    const assertNoHidden = (label: string, text: string) => {
      for (const h of hiddenPages) {
        assert.ok(!text.includes(h.title), `${label}: leaked title ${h.title}`);
        assert.ok(!text.includes(h.slug), `${label}: leaked slug ${h.slug}`);
      }
    };

    // 1. platformContext no-query fallback with channel trigger
    _clearPlatformContextCache();
    const noQueryRes = await platformContext(
      { caller_employee_slug: ctx.employee_slug, trigger: { kind: 'channel_wake', space_id: publicRoom } },
      ctx,
    );
    assert.ok(!noQueryRes.isError, noQueryRes.content[0]?.text);
    const noQueryText = noQueryRes.content[0]!.text;
    assertNoHidden('platformContext(no-query)', noQueryText);
    assert.ok(noQueryText.includes(visibleOrgPage.slug), 'platformContext(no-query) keeps visible org page');
    assert.ok(noQueryText.includes(empOwnMemoryPage.slug), 'platformContext(no-query) keeps employee own memory');

    // 2. platformContext query path with triggering message + cache revocation check
    _clearPlatformContextCache();
    const queryRes = await platformContext(
      {
        caller_employee_slug: ctx.employee_slug,
        trigger: { kind: 'message', space_id: publicRoom, triggering_message_id: triggerMsgId },
      },
      ctx,
    );
    assert.ok(!queryRes.isError, queryRes.content[0]?.text);
    const queryText = queryRes.content[0]!.text;
    assertNoHidden('platformContext(query)', queryText);
    assert.ok(queryText.includes(visibleOrgPage.slug), 'platformContext(query) keeps visible org page');
    assert.ok(queryText.includes(empOwnMemoryPage.slug), 'platformContext(query) keeps employee own memory');

    // Warm cache must drop a page immediately when its scope narrows to another user's private page.
    await c.query("UPDATE wiki_pages SET scope = 'user', user_id = $1 WHERE id = $2", [owner, visibleOrgPage.id]);
    const cachedAfterRevoke = await platformContext(
      {
        caller_employee_slug: ctx.employee_slug,
        trigger: { kind: 'message', space_id: publicRoom, triggering_message_id: triggerMsgId },
      },
      ctx,
    );
    assert.ok(!cachedAfterRevoke.isError, cachedAfterRevoke.content[0]?.text);
    const cachedText = cachedAfterRevoke.content[0]!.text;
    assert.equal(JSON.parse(cachedText)._cache_hit, true, 'second call still hits cache');
    assert.ok(!cachedText.includes(visibleOrgPage.slug), 'cached platformContext must re-filter revoked wiki page');
    await c.query("UPDATE wiki_pages SET scope = 'org', user_id = $1 WHERE id = $2", [owner, visibleOrgPage.id]);

    // Non-widening guard: platformContext with a triggering message and NO space_id
    // must not widen into user-scoped email_knowledge_auto pages owned by the shadow user.
    _clearPlatformContextCache();
    const noSpaceQueryRes = await platformContext(
      {
        caller_employee_slug: ctx.employee_slug,
        trigger: { kind: 'message', triggering_message_id: triggerMsgId },
      },
      ctx,
    );
    assert.ok(!noSpaceQueryRes.isError, noSpaceQueryRes.content[0]?.text);
    const noSpaceQueryText = noSpaceQueryRes.content[0]!.text;
    assertNoHidden('platformContext(query-no-space)', noSpaceQueryText);
    assert.ok(
      !noSpaceQueryText.includes(shadowUserEmailPage.slug),
      'platformContext(query-no-space) must not widen into shadow-user email_knowledge_auto page',
    );
    assert.ok(noSpaceQueryText.includes(visibleOrgPage.slug), 'platformContext(query-no-space) keeps visible org page');
    assert.ok(noSpaceQueryText.includes(empOwnMemoryPage.slug), 'platformContext(query-no-space) keeps employee own memory');

    // 3. memoryRecall across scopes (org-wide + own memory, ILIKE fallback, and space-scoped recall)
    for (const scope of ['all', 'org', 'own'] as const) {
      const recallRes = await memoryRecall(
        { caller_employee_slug: ctx.employee_slug, query: queryTerm, scope, include_org: true, limit: 20 },
        ctx,
      );
      assert.ok(!recallRes.isError, recallRes.content[0]?.text);
      const recallText = recallRes.content[0]!.text;
      assertNoHidden(`memoryRecall(${scope})`, recallText);
      if (scope !== 'own') {
        assert.ok(recallText.includes(visibleOrgPage.slug), `memoryRecall(${scope}) keeps visible org page`);
      }
      if (scope !== 'org') {
        assert.ok(recallText.includes(empOwnMemoryPage.slug), `memoryRecall(${scope}) keeps employee own memory`);
      }
    }

    // Literal ILIKE fallback still retrieves employee own memory when extra query terms miss FTS.
    const ilikeFallbackRes = await memoryRecall(
      { caller_employee_slug: ctx.employee_slug, query: `${queryTerm} extraunmatchedtoken`, scope: 'own', limit: 10 },
      ctx,
    );
    assert.ok(!ilikeFallbackRes.isError, ilikeFallbackRes.content[0]?.text);
    assert.ok(
      ilikeFallbackRes.content[0]!.text.includes(empOwnMemoryPage.slug),
      'memoryRecall(own) preserves ILIKE fallback for employee own memory',
    );

    const spaceRecallRes = await memoryRecall(
      { caller_employee_slug: ctx.employee_slug, query: queryTerm, scope: 'all', space_id: publicRoom, include_org: true, limit: 20 },
      ctx,
    );
    assert.ok(!spaceRecallRes.isError, spaceRecallRes.content[0]?.text);
    const spaceRecallText = spaceRecallRes.content[0]!.text;
    assertNoHidden('memoryRecall(space_id)', spaceRecallText);
    assert.ok(spaceRecallText.includes(visibleOrgPage.slug), 'memoryRecall(space_id) keeps visible org page');

    // 4. memoryList
    const listRes = await memoryList({ caller_employee_slug: ctx.employee_slug, limit: 50 }, ctx);
    assert.ok(!listRes.isError, listRes.content[0]?.text);
    const listText = listRes.content[0]!.text;
    assertNoHidden('memoryList', listText);
    assert.ok(listText.includes(visibleOrgPage.slug), 'memoryList keeps visible org page');
    assert.ok(listText.includes(empOwnMemoryPage.slug), 'memoryList keeps employee own memory');

    // 5. Non-widening guard: a human asking retrieveContext through an agent employee
    //    must NOT gain access to the employee's private memory_write page (user_id IS NULL).
    const { retrieveContext } = await import('../src/lib/retrieve-context.js');
    const humanRetrieved = await retrieveContext({
      query: queryTerm,
      org_id: org,
      user_id: owner,
      agent_employee_id: empId,
      types: ['wiki'],
      limit: 10,
      hybrid: false,
    });
    const humanRetrievedText = JSON.stringify(humanRetrieved);
    assert.ok(
      !humanRetrievedText.includes(empOwnMemoryPage.slug),
      'human calling retrieveContext through agent_employee_id must not read employee-only memory page',
    );
    assert.ok(
      humanRetrievedText.includes(visibleOrgPage.slug),
      'human calling retrieveContext still gets visible org page',
    );
  } finally {
    _clearPlatformContextCache();
    try {
      await c.query('DELETE FROM wiki_pages WHERE org_id = $1', [org]);
      await c.query('DELETE FROM messages WHERE org_id = $1', [org]);
      await c.query('DELETE FROM space_members WHERE space_id = ANY($1::text[])', [[publicRoom, privateRoom]]);
      await c.query('DELETE FROM spaces WHERE org_id = $1', [org]);
      await c.query('DELETE FROM agent_employees WHERE org_id = $1', [org]);
      await c.query('DELETE FROM org_members WHERE org_id = $1', [org]);
      await c.query('DELETE FROM orgs WHERE id = $1', [org]);
      await c.query('DELETE FROM users WHERE id = ANY($1::text[])', [[owner, empUser]]);
    } finally {
      await c.end();
    }
  }
});
