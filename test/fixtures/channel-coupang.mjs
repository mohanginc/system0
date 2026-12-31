import * as XLSX from 'xlsx';
import { createCoupangClient } from '../../lib/channels/coupang.mjs';

export const date = '2026-12-28';
const receiver = i => ({ name: '가상 고객 ' + i, safeNumber: '0502-1234-567' + i,
  addr1: '서울 강남구 가상로 100', addr2: '10' + i + '호', postCode: '01234' });
const data = result => Response.json({ code: 200, data: result });

// 모의 판매자 서버는 발주 확인 전 수취인과 배송지를 가리고, 송장 등록 후 상세 재조회에서 번호를 제공한다.
export function store({ invoiceResponse, claimResponse } = {}) {
  const sheets = [1, 2].map(i => ({
    shipmentBoxId: JSON.rawJSON('11001100110011000' + i), orderId: 1000 + i, status: 'ACCEPT',
    shipmentType: 'THIRD_PARTY', orderedAt: '2026-12-27T23:00:01', paidAt: '2026-12-27T23:00:02',
    receiver: { name: '***', addr1: '****' }, shippingPrice: 0,
    orderItems: [{ vendorItemId: 2000 + i, sequenceNo: '001', sellerProductName: '가상 쿠션 ' + i,
      sellerProductItemName: '흰색', shippingCount: 1, cancelCount: 0, holdCountForCancel: 0,
      salesPrice: 10000, orderPrice: 10000, discountPrice: 0, coupangDiscount: 0 }],
  }));
  const sent = [], acknowledged = [];
  const accepted = entries => data({ responseCode: 0, responseList: entries.map(entry => ({
    shipmentBoxId: entry.shipmentBoxId, succeed: true, resultCode: 'OK',
  })) });
  const client = createCoupangClient({ vendorId: 'A00123456', accessKey: 'test', secretKey: 'test',
    request: async (url, { method, body }) => {
      const { pathname, searchParams } = new URL(url);
      if (method === 'GET' && pathname.endsWith('/returnRequests')) return claimResponse?.(searchParams) || data([]);
      if (method === 'GET' && pathname.endsWith('/ordersheets')) {
        return data(sheets.filter(sheet => searchParams.has('status')
          ? sheet.status === searchParams.get('status') : pathname.endsWith('/' + sheet.orderId + '/ordersheets')));
      }
      const chosen = sheets.filter(sheet => body.includes(JSON.stringify(sheet.shipmentBoxId)));
      if (method === 'PATCH' && pathname.endsWith('/ordersheets/acknowledgement')) {
        for (const sheet of chosen) {
          acknowledged.push(sheet.orderId);
          Object.assign(sheet, { status: 'INSTRUCT', receiver: receiver(sheet.orderId - 1000) });
        }
        return accepted(chosen);
      }
      if (method === 'POST' && pathname.endsWith('/orders/invoices')) {
        const records = JSON.parse(body).orderSheetInvoiceApplyDtos;
        sent.push(...records);
        const response = invoiceResponse?.(chosen[0], records[0]);
        if (response) return response;
        for (const sheet of chosen) {
          const invoiceNumber = records.find(entry => entry.orderId === sheet.orderId)?.invoiceNumber;
          if (invoiceNumber) Object.assign(sheet, { status: 'DEPARTURE', deliveryCompanyName: '로젠택배', invoiceNumber });
        }
        return accepted(chosen);
      }
      return new Response(null, { status: 400 });
    } });
  return { client, sent, acknowledged, sheets };
}

export function labels(headers, boxes) {
  const book = XLSX.utils.book_new();
  const rows = boxes.map(box => {
    const i = [1, 2].find(n => box.includes(receiver(n).name));
    const address = receiver(i);
    return ['4568000000' + i, box[headers.indexOf('주문번호')], 1, '', 1, '16:00:00',
      address.name, address.safeNumber, address.addr1 + ' ' + address.addr2];
  });
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
    ['운송장번호', '주문번호', '차수', '원송장번호', '발행횟수', '출력시간', '이름', '전화', '주소'], ...rows,
  ]), '주문');
  const body = new FormData();
  body.append('courierFiles', new Blob([XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })]), '로젠 출력완료.xlsx');
  body.append('sourceDate', date);
  body.append('deliveryCompanyCode', 'KGB');
  return body;
}
