import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../lib/database.mjs';
import { createNaverDispatchSchedule } from '../lib/naver-dispatch-schedule.mjs';

test('한국 시간 23시 55분에 날짜별로 한 번 실행하며 DB를 다시 열어도 같은 날에는 중복 실행하지 않는다', async t => {
  const work = fileURLToPath(new URL('../.work/', import.meta.url));
  mkdirSync(work, { recursive: true });
  const directory = mkdtempSync(join(work, 'naver-dispatch-schedule-'));
  const filename = join(directory, 'orders.sqlite');
  let db = openDatabase(filename);
  t.after(() => {
    db.close();
    for (const path of [filename, filename + '-wal', filename + '-shm']) rmSync(path, { force: true });
    rmdirSync(directory);
  });
  const dates = [];
  let clock = '2026-12-05T02:55:00.000Z';
  const expected = { checked: 2, completed: 1 };
  const options = { now: () => new Date(clock), runPending: async date => { dates.push(date); return expected; } };
  const tick = createNaverDispatchSchedule(db, options);

  assert.equal(await tick(), null);
  clock = '2026-12-05T06:00:00.000Z';
  assert.equal(await tick(), null);
  clock = '2026-12-05T14:54:59.999Z';
  assert.equal(await tick(), null);
  assert.deepEqual(dates, []);
  clock = '2026-12-05T14:55:00.000Z';
  assert.deepEqual(await tick(), expected);
  const run = db.prepare('SELECT * FROM naver_dispatch_schedule_runs').get();
  assert.equal(run.work_date, '2026-12-05');
  assert.equal(run.status, 'succeeded');
  assert.equal(run.started_at, clock);
  assert.equal(run.finished_at, clock);
  assert.deepEqual(JSON.parse(run.result_json), expected);

  db.close();
  db = openDatabase(filename);
  const restarted = createNaverDispatchSchedule(db, options);
  clock = '2026-12-05T14:56:00.000Z';
  assert.equal(await restarted(), null);
  clock = '2026-12-05T15:00:00.000Z';
  assert.equal(await restarted(), null);
  clock = '2026-12-06T14:55:00.000Z';
  assert.deepEqual(await restarted(), expected);
  clock = '2026-12-07T14:56:00.000Z';
  assert.equal(await restarted(), null);
  clock = '2026-12-07T14:59:59.000Z';
  assert.equal(await restarted(), null);
  assert.deepEqual(dates, ['2026-12-05', '2026-12-06']);
});

test('수동 조회 중에는 예약을 미루고 조회를 시작한 뒤에는 동시 실행을 차단한다', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  let busy = true;
  const run = Promise.withResolvers();
  let checks = 0;
  const options = {
    now: () => new Date('2026-12-05T14:55:00.000Z'), canRun: () => !busy,
    runPending: async () => { checks++; return run.promise; },
  };
  const tick = createNaverDispatchSchedule(db, options);
  assert.equal(await tick(), null);
  assert.equal(db.prepare('SELECT count(*) AS count FROM naver_dispatch_schedule_runs').get().count, 0);

  busy = false;
  const started = tick();
  assert.equal(await createNaverDispatchSchedule(db, options)(), null);
  run.resolve({ checked: 1, completed: 1 });
  assert.deepEqual(await started, { checked: 1, completed: 1 });
  assert.equal(checks, 1);
});

test('네이버 조회가 실패하면 실패 코드를 저장하고 같은 날 다시 자동 실행하지 않는다', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const tick = createNaverDispatchSchedule(db, {
    now: () => new Date('2026-12-05T14:55:00.000Z'),
    runPending: async () => { throw new Error('가상 주문 개인정보'); },
  });

  await assert.rejects(tick(), { message: '예약된 네이버 출고 확인을 마치지 못했습니다.' });
  const run = db.prepare('SELECT * FROM naver_dispatch_schedule_runs').get();
  assert.equal(run.status, 'failed');
  assert.equal(run.error_code, 'naver_dispatch_schedule_failed');
  assert.equal(run.result_json, null);
  assert.ok(run.finished_at);
  assert.equal(await tick(), null);
});
