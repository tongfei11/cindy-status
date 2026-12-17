// Extracted from Cindy provider-account-usage.ts; host dependencies removed.
import type {DeepSeekAccountUsageSnapshot,ZhipuCodingPlanQuotaSnapshot} from "./providerAccountUsage.js";
function isDecimalString(value: unknown): value is string {
  return typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value);
}

/** 解析并校验 DeepSeek `/user/balance` 响应；字段缺失 / 形状不符直接抛错（invalid-response）。 */
export function parseDeepSeekAccountUsage(
  value: unknown,
  fetchedAt: number,
): DeepSeekAccountUsageSnapshot {
  const fail = (): never => {
    throw new Error('invalid DeepSeek balance response');
  };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
  const payload = value as Record<string, unknown>;
  if (typeof payload.is_available !== 'boolean' || !Array.isArray(payload.balance_infos)) {
    return fail();
  }
  const balances = payload.balance_infos.map((candidate) => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return fail();
    const line = candidate as Record<string, unknown>;
    if (
      typeof line.currency !== 'string'
      || line.currency.trim().length === 0
      || line.currency.length > 16
      || !isDecimalString(line.total_balance)
      || !isDecimalString(line.granted_balance)
      || !isDecimalString(line.topped_up_balance)
    ) {
      return fail();
    }
    return {
      currency: line.currency,
      totalBalance: line.total_balance,
      grantedBalance: line.granted_balance,
      toppedUpBalance: line.topped_up_balance,
    };
  });
  return { kind: 'deepseek-balance', isAvailable: payload.is_available, balances, fetchedAt };
}

export function parseZhipuCodingPlanQuota(
  value: unknown,
  fetchedAt: number,
): ZhipuCodingPlanQuotaSnapshot {
  const fail = (): never => {
    throw new Error('invalid Zhipu coding plan quota response');
  };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
  const body = value as Record<string, unknown>;
  if (body.success === false) {
    const msg = typeof body.msg === 'string' ? body.msg : '';
    const compact = msg.replace(/[\s_-]/g, '').toLowerCase();
    if (
      compact.includes('codingplan')
      && /不存在|没有|未开通|not exist|not found|not have|doesn't have|no coding plan|not subscribed/.test(msg)
    ) {
      return { kind: 'zhipu-coding-plan-quota', noPlan: true, level: null, fiveHour: null, weekly: null, fetchedAt };
    }
    return fail();
  }
  const data = body.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return fail();
  const payload = data as Record<string, unknown>;
  const level = typeof payload.level === 'string' && payload.level.trim() ? payload.level.trim() : null;
  const limits = Array.isArray(payload.limits) ? payload.limits : [];
  let fiveHour: ZhipuCodingPlanQuotaSnapshot['fiveHour'] = null;
  let weekly: ZhipuCodingPlanQuotaSnapshot['weekly'] = null;
  const unclassified: { reset: number | null; percent: number }[] = [];
  for (const item of limits) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const line = item as Record<string, unknown>;
    const type = typeof line.type === 'string' ? line.type.toUpperCase() : '';
    if (type !== 'TOKENS_LIMIT' && type !== 'CREDIT_LIMIT') continue;
    const percent = typeof line.percentage === 'number' && Number.isFinite(line.percentage)
      ? Math.max(0, Math.min(100, line.percentage))
      : null;
    if (percent === null) continue;
    const resetsAt =
      typeof line.nextResetTime === 'number' && Number.isFinite(line.nextResetTime) && line.nextResetTime > 0
        ? line.nextResetTime
        : null;
    const unit = typeof line.unit === 'number' ? line.unit : null;
    // unit 3 = 5 小时窗口、6 = 每周窗口（新套餐 unit 6 的 number 有 7 和 1 两种取值，
    // 只锚 unit）；缺失时兑底见下。
    if (unit === 3 && !fiveHour) fiveHour = { usedPercent: percent, resetsAt };
    else if (unit === 6 && !weekly) weekly = { usedPercent: percent, resetsAt };
    else if (unit == null) unclassified.push({ reset: resetsAt, percent });
  }
  // unit 缺失的兑底（与社区工具同口径）：无 nextResetTime 的条目优先归 5 小时
  // （0% 状态下 5 小时桶可能没有 reset），其余按 reset 升序依次填入空缺槽位——
  // 新套餐周末比 5 小时窗更早重置时，按数组顺序填会标反。
  unclassified.sort((a, b) => {
    const aHas = a.reset === null ? 0 : 1;
    const bHas = b.reset === null ? 0 : 1;
    if (aHas !== bHas) return aHas - bHas;
    return (a.reset ?? 0) - (b.reset ?? 0);
  });
  for (const entry of unclassified) {
    if (!fiveHour) fiveHour = { usedPercent: entry.percent, resetsAt: entry.reset };
    else if (!weekly) weekly = { usedPercent: entry.percent, resetsAt: entry.reset };
  }
  return { kind: 'zhipu-coding-plan-quota', noPlan: false, level, fiveHour, weekly, fetchedAt };
}
