import test from 'node:test';
import assert from 'node:assert/strict';
import { moduleCalendarGridDays, moduleCalendarRangeFilters, moduleCalendarRecordDay, moduleCalendarReschedulePayload, userModuleCalendarZone } from './module-calendar';
import { getUserTimezone, setUserTimezone, wallTimePartsInUserTimezone } from './time';
import { moduleBoardMovePayload } from './module-board';
import type { ModuleField, ModuleRecord } from './modules';

const at = { key: 'at', type: 'datetime' } as ModuleField;
for (const tz of ['Pacific/Kiritimati', 'Pacific/Pago_Pago', 'America/New_York']) {
  test(`grid range and reschedule use real viewer timezone ${tz}`, () => {
    const saved = getUserTimezone();
    setUserTimezone(tz);
    try {
      for (const month of ['2028-02', '2026-03', '2026-11', '2026-12']) {
        const days = moduleCalendarGridDays(month);
        assert.equal(new Set(days).size, 42);
        for (let i = 1; i < days.length; i++) assert.equal(Date.parse(days[i]!) - Date.parse(days[i - 1]!), 86400000);
        const filters = moduleCalendarRangeFilters(at, month, userModuleCalendarZone);
        const start = String(filters[0]!.value), end = String(filters[1]!.value);
        assert.equal(userModuleCalendarZone.dayOf(start), days[0]);
        assert.equal(userModuleCalendarZone.dayOf(new Date(Date.parse(end) - 1).toISOString()), days.at(-1));
        assert.equal(userModuleCalendarZone.timeOf(end), '00:00');
        assert.equal(filters[1]!.operator, 'lt');
      }
      // Midday is valid on either side of spring/fall DST and across the year.
      for (const [source, target] of [['2026-03-07', '2026-03-09'], ['2026-10-31', '2026-11-02'], ['2028-02-29', '2028-03-01'], ['2026-12-31', '2027-01-01']]) {
        const value = userModuleCalendarZone.instantOf(source!, '12:37');
        const record = { revision: 7, data: { at: value, untouched: 'keep' } };
        const result = moduleCalendarReschedulePayload(record, at, target!, 'digest', 'unique', userModuleCalendarZone)!;
        assert.deepEqual(wallTimePartsInUserTimezone(result.patch.at!), { date: target, time: '12:37' });
        assert.equal(result.expected_revision, 7);
        assert.equal(result.idempotency_key, 'unique');
        assert.deepEqual(record.data, { at: value, untouched: 'keep' });
        assert.equal(moduleCalendarRecordDay(record, at, userModuleCalendarZone), source);
      }
    } finally { setUserTimezone(saved); }
  });
}

test('board rejects forged options and required clears, and preserves false as a boolean', () => {
  const record = { revision: 9, data: { flag: true } } as unknown as ModuleRecord;
  const field = { key: 'flag', label: 'Flag', type: 'boolean', required: false, options: [] } as unknown as ModuleField;
  assert.deepEqual(moduleBoardMovePayload(record, field, 'false', 'digest', 'key'), {
    patch: { flag: false }, unset_fields: [], expected_revision: 9, expected_manifest_digest: 'digest', idempotency_key: 'key',
  });
  assert.deepEqual(moduleBoardMovePayload(record, field, '', 'digest', 'key').unset_fields, ['flag']);
  assert.throws(() => moduleBoardMovePayload(record, { ...field, required: true }, '', 'digest', 'key'));
  for (const invalid of ['False', '0', 'null']) assert.throws(() => moduleBoardMovePayload(record, field, invalid, 'digest', 'key'));
  assert.throws(() => moduleBoardMovePayload(record, { ...field, type: 'single_select', options: [{ value: 'open', label: 'Open' }] } as ModuleField, 'forged', 'digest', 'key'));
});
