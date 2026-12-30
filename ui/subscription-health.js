'use strict';

// Use only the latest overview. A missing measurement is not a zero balance.
function subscriptionHealth(plans) {
    const alerts = [];
    for (const plan of plans) {
        if (!plan.enabled) continue;
        const q = plan.quota || {};
        const reasons = [];
        if (q.expired) reasons.push('已到期');
        if (q.remaining === 0) reasons.push('流量已用完');
        if (plan.loaded && plan.count === 0) reasons.push('未加载到节点');
        const urgent = reasons.length > 0;
        if (plan.lastError) reasons.push('上次更新失败');
        if (!q.expired && Number.isInteger(q.daysLeft) && q.daysLeft >= 0 && q.daysLeft <= 7)
            reasons.push(q.daysLeft === 0 ? '今日到期' : `${q.daysLeft} 天内到期`);
        // Node labels may provide a balance from a different snapshot than total.
        if (q.remaining > 0 && q.total > 0 && q.remaining <= q.total / 10 && q.sources?.remaining !== 'node-name')
            reasons.push('剩余流量不超过 10%');
        if (!reasons.length) continue;
        const advice = urgent ? '请核对套餐或更换订阅' : plan.lastError ? '请检查订阅链接后重试' : '请及时核对套餐';
        alerts.push({ plan, reasons, urgent, advice });
    }
    const priority = a => a.urgent ? 2 : a.plan.lastError ? 1 : 0;
    return alerts.sort((a,b) => Number(!!b.plan.inUse) - Number(!!a.plan.inUse) || priority(b) - priority(a));
}

if (typeof module !== 'undefined') module.exports = subscriptionHealth;
