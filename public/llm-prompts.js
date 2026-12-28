'use strict';
(() => {
  const source = { web: '웹', discord: '디스코드', schedule: '예약 작업', internal: '내부 작업' };
  const policy = { agent: '대화·도구', fields: '일반 입력', address_only: '주소 검사 허용' };
  const result = { succeeded: '성공', failed: '실패', blocked: '전송 차단', unfinished: '종료 미확인' };
  const reason = { missing_guard: '가드레일 기록 누락', missing_prompt: '전송 기록 누락', phone: '전화번호 노출 의심',
    access_code: '출입번호 노출 의심', address: '주소 노출 의심', credential_redacted: '로그에서 인증 정보 가림' };
  const stages = { guard: '입력 검사', client: '연결 준비', provider: '모델 호출', validation: '응답 검사', record: '결과 기록' };
  const dialog = $('prompt-dialog'), body = $('prompt-body'), date = $('prompt-date');
  const all = $('prompt-all'), issues = $('prompt-issues'), controls = all.parentElement;
  const titles = new Map();
  const title = r => titles.get(r.purposeCode) || r.purposeCode;
  const route = r => r.api || r.job || r.action || '내부 호출';
  const time = iso => iso ? iso.slice(11, 19) : '—';
  const check = r => r.flags.length > 0 || r.status !== 'succeeded';
  const flags = r => r.flags.map(flag => reason[flag] || flag).join(' · ');
  const guard = r => policy[r.guard?.policy] || (r.sendingAt ? '기록 없음' : '전송 전');
  const failure = r => [stages[r.failedAt], r.httpStatus].filter(Boolean).join(' · ');
  let rows = [], limit = 50, selectedDay, listController, detailController;

  function add(parent, tag, text, className) {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (className) node.className = className;
    parent.append(node);
    return node;
  }
  function note(text = '', error = false) {
    $('prompt-note').textContent = text;
    $('prompt-note').hidden = !text;
    $('prompt-note').classList.toggle('log-error', error);
  }
  function render(reset = true) {
    if (reset) limit = 50;
    const channel = $('prompt-source').value, query = $('prompt-search').value.trim().toLowerCase();
    const matched = rows.filter(r => (!channel || r.source === channel) && (!query ||
      [title(r), route(r), r.model, r.callId, '#' + r.callId, r.requestId, r.traceId, r.providerRequestId, flags(r)]
        .some(v => v && String(v).toLowerCase().includes(query))));
    const review = matched.filter(check);
    const visible = issues.getAttribute('aria-pressed') === 'true' ? review : matched;
    all.querySelector('span').textContent = count(matched.length);
    issues.querySelector('span').textContent = count(review.length);
    $('prompt-list').hidden = !visible.length;
    note(visible.length ? '' : !rows.length ? '이 날짜에 기록된 프롬프트가 없습니다.'
      : !matched.length ? '조건에 맞는 호출이 없습니다.' : '점검이 필요한 호출이 없습니다.');
    const list = $('prompt-rows');
    list.replaceChildren();
    for (const r of visible.slice(0, limit)) {
      const row = add(list, 'li', null, 'prompt-grid');
      const when = add(row, 'div', time(r.sendingAt || r.startedAt), 'log-time');
      add(when, 'small', '#' + r.callId);
      const task = add(row, 'div', null, 'log-task');
      add(task, 'strong', title(r));
      add(task, 'small', route(r));
      const channel = add(row, 'div', source[r.source] || r.source, 'log-source');
      add(channel, 'small', r.model);
      const checks = add(row, 'div', null, 'log-guard');
      add(checks, 'span', r.flags.length ? '점검 필요' : guard(r), r.flags.length ? 'log-badge alert' : '');
      if (r.flags.length) add(checks, 'small', flags(r), 'log-error');
      else if (r.maskMarkers) add(checks, 'small', '마스킹 표시 ' + count(r.maskMarkers) + '개');
      const state = add(row, 'div', null, 'log-result');
      add(state, 'span', result[r.status], 'log-badge ' + r.status);
      if (r.failedAt) add(state, 'small', failure(r));
      const button = add(row, 'button', '상세 보기');
      button.type = 'button';
      button.setAttribute('aria-label', '호출 ' + r.callId + ' 상세 보기');
      button.onclick = () => openDetail(r);
    }
    $('prompt-more').hidden = visible.length <= limit;
    $('prompt-count').textContent = count(visible.length) + '건 중 ' + count(list.childElementCount) + '건 표시';
  }

  function showDetail(r) {
    body.replaceChildren();
    const header = add(body, 'div', null, 'log-intro');
    add(header, 'span', result[r.status], 'log-badge ' + r.status);
    add(header, 'strong', title(r));
    add(header, 'span', [source[r.source], route(r)].join(' · '));
    if (r.flags.length) add(body, 'p', flags(r), 'log-warning');
    if (r.guard?.policy === 'address_only') add(body, 'p', '주소 검사를 위해 배송지 원문 전송이 허용된 호출입니다.', 'log-warning');
    const dl = add(body, 'dl');
    const item = (name, value) => {
      if (value == null || value === '') return;
      add(dl, 'dt', name);
      add(dl, 'dd', value);
    };
    item('호출 시각', (r.sendingAt || r.startedAt).slice(0, 19).replace('T', ' ') + ' KST');
    item('가드레일', guard(r) + (r.guard ? ' v' + r.guard.version : ''));
    item('모델', r.responseModel || r.model);
    item('소요 시간', r.elapsedMs == null ? null : count(r.elapsedMs) + ' ms');
    item(r.status === 'blocked' ? '차단 단계' : '실패 단계', failure(r));
    if (r.inputTokens != null) item('토큰', '입력 ' + count(r.inputTokens) + ' · 출력 ' + count(r.outputTokens));
    if (r.prompt) {
      item('마스킹 표시', count(r.maskMarkers) + '개');
      item('도구 결과', count(r.toolResults) + '건');
      add(body, 'h3', '전송 프롬프트');
      const section = (name, value, open = false) => {
        if (value == null) return;
        const details = add(body, 'details');
        details.open = open;
        add(details, 'summary', name);
        // Format only lossless JSON. Keep text, identifiers and long numbers intact.
        if (typeof value === 'string' && /^[\[{]/.test(value)) {
          try {
            const parsed = JSON.parse(value);
            if (JSON.stringify(parsed) === value) value = parsed;
          } catch { /* 일반 텍스트 */ }
        }
        add(details, 'pre', typeof value === 'string' ? value : JSON.stringify(value, null, 2));
      };
      const { input, instructions, tools, text } = r.prompt;
      section('입력 · 대화 및 도구 결과', input, true);
      section('실행 지침', instructions);
      section('도구 정의', tools);
      section('응답 형식', text);
    } else {
      add(body, 'p', ['guard', 'client'].includes(r.failedAt) ? '모델 전송 전에 중단되어 저장된 본문이 없습니다.' : '전송 본문을 확인할 수 없습니다.');
    }
    const trace = add(body, 'details');
    add(trace, 'summary', '호출 식별 정보');
    const ids = add(trace, 'dl');
    for (const [label, key] of [['요청 ID', 'requestId'], ['추적 ID', 'traceId'], ['호출 ID', 'attemptId'],
      ['제공자 요청 ID', 'providerRequestId'], ['업무 코드', 'purposeCode'], ['작업', 'action'], ['묶음 번호', 'batchId']]) {
      if (r[key] != null) { add(ids, 'dt', label); add(ids, 'dd', r[key]); }
    }
  }
  async function read(path, controller) {
    const response = await fetch('/api/llm/prompts' + path + '?date=' + selectedDay,
      { cache: 'no-store', signal: controller.signal });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '로그를 조회하지 못했습니다.');
    return data;
  }
  async function openDetail(row) {
    const controller = detailController = new AbortController();
    $('prompt-title').textContent = '호출 #' + row.callId;
    body.textContent = '로그를 조회하고 있습니다.';
    dialog.showModal();
    try {
      const { record } = await read('/' + encodeURIComponent(row.attemptId), controller);
      if (!controller.signal.aborted && dialog.open) showDetail(record);
    } catch (error) {
      if (!controller.signal.aborted) body.textContent = error.message;
    }
  }
  function clearDetail() {
    detailController?.abort();
    body.replaceChildren();
  }
  function switchFilter(active) {
    for (const button of [all, issues]) button.setAttribute('aria-pressed', String(button === active));
    render();
  }
  async function load() {
    listController?.abort();
    const controller = listController = new AbortController();
    selectedDay = date.value;
    rows = [];
    $('prompt-list').hidden = controls.hidden = true;
    $('prompt-rows').replaceChildren();
    if (!date.checkValidity()) return note('최근 7일 안의 날짜를 선택해 주세요.', true);
    note('로그를 조회하고 있습니다.');
    try {
      const data = await read('', controller);
      if (controller.signal.aborted) return;
      if (!data.enabled) return note('이 서버에서는 DB 암호화가 꺼져 있어 프롬프트를 기록하지 않습니다.');
      rows = data.records.sort((a, b) => Number(check(b)) - Number(check(a)) || b.callId - a.callId);
      controls.hidden = false;
      render();
    } catch (error) {
      if (!controller.signal.aborted) note(error.message, true);
    }
  }
  async function view() {
    const prompts = location.hash === '#prompts';
    $('usage-panel').hidden = prompts;
    $('prompt-panel').hidden = !prompts;
    $(prompts ? 'usage-link' : 'prompt-link').removeAttribute('aria-current');
    $(prompts ? 'prompt-link' : 'usage-link').setAttribute('aria-current', 'page');
    if (!prompts) {
      listController?.abort();
      dialog.close();
      return;
    }
    date.max = workDate();
    date.min = workDate(Date.now() - 6 * 86400000);
    if (!date.value || date.value < date.min) date.value = date.max;
    if (!titles.size) {
      try {
        const { purposes } = await usagePurposes;
        for (const item of purposes) titles.set(item.code, item.name);
      } catch { /* 업무 코드로도 조회할 수 있습니다. */ }
    }
    if (!$('prompt-panel').hidden) await load();
  }
  $('prompt-filters').onsubmit = e => { e.preventDefault(); load(); };
  date.onchange = load;
  $('prompt-source').onchange = $('prompt-search').oninput = () => { if (!controls.hidden) render(); };
  $('prompt-more').onclick = () => { limit += 50; render(false); };
  all.onclick = () => switchFilter(all);
  issues.onclick = () => switchFilter(issues);
  $('prompt-close').onclick = () => dialog.close();
  dialog.onclose = clearDetail;
  window.addEventListener('pagehide', () => { dialog.close(); clearDetail(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) dialog.close(); });
  window.addEventListener('hashchange', view);
  view();
})();
