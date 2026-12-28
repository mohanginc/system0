(async () => {
  const pages = [
    ['/', '주문 수집 및 관리'],
    ['/shipping-board.html', '출고 보드'],
    ['/invoices.html', '송장 처리'],
    ['/product-names', '상품명 정리'],
    ['/products.html', '상품·바코드'],
    ['/settlement.html', '판매 정산'],
    ['/llm-usage.html', 'AI 호출 내역'],
  ];
  const loggedOut = () => location.replace('/login');
  const originalFetch = window.fetch;
  window.fetch = async (...args) => {
    const response = await originalFetch(...args);
    if (response.status === 401 && response.url.startsWith(location.origin + '/api/')) loggedOut();
    return response;
  };
  async function session() {
    const response = await fetch('/api/auth/me', { cache: 'no-store' });
    if (!response.ok) throw new Error('로그인이 필요합니다.');
    return (await response.json()).user;
  }
  function accountMenu(user) {
    const menu = document.createElement('details');
    menu.className = 'user-menu';
    menu.innerHTML = `<summary id="account-menu"></summary><div class="user-actions">
      <fieldset class="theme-picker">
        <legend>화면 테마</legend>
        <div>
          <label><input type="radio" name="theme" value="light">
            <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/></svg>라이트</label>
          <label><input type="radio" name="theme" value="dark">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.8 13.7A9 9 0 0 1 10.3 3.2a9 9 0 1 0 10.5 10.5Z"/></svg>다크</label>
          <label title="시스템 설정 따르기"><input type="radio" name="theme" value="system" aria-label="시스템 설정 따르기">
            <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="4" width="20" height="13" rx="2"/><path d="M12 17v3m-4 0h8"/></svg>시스템</label>
        </div>
      </fieldset>
      <a href="/accounts.html">계정 관리</a>
      <button id="password-edit" type="button">비밀번호 변경</button>
      <button id="logout" type="button">로그아웃</button>
    </div>`;
    menu.querySelector('summary').textContent = user.name;
    attachThemePicker(menu.querySelector('.theme-picker'));
    if (user.role !== 'admin') menu.querySelector('a').remove();
    document.addEventListener('click', event => { if (!menu.contains(event.target)) menu.open = false; });
    document.addEventListener('keydown', event => { if (event.key === 'Escape') menu.open = false; });
    menu.querySelector('#logout').onclick = async () => {
      try {
        const result = await fetch('/api/auth/logout', { method: 'POST' });
        if (result.ok) return loggedOut();
      } catch { /* 재시도 안내 */ }
      alert('로그아웃하지 못했습니다. 다시 시도해 주세요.');
    };
    menu.querySelector('#password-edit').onclick = () => {
      menu.open = false;
      const dialog = document.createElement('dialog');
      dialog.className = 'user-password';
      dialog.innerHTML = `<form><h2>비밀번호 변경</h2>
        <label>현재 비밀번호<input type="password" name="currentPassword" required autocomplete="current-password"></label>
        <label>새 비밀번호<input type="password" name="password" required placeholder="12~128자" autocomplete="new-password"></label>
        <label>새 비밀번호 확인<input type="password" name="confirmation" required autocomplete="new-password"></label>
        <span role="alert"></span><footer><button type="button">취소</button><button type="submit" class="primary">변경</button></footer></form>`;
      document.body.append(dialog);
      dialog.addEventListener('close', () => dialog.remove());
      dialog.querySelector('button').onclick = () => dialog.close();
      dialog.querySelector('form').onsubmit = async event => {
        event.preventDefault();
        const { currentPassword, password, confirmation } = Object.fromEntries(new FormData(event.target));
        const error = dialog.querySelector('[role=alert]'), submit = dialog.querySelector('[type=submit]');
        if (password !== confirmation) { error.textContent = '새 비밀번호가 일치하지 않습니다.'; return; }
        submit.disabled = true;
        try {
          const response = await fetch('/api/auth/password', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ currentPassword, password }) });
          if (!response.ok) { error.textContent = (await response.json()).error; return; }
          dialog.close();
          alert('비밀번호를 변경했습니다. 다른 기기에서는 다시 로그인해 주세요.');
        } catch { error.textContent = '비밀번호를 변경하지 못했습니다. 다시 시도해 주세요.'; }
        finally { submit.disabled = false; }
      };
      dialog.showModal();
    };
    return menu;
  }
  const user = await session();
  document.documentElement.dataset.role = user?.role || 'admin';
  const exchangeReport = document.getElementById('exchange-settlement-button');
  if (exchangeReport && user?.role !== 'staff') exchangeReport.hidden = false;
  const restricted = ['/settlement.html', '/llm-usage.html'];
  const allowed = pages.filter(([href]) => user?.role !== 'staff' || !restricted.includes(href));
  window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
  document.addEventListener('visibilitychange', async () => {
    if (!document.hidden && user && (await session())?.id !== user.id) location.reload();
  });
  const { pathname, search } = window.location;
  const productReview = pathname === '/index.html' || (pathname === '/' && new URLSearchParams(search).has('batch'));
  const orderIntake = ['/order-intake.html', '/order-packing.html'].includes(pathname);
  const current = productReview ? '/product-names' : orderIntake ? '/' : pathname;
  for (const nav of document.querySelectorAll('.app-nav')) {
    nav.replaceChildren(...allowed.map(([href, title]) => {
      const link = document.createElement('a');
      link.href = href; link.textContent = title;
      if (href === current) link.setAttribute('aria-current', 'page');
      return link;
    }));
    if (user) nav.append(accountMenu(user));
  }
})();
