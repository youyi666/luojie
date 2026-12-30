'use strict';
// CLI locales retain their POSIX encoding/modifier; Chromium takes BCP-47.
function browserLocale(lang) {
    if (!lang || /^(C|POSIX)(?:[.@]|$)/i.test(lang)) return { lang: '', acceptLanguages: '' };
    const candidate = lang.split(/[.@]/)[0].replace(/_/g, '-');
    let canonical;
    try { [canonical] = Intl.getCanonicalLocales(candidate); }
    catch { throw new Error('浏览器语言无效，请使用 en_US.UTF-8 或 en-US 等语言配置'); }
    return { lang: canonical, acceptLanguages: [...new Set([canonical, canonical.split('-')[0]])].join(',') };
}
// Independent sandboxes always use US English, regardless of CLI LANG or exit IP.
function sandboxLocale() {
    return { lang: 'en-US', acceptLanguages: 'en-US,en' };
}
function sandboxPreferences(intl = {}) {
    const languages = sandboxLocale().acceptLanguages;
    return { ...intl, accept_languages: languages, selected_languages: languages };
}
module.exports = { browserLocale, sandboxLocale, sandboxPreferences };
