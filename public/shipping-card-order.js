const priorityTitles = ['완전밀착', '양손프리'];

function titlePriority(group) {
  if (group.unprepared || group.needsAttention) return priorityTitles.length + 1;
  const index = priorityTitles.findIndex(title => group.name.includes(title));
  return index < 0 ? priorityTitles.length : index;
}

export function sortShippingCards(groups) {
  return groups.map(group => ({
    group, priority: titlePriority(group), quantity: group.count ?? registeredCardState(group).quantity,
  })).sort((a, b) => a.priority - b.priority || b.quantity - a.quantity
    || a.group.name.localeCompare(b.group.name, 'ko'))
    .map(entry => entry.group);
}

export const registeredTotal = entry => entry?.totalBoxCount ?? entry?.boxCount ?? 0;

export function registeredCardState(group) {
  const total = registeredTotal(group);
  const hasReadyStock = group.boxCount > 0 && group.readyStock != null;
  const hasAdditionalProduction = group.additionalProduction > 0;
  const showPackingQuantity = hasReadyStock || hasAdditionalProduction;
  const awaiting = group.awaitingConfirmationBoxCount > 0 && !group.boxCount && !hasAdditionalProduction;
  const complete = !group.invoiceUnpackedBoxCount && !hasAdditionalProduction
    && group.completedBoxCount > 0 && group.completedBoxCount === total;
  const mixedFinished = !hasAdditionalProduction && group.boxCount === 0 && !group.heldBoxCount
    && group.canceledBoxCount > 0 && group.canceledBoxCount < total
    && group.shipments.every(shipment => shipment.completedAt || shipment.dispatchState === 'canceled');
  const completedDispatch = complete || mixedFinished;
  const completedCount = mixedFinished ? total - group.canceledBoxCount : group.completedBoxCount;
  const held = !awaiting && !showPackingQuantity && !group.boxCount && group.heldBoxCount > 0
    && group.shipments.some(row => row.partialCancellation);
  const quantity = held ? group.heldBoxCount : awaiting ? group.awaitingConfirmationBoxCount : showPackingQuantity ? group.packingBoxCount
    : completedDispatch ? completedCount : group.boxCount;
  const unit = held ? '보류' : awaiting ? '확인 대기' : showPackingQuantity ? '포장할 개수' : completedDispatch ? '출고 완료' : '상자';
  return { quantity, unit, hasReadyStock, hasAdditionalProduction, showPackingQuantity, awaiting, completedDispatch, mixedFinished };
}

export function registeredDisplayGroups(registered) {
  const packingGroups = registered?.groups || [];
  const confirmationGroups = registered?.awaitingConfirmationGroups || [];
  if (!confirmationGroups.length) return sortShippingCards(packingGroups);
  const groups = new Map(packingGroups.map(group => [group.key, group]));
  for (const confirmation of confirmationGroups) {
    const packing = groups.get(confirmation.key);
    const awaitingShipments = confirmation.shipments.map(shipment => ({ ...shipment, awaitingConfirmation: true }));
    groups.set(confirmation.key, {
      ...(packing || confirmation),
      shipments: [...(packing?.shipments || []), ...awaitingShipments].sort((a, b) => a.boxId - b.boxId),
      totalBoxCount: registeredTotal(packing) + registeredTotal(confirmation),
      awaitingConfirmationBoxCount: awaitingShipments.length,
    });
  }
  return sortShippingCards([...groups.values()]);
}
