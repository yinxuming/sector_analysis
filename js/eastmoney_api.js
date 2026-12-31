/**
 * 东方财富API数据源模块
 * 通过代理或直连方式调用东方财富公开接口，获取板块分时资金流数据
 *
 * 接口说明：
 * - 使用 push2delay.eastmoney.com（有CORS头，支持直连；push2.eastmoney.com 服务器端请求会被拒绝）
 * - 板块列表：push2delay.eastmoney.com/api/qt/clist/get (fs=m:90+t:2 行业, fs=m:90+t:3 概念)
 * - 分时资金流：push2delay.eastmoney.com/api/qt/stock/fflow/kline/get (secid=90.BKxxxx, klt=1)
 * - 分时价格：push2his.eastmoney.com/api/qt/stock/trends2/get (secid=90.BKxxxx)
 */

const EastMoneyAPI = {

    // 板块类型映射：fs参数
    SECTOR_FS_MAP: {
        industry: 'm:90+t:2',   // 行业板块
        concept: 'm:90+t:3'     // 概念板块
    },

    // 板块名称到代码的缓存映射
    _sectorCodeMap: {
        industry: null,
        concept: null
    },

    // ===== 当日「题材-时间点」增量缓存（2026-12-24，下个交易日前有效）=====
    // 缓存 key 前缀 + 北京时间交易日 YYYY-MM-DD：跨日 key 变化即自然失效。
    // 结构：{ date, codes: { 'BK0478': { '09:31': 1.23, ... } } }（timeShort → 主力净流入亿元）
    // 每轮刷新只请求「缓存最新点 → 当前交易分钟」缺失的点，已追平的题材 0 请求，
    // 大幅降低请求数与响应体积，从根源避免东财按出口 IP 时间窗限流（502）。
    POINTS_CACHE_PREFIX: 'em_points_',
    _localCodeMap: { industry: null, concept: null },  // 内存态本地 sector_codes 映射

    // JSONP回调计数器
    _jsonpCounter: 0,

    // 全链路短熔断（2026-12-14 新增，2026-12-31 重构）：所有路径（代理/直连/JSONP）都失败后
    // 进入 10s 短熔断，避免对已被限流的东财继续打请求；熔断期内放行 1 个探测请求（半开），
    // 探测成功立即解除、失败则续 10s。原先 60s 全局一刀切会把后续几十个板块请求全部拒绝并刷屏报错。
    _breakerUntil: 0,
    _BREAKER_MS: 10 * 1000,
    _halfOpenProbeAt: 0,          // 熔断期内上一次放行探测请求的时间

    // ===== 东财直连策略（2026-12-24，移植后端 src/em_client.py 已验证方案）=====
    // 根因：东财 push2/push2delay 对出口 IP 按时间窗口内请求次数限流（约 4~5 次即 502），
    // 完整 Chrome UA + Referer 会加剧风控。后端已验证「简单 UA、无 Referer、域名轮换、
    // 请求间退避、连续失败早停」可稳定产出 240 点分时，前端对齐同一策略。
    // 2026-12-31：串行 3s 改为「并发 2 槽 + 最小间隔 1s + 失败指数退避」，首次全量拉取从 2 分钟降至约 30s；
    // 域名冷却 300s 缩短为 60s，避免一次限流把直连域名冻结 5 分钟。
    // 2026-12-31 补充：clist 分页原与 kline 共用 1s 间隔，实测第 4 页（前 3 页各 1s 间隔）易 502，
    // 故 clist 单独放宽（默认 1.5s，kline 仍 1s）；该间隔可在「设置」面板调整并持久化（setClistDelayMs）。
    EM_HEADERS: { 'X-Override-User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
    EM_HOSTS_CLIST: ['https://push2.eastmoney.com', 'https://push2delay.eastmoney.com'],
    EM_HOSTS_KLINE: ['https://push2delay.eastmoney.com', 'https://push2.eastmoney.com'],
    // CORS 直连 / JSONP 只用带 Access-Control-Allow-Origin 的 push2delay（push2 直连会被浏览器拦）
    EM_HOSTS_DIRECT: ['https://push2delay.eastmoney.com'],
    EM_CONCURRENCY: 2,            // 并发槽位数（流水线：一个等响应时另一个可发）
    EM_RETRY_DELAY_MS: 1000,      // 相邻两次请求发出的最小间隔（kline 等非 clist 请求）
    EM_CLIST_DELAY_MS: 1500,      // clist 分页最小间隔（原 1s 第 4 页易 502，默认 1.5s，设置面板可调）
    EM_CLIST_DELAY_MAX_MS: 10000, // clist 分页间隔可配置上限（防误填超大值卡死翻页）
    EM_BACKOFF_MS: 1000,          // 全链路失败后的基础退避（1s→2s→4s，上限 8s）
    EM_BACKOFF_MAX_MS: 8000,
    EM_BREAK_THRESHOLD: 3,        // 单域名连续失败阈值
    EM_COOLDOWN_MS: 60000,        // 单域名熔断冷却 60s
    EM_PATH_COOLDOWN_MS: 30000,   // 单路径（代理/直连/JSONP）连续 2 次失败后冷却 30s
    EM_PATH_FAIL_THRESHOLD: 2,
    EM_BATCH_FAIL_STREAK: 5,      // 批量拉取「真实失败」连续早停阈值（熔断拒绝不计入）
    MAX_INTRADAY_SECTORS: 40,     // 单次分时最多拉取板块数（覆盖预设，避免 topN=500 打爆限流）
    _hostFails: Object.create(null),
    _hostCooldown: Object.create(null),
    _pathHealth: Object.create(null),  // 路径健康度 {key: {fails, cooldownUntil}}，key=proxy:url / direct:host / jsonp:host
    _lastReqAt: 0,
    _activeCount: 0,
    _slotWaiters: [],
    _backoffUntil: 0,
    _backoffStep: 0,
    _queue: Promise.resolve(),

    /**
     * 构建代理URL（如果配置了代理）
     * 代理格式: 代理地址/proxy?target=encodeURIComponent(原始URL)
     * @param {string} originalUrl - 原始东方财富API URL
     * @param {string} proxyBase - 代理服务器地址
     * @returns {string} 经过代理转换的URL
     */
    _proxyUrl(originalUrl, proxyBase) {
        const proxy = proxyBase || CONFIG.apiProxy;
        if (proxy) {
            return `${proxy}/proxy?target=${encodeURIComponent(originalUrl)}`;
        }
        return originalUrl;
    },

    /**
     * 请求统一入口（2026-12-30）：无论是否走代理都用 fetch，取消 JSONP 分流
     * 直连也复用节流/域名轮换/简单 UA/熔断策略，不再绕过保护直接发 <script>；
     * 仅当 CORS 直连也被拦时才由 _fetchJson 兜底尝试 JSONP。
     * @param {string} url - 请求URL（不含callback参数）
     * @param {number} timeout - 超时时间(ms)
     * @returns {Promise<object>} 响应数据
     */
    _jsonp(url, timeout = 10000) {
        return this._fetchJson(url, timeout);
    },

    /**
     * 获取有效代理列表（主代理 + 备用多代理，兼容旧 apiProxyBackup 单值字段）
     * @returns {string[]} 代理基地址列表（已去空）
     */
    _getProxies() {
        const backups = Array.isArray(CONFIG.apiProxyBackups) && CONFIG.apiProxyBackups.length
            ? CONFIG.apiProxyBackups
            : (CONFIG.apiProxyBackup ? [CONFIG.apiProxyBackup] : []);
        return [CONFIG.apiProxy, ...backups].filter(Boolean);
    },

    /**
     * 返回当前代理模式描述（供设置面板显示「当前模式」）
     * @returns {string} 直连 / 代理(主) / 代理(主 + 备用N)
     */
    getProxyMode() {
        if (!CONFIG.apiProxy) return '直连东财';
        const proxies = this._getProxies();
        return proxies.length > 1 ? `代理(主 + 备用${proxies.length - 1})` : '代理(主)';
    },

    /**
     * 设置 clist 分页请求最小间隔（供设置面板调用，立即生效）
     * 非法/缺省值回退默认 1500ms；上限 EM_CLIST_DELAY_MAX_MS 防误填超大值卡死翻页
     * @param {number} ms - 间隔毫秒数（0 表示不额外等待，仅测试用）
     * @returns {number} 实际生效的间隔毫秒数
     */
    setClistDelayMs(ms) {
        const n = Number(ms);
        const v = Number.isFinite(n) && n >= 0
            ? Math.min(Math.round(n), this.EM_CLIST_DELAY_MAX_MS)
            : 1500;
        this.EM_CLIST_DELAY_MS = v;
        return v;
    },

    /**
     * 读取当前 clist 分页间隔（供设置面板回填显示）
     * @returns {number} 当前生效的 clist 分页间隔毫秒数
     */
    getClistDelayMs() {
        return this.EM_CLIST_DELAY_MS;
    },

    /**
     * 重置全部熔断状态（手动刷新时调用）：短熔断 + 域名级冷却/失败计数 + 路径健康度 + 退避
     * 避免用户点「刷新数据」后仍被冷却挡住、拿不到当日实时数据
     */
    resetCircuit() {
        this._breakerUntil = 0;
        this._halfOpenProbeAt = 0;
        this._kindBreaker = Object.create(null);   // 接口级熔断状态（clist / kline 各自隔离）
        this._hostFails = Object.create(null);
        this._hostCooldown = Object.create(null);
        this._pathHealth = Object.create(null);
        this._backoffUntil = 0;
        this._backoffStep = 0;
    },

    /** 清空当日「题材-时间点」增量缓存（「获取完整分时」强制全量重拉时调用） */
    clearPointsCache() {
        try {
            if (typeof localStorage !== 'undefined') {
                localStorage.removeItem(this._pointsCacheKey());
            }
        } catch (e) { /* 忽略 */ }
    },

    /**
     * 节流请求队列（2026-12-31 重构）：并发 EM_CONCURRENCY 个槽位 + 相邻请求最小间隔 EM_RETRY_DELAY_MS
     * + 全链路失败后的指数退避。槽位让一个请求等待响应时另一个可发出（流水线），
     * 最小间隔仍保证不会同时打多个请求到东财，兼顾速度与限流保护。
     * 用 Promise 链串行化而非单纯 sleep，使 Promise.all 与并发批次也依次排队。
     * @param {Function} fn - 实际发起请求的函数
     * @param {string} [kind] - 接口类型 clist / kline，用于选择最小间隔（clist 分页间隔更大）
     * @returns {Promise<any>} 请求结果
     */
    _throttle(fn, kind) {
        const minGap = kind === 'clist' && this.EM_CLIST_DELAY_MS > 0
            ? Math.max(this.EM_CLIST_DELAY_MS, this.EM_RETRY_DELAY_MS || 0)
            : (this.EM_RETRY_DELAY_MS || 0);
        const task = this._acquireSlot().then(async () => {
            const wait = Math.max(
                minGap - (Date.now() - (this._lastReqAt || 0)),
                (this._backoffUntil || 0) - Date.now()
            );
            if (wait > 0) await new Promise(r => setTimeout(r, wait));
            this._lastReqAt = Date.now();
            try {
                return await fn();
            } finally {
                this._releaseSlot();
            }
        });
        return task;
    },

    /** 获取一个并发槽位：未满立即取得，否则排队等待释放（槽位上限缺省为 1，保证任何环境下都不会死锁） */
    _acquireSlot() {
        const cap = this.EM_CONCURRENCY || 1;
        if ((this._activeCount || 0) < cap) {
            this._activeCount = (this._activeCount || 0) + 1;
            return Promise.resolve();
        }
        return new Promise(resolve => {
            (this._slotWaiters = this._slotWaiters || []).push(resolve);
        });
    },

    /** 释放并发槽位：优先唤醒排队任务（槽位直接移交），否则归还 */
    _releaseSlot() {
        const waiters = this._slotWaiters || [];
        if (waiters.length) {
            waiters.shift()();
        } else {
            this._activeCount = Math.max(0, (this._activeCount || 0) - 1);
        }
    },

    /** 全链路失败后进入指数退避（1s→2s→4s，上限 EM_BACKOFF_MAX_MS），成功后清零 */
    _markBackoff() {
        this._backoffStep = Math.min((this._backoffStep || 0) + 1, 4);
        const ms = Math.min(this.EM_BACKOFF_MS * Math.pow(2, this._backoffStep - 1), this.EM_BACKOFF_MAX_MS);
        this._backoffUntil = Date.now() + ms;
    },

    /**
     * 记录路径（代理/直连/JSONP）健康度：连续失败达阈值则冷却该路径，期间直接跳过不再等待超时
     * @param {string} key - 路径键
     * @param {boolean} ok - 本次是否成功
     */
    _markPathResult(key, ok) {
        const health = this._pathHealth || (this._pathHealth = Object.create(null));
        const h = health[key] || (health[key] = { fails: 0, cooldownUntil: 0 });
        if (ok) { h.fails = 0; h.cooldownUntil = 0; return; }
        h.fails += 1;
        if (h.fails >= this.EM_PATH_FAIL_THRESHOLD) {
            h.cooldownUntil = Date.now() + this.EM_PATH_COOLDOWN_MS;
            console.debug(`请求路径冷却${this.EM_PATH_COOLDOWN_MS / 1000}s（连续失败${h.fails}次）: ${key}`);
        }
    },

    /** 路径是否处于冷却期 */
    _isPathCooling(key) {
        const h = this._pathHealth && this._pathHealth[key];
        return !!(h && h.cooldownUntil && Date.now() < h.cooldownUntil);
    },

    /**
     * 按接口类型选择东财域名（域名轮换 + 冷却跳过，对齐后端 em_client.py）
     * clist 用 push2→push2delay，kline 用 push2delay→push2；全部冷却时取最早解冻域名。
     * direct=true（CORS 直连/JSONP）时只用带 CORS 头的 push2delay，避免浏览器拦截无 CORS 头的 push2。
     * @param {string} url - 原始东财 URL
     * @param {boolean} [direct] - 是否为浏览器直连
     * @returns {{url: string, host: string}} 替换域名后的 URL 与所选域名
     */
    _pickHost(url, direct) {
        const isKline = url.indexOf('/fflow/kline/get') >= 0;
        const pool = direct ? this.EM_HOSTS_DIRECT
            : (isKline ? this.EM_HOSTS_KLINE : this.EM_HOSTS_CLIST);
        const now = Date.now();
        const available = pool.filter(h => now >= (this._hostCooldown[h] || 0));
        const host = available.length ? available[0] : pool.slice().sort(
            (a, b) => (this._hostCooldown[a] || 0) - (this._hostCooldown[b] || 0))[0];
        return { url: url.replace(/https:\/\/[^/]+/, host), host: host };
    },

    /**
     * 记录域名请求结果：成功清零失败计数，连续失败达阈值触发域名级冷却
     * @param {string} host - 东财域名
     * @param {boolean} ok - 本次是否成功
     */
    _markHostResult(host, ok) {
        if (ok) {
            this._hostFails[host] = 0;
            this._hostCooldown[host] = 0;   // 成功即解除该域名冷却
            return;
        }
        const fails = (this._hostFails[host] || 0) + 1;
        this._hostFails[host] = fails;
        if (fails >= this.EM_BREAK_THRESHOLD) {
            const now = Date.now();
            const prev = this._hostCooldown[host] || 0;
            this._hostCooldown[host] = now + this.EM_COOLDOWN_MS;
            // 日志降噪：冷却期内重复失败只记 debug，避免每次失败都 warn 刷屏
            const msg = `东财域名熔断(${host} 冷却${this.EM_COOLDOWN_MS / 1000}s)：连续失败${fails}次`;
            if (now >= prev) console.warn(msg); else console.debug(msg + '（冷却期内）');
        }
    },

    /**
     * 通过 fetch 的通用请求（节流 + 域名轮换 + 主备多代理自动切换 + 直连/CORS兜底）
     * 尝试顺序: 主代理 → 备用代理1..N → CORS直连 fetch → JSONP直连兜底
     * 请求头用简单 UA、无 Referer（对齐后端已验证指纹）；配置了令牌时加 X-Proxy-Token
     * 2026-12-31 重构：熔断改短熔断+半开探测；各路径按健康度排序/冷却跳过；直连只用 push2delay；
     * 全链路失败进入指数退避而非 60s 全局冻结。
     * @param {string} url - 原始东方财富API URL
     * @param {number} timeout - 超时时间(ms)
     * @returns {Promise<object>} 响应数据
     */
    /** 接口类型（熔断隔离维度）：kline 与 clist 各自独立熔断，clist 失败不再拖死 kline */
    _apiKind(url) {
        return url && url.indexOf('/fflow/kline/get') >= 0 ? 'kline' : 'clist';
    },

    /** 取某接口类型的熔断状态（缺省创建），结构 {until, probeAt} */
    _kindBreakerState(kind) {
        const map = this._kindBreaker || (this._kindBreaker = Object.create(null));
        return map[kind] || (map[kind] = { until: 0, probeAt: 0 });
    },

    /**
     * 是否处于熔断拒绝期：按接口类型隔离，熔断期内每 EM_BREAKER_MS 放行 1 个探测请求（半开）
     * @param {string} kind - clist / kline
     * @returns {boolean} true 表示本次请求应被拒绝
     */
    _isBreakerHold(kind) {
        const st = this._kindBreakerState(kind);
        const now = Date.now();
        if (now >= (st.until || 0)) return false;
        if (now >= (st.probeAt || 0)) {
            st.probeAt = now + this._BREAKER_MS;   // 放行一个探测，下一个探测需再等一个周期
            return false;
        }
        return true;
    },

    /** 构造熔断拒绝错误（emBreaker 标记供批量层识别，不计入早停） */
    _breakerError(kind) {
        const st = this._kindBreakerState(kind);
        const err = new Error('API熔断中（' + new Date(st.until).toLocaleTimeString() + ' 后重试）');
        err.emBreaker = true;
        return err;
    },

    /** 解除某接口类型的熔断（请求成功时调用） */
    _clearBreaker(kind) {
        const st = this._kindBreakerState(kind);
        st.until = 0;
        st.probeAt = 0;
        this._breakerUntil = 0;
        this._halfOpenProbeAt = 0;
    },

    /**
     * 触发某接口类型的短熔断（全链路失败时调用）：重置半开探测窗口，同步旧字段保持兼容
     * @param {string} kind - clist / kline
     * @returns {boolean} 触发前是否已处于熔断（用于日志降噪：仅在「新进入熔断」时 warn）
     */
    _setBreaker(kind) {
        const st = this._kindBreakerState(kind);
        const now = Date.now();
        const already = now < (st.until || 0);
        st.until = now + this._BREAKER_MS;
        st.probeAt = 0;
        this._breakerUntil = st.until;     // 兼容旧字段（批量重试等待、resetCircuit）
        this._halfOpenProbeAt = 0;
        return already;
    },

    /**
     * 某接口类型距离熔断解冻的剩余毫秒数（批量重试等待用，按接口隔离避免 clist 熔断拖慢 kline）
     * @param {string} kind - clist / kline
     * @returns {number} 剩余毫秒，未熔断为 0
     */
    _breakerRemaining(kind) {
        const st = this._kindBreakerState(kind);
        return Math.max(0, (st.until || 0) - Date.now());
    },

    async _fetchJson(url, timeout = 15000) {
        const kind = this._apiKind(url);
        // 熔断拒绝在进入节流队列之前快速失败：被拒绝的请求不占槽位、不等退避，避免整批白等几十秒
        if (this._isBreakerHold(kind)) throw this._breakerError(kind);
        return this._throttle(async () => {
            // 排队期间可能已进入熔断，槽位内再判一次
            if (this._isBreakerHold(kind)) throw this._breakerError(kind);
            const proxies = this._getProxies().filter(p => !this._isPathCooling('proxy:' + p));
            const direct = this._pickHost(url, true);
            const tryDirect = !this._isPathCooling('direct:' + direct.host);
            const tryJsonp = !this._isPathCooling('jsonp:' + direct.host);
            let lastErr = null;

            // 单次 fetch 封装：带超时与简单 UA（CORS 直连时无需自定义头，避免触发预检失败）
            const doFetch = async (targetUrl, proxy) => {
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), timeout);
                const headers = proxy
                    ? { 'X-Override-User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
                    : {};
                if (proxy && CONFIG.apiProxyToken) headers['X-Proxy-Token'] = CONFIG.apiProxyToken;
                try {
                    const resp = await fetch(targetUrl, { signal: controller.signal, headers });
                    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                    return await resp.json();
                } finally {
                    clearTimeout(timer);
                }
            };

            // 1. 依次尝试主代理 → 备用代理1..N（未勾选走代理时 proxies 为空，直接跳过进入直连）
            for (const proxy of proxies) {
                const picked = this._pickHost(url);
                try {
                    const proxyUrl = this._proxyUrl(picked.url, proxy);
                    const data = await doFetch(proxyUrl, proxy);
                    console.debug(`代理请求成功: ${proxy}`);
                    this._onRequestOk('proxy:' + proxy, picked.host, kind);
                    return data;
                } catch (err) {
                    console.debug(`代理请求失败 ${proxy}: ${err.message}`);
                    this._markPathResult('proxy:' + proxy, false);
                    lastErr = err;
                }
            }

            // 2. CORS 直连 fetch（push2delay 有 Access-Control-Allow-Origin: *，浏览器可直接读）
            if (tryDirect) {
                try {
                    const data = await doFetch(direct.url, null);
                    console.debug(proxies.length ? '代理均失败，CORS 直连成功' : '直连模式：CORS fetch 成功');
                    this._onRequestOk('direct:' + direct.host, direct.host, kind);
                    return data;
                } catch (err) {
                    console.debug(`CORS 直连失败 ${direct.host}: ${err.message}`);
                    this._markPathResult('direct:' + direct.host, false);
                    this._markHostResult(direct.host, false);
                    lastErr = err;
                }
            }

            // 3. JSONP 直连兜底（CORS 头缺失或被拦时最后尝试）
            if (tryJsonp) {
                try {
                    const data = await this._jsonpDirect(direct.url, timeout);
                    this._onRequestOk('jsonp:' + direct.host, direct.host, kind);
                    return data;
                } catch (err) {
                    console.debug(`JSONP 直连失败 ${direct.host}: ${err.message}`);
                    this._markPathResult('jsonp:' + direct.host, false);
                    lastErr = err;
                }
            }

            // 全链路失败：按接口类型短熔断（clist/kline 互不牵连）+ 指数退避（见 _markBackoff）
            const alreadyBroken = this._setBreaker(kind);
            this._markBackoff();
            if (proxies.length) this._markHostResult(this._pickHost(url).host, false);
            // 日志降噪：熔断期内重复失败（含半开探测失败）只记 debug，新进入熔断才 warn
            const failMsg = `东财API[${kind}]全链路失败，短熔断${this._BREAKER_MS / 1000}s后探测: ${lastErr ? lastErr.message : ''}`;
            if (alreadyBroken) console.debug(failMsg); else console.warn(failMsg);
            throw lastErr || new Error('东财API全链路失败');
        }, kind);
    },

    /**
     * 请求成功：解除该接口类型熔断（按 kind）+ 退避，记录路径与域名健康
     * @param {string} pathKey - 路径键
     * @param {string} host - 东财域名
     * @param {string} [kind] - 接口类型 clist / kline
     */
    _onRequestOk(pathKey, host, kind) {
        if (kind) this._clearBreaker(kind); else { this._breakerUntil = 0; this._halfOpenProbeAt = 0; }
        this._backoffUntil = 0;
        this._backoffStep = 0;
        this._markPathResult(pathKey, true);
        if (host) this._markHostResult(host, true);
    },

    /** 北京时间 Date（UTC+8 显式换算，避免运行环境时区差异） */
    _bjNow() {
        return new Date(Date.now() + 8 * 3600 * 1000);
    },

    /** 北京时间交易日 YYYY-MM-DD（增量缓存 key 维度，下个交易日自然失效） */
    _bjDate() {
        return this._bjNow().toISOString().slice(0, 10);
    },

    /** 北京时间 HH:mm（用于判断当前已到的分时点） */
    _bjHHmm() {
        const d = this._bjNow();
        return String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0');
    },

    /**
     * 计算北京时间当前已走过的交易分钟数（用于估算「只补缺失点」的 lmt）。
     * 交易时段 09:30-11:30 + 13:00-15:00，共 240 分钟；非交易时段钳位到边界。
     * @returns {number} 0~240 分钟
     */
    _bjTradeMinutes() {
        const hhmm = this._bjHHmm();
        const [h, m] = hhmm.split(':').map(Number);
        const mins = h * 60 + m;
        const openAM = 9 * 60 + 30, closeAM = 11 * 60 + 30;
        const openPM = 13 * 60, closePM = 15 * 60;
        if (mins < openAM) return 0;
        if (mins <= closeAM) return mins - openAM;
        if (mins < openPM) return 120;
        if (mins <= closePM) return 120 + (mins - openPM);
        return 240;
    },

    /** 当日增量缓存 key */
    _pointsCacheKey(date) {
        return this.POINTS_CACHE_PREFIX + (date || this._bjDate());
    },

    /**
     * 读取当日「题材-时间点」增量缓存；日期不符或无 localStorage 时返回空缓存
     * @param {string} date - 北京时间交易日
     * @returns {{date: string, codes: Object}} 缓存对象
     */
    _loadPointsCache(date) {
        const empty = { date: date || this._bjDate(), codes: Object.create(null) };
        try {
            if (typeof localStorage === 'undefined') return empty;
            const raw = localStorage.getItem(this._pointsCacheKey(empty.date));
            if (!raw) return empty;
            const parsed = JSON.parse(raw);
            // 缓存日期非当日（跨交易日）即失效重建
            if (!parsed || parsed.date !== empty.date || !parsed.codes) return empty;
            return parsed;
        } catch (e) { return empty; }
    },

    /**
     * 保存当日「题材-时间点」增量缓存，配额满时淘汰旧交易日缓存后重试一次
     * @param {{date: string, codes: Object}} cache - 缓存对象
     */
    _savePointsCache(cache) {
        try {
            if (typeof localStorage === 'undefined') return;
            const key = this._pointsCacheKey(cache.date);
            try {
                localStorage.setItem(key, JSON.stringify(cache));
            } catch (e) {
                // 清理其他交易日的增量缓存后重试
                const keys = [];
                for (let i = localStorage.length - 1; i >= 0; i--) {
                    const k = localStorage.key(i);
                    if (k && k.indexOf(this.POINTS_CACHE_PREFIX) === 0 && k !== key) keys.push(k);
                }
                keys.forEach(k => localStorage.removeItem(k));
                localStorage.setItem(key, JSON.stringify(cache));
            }
        } catch (e) { /* 存储不可用忽略，不影响取数 */ }
    },

    /**
     * 加载板块名称→代码映射（来自静态 sector_codes_{type}.json，0 次东财请求）
     * 已选择板块模式下据此只取已选板块代码，避免全量 clist 分页；失败返回 null 回退 clist。
     * @param {string} sectorType - industry/concept
     * @returns {Promise<Object|null>} { name: {code, changePct, turnoverYi} }
     */
    async _loadLocalCodeMap(sectorType) {
        if (this._localCodeMap[sectorType]) return this._localCodeMap[sectorType];
        try {
            const resp = await fetch(CONFIG.dataPath + 'sector_codes_' + sectorType + '.json');
            if (!resp.ok) return null;
            const payload = await resp.json();
            const list = (payload && payload.sectors) || [];
            if (!list.length) return null;
            const map = Object.create(null);
            for (const s of list) {
                if (s && s.name && s.code) {
                    map[s.name] = {
                        code: s.code,
                        changePct: s.change_pct || 0,
                        turnoverYi: s.turnover_yi || 0
                    };
                }
            }
            this._localCodeMap[sectorType] = map;
            console.log(`本地板块代码映射: ${Object.keys(map).length}个 (${sectorType})`);
            return map;
        } catch (e) {
            console.warn(`本地板块代码映射加载失败(${sectorType}):`, e.message);
            return null;
        }
    },

    /**
     * 传统JSONP直连请求
     * @param {string} url - 请求URL（不含callback参数）
     * @param {number} timeout - 超时时间(ms)
     * @returns {Promise<object>} 响应数据
     */
    _jsonpDirect(url, timeout = 10000) {
        return new Promise((resolve, reject) => {
            const callbackName = `em_callback_${++this._jsonpCounter}_${Date.now()}`;
            const script = document.createElement('script');
            let timer = null;

            // 清理函数
            const cleanup = () => {
                if (timer) clearTimeout(timer);
                delete window[callbackName];
                if (script.parentNode) script.parentNode.removeChild(script);
            };

            // 回调函数
            window[callbackName] = (data) => {
                cleanup();
                resolve(data);
            };

            // 超时处理
            timer = setTimeout(() => {
                cleanup();
                reject(new Error('JSONP request timeout'));
            }, timeout);

            // 添加callback参数
            const separator = url.includes('?') ? '&' : '?';
            script.src = `${url}${separator}cb=${callbackName}`;
            script.onerror = () => {
                cleanup();
                reject(new Error('JSONP script load error'));
            };

            document.head.appendChild(script);
        });
    },

    /**
     * 获取板块列表（含代码映射）
     * 东方财富API每次最多返回100条，需要分页获取全部板块
     * @param {string} sectorType - 板块类型 industry/concept
     * @returns {Promise<Array>} 板块列表 [{code, name, mainNetInflow, changePct, ...}]
     */
    async fetchSectorList(sectorType = 'industry') {
        const fs = this.SECTOR_FS_MAP[sectorType] || this.SECTOR_FS_MAP.industry;
        const allSectors = [];
        const codeMap = {};
        let page = 1;
        const pageSize = 100;  // API每次最多返回100条

        // 2026-12-31：逐页 try/catch，某页 502 不再丢弃已成功的前几页；
        // clist 熔断拒绝属保护机制（clist 独立冷却，不影响 kline），降为 debug 且立即停止翻页
        while (true) {
            const url = `https://push2delay.eastmoney.com/api/qt/clist/get?pn=${page}&pz=${pageSize}&po=1&np=1&fltt=2&invt=2&fid=f62&fs=${fs}&fields=f12,f14,f3,f6,f62`;
            let resp;
            try {
                resp = await this._jsonp(url);
            } catch (err) {
                if (err && err.emBreaker) {
                    console.debug(`板块列表被clist熔断拒绝，保留已获取${allSectors.length}条`);
                } else {
                    console.warn(`板块列表第${page}页获取失败，保留已获取${allSectors.length}条: ${err.message}`);
                }
                break;
            }

            if (!resp || !resp.data || !resp.data.diff || resp.data.diff.length === 0) {
                break;
            }

            const items = resp.data.diff;
            for (const item of items) {
                const name = item.f14;
                const code = item.f12;
                codeMap[name] = code;

                allSectors.push({
                    code: code,
                    name: name,
                    changePct: item.f3,
                    turnover: item.f6 || 0,          // 成交额（元）
                    turnoverYi: +((item.f6 || 0) / 1e8).toFixed(2),  // 成交额（亿元）
                    mainNetInflow: item.f62,
                    mainNetInflowYi: +(item.f62 / 1e8).toFixed(2),
                });
            }

            // 已获取全部数据则退出
            const total = resp.data.total || 0;
            if (allSectors.length >= total || items.length < pageSize) {
                break;
            }
            page++;
        }

        // 缓存映射（同时回填 _localCodeMap，供已选板块模式复用、避免重复 clist）
        // 一条都没拿到（clist 熔断/限流）时保留原有映射，不用空映射覆盖导致已选板块模式失效
        if (allSectors.length > 0) {
            this._sectorCodeMap[sectorType] = codeMap;
            const localMap = Object.create(null);
            allSectors.forEach(s => {
                localMap[s.name] = { code: s.code, changePct: s.changePct || 0, turnoverYi: s.turnoverYi || 0 };
            });
            this._localCodeMap[sectorType] = localMap;
        }
        console.log(`获取板块列表: ${allSectors.length}个 (${sectorType})`);
        return allSectors;
    },

    /**
     * 获取板块分时资金流数据（分钟级），带当日「题材-时间点」增量缓存
     * 东财 kline 的 lmt 取最近 N 个点；先按缓存已有点数与当前交易分钟数计算缺口，
     * 只请求缺失点数（+2 缓冲防边界错位），再把新点合并回缓存，已追平则 0 请求。
     * @param {string} sectorCode - 板块代码（如BK0478）
     * @param {number} limit - 最大返回条数（240）
     * @param {Object} cache - 当日增量缓存 {date, codes}，可选
     * @param {Object} [status] - 可选输出：{failed:Set, rejected:Set} 记录本次请求结果，供批量层决定重试
     * @returns {Promise<Array>} 分时资金流 [{time, timeShort, mainInflow, ...}]
     */
    async fetchSectorFlowMinute(sectorCode, limit = 240, cache = null, status = null) {
        const cachedPoints = cache && cache.codes && cache.codes[sectorCode];
        const cachedCount = cachedPoints ? Object.keys(cachedPoints).length : 0;
        const expected = this._bjTradeMinutes();  // 当前北京时间已到的交易分钟数
        // 已追平当前交易分钟（且缓存点数已覆盖预期）：直接还原缓存，不发任何请求
        if (cachedCount > 0 && cachedCount >= expected) {
            return this._pointsToFlows(cachedPoints, cache.date);
        }
        // 只请求缺失的点（+2 缓冲）；盘前 expected=0 时退化为全量 limit
        const need = expected > 0 ? Math.min(limit, Math.max(2, expected - cachedCount + 2)) : limit;
        const secid = `90.${sectorCode}`;
        const url = `https://push2delay.eastmoney.com/api/qt/stock/fflow/kline/get?fields1=f1,f2,f3,f4,f5&fields2=f51,f52,f53,f54,f55,f56,f57&secid=${secid}&klt=1&lmt=${need}`;

        try {
            const resp = await this._jsonp(url);
            if (!resp || !resp.data || !resp.data.klines) {
                if (status) status.failed.add(sectorCode);
                return cachedCount > 0 ? this._pointsToFlows(cachedPoints, cache.date) : [];
            }

            // 解析klines: "2026-06-12 14:51,419255199.0,-214277921.0,-200206777.0,248181948.0,171073251.0"
            // 字段: 时间,主力净流入,超大单净流入,大单净流入,中单净流入,小单净流入
            const flows = resp.data.klines.map(line => {
                const parts = line.split(',');
                return {
                    time: parts[0],                              // "2026-06-12 14:51"
                    timeShort: parts[0].split(' ')[1] || parts[0], // "14:51"
                    mainInflow: +parts[1],                       // 主力净流入（元）
                    mainInflowYi: +(parts[1] / 1e8).toFixed(4),  // 亿元
                    hugeInflow: +parts[2],                       // 超大单净流入
                    bigInflow: +parts[3],                        // 大单净流入
                    mediumInflow: +parts[4],                     // 中单净流入
                    smallInflow: +parts[5],                      // 小单净流入
                };
            });
            // 合并到当日增量缓存（仅保存主力净流入亿元，体积最小）并返回完整序列
            if (cache) {
                const points = cache.codes[sectorCode] || (cache.codes[sectorCode] = Object.create(null));
                flows.forEach(f => { points[f.timeShort] = f.mainInflowYi; });
                return this._pointsToFlows(points, cache.date);
            }
            return flows;
        } catch (err) {
            // 2026-12-31 日志降噪：熔断拒绝是保护机制的正常行为，降为 debug 不再刷屏；
            // 真实网络失败才 warn。失败分类写入 status 供批量层重试（熔断拒绝不计入早停）
            if (err && err.emBreaker) {
                console.debug(`板块${sectorCode}请求被熔断拒绝，沿用缓存`);
                if (status) status.rejected.add(sectorCode);
            } else {
                console.warn(`获取板块${sectorCode}分时资金流失败: ${err && err.message}`);
                if (status) status.failed.add(sectorCode);
            }
            return cachedCount > 0 ? this._pointsToFlows(cachedPoints, cache.date) : [];
        }
    },

    /** 将「timeShort → mainInflowYi」缓存点还原为分时资金流数组（按时间升序） */
    _pointsToFlows(points, date) {
        const d = date || this._bjDate();
        return Object.keys(points).sort().map(t => ({
            time: d + ' ' + t,
            timeShort: t,
            mainInflow: +(points[t] * 1e8),
            mainInflowYi: points[t]
        }));
    },

    /**
     * 批量获取多个板块的分时资金流数据（2026-12-31 重构）
     * 第一轮按序拉取，失败/被熔断拒绝的板块在短熔断结束后自动重试一轮（最多 1 轮）；
     * 早停只统计「真实失败」，熔断拒绝是保护机制的正常行为不计入，避免一次限流中止整批。
     * 当日增量缓存：已追平当前交易分钟的板块 0 请求直接还原缓存。
     * @param {Array<string>} sectorCodes - 板块代码列表
     * @param {number} limit - 每个板块返回数据条数
     * @param {number} concurrency - 并发请求数（保留参数，实际由 _throttle 槽位控制）
     * @param {Object} cache - 当日增量缓存
     * @param {number} retryRounds - 失败板块重试轮数（默认 1）
     * @returns {Promise<Object>} {code: [flowData]}
     */
    async fetchBatchSectorFlow(sectorCodes, limit = 240, concurrency = 1, cache = null, retryRounds = 1) {
        const results = {};
        const status = { failed: new Set(), rejected: new Set() };
        let failStreak = 0;
        let aborted = false;
        const runOnce = async (codes) => {
            for (const code of codes) {
                if (failStreak >= this.EM_BATCH_FAIL_STREAK) {
                    console.warn(`东财分时连续真实失败${failStreak}个板块，判定数据源受限，提前中止本轮拉取`);
                    aborted = true;
                    return;
                }
                try {
                    const flows = await this.fetchSectorFlowMinute(code, limit, cache, status);
                    results[code] = flows;
                    // 熔断拒绝是保护机制的正常行为不计入早停；真实失败/无数据才累计
                    if (!status.rejected.has(code)) failStreak = flows.length ? 0 : failStreak + 1;
                } catch (err) {
                    results[code] = [];
                    status.failed.add(code);
                    failStreak += 1;
                }
            }
        };
        await runOnce(sectorCodes);

        // 重试轮：等短熔断过期后对失败/被拒绝的板块再拉一次（最多 retryRounds 轮）
        for (let round = 0; round < retryRounds && !aborted; round++) {
            const retryCodes = [...status.failed, ...status.rejected].filter(c => sectorCodes.includes(c));
            if (!retryCodes.length) break;
            // 只等待 kline 接口自身的熔断解冻（clist 熔断不影响分时拉取）
            const waitMs = Math.min(this._breakerRemaining('kline'), this._BREAKER_MS);
            if (waitMs > 0) await new Promise(r => setTimeout(r, waitMs));
            status.failed.clear();
            status.rejected.clear();
            failStreak = 0;
            console.log(`分时重试第${round + 1}轮：${retryCodes.length}个板块`);
            await runOnce(retryCodes);
        }
        return results;
    },

    /**
     * 获取板块名称对应的代码
     * @param {string} sectorName - 板块名称
     * @param {string} sectorType - 板块类型
     * @returns {Promise<string|null>} 板块代码（如BK0478）
     */
    async getSectorCode(sectorName, sectorType = 'industry') {
        // 检查缓存
        if (this._sectorCodeMap[sectorType] && this._sectorCodeMap[sectorType][sectorName]) {
            return this._sectorCodeMap[sectorType][sectorName];
        }

        // 重新获取板块列表
        await this.fetchSectorList(sectorType);

        return this._sectorCodeMap[sectorType]?.[sectorName] || null;
    },

    /**
     * 构建与本地JSON数据格式兼容的分时图数据
     * 从东方财富API获取数据，转换为前端分时图组件所需格式
     * @param {string} sectorType - 板块类型
     * @param {number} topN - 取前N个板块
     * @returns {Promise<Object>} 分时图数据
     */
    async buildIntradayData(sectorType = 'industry', topN = 30, selectedNames = null) {
        // 2026-12-24：加载当日「题材-时间点」增量缓存（下个交易日前有效）
        const cache = this._loadPointsCache();
        let displaySectors;

        // 已选择板块模式：优先用静态 sector_codes 映射只取已选板块，跳过全量 clist 分页（省 4~5 次请求）
        // 若本地映射不全（如概念 sector_codes 仅 300 条、预设缺部分），仅拉一次 clist 补齐并回填内存映射，
        // 后续刷新即可 0 次 clist；且只对已选板块发 kline，绝不请求未选板块
        if (selectedNames && selectedNames.length > 0) {
            const codeMap = await this._loadLocalCodeMap(sectorType);
            const missing = codeMap
                ? selectedNames.filter(n => !codeMap[n])
                : selectedNames.slice();
            if (missing.length > 0) {
                const sectors = await this.fetchSectorList(sectorType);
                if (sectors.length) {
                    // 将 clist 结果合并进内存映射，避免下次刷新再拉 clist
                    const merged = codeMap || Object.create(null);
                    sectors.forEach(s => {
                        if (s && s.name && s.code) merged[s.name] = {
                            code: s.code, changePct: s.changePct || 0, turnoverYi: s.turnoverYi || 0
                        };
                    });
                    this._localCodeMap[sectorType] = merged;
                }
            }
            const finalMap = this._localCodeMap[sectorType] || Object.create(null);
            displaySectors = [];
            for (const name of selectedNames) {
                if (finalMap[name]) displaySectors.push({ name: name, ...finalMap[name] });
            }
        } else {
            // 未指定已选板块：按 topN 从 clist 排名取，单次上限 MAX_INTRADAY_SECTORS
            const sectors = await this.fetchSectorList(sectorType);
            displaySectors = sectors.slice(0, topN);
        }
        if (displaySectors.length > this.MAX_INTRADAY_SECTORS) {
            displaySectors = displaySectors.slice(0, this.MAX_INTRADAY_SECTORS);
        }

        // 2. 批量获取分时资金流（串行 + 连续失败早停 + 当日增量缓存：只请求缺失点）
        const codes = displaySectors.map(s => s.code);
        const flowData = await this.fetchBatchSectorFlow(codes, 240, 1, cache);
        this._savePointsCache(cache);

        // 3. 构建全局时间轴：取所有板块时间点的并集并升序排列（2026-12-30 修复）
        // 不能只取第一个有数据板块的 times：收盘后部分板块可能因限流失败退回当日增量缓存的
        // 上午短序列，若以首个板块为准，即使其余板块已拿到 15:00 完整数据，全局曲线仍停在上午。
        // 并集保证只要任一板块拿到最新时间点，整张图就能覆盖到最新；缺失点按 null 对齐。
        // 同时校验数据日期：开市前调用东方财富API会返回上一交易日的数据，
        // 此时不应当作今日数据展示，需返回null让前端显示"暂无分时数据"
        const timeSet = new Set();
        let flowDate = null;
        for (const code of codes) {
            const flows = flowData[code] || [];
            for (const f of flows) {
                if (f.timeShort) timeSet.add(f.timeShort);
            }
            if (!flowDate && flows.length > 0) {
                // flow.time格式为"2026-07-01 14:51"，提取日期部分
                flowDate = (flows[0].time || '').split(' ')[0] || null;
            }
        }
        const times = Array.from(timeSet).sort();

        if (times.length === 0) return null;

        // 日期校验：东财 flowDate 为北京时间日期，今日也按北京时间(+8h)取，
        // 避免北京 00:00-08:00 时 UTC 日期落后一天、把当日数据误判为旧数据
        const todayStr = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
        if (flowDate && flowDate !== todayStr) {
            console.warn(`东方财富API返回的是${flowDate}的数据（非今日${todayStr}），可能开市前调用，忽略本次数据`);
            return null;
        }

        // 4. 构建每个板块的分时数据（klines返回的是累计主力净流入，直接使用）
        // 2026-12-31 曲线连续：板块请求失败时只拿到当日增量缓存的前半段，并集时间轴之后半段为 null
        // 会让曲线中途断开。对有前值的 null 点用最后有效值延续（前值保持），并记录 data_until
        // （最后真实数据时间）供图例标注「⚠截至HH:mm」；全程无数据的板块不伪造，保持 null。
        const sectorsData = displaySectors.map(sector => {
            const flows = flowData[sector.code] || [];
            const flowMap = {};
            flows.forEach(f => { flowMap[f.timeShort] = f.mainInflowYi; });

            const data = times.map(t => {
                const val = flowMap[t];
                return val !== undefined ? +val.toFixed(4) : null;
            });
            let lastVal = null;
            let lastRealIdx = -1;
            for (let i = 0; i < data.length; i++) {
                if (data[i] === null) {
                    if (lastVal !== null) data[i] = lastVal;
                } else {
                    lastVal = data[i];
                    lastRealIdx = i;
                }
            }
            const dataUntil = (lastRealIdx >= 0 && lastRealIdx < data.length - 1) ? times[lastRealIdx] : null;

            // 最后一个有效值作为最终值
            let finalValue = 0;
            for (let i = data.length - 1; i >= 0; i--) {
                if (data[i] !== null) {
                    finalValue = data[i];
                    break;
                }
            }

            return {
                name: sector.name,
                data: data,
                final_value: +finalValue.toFixed(2),
                change_pct: sector.changePct || 0,
                turnover_yi: sector.turnoverYi || 0,
                data_until: dataUntil   // 非 null 表示该板块后半段为延续值（请求失败），图例需标注
            };
        });

        // 按最终值降序排列
        sectorsData.sort((a, b) => b.final_value - a.final_value);

        // 5. 构建兼容格式（date 与校验口径一致，用北京时间）
        const today = new Date();
        const dateStr = new Date(today.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);

        return {
            update_time: today.toLocaleString('zh-CN'),
            date: dateStr,
            indicator: '今日',
            sector_type: sectorType === 'industry' ? '行业资金流' : '概念资金流',
            times: times,
            sectors: sectorsData,
            source: 'eastmoney'  // 标记数据来源
        };
    },

    /**
     * 构建与本地JSON数据格式兼容的实时排名数据
     * @param {string} sectorType - 板块类型
     * @returns {Promise<Object>} 实时排名数据
     */
    async buildRealtimeData(sectorType = 'industry', selectedNames = null) {
        const sectors = await this.fetchSectorList(sectorType);
        if (sectors.length === 0) return null;

        // 按已选板块名称过滤
        const displaySectors = selectedNames && selectedNames.length > 0
            ? sectors.filter(s => selectedNames.includes(s.name))
            : sectors;

        const today = new Date();

        return {
            update_time: today.toLocaleString('zh-CN'),
            indicator: '今日',
            sector_type: sectorType === 'industry' ? '行业资金流' : '概念资金流',
            sectors: displaySectors.map(s => ({
                name: s.name,
                main_net_inflow_yi: s.mainNetInflowYi,
                change_pct: s.changePct,
                turnover_yi: s.turnoverYi,
                // 净流入占成交额比例 = 净流入 / 成交额 * 100
                main_net_inflow_pct: (s.turnoverYi && s.turnoverYi > 0)
                    ? +(s.mainNetInflowYi / s.turnoverYi * 100).toFixed(2)
                    : 0
            })),
            source: 'eastmoney'
        };
    }
};
