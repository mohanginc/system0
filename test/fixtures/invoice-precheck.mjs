import { invoiceDetail, refreshInvoiceStatus } from '../../lib/invoices.mjs';

export async function checkPendingInvoiceOrders(db, id) {
  const items = new Map(invoiceDetail(db, id).items.map(item => [item.productOrderId, item]));
  return refreshInvoiceStatus(db, id, {
    queryProductOrders: async ids => ids.map(productOrderId => {
      const item = items.get(productOrderId);
      return { productOrderId, orderId: item.orderId, status: 'PAYED', remainQuantity: item.quantity,
        recipient: item.recipient, phone: item.phone, address: item.address, detailAddress: '',
        trackingNumber: '', deliveryCompanyCode: '' };
    }),
  });
}
