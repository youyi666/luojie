'use strict';
// Validate without serializing: URL.href/searchParams would normalize bytes.
// Never include input or parser/spawn errors in messages, telemetry or logs.
function authUrl(input) {
    if (typeof input !== 'string' || input.length > 32768 || !/^https:\/\//i.test(input) || /[\s\x00-\x1f\x7f"<>\\]/.test(input)) throw new Error('授权地址须为完整的公共 HTTPS URL');
    let url;
    try { url = new URL(input); } catch { throw new Error('授权地址格式无效'); }
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') || !/^(?=.{3,253}$)([a-z0-9-]+\.)+[a-z]{2,}$/i.test(url.hostname) || /(^|\.)(localhost|local|internal|lan)$/i.test(url.hostname)) throw new Error('授权地址须为公共 HTTPS URL，不能含账号密码或自定义端口');
    return input;
}
module.exports = { authUrl };
