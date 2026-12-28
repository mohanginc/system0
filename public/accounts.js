(() => {
  const $ = id => document.getElementById(id);
  const dialog = $('account-dialog'), createForm = $('account-form');
  let currentUserId;

  function message(text, error = false) {
    const node = $('account-message');
    node.classList.toggle('error', error);
    node.textContent = text;
    node.hidden = !text;
  }

  async function request(path = '', method = 'GET', body) {
    const response = await fetch('/api/accounts' + path, {
      method, cache: 'no-store', signal: AbortSignal.timeout(30000),
      headers: body ? { 'Content-Type': 'application/json' } : {}, body: JSON.stringify(body),
    });
    if (response.status === 401) location.replace('/login');
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || '계정 요청을 처리하지 못했습니다.');
    return result;
  }

  function accountRow(user) {
    const row = $('account-row').content.firstElementChild.cloneNode(true);
    row.querySelector('strong').textContent = user.name;
    row.querySelector('small').textContent = user.username + (user.id === currentUserId ? ' · 내 계정' : '');
    row.cells[1].textContent = user.role === 'admin' ? '관리자' : '직원';
    const status = row.querySelector('.account-status');
    status.textContent = user.active ? '사용 중' : '중지됨';
    status.classList.toggle('inactive', !user.active);

    const account = `${user.name}(${user.username})`;
    const links = row.querySelector('.discord-links');
    for (const { discordId, label } of user.discordLinks) {
      const item = document.createElement('li'), identity = document.createElement('span');
      identity.textContent = label ? `${discordId} · ${label}` : discordId;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '해제';
      remove.setAttribute('aria-label', `${account} 디스코드 ${identity.textContent} 연결 해제`);
      remove.addEventListener('click', () => {
        if (confirm(`${account}에서 디스코드 ${identity.textContent} 연결을 해제할까요?`)) {
          update({ removeDiscord: discordId }, '디스코드 연결을 해제했습니다.');
        }
      });
      item.append(identity, remove);
      links.append(item);
    }
    const form = row.querySelector('.discord-form'), save = form.querySelector('button');
    const { discordId, label } = form.elements;
    discordId.setAttribute('aria-label', `${account} 디스코드 사용자 ID`);
    label.setAttribute('aria-label', `${account} 디스코드 표시명 (선택)`);
    function refreshSave() {
      save.disabled = !discordId.value;
    }
    discordId.addEventListener('input', refreshSave);

    async function update(change, resultText) {
      const controls = row.querySelectorAll('button, input');
      for (const control of controls) control.disabled = true;
      try {
        const { user: updated } = await request('/' + user.id, 'PATCH', change);
        row.replaceWith(accountRow(updated));
        message(`${updated.name}(${updated.username}) ${resultText}`);
      } catch (error) {
        for (const control of controls) control.disabled = false;
        refreshSave();
        message(error.message, true);
      }
    }

    form.addEventListener('submit', event => {
      event.preventDefault();
      if (save.disabled) return;
      update({ addDiscord: { discordId: discordId.value, label: label.value.trim() } }, '디스코드 계정을 연결했습니다.');
    });
    if (user.role === 'staff') {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = user.active ? '사용 중지' : '다시 활성화';
      button.addEventListener('click', () => {
        const action = user.active ? '중지할까요? 로그인 중인 세션이 종료됩니다.' : '다시 활성화할까요?';
        if (confirm(`${user.name}(${user.username}) 계정을 ${action}`)) {
          update({ active: !user.active }, user.active ? '계정 사용을 중지했습니다.' : '계정을 다시 활성화했습니다.');
        }
      });
      row.cells[4].append(button);
    }
    return row;
  }

  function addRow(user) {
    $('account-rows').append(accountRow(user));
    $('account-count').textContent = $('account-rows').rows.length + '명';
  }

  $('new-account').addEventListener('click', () => dialog.showModal());
  $('cancel-account').addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', event => { if ($('create-account').disabled) event.preventDefault(); });
  dialog.addEventListener('close', () => {
    createForm.reset();
    $('account-error').hidden = true;
  });
  createForm.addEventListener('submit', async event => {
    event.preventDefault();
    if ($('create-account').disabled) return;
    const { name, username, password, discordId } = Object.fromEntries(new FormData(createForm));
    const controls = createForm.querySelectorAll('input, button');
    try {
      if (!name.trim() || [...name.trim()].length > 50) throw new Error('이름을 1~50자로 입력해 주세요.');
      if ([...password].length < 12 || [...password].length > 128) throw new Error('비밀번호를 12~128자로 입력해 주세요.');
      if (password !== $('account-confirm').value) throw new Error('비밀번호가 일치하지 않습니다.');
      for (const control of controls) control.disabled = true;
      const { user } = await request('', 'POST', { name: name.trim(), username, password, discordId });
      dialog.close();
      addRow(user);
      message(`${user.name}(${user.username}) 직원 계정을 만들었습니다.`);
    } catch (error) {
      $('account-error').textContent = error.message;
      $('account-error').hidden = false;
    } finally {
      for (const control of controls) control.disabled = false;
    }
  });

  request().then(data => {
    currentUserId = data.currentUserId;
    for (const id of data.discordUserIds) $('discord-ids').append(new Option(id, id));
    data.users.forEach(addRow);
    $('new-account').disabled = false;
  }).catch(error => message(error.message, true));
})();
