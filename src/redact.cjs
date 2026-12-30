'use strict';
function redact(value) {
  return String(value ?? '')
    .replace(/\b(?!https?:\/\/127\.0\.0\.1:\d+\b)(?:https?|socks5?|vless|trojan|ss|vmess):\/\/[^\s"'<>]+/gi,'[链接]')
    .replace(/\b(?:bearer|token|password|secret|api[_-]?key)\b["']?[\s:=]+["']?[^\s"',}]+/gi,'[凭据]')
    .replace(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi,'[标识]')
    .replace(/\b(?!127\.0\.0\.1\b)(?:\d{1,3}\.){3}\d{1,3}\b/g,'[IP]')
    .replace(/(?:[\da-f]{0,4}:){3,}[\da-f:]{1,39}|[\da-f]*::[\da-f:]+/gi,'[IPv6]')
    .replace(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/gi,'[主机]');
}
module.exports = {redact};
