(() => {
  const setup = location.pathname === '/setup';
  const form = document.getElementById('login-form');
  const submit = document.getElementById('submit');
  const error = document.getElementById('error');
  const fields = form.elements;
  if (setup) {
    document.title = '최초 관리자 계정 생성 · system0';
    document.getElementById('title').textContent = '최초 관리자 계정 생성';
    submit.textContent = '관리자 계정 생성';
    for (const field of form.querySelectorAll('.setup-field')) field.hidden = false;
    for (const input of form.querySelectorAll('input:disabled')) input.disabled = false;
    fields.password.autocomplete = 'new-password';
  }
  form.hidden = false;

  function invalid(input, message) {
    error.textContent = message;
    input.focus();
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const username = fields.username.value.trim(), password = fields.password.value;
    const body = { username, password };
    if (setup) {
      body.name = fields.name.value.trim();
      body.token = fields.token.value.trim();
      if (!body.name || [...body.name].length > 50) return invalid(fields.name, '이름은 1~50자로 입력해 주세요.');
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{2,39}$/.test(username)) return invalid(fields.username, '아이디 형식을 확인해 주세요.');
      const length = [...password].length;
      if (length < 12 || length > 128) return invalid(fields.password, '비밀번호는 12~128자로 입력해 주세요.');
      if (password !== fields.confirmation.value) return invalid(fields.confirmation, '비밀번호가 일치하지 않습니다.');
      if (!body.token) return invalid(fields.token, '일회용 설정 코드를 입력해 주세요.');
    }
    submit.disabled = true;
    error.textContent = '';
    try {
      const response = await fetch(setup ? '/api/auth/setup' : '/api/auth/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), redirect: 'error',
      });
      const result = await response.json();
      if (!response.ok || !result.user) {
        error.textContent = result.error || '입력한 정보를 확인해 주세요.';
        return;
      }
      form.reset();
      // 디스코드에서 열었던 송장 작업 등 같은 사이트의 업무 화면으로 돌아간다.
      const next = new URLSearchParams(location.hash.slice(1)).get('next') || '/';
      location.replace(!setup && /^\/(?:[\w-]+\.html|product-names)?(?:\?|$)/.test(next) ? next : '/');
    } catch {
      error.textContent = '서버에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요.';
    } finally {
      submit.disabled = false;
    }
  });
})();
