import { createHmac, timingSafeEqual } from 'node:crypto';

// The model can prepare a preview but cannot sign or press the action button.
export function channelApprovalButton(config, scope, runId, approvalId) {
  const value = `s0:dispatch:${runId}:${approvalId}`;
  const signature = createHmac('sha256', config.secret)
    .update(JSON.stringify([scope.guildId, scope.channelId, scope.userId, value])).digest('hex').slice(0, 24);
  return value + ':' + signature;
}

export function verifyChannelApproval(config, scope, button, runId, approvalId) {
  if (!config?.secret || !scope?.guildId || !scope.channelId || !scope.userId
      || !Number.isSafeInteger(runId) || runId <= 0 || typeof button !== 'string' || button.length > 100
      || typeof approvalId !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(approvalId)) return false;
  const expected = Buffer.from(channelApprovalButton(config, scope, runId, approvalId));
  const actual = Buffer.from(button);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
