export function createNaverDispatchSchedule(db, { runPending, canRun = () => true, now = () => new Date() }) {
  const claim = db.prepare(`INSERT INTO naver_dispatch_schedule_runs (work_date, started_at, status)
    VALUES (?, ?, 'running') ON CONFLICT(work_date) DO NOTHING`);
  const finish = db.prepare(`UPDATE naver_dispatch_schedule_runs SET finished_at = ?, status = ?, result_json = ?, error_code = ?
    WHERE work_date = ?`);

  return async function tick() {
    const startedAt = now();
    const koreanTime = new Date(startedAt.getTime() + 9 * 60 * 60 * 1000).toISOString();
    if (koreanTime.slice(11, 16) !== '23:55' || !canRun()) return null;
    const workDate = koreanTime.slice(0, 10);
    if (!claim.run(workDate, startedAt.toISOString()).changes) return null;

    try {
      const result = await runPending(workDate);
      finish.run(now().toISOString(), 'succeeded', JSON.stringify(result), null, workDate);
      return result;
    } catch {
      finish.run(now().toISOString(), 'failed', null, 'naver_dispatch_schedule_failed', workDate);
      throw new Error('예약된 네이버 출고 확인을 마치지 못했습니다.');
    }
  };
}
