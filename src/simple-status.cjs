'use strict';

/**
 * 极简状态机、自动修复进度跟踪与一键求助 AI 诊断包。
 * 目标：把底层复杂的技术状态翻译成普通用户一眼能懂的「状态 + 现在该做什么」。
 */

function redactSensitive(text) {
    return String(text || '')
        .replace(/((?:token|password|passwd|secret|auth|key)=)([^&\s"'`]+)/gi, '$1***')
        .replace(/(https?:\/\/[^\s"'`]+?)(?::\/\/)?([^\s"'`]*)/gi, (match) => {
            if (/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?/i.test(match)) return match;
            return '[已隐藏链接]';
        })
        .replace(/("(?:password|secret|token|url)"\s*:\s*")([^"]*)(")/gi, '$1***$3');
}

function createHealingTracker({ maxEvents = 12 } = {}) {
    const events = [];
    let current = {
        active: false,
        source: null,
        startedAt: null,
        finishedAt: null,
        outcome: null, // 'ok' | 'failed' | null
        summary: '',
        steps: [],
    };

    function addEvent(level, text, at = new Date().toISOString()) {
        const clean = String(text || '').trim();
        if (!clean) return;
        const last = events[0];
        if (last && last.text === clean && last.level === level && (Date.parse(at) - Date.parse(last.at) < 5000)) {
            return;
        }
        events.unshift({ at, level, text: clean });
        if (events.length > maxEvents) events.length = maxEvents;
    }

    function start(source, labels) {
        const now = new Date().toISOString();
        const stepLabels = (Array.isArray(labels) && labels.length)
            ? labels
            : ['检查代理程序状态', '切换并测试备用线路', '验证网络连接恢复'];
        current = {
            active: true,
            source: source || 'auto',
            startedAt: now,
            finishedAt: null,
            outcome: null,
            summary: stepLabels[0],
            steps: stepLabels.map((label, idx) => ({
                id: `step-${idx + 1}`,
                label,
                status: idx === 0 ? 'running' : 'pending',
                detail: '',
            })),
        };
        addEvent('warn', source === 'manual' ? '开始手动刷新并修复网络' : '检测到网络波动，已开始自动修复', now);
        return snapshot();
    }

    function advance(stepIndex, detail = '') {
        if (!current.active) return snapshot();
        for (let i = 0; i < current.steps.length; i += 1) {
            if (i < stepIndex) current.steps[i].status = 'done';
            else if (i === stepIndex) {
                current.steps[i].status = 'running';
                if (detail) current.steps[i].detail = detail;
                current.summary = detail || current.steps[i].label;
            } else {
                current.steps[i].status = 'pending';
            }
        }
        return snapshot();
    }

    function finish(ok, message = '') {
        const now = new Date().toISOString();
        const elapsedSec = current.startedAt
            ? Math.max(1, Math.round((Date.parse(now) - Date.parse(current.startedAt)) / 1000))
            : null;
        if (ok) {
            current.steps = current.steps.map(s => ({ ...s, status: 'done' }));
            current.summary = message || (elapsedSec ? `已自动修好（耗时 ${elapsedSec} 秒）` : '已自动修好');
            addEvent('ok', current.summary, now);
        } else {
            let marked = false;
            current.steps = current.steps.map(s => {
                if (!marked && s.status === 'running') {
                    marked = true;
                    return { ...s, status: 'failed', detail: message || s.detail };
                }
                return s;
            });
            current.summary = message || '自动修复未能恢复，建议更换订阅或求助 AI';
            addEvent('bad', current.summary, now);
        }
        current.active = false;
        current.finishedAt = now;
        current.outcome = ok ? 'ok' : 'failed';
        return snapshot();
    }

    function snapshot() {
        return {
            active: current.active,
            source: current.source,
            startedAt: current.startedAt,
            finishedAt: current.finishedAt,
            outcome: current.outcome,
            summary: current.summary,
            steps: current.steps.map(s => ({ ...s })),
            recentEvents: events.slice(0, 6).map(e => ({ ...e })),
        };
    }

    return { start, advance, finish, addEvent, snapshot };
}

function buildSimpleStatus({
    mihomo = {},
    computer = {},
    guard = {},
    startup = {},
    subscriptions = [],
    sites = [],
    systemProxy = {},
    healing = {},
    traffic = null,
    adapterPending = false,
    development = false,
} = {}) {
    const enabledSubs = subscriptions.filter(s => s && s.enabled !== false);
    const engineHealthy = Boolean(mihomo.healthy);
    const engineRunning = Boolean(mihomo.running);
    const fullOn = Boolean(computer.active || computer.enabled);
    const computerBusy = Boolean(computer.busy);
    const guardEnabled = Boolean(guard.enabled);
    const guardAllowed = Boolean(guard.allowed);
    const guardRecovering = Boolean(guardEnabled && !guardAllowed && (guard.autoRecovery || guard.fastRetry));
    const isHealing = Boolean(healing.active || computerBusy || guardRecovering);

    const systemFlag = systemProxy?.enable ?? systemProxy?.enabled;
    const sysProxyOn = systemFlag === true || Number(systemFlag) === 1;
    const target = String(systemProxy?.server || '').trim();
    // A different host or a port with the same prefix is not this listener.
    const systemSelected = sysProxyOn && new RegExp(
        '^(?:http://)?(?:127\\.0\\.0\\.1|localhost|\\[::1\\]):' + Number(mihomo.mixedPort ?? 17998) + '/?$', 'i'
    ).test(target);
    const otherProxy = sysProxyOn && !systemSelected && target ? '其他代理' : '';
    const activeHealing = healing.active
        ? healing
        : computerBusy
            ? {
                active: true,
                source: 'manual',
                summary: '正在切换电脑网络开关，请稍等几秒…',
                steps: [
                    { id: 'step-1', label: '检查可用线路', status: 'done', detail: '' },
                    { id: 'step-2', label: '切换电脑网络设置', status: 'running', detail: '' },
                    { id: 'step-3', label: '确认网络连通', status: 'pending', detail: '' },
                ],
                recentEvents: healing.recentEvents || [],
            }
            : guardRecovering
                ? {
                    active: true,
                    source: 'auto',
                    summary: 'AI 线路有点卡顿，正在自动重连并检测…',
                    steps: [
                        { id: 'step-1', label: '发现 AI 连接波动', status: 'done', detail: '' },
                        { id: 'step-2', label: '正在自动切换前置线路并重测', status: 'running', detail: guard.reason || '' },
                        { id: 'step-3', label: '验证通过后自动恢复', status: 'pending', detail: '' },
                    ],
                    recentEvents: healing.recentEvents || [],
                }
                : {
                    active: false,
                    source: healing.source || null,
                    startedAt: healing.startedAt || null,
                    finishedAt: healing.finishedAt || null,
                    outcome: healing.outcome || null,
                    summary: healing.summary || '',
                    steps: healing.steps || [],
                    recentEvents: healing.recentEvents || [],
                };

    let state = 'off';
    let badge = '未开启';
    let headline = '代理当前已关闭';
    let explanation = '点击下方「开启代理」即可开始使用，国内网站直连，海外和 AI 自动加速。';
    let nextAction = {
        kind: 'toggle_on',
        label: '开启代理',
        hint: '点一下即可开启，不需要改任何设置。',
    };

    const checks = Array.isArray(startup.checks) ? startup.checks : [];
    const needAdmin = checks.some(c => c.id === 'elevation' && c.status !== 'ok');

    const recent = sites.filter(s => Date.now() - Date.parse(s.check?.at) < 10 * 60000);
    const failed = recent.filter(s => ['failed', 'response-error', 'restricted'].includes(s.check?.proxy?.state));
    let connectedMode = null;
    const restorePending = computer.restoreAvailable && !fullOn && !computerBusy;
    if (restorePending) {
        state = 'attention';
        badge = '待恢复';
        headline = '上次全机接管尚未完整恢复';
        explanation = computer.message || '原网络设置的备份还在。';
        nextAction = {kind: 'toggle_off', label: '关闭并恢复原设置', hint: '请先恢复原设置，再尝试开启。'};
    } else if (isHealing) {
        state = 'healing';
        badge = '自动修复中';
        headline = '正在自动修复网络…';
        explanation = activeHealing.summary || '后台正在自动切换线路并重新测试，通常几秒钟就能恢复，先不用操作。';
        nextAction = {
            kind: 'wait',
            label: '正在自动修复，请稍等',
            hint: '如果长时间没有恢复，可以复制诊断信息。',
        };
    } else if (enabledSubs.length === 0) {
        state = 'attention';
        badge = '缺少订阅';
        headline = '还没有可用订阅';
        explanation = '需要先添加一条订阅链接，代理才能连接海外和 AI。';
        nextAction = {
            kind: 'subscriptions',
            label: '去更换或添加订阅',
            hint: '保存订阅后回首页查看接入状态。',
        };
    } else if ((fullOn || systemSelected) && engineHealthy && guardEnabled && !guardAllowed) {
        state = 'attention';
        badge = guard.manualPaused ? 'AI 已暂停' : 'AI 未放行';
        headline = guard.manualPaused ? 'AI 访问已暂停' : 'AI 独立出口暂不可用';
        explanation = guard.reason || '独立出口尚未通过检测。';
        nextAction = {kind: 'guard', label: '查看独立出口', hint: '查看检测结果，确认后再恢复 AI 连接。'};
    } else if (fullOn && engineHealthy && (adapterPending ||
        (traffic?.ok === false && Date.now() >= traffic.at && Date.now() - traffic.at < 600000))) {
        state = 'attention';
        badge = adapterPending ? '接管待确认' : '联网检测未通过';
        headline = adapterPending ? '正在等待虚拟网卡和路由' : '代理已开启，最近一次联网检测失败';
        explanation = adapterPending ? '内核已响应，仍需确认流量能通过接管网卡。'
            : '检测站点暂时不可达。已保留当前线路，会自动复测，也可以检查常用网站。';
        nextAction = {kind: 'diagnose', label: '网站排障', hint: '检测实际需要访问的网站。'};
    } else if (fullOn && engineHealthy) {
        connectedMode = 'full';
        const warnings = (guard.platformWarnings || []).map(p => p.label || p.tool);
        const problems = [...new Set([...failed.map(s => s.name), ...warnings])];
        state = problems.length ? 'attention' : 'ok';
        badge = problems.length ? '部分访问异常' : '已接管';
        headline = '全机代理已开启';
        explanation = problems.length ? '近期检测失败或访问受限的服务有 ' + problems.join('、') + '。请在网站排障中复测。'
            : recent.length ? '近期有 ' + recent.length + ' 个网站返回响应，登录和模型调用尚未验证。'
            : '代理内核已响应，尚无近期网站检测结果。';
        nextAction = {
            kind: problems.length ? 'diagnose' : 'toggle_off',
            label: problems.length ? '网站排障' : '关闭全机接管',
            hint: problems.length ? '可单独检测无法打开的网站。' : '关闭时将恢复开启前的网络设置。',
        };
    } else if (fullOn && !engineHealthy) {
        state = 'attention';
        badge = '服务未响应';
        headline = '代理掉线了，未能自动恢复';
        explanation = '代理开关还开着，但网络核心没有响应。请检查代理服务和线路。';
        nextAction = {
            kind: 'ask_ai',
            label: '复制诊断信息',
            hint: '请先检查网络服务。',
        };
    } else if (systemSelected && !engineHealthy) {
        state = 'attention';
        badge = '服务未响应';
        headline = '系统代理已设置，但络阶暂时没有响应';
        explanation = '使用系统代理的应用可能无法联网。请检查代理服务和线路。';
        nextAction = {kind: 'diagnose', label: '排查连接', hint: '先检查代理服务，无需开启全机接管。'};
    } else if (systemSelected) {
        connectedMode = 'system';
        const siteProblems = failed.length || (guard.platformWarnings || []).length;
        state = siteProblems ? 'attention' : 'ok';
        badge = '系统代理已开启';
        headline = '系统代理已开启';
        explanation = '使用 Windows 代理设置的应用已接入络阶。日常使用无需开启全机接管。';
        nextAction = siteProblems
            ? {kind: 'diagnose', label: '查看网站问题', hint: '部分网站检测异常，请单独查看。'}
            : {kind: 'check_sites', label: '检查网站', hint: '日常使用无需切换模式。'};
    } else if (systemFlag == null && engineHealthy) {
        state = 'attention';
        badge = '状态未知';
        headline = '暂时无法读取系统代理设置';
        explanation = '络阶服务正在运行，尚未确认 Windows 的代理设置。';
        nextAction = {kind: 'refresh', label: '重新读取', hint: '保持当前设置，稍后再试。'};
    } else if (engineHealthy && !fullOn) {
        state = 'off';
        badge = '仅后台运行';
        headline = otherProxy ? 'Windows 正在使用其他代理' : '系统代理未开启';
        explanation = '络阶服务正在运行。单独指定了络阶代理的应用仍可使用。';
        nextAction = {kind:'access', label:'查看接入设置', hint:'可在接入设置中选择系统代理。'};
    } else if (healing.outcome === 'failed') {
        state = 'attention';
        badge = '修复未成功';
        headline = '刚才自动修复没有成功';
        explanation = healing.summary || '可能是订阅线路全部失效，或者被其他软件拦截了。';
        nextAction = {
            kind: 'subscriptions',
            label: '去更换订阅',
            hint: '保存订阅后回首页查看接入状态。',
        };
    } else {
        state = 'off';
        badge = '未运行';
        headline = '络阶服务未运行';
        explanation = otherProxy ? 'Windows 使用的是其他代理。' : '请到接入设置中检查网络服务。';
        nextAction = {kind: 'access', label: '查看接入设置', hint: '重新连接前请确认当前代理设置。'};
    }

    return {
        checkedAt: new Date().toISOString(),
        state,
        badge,
        headline,
        explanation,
        nextAction,
        healing: activeHealing,
        recentEvents: activeHealing.recentEvents || [],
        quickMeta: {
            development: Boolean(development),
            engineRunning,
            engineHealthy,
            connectedMode,
            systemSelected,
            systemKnown: systemFlag != null,
            fullComputer: fullOn,
            restoreAvailable: Boolean(computer.restoreAvailable),
            busy: computerBusy,
            subscriptionsCount: enabledSubs.length,
            otherProxy,
            needAdmin,
        },
    };
}

function buildAiHelpReport({ simpleStatus, systemProxy = {}, watchdogTail = '', mihomo = {}, guard = {}, outerWarnings = [], nodeSummary = null, dohChecks = [] } = {}) {
    const lines = [
        '【络阶网络助手 · 一键求助诊断报告（已自动隐藏密码与订阅链接）】',
        `生成时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`,
        `当前状态：${simpleStatus?.badge || '未知'} - ${simpleStatus?.headline || ''}`,
        `系统说明：${simpleStatus?.explanation || ''}`,
        `建议动作：${simpleStatus?.nextAction?.label || ''}（${simpleStatus?.nextAction?.hint || ''}）`,
        '',
        '【核心状态】',
        `- Windows 使用络阶：${simpleStatus?.quickMeta?.systemKnown ? (simpleStatus.quickMeta.systemSelected ? '是' : '否') : '未确认'}`,
        `- 全机代理开关：${simpleStatus?.quickMeta?.fullComputer ? '已开启' : '未开启'}`,
        `- 代理内核运行：${mihomo.running ? '运行中' : '未运行'} / 健康状态：${mihomo.healthy ? '正常' : '未响应'}`,
        `- 可用订阅数：${simpleStatus?.quickMeta?.subscriptionsCount ?? 0}`,
        `- 系统代理设置：${Number(systemProxy?.enable ?? systemProxy?.enabled) === 1 ? `已启用 (${systemProxy.server || '未知'})` : '未启用'}`,
        `- 独立 AI 守护：${guard.enabled ? (guard.allowed ? '已放行' : `已拦截（${guard.reason || '未知原因'}）`) : '未启用（走默认高可用池）'}`,
    ];

    if (simpleStatus?.healing?.steps?.length) {
        lines.push('', '【最近一次修复进度】');
        for (const s of simpleStatus.healing.steps) {
            const mark = s.status === 'done' ? '✓' : s.status === 'running' ? '…' : s.status === 'failed' ? '✗' : '○';
            lines.push(`- [${mark}] ${s.label}${s.detail ? `：${s.detail}` : ''}`);
        }
    }

    if (simpleStatus?.recentEvents?.length) {
        lines.push('', '【最近动态】');
        for (const ev of simpleStatus.recentEvents) {
            lines.push(`- ${ev.at} [${ev.level}] ${ev.text}`);
        }
    }

    lines.push('', '【外层代理冲突检测】');
    if (Array.isArray(outerWarnings) && outerWarnings.length) {
        for (const w of outerWarnings) lines.push(`- ⚠ ${w}`);
    } else {
        lines.push('- 未检测到 Clash Verge 冲突');
    }

    if (nodeSummary) {
        const protoText = Object.entries(nodeSummary.protocols || {})
            .sort((a, b) => b[1] - a[1])
            .map(([k, v]) => `${k}: ${v}`)
            .join(', ');
        lines.push('', '【节点连通概览】');
        lines.push(`- 节点总数：${nodeSummary.total} / 存活：${nodeSummary.alive}`);
        if (protoText) lines.push(`- 协议分布：${protoText}`);
        if (Array.isArray(nodeSummary.chain) && nodeSummary.chain.length) {
            const chainHead = nodeSummary.chain.slice(0, -1).join(' → ');
            lines.push(`- 当前选择链：${chainHead ? chainHead + ' → ' : ''}[叶节点]（存活：${nodeSummary.selectedAlive == null ? '未知' : nodeSummary.selectedAlive ? '是' : '否'}，延迟：${nodeSummary.selectedDelay ?? '无'}）`);
        }
    }

    if (Array.isArray(dohChecks) && dohChecks.length) {
        lines.push('', '【加密 DNS 连通检查】');
        for (const d of dohChecks) {
            lines.push(`- ${d.host}：${d.ok ? `可达（HTTP ${d.status}，${d.ms} ms）` : `失败（${d.error || '不可达'}）`}`);
        }
    }

    const tailLines = String(watchdogTail || '').trim().split(/\r?\n/).filter(Boolean).slice(-8);
    if (tailLines.length) {
        lines.push('', '【最近后台日志（节选）】');
        for (const l of tailLines) lines.push(l);
    }

    lines.push('', '请帮我看看哪里出了问题，并用最简单的话告诉我应该怎么操作（我只会开关代理、更换订阅、重启电脑）。');
    return {
        generatedAt: new Date().toISOString(),
        text: require('./redact.cjs').redact(redactSensitive(lines.join('\n'))),
    };
}

module.exports = {
    redactSensitive,
    createHealingTracker,
    buildSimpleStatus,
    buildAiHelpReport,
};
