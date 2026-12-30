/* 由 _shared/ui/build.cjs 从 core/util.js、core/store.js、core/api.js、core/router.js 合成，不要手改；改源文件后重新生成。 */
// ===== core/util.js =====
/* FamilyKit.util —— 各应用都在重复写的小工具，统一成一份。
 *   const { $, $$, escapeHtml, debounce, storage } = FamilyKit.util;
 */
(() => {
    'use strict';
    const Kit = window.FamilyKit = window.FamilyKit || {};

    const $ = (selectorOrId, root = document) => (/^[\w-]+$/.test(selectorOrId) ? document.getElementById(selectorOrId) : root.querySelector(selectorOrId));
    const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
    const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    /** 拼 HTML 字符串时，所有来自数据的文字都要过一遍。 */
    const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ESCAPES[c]);
    const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

    /** 停手 wait 毫秒后才执行（搜索框输入）。返回的函数带 .cancel()。 */
    function debounce(fn, wait = 250) {
        let timer;
        const run = function (...args) { clearTimeout(timer); timer = setTimeout(() => fn.apply(this, args), wait); };
        run.cancel = () => clearTimeout(timer);
        return run;
    }
    /** 每 wait 毫秒最多执行一次，最后一次一定会执行（滚动、拖动）。 */
    function throttle(fn, wait = 100) {
        let last = 0, timer, pending;
        return function (...args) {
            pending = args;
            const now = Date.now(), left = wait - (now - last);
            if (left <= 0) { clearTimeout(timer); timer = null; last = now; fn.apply(this, pending); }
            else if (!timer) timer = setTimeout(() => { timer = null; last = Date.now(); fn.apply(this, pending); }, left);
        };
    }

    /** 秒 → "3:07" / "1:02:05" */
    function formatDuration(seconds) {
        const s = Math.max(0, Math.floor(Number(seconds) || 0)), h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), r = String(s % 60).padStart(2, '0');
        return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
    }
    /** 时间 → "刚刚" / "5 分钟前" / "昨天" / "10月3日" */
    function formatRelative(at, now = Date.now()) {
        const t = typeof at === 'number' ? at : Date.parse(at);
        if (!Number.isFinite(t)) return '';
        const diff = Math.round((now - t) / 1000);
        if (diff < 45) return '刚刚';
        if (diff < 3600) return `${Math.round(diff / 60)} 分钟前`;
        const day = d => new Date(d).toDateString(), date = new Date(t);
        if (day(t) === day(now)) return `${Math.round(diff / 3600)} 小时前`;
        if (day(t) === day(now - 86400000)) return '昨天';
        return date.getFullYear() === new Date(now).getFullYear() ? `${date.getMonth() + 1}月${date.getDate()}日` : `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
    }

    /** 安全的本地存储：隐私模式、存满、被禁用时都不会报错，读不到就用默认值。值按 JSON 存。
     *    const prefs = storage('ktv'); prefs.get('view', 'library'); prefs.set('view', 'queue'); */
    function storage(namespace) {
        const key = name => (namespace ? `${namespace}.${name}` : name);
        return {
            get(name, fallback = null) {
                try {
                    const raw = localStorage.getItem(key(name));
                    if (raw === null) return fallback;
                    try { return JSON.parse(raw); } catch { return raw; }   // 兼容旧数据：以前直接存的字符串
                } catch { return fallback; }
            },
            set(name, value) { try { localStorage.setItem(key(name), JSON.stringify(value)); return true; } catch { return false; } },
            remove(name) { try { localStorage.removeItem(key(name)); } catch {} }
        };
    }

    Kit.util = Object.freeze({ $, $$, escapeHtml, clamp, sleep, debounce, throttle, formatDuration, formatRelative, storage });
})();

// ===== core/store.js =====
/* FamilyKit.createStore —— 统一的状态存储：一个应用一个 store，界面只从这里读状态、只通过 set 改状态。
 *
 *   const store = FamilyKit.createStore({
 *       name: 'ktv',                              // 本地存储的命名空间
 *       state: { view: 'library', autoNext: true, songs: [] },
 *       persist: ['view', 'autoNext']             // 这些键自动存到本机，下次打开恢复
 *   });
 *   store.get().view
 *   store.set({ view: 'queue' })                  // 合并更新
 *   store.set(s => ({ songs: [...s.songs, song] }))
 *   const stop = store.subscribe(s => s.view, (view, before) => …)   // 只在 view 变了时通知
 *
 * 同一轮里连续多次 set 只通知一次（微任务合并），所以批量更新不会让界面重画好几遍。
 */
(() => {
    'use strict';
    const Kit = window.FamilyKit = window.FamilyKit || {};
    const same = (a, b) => {   // 浅比较：数组/对象逐项比，避免选择器每次返回新对象就误报变化
        if (Object.is(a, b)) return true;
        if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
        const ka = Object.keys(a), kb = Object.keys(b);
        return ka.length === kb.length && ka.every(k => Object.is(a[k], b[k]));
    };

    function createStore({ name = '', state: initial = {}, persist = [] } = {}) {
        const saved = name && Kit.util ? Kit.util.storage(name) : null;
        let state = { ...initial };
        if (saved) for (const key of persist) { const value = saved.get(key, undefined); if (value !== undefined && value !== null) state[key] = value; }
        state = Object.freeze(state);
        const listeners = new Set();
        let notified = state, queued = false;

        const flush = () => {
            queued = false;
            const before = notified; notified = state;
            if (before === state) return;
            if (saved) for (const key of persist) if (!Object.is(before[key], state[key])) saved.set(key, state[key]);
            for (const l of [...listeners]) {
                const next = l.select(state), prev = l.select(before);
                if (!same(next, prev)) { try { l.fn(next, prev, state); } catch (e) { console.error('FamilyKit store 监听出错', e); } }
            }
        };
        const set = patch => {
            const change = typeof patch === 'function' ? patch(state) : patch;
            if (!change || typeof change !== 'object') return state;
            const next = { ...state, ...change };
            if (Object.keys(change).every(k => Object.is(next[k], state[k]))) return state;   // 没变就不通知
            state = Object.freeze(next);
            if (!queued) { queued = true; queueMicrotask(flush); }
            return state;
        };
        const subscribe = (selectOrFn, maybeFn, { immediate = false } = {}) => {
            const l = maybeFn ? { select: selectOrFn, fn: maybeFn } : { select: s => s, fn: selectOrFn };
            listeners.add(l);
            if (immediate) l.fn(l.select(state), undefined, state);
            return () => listeners.delete(l);
        };
        return Object.freeze({ get: () => state, set, subscribe, flush });
    }

    Kit.createStore = createStore;
})();

// ===== core/api.js =====
/* FamilyKit.createApi —— 集中的请求服务。所有家庭应用的服务端约定相同：JSON 进出，出错时返回 { error: '中文原因' }。
 *
 *   const api = FamilyKit.createApi({ base: '/api/ktv' });
 *   await api.get('/songs', { query: { view: 'library' } })
 *   await api.post('/play-queue', { songId })
 *   await api.get('/search', { query: { q }, key: 'search' })   // 同一个 key 的新请求会取消上一个（搜索框边打边搜）
 *   await api.upload('/import', formData, { onProgress: p => … })
 *
 * 统一行为：
 *   - 超时：默认 25 秒，报"请求超时"；
 *   - 出错：抛 FamilyKit.ApiError（.status、.message 是服务端给的中文原因），被取消的请求抛 .aborted = true，调用方一般直接忽略；
 *   - GET 遇到断网或 502/503/504 自动重试 2 次（0.4s、1.2s 后），POST 不重试，避免重复提交；
 *   - 同一时刻完全相同的 GET 只发一次，结果共享。
 *   - 默认不用浏览器缓存；createApi({ revalidate: true }) 时 GET 改用 cache:'no-cache'：服务端回 ETag 的接口，
 *     浏览器自动带 If-None-Match，没变回 304 不传正文（外网轮询省流量，KTV 在用）。
 */
(() => {
    'use strict';
    const Kit = window.FamilyKit = window.FamilyKit || {};

    class ApiError extends Error {
        constructor(message, { status = 0, data = null, aborted = false, timeout = false } = {}) {
            super(message); this.name = 'ApiError'; this.status = status; this.data = data; this.aborted = aborted; this.timeout = timeout;
        }
    }
    const RETRY_STATUS = new Set([502, 503, 504]), RETRY_DELAYS = [400, 1200];
    const wait = ms => new Promise(r => setTimeout(r, ms));

    function createApi({ base = '', timeout = 25000, headers: baseHeaders = {}, onError, revalidate = false } = {}) {
        const inflight = new Map(), latest = new Map();
        const urlFor = (path, query) => {
            const url = new URL(/^https?:/.test(path) ? path : base + path, location.origin);
            if (query) for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
            return url.origin === location.origin ? url.pathname + url.search : url.href;
        };

        async function once(method, url, { body, headers, signal }) {
            const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort('timeout'), timeout);
            const relay = () => ctrl.abort('cancel');
            signal?.addEventListener('abort', relay, { once: true });
            try {
                const json = body !== undefined && !(body instanceof FormData) && !(body instanceof Blob);
                const response = await fetch(url, { method, signal: ctrl.signal, cache: revalidate && method === 'GET' ? 'no-cache' : 'no-store',
                    headers: { ...(json ? { 'Content-Type': 'application/json' } : {}), ...baseHeaders, ...headers },
                    body: body === undefined ? undefined : json ? JSON.stringify(body) : body });
                const text = await response.text();
                let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
                if (!response.ok) throw new ApiError((data && data.error) || `请求失败（${response.status}）`, { status: response.status, data });
                return data;
            } catch (e) {
                if (e instanceof ApiError) throw e;
                if (ctrl.signal.aborted) throw ctrl.signal.reason === 'timeout' ? new ApiError('请求超时，请稍后再试', { timeout: true }) : new ApiError('已取消', { aborted: true });
                throw new ApiError('连不上家里的服务，请检查网络', { status: 0 });
            } finally { clearTimeout(timer); signal?.removeEventListener('abort', relay); }
        }

        async function request(method, path, { query, body, headers, signal, key, retry = method === 'GET' } = {}) {
            const url = urlFor(path, query);
            if (key) { latest.get(key)?.abort(); }
            const keyed = key ? new AbortController() : null;
            if (keyed) { latest.set(key, keyed); signal?.addEventListener('abort', () => keyed.abort(), { once: true }); }
            const run = async () => {
                for (let attempt = 0; ; attempt++) {
                    try { return await once(method, url, { body, headers, signal: keyed?.signal || signal }); }
                    catch (e) {
                        const transient = !e.aborted && !e.timeout && (e.status === 0 || RETRY_STATUS.has(e.status));
                        if (!retry || !transient || attempt >= RETRY_DELAYS.length) throw e;
                        await wait(RETRY_DELAYS[attempt]);
                    }
                }
            };
            const share = method === 'GET' && !key && !signal && !headers;
            if (share && inflight.has(url)) return inflight.get(url);
            const promise = run().catch(e => { if (!e.aborted) onError?.(e); throw e; })
                .finally(() => { if (share) inflight.delete(url); if (key && latest.get(key) === keyed) latest.delete(key); });
            if (share) inflight.set(url, promise);
            return promise;
        }

        /** 上传文件并报进度（fetch 还拿不到上传进度，这里用 XHR）。onProgress 收到 0–1。 */
        function upload(path, body, { query, onProgress, method = 'POST', headers = {} } = {}) {
            return new Promise((resolve, reject) => {
                const xhr = new XMLHttpRequest();
                xhr.open(method, urlFor(path, query));
                for (const [k, v] of Object.entries({ ...baseHeaders, ...headers })) xhr.setRequestHeader(k, v);
                xhr.upload.onprogress = e => { if (e.lengthComputable) onProgress?.(e.loaded / e.total); };
                xhr.onload = () => {
                    let data = null; try { data = JSON.parse(xhr.responseText); } catch { data = xhr.responseText; }
                    if (xhr.status >= 200 && xhr.status < 300) resolve(data);
                    else { const e = new ApiError((data && data.error) || `上传失败（${xhr.status}）`, { status: xhr.status, data }); onError?.(e); reject(e); }
                };
                xhr.onerror = () => { const e = new ApiError('上传中断，请检查网络'); onError?.(e); reject(e); };
                xhr.send(body);
            });
        }

        return Object.freeze({
            get: (path, options) => request('GET', path, options),
            post: (path, body, options) => request('POST', path, { ...options, body: body ?? {} }),
            put: (path, body, options) => request('PUT', path, { ...options, body: body ?? {} }),
            delete: (path, options) => request('DELETE', path, options),
            request, upload, cancel: key => latest.get(key)?.abort()
        });
    }

    Kit.ApiError = ApiError;
    Kit.createApi = createApi;
})();

// ===== core/router.js =====
/* FamilyKit.createRouter —— 统一的导航模式。所有家庭应用都遵守同一套规则：
 *
 *   1. 页面（Tab）切换只"替换"地址，不留后退历史 —— 和 iOS / 安卓的底部 Tab 一样，返回键不会在 Tab 之间来回跳。
 *      地址里带着当前页面（#/queue），刷新或分享链接能直达。
 *   2. 叠在上面的东西（弹窗、抽屉、全屏播放页）才压入历史 —— 手机返回手势 / 浏览器后退永远是"关掉最上面一层"。
 *   3. 切换动画统一：往右边的 Tab 走，新页面从右边进来；往左走从左边进来（FamilyMotion.enter）。
 *
 *   const router = FamilyKit.createRouter({
 *       routes: {
 *           library: { el: 'catalog-pane', enter: params => loadCatalog() },
 *           queue:   { el: 'queue-pane',   enter: () => renderQueue() }
 *       },
 *       initial: () => prefs.get('view', 'library'),   // 地址里没有页面时去哪
 *       onChange: (name, params, from) => …             // 每次切换后（高亮 Tab、记住上次的页面）
 *   });
 *   router.start();                      // 读地址栏，进入第一个页面
 *   router.go('queue');                  // 切页（替换历史）
 *   router.go('song', { id }, { history: 'push' })   // 真正的"进入下一级"才用 push
 *   const close = router.openLayer('settings', () => sheet.hidden = true);   // 打开一层；返回键会调用 onClose
 *   close();                             // 界面上点"完成"时也走这里，历史会同步退一步
 */
(() => {
    'use strict';
    const Kit = window.FamilyKit = window.FamilyKit || {};

    function createRouter({ routes = {}, order = Object.keys(routes), initial, onChange, transition = true } = {}) {
        let current = null, params = {}, started = false;
        const layers = [], listeners = new Set();
        const paneOf = route => (typeof route?.el === 'string' ? document.getElementById(route.el) : route?.el || null);
        const panes = () => [...new Set(Object.values(routes).map(paneOf).filter(Boolean))];
        const parse = () => {
            const m = /^#\/([\w-]+)(?:\?(.*))?$/.exec(location.hash);
            return m && routes[m[1]] ? { name: m[1], params: Object.fromEntries(new URLSearchParams(m[2] || '')) } : null;
        };
        const hrefFor = (name, p) => { const q = new URLSearchParams(Object.entries(p || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString(); return `#/${name}${q ? '?' + q : ''}`; };
        const sameParams = (a, b) => JSON.stringify(a || {}) === JSON.stringify(b || {});
        const writeHistory = (mode, name, p) => {
            const state = { ...(history.state || {}), fkRoute: name, fkLayers: layers.length };
            try { history[mode === 'push' ? 'pushState' : 'replaceState'](state, '', location.pathname + location.search + hrefFor(name, p)); } catch {}
        };

        function show(name, p = {}, mode = 'replace') {
            const route = routes[name];
            if (!route) { console.warn('FamilyKit router：没有这个页面', name); return false; }
            const from = current, fromParams = params;
            if (from === name && sameParams(fromParams, p) && started) return false;
            current = name; params = { ...p }; started = true;
            const target = paneOf(route);
            if (target) for (const pane of panes()) pane.hidden = pane !== target;
            if (mode) writeHistory(mode, name, params);
            if (transition && from && from !== name && target) {
                const forward = order.indexOf(name) >= order.indexOf(from);
                window.FamilyMotion?.enter(target, { from: forward ? 'right' : 'left' });
            }
            try { route.enter?.(params, from); } catch (e) { console.error(`FamilyKit router：进入 ${name} 时出错`, e); }
            for (const fn of [...listeners]) fn(name, params, from);
            onChange?.(name, params, from);
            return true;
        }

        // 返回键：先关多出来的层，再看地址里的页面有没有变（前面用 push 进入的下一级页面）
        addEventListener('popstate', event => {
            const depth = Number(event.state?.fkLayers) || 0;
            while (layers.length > depth) { const layer = layers.pop(); try { layer.onClose?.(); } catch (e) { console.error(e); } }
            const target = parse();
            if (target && (target.name !== current || !sameParams(target.params, params))) show(target.name, target.params, null);
        });
        addEventListener('hashchange', () => { const target = parse(); if (target && target.name !== current) show(target.name, target.params, 'replace'); });

        const router = {
            get current() { return current; },
            get params() { return { ...params }; },
            get depth() { return layers.length; },
            start() {
                const target = parse(), fallback = typeof initial === 'function' ? initial() : initial;
                const name = target?.name || (routes[fallback] ? fallback : order[0]);
                show(name, target?.params || {}, 'replace');
                return router;
            },
            go(name, p = {}, { history: mode = 'replace' } = {}) { return show(name, p, mode); },
            back() { history.back(); },
            /** 打开一层（弹窗/抽屉/全屏页）。返回关闭函数；用户按返回键时也会调用 onClose。onClose 可能被调用一次，要能重复执行。 */
            openLayer(name, onClose) {
                const layer = { name, onClose };
                layers.push(layer);
                try { history.pushState({ ...(history.state || {}), fkLayers: layers.length, fkLayer: name }, '', location.href); } catch {}
                return () => { if (layers.includes(layer)) history.back(); };
            },
            subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
            href: hrefFor
        };
        return router;
    }

    Kit.createRouter = createRouter;
})();
