const $ = id => document.getElementById(id);
const labels = { naver: '네이버', coupang: '쿠팡', manual: '수동주문' };
const number = value => value.toLocaleString('ko-KR');
const koreaToday = () => new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
const fields = [
  ['orderCount', '주문 수', '건'], ['quantity', '판매 수량', '개'],
  ['productAmount', '할인 전 상품금액'], ['discountAmount', '상품 할인액'],
  ['sellerDiscountAmount', '판매자 부담 할인액'],
  ['paymentAmount', '결제·입금액', '', 'payment'], ['shippingIncome', '고객 배송비 (몰)'],
  ['salesAmount', '총 판매금액', '', 'sales'],
  ['commission', '판매·결제 수수료'], ['expectedSettlementAmount', '정산예정액', '', 'sales'],
  ['boxCount', '등록 상자', '개'], ['shippingCost', '로젠 예상 운임'], ['productCost', '상품 원가'],
];
let products = [], request = 0, savedRate = null;

function cell(row, text, tag = 'td') {
  const node = document.createElement(tag);
  if (tag === 'th') node.scope = 'row';
  if (text == null) node.className = 'unknown';
  node.textContent = text ?? '—';
  row.append(node);
}

function renderProducts() {
  const channel = $('channel').value;
  const search = $('search').value.trim().toLowerCase().replaceAll(/\s/g, '');
  const rows = products.filter(product => (!channel || product.provider === channel)
    && (product.name + (product.barcode ?? '')).toLowerCase().replaceAll(/\s/g, '').includes(search));
  $('items').replaceChildren(...rows.map(product => {
    const row = document.createElement('tr');
    cell(row, labels[product.provider]);
    cell(row, product.name);
    cell(row, product.barcode);
    cell(row, number(product.quantity) + '개');
    for (const key of ['paymentAmount', 'productCost']) {
      cell(row, product[key] == null ? null : number(product[key]) + '원');
    }
    return row;
  }));
  $('count').textContent = number(rows.length) + '행';
  $('empty').hidden = rows.length > 0;
}

function render({ startDate, endDate, coupangCommissionRate, total, channels, reviews, products: items }) {
  savedRate = coupangCommissionRate;
  $('rate-button').textContent = savedRate == null ? '쿠팡 수수료율 설정' : '쿠팡 수수료율 ' + savedRate + '%';
  $('scope').textContent = startDate + ' ~ ' + endDate + ' · 출고일 기준';
  $('totals').replaceChildren(...fields.map(([key, label, unit = '', style = '']) => {
    const row = document.createElement('tr');
    row.className = style;
    cell(row, label, 'th');
    for (const summary of [channels.naver, channels.coupang, channels.manual, total]) {
      cell(row, summary[key] == null ? null : number(summary[key]) + unit);
    }
    return row;
  }));
  const notes = [];
  if (total.excludedCount) notes.push('취소·반품 등 제외 ' + number(total.excludedCount) + '건');
  if (total.missingCostQuantity) notes.push('원가 미등록 ' + number(total.missingCostQuantity) + '개');
  if (total.shippingIncome == null) notes.push('몰 배송비 확인 필요');
  if (total.missingPaymentCount) {
    notes.push('결제액 누락 ' + number(total.missingPaymentCount) + '건 제외 소계 ' + number(total.knownPaymentAmount) + '원');
  }
  $('coverage').textContent = notes.join(' · ');
  $('review').hidden = !reviews.length;
  $('review-title').textContent = '확인 필요 ' + number(reviews.length) + '건';
  $('review-items').replaceChildren(...reviews.map(item => {
    const li = document.createElement('li');
    li.textContent = [item.date, labels[item.provider], item.name, item.reason].join(' · ');
    const link = document.createElement('a');
    link.href = '/?' + new URLSearchParams({ orderNumber: item.productOrderId });
    link.target = '_blank';
    link.rel = 'noopener';
    link.textContent = '주문 보기 ↗';
    link.setAttribute('aria-label', '주문 보기 · ' + item.productOrderId + ' (새 탭)');
    li.append(' ', link);
    return li;
  }));
  products = items;
  renderProducts();
  $('report').hidden = false;
}

async function loadReport() {
  const version = ++request;
  const query = new URLSearchParams({ startDate: $('start').value, endDate: $('end').value });
  $('report').hidden = true;
  $('message').hidden = false;
  $('message').textContent = '조회 중…';
  try {
    const response = await fetch('/api/settlement?' + query, { cache: 'no-store' });
    const data = await response.json();
    if (version !== request) return;
    if (!response.ok) throw new Error(data.error || '판매 정산을 조회하지 못했습니다.');
    render(data);
    $('message').hidden = true;
    const today = data.startDate === data.endDate && data.startDate === koreaToday();
    history.replaceState(null, '', today ? location.pathname : '?' + query);
  } catch (error) {
    if (version === request) $('message').textContent = error.message;
  }
}

const dialog = $('rate-dialog');
$('rate-button').addEventListener('click', () => {
  $('rate').value = savedRate ?? '';
  $('rate-error').hidden = true;
  $('reset-rate').hidden = savedRate == null;
  dialog.showModal();
});
$('close-rate').addEventListener('click', () => dialog.close());
$('rate-form').addEventListener('submit', event => {
  event.preventDefault();
  saveRate($('rate').valueAsNumber);
});
$('reset-rate').addEventListener('click', () => saveRate(null));

async function saveRate(rate) {
  const buttons = dialog.querySelectorAll('button');
  for (const button of buttons) button.disabled = true;
  try {
    const response = await fetch('/api/settlement/coupang-commission', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rate, expected: savedRate }),
    });
    const result = await response.json();
    if (!response.ok) {
      if (response.status === 409) {
        dialog.close();
        await loadReport();
        $('message').textContent = '쿠팡 수수료율이 변경되어 최신 값을 불러왔습니다. 확인 후 다시 설정해 주세요.';
        $('message').hidden = false;
        return;
      }
      throw new Error(result.error || '수수료율을 저장하지 못했습니다.');
    }
    dialog.close();
    await loadReport();
  } catch (error) {
    $('rate-error').textContent = error.message;
    $('rate-error').hidden = false;
  } finally {
    for (const button of buttons) button.disabled = false;
  }
}

function preset(range) {
  const today = koreaToday(), month = today.slice(0, 8) + '01';
  const last = new Date(Date.parse(month) - 86400000).toISOString().slice(0, 10);
  $('start').value = range === 'today' ? today : range === 'last' ? last.slice(0, 8) + '01' : month;
  $('end').value = range === 'last' ? last : today;
}

$('period').addEventListener('submit', event => { event.preventDefault(); loadReport(); });
for (const button of document.querySelectorAll('[data-range]')) {
  button.addEventListener('click', () => { preset(button.dataset.range); loadReport(); });
}
$('mobile-channel').addEventListener('change', event => { $('summary').dataset.channel = event.target.value; });
$('channel').addEventListener('change', renderProducts);
$('search').addEventListener('input', renderProducts);
const params = new URLSearchParams(location.search);
if (params.has('startDate') || params.has('endDate')) {
  $('start').value = params.get('startDate') || '';
  $('end').value = params.get('endDate') || '';
} else preset('today');
loadReport();
