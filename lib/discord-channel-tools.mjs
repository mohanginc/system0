import { randomUUID } from 'node:crypto';

export function channelTools({ tool, array, string, positiveId: runId }) {
  const unitIds = array({ type: 'string', pattern: '^[1-9][0-9]*$' });
  const includeCarryover = { type: 'boolean', description: '전체·미완료·이월 조회는 true, 특정 파일이나 한 작업만 지정하면 false' };
  return [
    tool('list_sales_channels', '이 직원에게 허용된 판매처와 API 발주·송장 등록 가능 여부를 조회한다. 스토어별 수집 전에 계정 ID를 확인한다.', {}),
    tool('collect_channel_orders', '쿠팡·네이버 등 지정 판매처의 주문을 수집·저장한다. list_sales_channels에서 확인한 accountIds와 오늘 포함 1~31일을 넣는다. 발주확인까지 명시적으로 요청한 경우만 confirm=true. 조회만 요청하면 수집하지 않는다.', {
      accountIds: array(string), lookbackDays: { type: 'integer', minimum: 1, maximum: 31 }, confirm: { type: 'boolean' },
    }),
    tool('read_channel_invoices', '판매처별 저장 상태, API 전송 가능 여부(eligible), 엑셀 대상(excelEligible), 제외 사유와 보관본을 읽는다. lastDownloadedAt은 등록 완료와 별개다. 외부 조회나 전송은 하지 않는다.', { runId, includeCarryover }),
    tool('check_channel_invoices', '직원이 등록 확인을 요청한 범위를 실시간 조회한다. 이월 건은 carriedOver와 originRunId로 구분한다. 송장 전송·파일 생성 대상에 이월 건을 넣을 때는 직원이 포함을 요청했는지 확인한다.', { runId, includeCarryover }),
    tool('attach_channel_registration_file', '등록용 엑셀 요청 시 한 accountId의 excelEligible=true 중 요청한 id만 unitIds에 넣는다. 네이버 이월 포함 시에도 사용한다. 네이버 excelEligible 필드가 없으면 get_invoice_file 또는 create_invoice_export를 쓴다. 조회·전송은 하지 않는다.', { runId, accountId: string, unitIds }),
    tool('attach_saved_channel_registration_file', '이전 판매처 등록용 엑셀 보관본 그대로를 명시적으로 요청할 때만 쓴다. 해당 작업의 registrationFiles에서 accountId와 fileId를 선택한다. 현재 미등록분이나 지정 주문 엑셀 요청에 대신 쓰지 않는다.', { runId, accountId: string, fileId: runId }),
    tool('preview_channel_dispatch', '실제 API 송장 등록을 요청하면 먼저 조회한 같은 작업의 선택 항목 id만 unitIds에 넣는다. 직원이 확인할 미리보기와 승인 버튼을 만든 뒤 멈춘다. 제외 사유와 미포장을 확인하며 승인 전 발송하지 않는다. 엑셀 요청에는 사용하지 않는다.', { runId, unitIds }),
    tool('reconcile_channel_dispatch', '해당 작업에 남은 송장 전송 미확정 건만 다시 조회한다. 재전송하지 않는다.', { runId }),
  ];
}

const groupPath = runId => '/api/invoice-groups/' + runId;
const validateSelection = (ids, allowed) => {
  if (!ids.length || new Set(ids).size !== ids.length || ids.some(id => !allowed.has(id))) {
    throw new Error('조회한 목록에서 처리할 대상을 중복 없이 선택해 주세요.');
  }
};
const visible = text => String(text || '').replace(/[\p{C}`*_<>@~|]/gu, ' ').trim();

function previewMessage(runId, units, { expiresAt, summary, excluded = [] }) {
  const omitted = new Map(excluded.map(row => [row.id, row.reason]));
  const allowed = units.filter(row => !omitted.has(row.id));
  if (!allowed.length || allowed.some(row => !row.eligible)
      || summary.reduce((total, row) => total + row.units, 0) !== allowed.length) {
    throw new Error('선택한 상품과 등록 가능 목록이 다릅니다. 송장 작업을 다시 확인해 주세요.');
  }
  const lines = [`**판매채널 송장 등록 전 확인** · 송장 작업 #${runId}`,
    ...summary.map(row => `${visible(row.label)} · 주문 ${row.orders}건 · 상품 ${row.units}건 · ${row.boxes}상자 · 미포장 ${row.unpacked}상자`)];
  for (const row of units) {
    const reference = `${visible(row.recipient)}(${visible(row.orderId || row.productOrderId)})`;
    const note = omitted.has(row.id) ? '제외 · ' + visible(omitted.get(row.id))
      : row.trackingNumber + (row.unpacked ? ' · **미포장**' : '');
    lines.push(`- ${row.carriedOver ? '이월 · ' : ''}${visible(row.label)} · ${reference} · ${visible(row.productName)} ${row.quantity}개 · ${note}`);
  }
  for (const [reason, rows] of Map.groupBy(excluded, row => row.reason)) {
    lines.push(`제외 ${rows.length}건 · ${visible(reason)}`);
  }
  lines.push(`아직 전송하지 않았습니다. <t:${Math.floor(Date.parse(expiresAt) / 1000)}:T>까지 아래 버튼을 누르면 표시된 대상만 실제 등록합니다.`);
  const message = lines.join('\n');
  if (message.length > 1550) throw Object.assign(new Error('선택한 항목이 많습니다. 나눠 요청하거나 웹에서 전체 목록을 확인해 주세요.'), { webRunId: runId });
  return message;
}

export function channelHandlers({ api, json, applied, files, checkRun, rememberRun, rememberRecipient, text, mentionedIds, setPreview }) {
  const groups = new Map(), accounts = new Map();
  function readGroup(runId) {
    checkRun(runId);
    const group = groups.get(runId);
    if (!group) throw new Error('해당 송장 작업의 판매처별 등록 대상을 먼저 조회해 주세요.');
    return group;
  }
  async function read(runId, refresh, includeCarryover = false) {
    checkRun(runId);
    const group = await api(groupPath(runId) + (refresh ? '/check' : includeCarryover ? '?includeCarryover=true' : ''),
      refresh ? json('POST', { includeCarryover }) : undefined);
    if (group.id !== runId) throw new Error('송장 작업을 다시 확인해 주세요.');
    groups.set(runId, group);
    rememberRun(runId);
    const units = group.units.map(({ id, accountId, productOrderId, orderId, recipient, productName, quantity, registeredAt, dispatchNumber,
      trackingNumber, boxIds, eligible, excelEligible, excelIssue, lastDownloadedAt, state, reason, unpacked, label, carriedOver, originRunId }) => {
      rememberRecipient(orderId, recipient);
      rememberRecipient(productOrderId, recipient);
      return { id, accountId, label, productOrderId, orderId, productName, quantity, trackingNumber, boxIds, registeredAt, dispatchNumber,
        eligible, excelEligible, excelIssue, lastDownloadedAt, state, reason, unpacked, carriedOver, originRunId,
        ...(recipient && text.includes(recipient) ? { namedInRequest: true } : {}) };
    });
    const last = group.lastSubmission;
    return { runId, units, registrationFiles: group.registrationFiles, pendingSubmissions: group.pendingSubmissions?.length || 0,
      ...(last ? { lastSubmission: { status: last.status, results: last.results } } : {}) };
  }
  return {
    async list_sales_channels() {
      const data = await api('/api/sales-channels');
      accounts.clear();
      for (const { id, label, provider, store, canConfirm, canDispatch } of data.accounts) {
        accounts.set(id, { id, label, provider, store, canConfirm, canDispatch });
      }
      return { accounts: [...accounts.values()] };
    },
    async collect_channel_orders({ accountIds, lookbackDays, confirm }) {
      validateSelection(accountIds, accounts);
      if (lookbackDays > 31) throw new Error('수집 기간은 오늘 포함 1~31일입니다.');
      if (confirm && accountIds.some(id => !accounts.get(id).canConfirm)) throw new Error('발주 확인이 허용된 판매처를 선택해 주세요.');
      const data = await api('/api/order-intake/collections', json('POST', { accountIds, lookbackDays, confirm, requestId: randomUUID() }));
      for (const row of data.results) if (!row.error) {
        applied.push(`${row.label} 수집 ${row.collected}건 · 신규 ${row.newCount}건 · 발주 확인 ${row.confirmed}건 · 보류 ${row.held}건 · 실패 ${row.failed}건`);
      }
      for (const row of data.results) if (row.notice) applied.push(row.label + ' · ' + row.notice);
      const errors = data.results.filter(row => row.error).map(row => row.label + ' · ' + row.error);
      return { results: data.results, webTarget: { page: 'intake' }, ...(errors.length ? { reason: errors.join('\n') } : {}) };
    },
    read_channel_invoices: ({ runId, includeCarryover }) => read(runId, false, includeCarryover),
    check_channel_invoices: ({ runId, includeCarryover }) => read(runId, true, includeCarryover),
    async attach_channel_registration_file({ runId, accountId, unitIds }) {
      if (files.length >= 3) throw new Error('한 요청의 파일은 3개까지 받을 수 있습니다.');
      const group = readGroup(runId);
      const named = group.units.filter(unit => [unit.orderId, unit.productOrderId, unit.trackingNumber].some(id => mentionedIds.has(id)));
      const selected = (named.length ? named : group.units).filter(unit => unit.accountId === accountId && unitIds.includes(unit.id));
      validateSelection(unitIds, new Set(selected.map(unit => unit.id)));
      const blocked = selected.find(unit => !unit.excelEligible);
      if (blocked) throw new Error(blocked.excelIssue || blocked.reason || '해당 판매처의 미등록 송장을 먼저 확인해 주세요.');
      const file = await api(groupPath(runId) + '/registration-file', {
        ...json('POST', { accountId, unitIds, version: group.version }), binary: true, fallbackName: '판매채널_송장등록.xlsx',
      });
      files.push(file);
      applied.push(`${visible(selected[0].label)} 등록용 엑셀 첨부 · 송장 작업 #${runId} · 상품주문 ${unitIds.length}건`);
      return { runId, accountId, name: file.name, attached: true, includedCount: unitIds.length };
    },
    async attach_saved_channel_registration_file({ runId, accountId, fileId }) {
      if (files.length >= 3) throw new Error('한 요청의 파일은 3개까지 받을 수 있습니다.');
      const saved = readGroup(runId).registrationFiles?.find(entry => entry.id === fileId && entry.accountId === accountId);
      if (!saved) throw new Error('해당 판매처의 보관 엑셀을 다시 확인해 주세요.');
      const file = await api(groupPath(runId) + '/registration-files/' + saved.id, { binary: true, fallbackName: saved.filename });
      files.push(file);
      applied.push(`보관 엑셀 첨부 · 송장 작업 #${runId} · ${visible(file.name)}`);
      return { runId, accountId, name: file.name, attached: true, includedCount: saved.count };
    },
    async preview_channel_dispatch({ runId, unitIds }) {
      const group = readGroup(runId);
      const byId = new Map(group.units.map(unit => [unit.id, unit]));
      validateSelection(unitIds, byId);
      const preview = await api(groupPath(runId) + '/dispatch-preview', json('POST', { version: group.version, unitIds }));
      if (!preview.approvalId) return { webRunId: runId, reason: preview.excluded?.map(row => row.reason).join(' · ') || '등록할 수 있는 상품이 없습니다.' };
      setPreview({ runId, approvalId: preview.approvalId }, previewMessage(runId, unitIds.map(id => byId.get(id)), preview));
      return { confirmationRequired: true };
    },
    async reconcile_channel_dispatch({ runId }) {
      checkRun(runId);
      const group = groups.get(runId);
      if (!group) throw new Error('해당 작업에서 최근 전송 결과를 먼저 확인해 주세요.');
      const jobs = group.pendingSubmissions || (group.lastSubmission?.status === 'pending' ? [group.lastSubmission] : []);
      const checked = [];
      for (const job of jobs) {
        const { status, results } = await api('/api/dispatch-submissions/' + encodeURIComponent(job.id) + '/reconcile', json('POST', {}));
        checked.push({ status, results });
      }
      groups.delete(runId);
      return { checked };
    },
  };
}
