/**
 * Default layout of Home. 12-column grid; what needs the person comes first.
 *
 * ┌──── Needs you ────┐┌────── Today ──────┐
 * │ 6 × 4             ││ 6 × 4             │
 * ├──── Calendar ─────┤├────── Agent ──────┤
 * │ 6 × 6             ││ 6 × 6             │
 * ├──────────── My work ───────┐┌─ Unread ─┤
 * │ 8 × 5                      ││ 4 × 5    │
 * ├── Projects ──┬─ Activity ──┴┬─ Insights┤
 * │ 4 × 4        │ 4 × 4        │ 4 × 4    │
 * └──────────────┴──────────────┴──────────┘
 *   (Team is one more row when isManager)
 *
 * A saved layout is kept as it was saved; only a new or reset one reads like this.
 */
import type { DashboardLayout } from '../lib/widget-types';

export function buildDefaultLayout(isManager: boolean): DashboardLayout {
  const placements: DashboardLayout['placements'] = [
    { instanceId: 'needs-you', widgetId: 'deft.needs-you', x: 0, y: 0, w: 6, h: 4 },
    { instanceId: 'today',     widgetId: 'deft.today',     x: 6, y: 0, w: 6, h: 4 },
    { instanceId: 'calendar',  widgetId: 'deft.calendar',  x: 0, y: 4, w: 6, h: 6 },
    { instanceId: 'agent',     widgetId: 'deft.agent',     x: 6, y: 4, w: 6, h: 6 },
    { instanceId: 'my-work',   widgetId: 'deft.my-work',   x: 0, y: 10, w: 8, h: 5 },
    { instanceId: 'unread',    widgetId: 'deft.unread',    x: 8, y: 10, w: 4, h: 5 },

    { instanceId: 'projects',  widgetId: 'deft.projects',  x: 0, y: 15, w: 4, h: 4 },
    { instanceId: 'activity',  widgetId: 'deft.activity',  x: 4, y: 15, w: 4, h: 4 },
    { instanceId: 'insights',  widgetId: 'deft.insights',  x: 8, y: 15, w: 4, h: 4 },
  ];
  if (isManager) {
    placements.push({
      instanceId: 'team', widgetId: 'deft.team',
      x: 0, y: 19, w: 12, h: 3,
    });
  }
  return { version: 2, placements };
}
