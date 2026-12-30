'use strict';
const fs = require('node:fs');

// Unlike disposable caches, an unreadable rollback record must never look new.
function readRecord(file, valid) {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); }
    catch (error) {
        if (error.code === 'ENOENT') return {};
        throw new Error('代理恢复记录无法读取，请检查文件权限，原文件已保留');
    }
    let value;
    try { value = JSON.parse(raw.replace(/^\uFEFF/, '')); }
    catch { /* Report a fixed error without quoting private configuration. */ }
    if (!value || typeof value !== 'object' || Array.isArray(value) || !valid(value)) {
        throw new Error('代理恢复记录损坏，已保留原文件，未覆盖原设置');
    }
    return value;
}

function hasFlags(record) {
    if (!record || typeof record !== 'object') return false;
    const flags = ['pending', 'applied'].filter(k => Object.hasOwn(record, k));
    // Older records may have just one positive flag. A lone false could also
    // be a truncated active transaction and cannot certify a completed restore.
    return flags.every(k => typeof record[k] === 'boolean') &&
        (flags.length === 2 || flags.some(k => record[k]));
}

module.exports = { readRecord, hasFlags };
