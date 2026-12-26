/**
 * ============================================================
 *  CF Best IP · Cloudflare 优选 IP Worker  (v3.8.3)
 *  https://github.com/LeilaoMi/cf-best-ip
 * ============================================================
 *
 *  功能（与代码 1:1 对齐）：
 *   - 多源聚合 + KV 持久化  +  Cron 每 6 小时自动刷新
 *   - CF 官方 IPv4 CIDR 二次校验，只保留 AS13335 真 CF anycast
 *   - hostmonit 三网预测速数据 + colo / 国家识别
 *   - 自动同步 Cloudflare DNS A 记录 (cf./ct./cu./cm. 四子域)
 *   - 页面客户端实测延迟 (浏览器 <img> HTTPS 握手计时)
 *   - /sub 明文 IP 列表订阅 (v2rayN / DDNS 互通) + /api/preferred-ips (EDT 格式)
 *
 *  环境变量（wrangler secret put / dashboard 添加）：
 *    CF_API_TOKEN              可选，同步 DNS 的 Cloudflare API Token (Zone:DNS:Edit)
 *    CF_ZONE_ID                可选，目标域名 Zone ID
 *    CF_RECORD_NAME            可选，主 A 记录名，例如 cf.example.com
 *    ROOT_DOMAIN               可选，显式限制 DNS 同步根域，例如 example.com
 *    ALLOWED_HOSTS             可选，逗号分隔的页面/API 入口 host 白名单
 *    CF_DNS_BY_CARRIER         可选，"1" 启用按运营商分别同步 (ct./cu./cm. 前缀)
 *    DNS_TOP_N                 可选，DNS 同步取前 N 个 IP，默认 10
 *    CF_DNS_IPV6                可选，设 "1" 同步 AAAA 记录（默认关闭）
 *    API_IPS_REQUIRE_TOKEN      可选，设 "1" 后 /api/ips 需要 Bearer token
 *    API_IPS_RATE_LIMIT         可选，/api/ips 每 IP 每分钟限额，默认 60
 *    REFRESH_TOKEN             可选但强烈建议，手动刷新 /api/refresh 的 Bearer token
 *    ALLOW_PUBLIC_REFRESH      可选，设 "1" 才允许无 token 手动刷新（不推荐）
 *    ECH_REPORT_TOKEN          可选，ECH 探测器上报 /api/ech-report 的独立 Bearer token（未配置则该接口禁用）
 *    ECH_REPORT_RATE_LIMIT     可选，/api/ech-report 每 IP 每分钟限额，默认 10
 *    TELEGRAM_BOT_TOKEN /
 *    TELEGRAM_CHAT_ID          可选，Cron 完成后推送通知
 *
 *  项目主路由：
 *    /                         展示页（uouin 风，处理页面测速）
 *    /api/ips                  JSON 节点列表（支持 carrier / country / colo 过滤；每行带 ech 打标，?ech=1 排除 ECH 受限 IP）
 *    /api/ech-report           POST，ECH 探测器上报（ECH_REPORT_TOKEN）
 *    /api/refresh              手动触发拉取 + 同步 DNS（60s 冷却）
 *    /api/stats                统计信息
 *    /api/dns/current          看 CF 当前 DNS 记录 + 最近一次同步结果
 *    /sub                      明文 IP 订阅
 *    /api/preferred-ips        EDT 格式订阅
 */


// ============================================================
// 1. 常量 / 数据源 / 字典
// ============================================================
import { isCfNativeIp } from "./cidr.js";
import { isRateLimitError, planDnsRecordSync } from "./dns.js";
import { createRateLimitState, hitRateLimit } from "./ratelimit.js";
import { ECH_MAX_BODY_BYTES, ECH_STATUS_KEY, makeEchLookup, mergeEchStatus, readBodyLimited, validateEchReport } from "./ech.js";
import { applyStabilityScores, backoffSkipCycles, countByCarrier, qualityGuard, sourceHealth } from "./scoring.js";

const VERSION = "3.9.1";

const DEFAULT_CFG = {
  topN: 30,
  probeConcurrency: 20,
  countryBlocklist: ["CN"],         // 默认屏蔽中国大陆 colo
  // ===== v2.1 cfnb 融合新增 =====
  // 可用性二次检测：用 api.090227.xyz/check 验证 IP 真能反代
  availabilityCheckEnabled: false,
  availabilityCheckApi: "https://api.090227.xyz/check",
  availabilityCheckTimeoutMs: 4000,
  availabilityCheckConcurrency: 16,
  // DNS 同步阶段独立黑名单（默认 cfnb 28 国）
  dnsBlocklistEnabled: true,
  dnsBlocklist: ["BD","BI","BY","CD","CF","CN","CU","DE","ET","HK","IR","KP","LY","MO","NG","NL","PK","RU","SD","SO","SY","TH","TW","UA","VE","VN","YE","ZW"],
  // IP 风险等级过滤（DNS 阶段）
  dnsRiskFilterEnabled: false,
  dnsRiskMaxLevel: "高风险",     // 极度纯净/纯净/轻微风险/高风险/极度危险
  riskCheckApi: "https://api.ipapi.is/",
  riskCheckTimeoutMs: 4000,
  // 分国家 TopN 模式（off = 全局 TopN）
  perCountryMode: false,
  perCountryTopN: 1,
};

const SOURCES = [
  // ===== v2.4 hostmonit (uouin.com / ipdb.030101.xyz 同款源):带真实延迟/丢包/速度 =====
  {
    name: "hostmonit/三网实测",
    url: "https://api.hostmonit.com/get_optimization_ip",
    type: "hostmonit_json",
    method: "POST",
    body: { key: "o1zrmHAF" },
    category: "cf-native",
    critical: false, // 2026-10-15: hostmonit 已实质死亡(526)，不再作为 critical 源阻塞更新
  },
  // ===== v2.6 社区高星 CF native 源(纯 CF 段,大幅提升 cf-native 数量) =====
  { name: "joname1/BestCFip",           url: "https://raw.githubusercontent.com/joname1/BestCFip/main/ipv4.txt", type: "text", category: "cf-native" },
  { name: "joname1/BestCFip/ipv6",      url: "https://raw.githubusercontent.com/joname1/BestCFip/main/ipv6.txt", type: "v6_text", category: "cf-native" },
  { name: "KafeMars/cloudflare_ips",    url: "https://raw.githubusercontent.com/KafeMars/best-ips-domains/main/cf-bestips.txt", type: "text", category: "cf-native" },
  { name: "KafeMars/US_IP4",            url: "https://raw.githubusercontent.com/KafeMars/best-ips-domains/main/US_IP4", type: "text", category: "cf-native" },
  { name: "KafeMars/HK_IP4",            url: "https://raw.githubusercontent.com/KafeMars/best-ips-domains/main/HK_IP4", type: "text", category: "cf-native" },
  { name: "KafeMars/JP_IP4",            url: "https://raw.githubusercontent.com/KafeMars/best-ips-domains/main/CF-BestIPs-JP", type: "text", category: "cf-native" },
  { name: "KafeMars/SG_IP4",            url: "https://raw.githubusercontent.com/KafeMars/best-ips-domains/main/CF-BestIPs-SG", type: "text", category: "cf-native" },
  // 2026-10-15: KafeMars/EU_IP4 上游已删除且无替代文件，移除该源
  { name: "addressesapi/ip.164746.xyz", url: "https://addressesapi.090227.xyz/ip.164746.xyz", type: "carrier", category: "cf-native" },
  { name: "addressesapi/CloudFlareYes", url: "https://addressesapi.090227.xyz/CloudFlareYes", type: "carrier", category: "cf-native" },
  { name: "addressesapi/cmcc",          url: "https://addressesapi.090227.xyz/cmcc", type: "carrier", category: "cf-native" },
  { name: "addressesapi/ct",            url: "https://addressesapi.090227.xyz/ct",   type: "carrier", category: "cf-native" },
  { name: "ip.164746.xyz/ipTop",        url: "https://ip.164746.xyz/ipTop10.html",   type: "html", category: "cf-native" },
  // ===== v2.1 cfnb 新增源 =====
  // wtf-359 已并入 countrymerge，下行保留注释仅作历史记录

  // ===== v2.2 IPDB by ymyuuu/030101.xyz：用 GitHub raw 镜像绕开 CF 出站黑名单 =====
  // 030101.xyz 的 API 把 Cloudflare 数据中心 IP 段拉黑了，从 Worker 直接调会 403。
  // 但同作者把数据自动同步到了 github.com/ymyuuu/IPDB 仓库，raw 链路畅通。
  // ===== v3.2 DustinWin/BestCF 索引裡入 CMLiussss 全免费子域 + wetest 微测网 =====
  // addressesapi/* 与 CMLiussss/* 同属 090227.xyz 系列（不同子域），内容有重叠但不完全相同，都保留以提高覆盖率
  { name: "CMLiussss/cm", url: "https://cf.090227.xyz/cmcc", type: "carrier", category: "cf-native", aliasOf: "addressesapi/cmcc" },
  { name: "CMLiussss/cu", url: "https://cf.090227.xyz/cu",   type: "carrier", category: "cf-native" },
  { name: "CMLiussss/ct", url: "https://cf.090227.xyz/ct",   type: "carrier", category: "cf-native" },
  { name: "wetest.vip/cloudflare", url: "https://www.wetest.vip/page/cloudflare/address_v4.html", type: "uouin_html", category: "cf-native" },
  { name: "IPDB/bestcf-csv",            url: "https://raw.githubusercontent.com/ymyuuu/IPDB/main/BestCF/ipv4.csv", type: "ipdb_csv", category: "cf-native" }, // 2026-10-15: 切到带实测数据的 CSV
  // ===== 2026-10-15 bestcf.pages.dev 深挖：TG 原生分享者（经 Leo 确认是 TG 真人，非 GitHub 用户）=====
  // uouin/麒麟优选：商业域名检测公司，全国测速节点，带延迟+速度+运营商三元数据（hostmonit 死后最佳替代）
  { name: "uouin/麒麟优选",               url: "https://bestcf.pages.dev/uouin/all.txt", type: "uouin_text", category: "cf-native" },
  // nirevil：TG 分享者，带 colo+延迟（速度多为 0，只取延迟）
  { name: "nirevil",                      url: "https://bestcf.pages.dev/nirevil/ipv4.txt", type: "nirevil_text", category: "cf-native" },
  // s5gy/lzj：TG 分享者，纯文本，量大新鲜
  { name: "s5gy",                          url: "https://bestcf.pages.dev/s5gy/all.txt", type: "text", category: "cf-native" },
  { name: "lzj",                           url: "https://bestcf.pages.dev/lzj/all.txt", type: "text", category: "cf-native" },
  // xinyitang3/Mia优选：Mia 的源，Leo 熟
  { name: "xinyitang3",                    url: "https://bestcf.pages.dev/xinyitang3/ipv4.txt", type: "text", category: "cf-native" },
  // 注：IPDB/proxy（上面已配置 proxy.txt）已对应 030101.xyz?type=proxy，不再重复配置
];

// 常见 colo → 国家映射（cdn-cgi/trace 也能直接给国家，但缓存一份方便筛选）
const COLO_TO_COUNTRY = {
  HKG: "HK", NRT: "JP", KIX: "JP", ICN: "KR", TPE: "TW", SIN: "SG", KUL: "MY",
  BKK: "TH", SGN: "VN", MNL: "PH", BOM: "IN", MAA: "IN", DEL: "IN",
  LAX: "US", SJC: "US", SEA: "US", ORD: "US", IAD: "US", DFW: "US", ATL: "US",
  EWR: "US", MIA: "US", DEN: "US", BOS: "US", SFO: "US",
  YYZ: "CA", YVR: "CA", LHR: "GB", MAN: "GB", AMS: "NL", FRA: "DE", DUS: "DE",
  CDG: "FR", MRS: "FR", MAD: "ES", BCN: "ES", MXP: "IT", FCO: "IT", ZRH: "CH",
  WAW: "PL", VIE: "AT", PRG: "CZ", ARN: "SE", HEL: "FI", OSL: "NO", CPH: "DK",
  SVO: "RU", DME: "RU", IST: "TR", DXB: "AE", TLV: "IL", JNB: "ZA", CPT: "ZA",
  GRU: "BR", GIG: "BR", EZE: "AR", SCL: "CL", BOG: "CO", LIM: "PE", MEX: "MX",
  SYD: "AU", MEL: "AU", AKL: "NZ",
};

const COUNTRY_FLAGS = {
  HK: "🇭🇰", JP: "🇯🇵", KR: "🇰🇷", TW: "🇹🇼", SG: "🇸🇬", US: "🇺🇸", CA: "🇨🇦",
  GB: "🇬🇧", DE: "🇩🇪", FR: "🇫🇷", NL: "🇳🇱", AU: "🇦🇺", RU: "🇷🇺", IN: "🇮🇳",
  BR: "🇧🇷", MX: "🇲🇽", IT: "🇮🇹", ES: "🇪🇸", CN: "🇨🇳", TH: "🇹🇭", MY: "🇲🇾",
};

const CARRIER_LABEL = { CT: "电信", CU: "联通", CM: "移动", CMCC: "移动", CF: "通用", DEF: "通用" };

function sourceMeta(name) {
  return SOURCES.find(x => x.name === name) || null;
}
function sourceSignalName(src) {
  return src?.aliasOf || src?.name || "unknown";
}
function qualityForIp(x) {
  if (x.tested) return { testedBy: x.measuredBy || "hostmonit", confidence: "high" };
  const sources = x.sources || [];
  if (sources.length >= 2) return { testedBy: "source", confidence: "medium" };
  return { testedBy: "source", confidence: "low" };
}
function withQuality(x) {
  return { ...x, quality: x.quality || qualityForIp(x) };
}
function testedCount(ips = []) {
  return ips.filter(x => x.tested && x.measuredIn === "cn").length;
}
function criticalSourceFailed(sourceStats = []) {
  return sourceStats.some(x => x.critical && (x.error || !x.count));
}

// 中国大陆三大运营商 ASN（用于按访问者 IP 猜运营商）
const CN_ASN_TO_CARRIER = {
  4134: "CT", 4812: "CT", 4847: "CT", 17621: "CT", 17623: "CT",
  23724: "CT", 24134: "CT", 24138: "CT", 58453: "CT", 134543: "CT", 137692: "CT",
  4837: "CU", 9929: "CU", 10099: "CU", 17816: "CU",
  9808: "CM", 24400: "CM", 24445: "CM", 56040: "CM", 56041: "CM", 56042: "CM", 9394: "CM", 56046: "CM",
};

/** 从 request.cf 抽访问者信息 + 猜运营商 */
function getVisitor(request) {
  const cf = request.cf || {};
  const asn = cf.asn || null;
  const asOrg = cf.asOrganization || "";
  let carrier = CN_ASN_TO_CARRIER[asn] || null;
  if (!carrier && asOrg) {
    const o = asOrg.toLowerCase();
    if (o.includes("unicom") || o.includes("cnc") || o.includes("cncgroup")) carrier = "CU";
    else if (o.includes("china telecom") || o.includes("chinanet")) carrier = "CT";
    else if (o.includes("china mobile") || o.includes("cmcc") || o.includes("cmnet")) carrier = "CM";
  }
  return {
    country: cf.country || null,
    region: cf.regionCode || null,
    city: cf.city || null,
    asn,
    asOrg: asOrg || null,
    colo: cf.colo || null,
    carrier,
  };
}

// ============================================================
// 2. 工具函数
// ============================================================
const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "x-frame-options": "DENY",
};
const NO_STORE_HEADERS = { "cache-control": "no-store, max-age=0" };
const SUB_CACHE_HEADERS = { "cache-control": "public, max-age=1800, s-maxage=1800, stale-while-revalidate=600" };
function cspHeader(nonce) {
  const scriptSrc = nonce ? `'nonce-${nonce}'` : "'self'";
  return `default-src 'self'; script-src ${scriptSrc}; style-src 'unsafe-inline'; img-src * data:; connect-src 'self'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'`;
}
function responseHeaders(extra = {}, opts = {}) {
  return { ...SECURITY_HEADERS, "content-security-policy": cspHeader(opts.nonce), ...NO_STORE_HEADERS, ...extra };
}
function json(obj, init = {}) {
  return new Response(JSON.stringify(obj, null, 2), {
    status: init.status || 200,
    headers: responseHeaders({ "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*", ...(init.headers || {}) }),
  });
}
function text(body, init = {}) {
  return new Response(body, {
    status: init.status || 200,
    headers: responseHeaders({ "content-type": "text/plain; charset=utf-8", "access-control-allow-origin": "*", ...(init.headers || {}) }),
  });
}
function makeNonce() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes));
}
function html(body, nonce = makeNonce()) {
  const rendered = typeof body === "function" ? body(nonce) : body;
  return new Response(rendered, { headers: responseHeaders({ "content-type": "text/html; charset=utf-8" }, { nonce }) });
}
function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), ms)),
  ]);
}
async function pMap(items, fn, concurrency = 10) {
  const out = new Array(items.length);
  let i = 0;
  async function worker() {
    while (true) {
      const idx = i++;
      if (idx >= items.length) return;
      try { out[idx] = await fn(items[idx], idx); } catch (e) { out[idx] = { error: String(e) }; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return out;
}
function uniqBy(arr, keyFn) {
  const map = new Map();
  for (const x of arr) {
    const k = keyFn(x);
    if (!map.has(k)) map.set(k, { ...x });
    else {
      const cur = map.get(k);
      cur.sources = Array.from(new Set([...(cur.sources || []), ...(x.sources || [])]));
      // 如果新进来的 IP 有 tested 数据而当前的没,接管 delay/loss/mbps/colo/tested
      if (x.tested && !cur.tested) {
        cur.delay = x.delay;
        cur.loss = x.loss;
        cur.mbps = x.mbps;
        cur.colo = x.colo;
        cur.tested = true;
        cur.measuredBy = x.measuredBy;
        cur.measuredIn = x.measuredIn;
      }
    }
  }
  return Array.from(map.values());
}
function flag(country) { return COUNTRY_FLAGS[country] || "🌐"; }
function carrierName(c) { return CARRIER_LABEL[c] || c || "通用"; }
function constantTimeEqual(a, b) {
  a = String(a || "");
  b = String(b || "");
  const n = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < n; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}
function bearerToken(request) {
  const h = request.headers.get("authorization") || "";
  return h.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : "";
}
function queryToken(request) {
  try { return new URL(request.url).searchParams.get("token") || ""; }
  catch { return ""; }
}
function requestToken(request) {
  return bearerToken(request) || queryToken(request);
}
function getRequestHost(request) {
  try { return normalizeHostname(new URL(request.url).host); }
  catch { return ""; }
}
function getAllowedHosts(env) {
  return String(env.ALLOWED_HOSTS || "")
    .split(",")
    .map(normalizeHostname)
    .filter(Boolean);
}
function isAllowedHost(request, env) {
  const allowed = getAllowedHosts(env);
  if (!allowed.length) return true;
  return allowed.includes(getRequestHost(request));
}
function requireAllowedHost(request, env) {
  if (isAllowedHost(request, env)) return null;
  return json({ ok: false, error: "host-not-allowed", host: getRequestHost(request) }, { status: 421 });
}
function adminToken(request) {
  return bearerToken(request);
}
function isAdminAuthorized(request, env) {
  if (!env.ADMIN_TOKEN) return false;
  return constantTimeEqual(adminToken(request), env.ADMIN_TOKEN);
}
function requireAdminAuth(request, env) {
  if (isAdminAuthorized(request, env)) return null;
  return json({ ok: false, error: "unauthorized", hint: "需要 Authorization: Bearer <ADMIN_TOKEN>" }, { status: 401 });
}
function requireRefreshAuth(request, env) {
  if (request.method !== "POST") {
    return json({ ok: false, error: "method-not-allowed", hint: "请使用 POST" }, { status: 405, headers: { allow: "POST" } });
  }
  if (env.ALLOW_PUBLIC_REFRESH === "1") return null;
  const token = requestToken(request);
  if (env.ADMIN_TOKEN && constantTimeEqual(token, env.ADMIN_TOKEN)) return null;
  if (!env.REFRESH_TOKEN) {
    return json({ ok: false, error: "refresh-token-not-configured", hint: "请先配置 REFRESH_TOKEN secret，或仅依赖 Cron 自动刷新" }, { status: 503 });
  }
  if (!constantTimeEqual(token, env.REFRESH_TOKEN)) {
    return json({ ok: false, error: "unauthorized", hint: "需要 Authorization: Bearer <REFRESH_TOKEN> 或 <ADMIN_TOKEN>" }, { status: 401 });
  }
  return null;
}
function isApiIpsAuthorized(request, env) {
  const token = bearerToken(request);
  if (env.ADMIN_TOKEN && constantTimeEqual(token, env.ADMIN_TOKEN)) return true;
  return Boolean(env.API_IPS_TOKEN && constantTimeEqual(token, env.API_IPS_TOKEN));
}
/** isolate 内的限流计数（合并同 key 的 KV 写入）。 */
const rateLimitState = createRateLimitState();
/**
 * 每 IP 每分钟限流（KV 计数，近似、fail-open）。
 * @param {Request} request
 * @param {object} env
 * @param {string} keyPrefix 计数 key 前缀（如 "api_ips"、"sub"）
 * @param {string} limitEnv 限额变量名；值为 "0" 时关闭
 * @param {number} defLimit 变量未设置时的默认限额
 * @returns {Promise<Response | null>} 超限返回 429，否则 null；KV 读写失败不会抛出
 */
async function rateLimitByIp(request, env, keyPrefix, limitEnv, defLimit) {
  if (env[limitEnv] === "0" || !env.KV) return null;
  const limit = Math.max(1, Number(env[limitEnv] || defLimit));
  const now = Math.floor(Date.now() / 60000);
  const ip = request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for") || "unknown";
  const key = `rate:${keyPrefix}:${now}:${ip}`;
  // KV 同 key 每秒只能写一次：写入合并 + 读写失败 fail-open，计数失败绝不返回 500（见 src/ratelimit.js）
  const r = await hitRateLimit({ kv: env.KV, key, limit, state: rateLimitState, exempt: isApiIpsAuthorized(request, env) });
  if (r.degraded) console.warn(`rate limit ${keyPrefix} degraded: ${r.degraded}`);
  if (r.limited) {
    return json({ ok: false, error: "rate-limited", retryAfter: 60 }, { status: 429, headers: { "retry-after": "60" } });
  }
  return null;
}
async function requireApiIpsAccess(request, env) {
  if (env.API_IPS_REQUIRE_TOKEN === "1" && !isApiIpsAuthorized(request, env) && !isEchReportAuthorized(request, env)) {
    return json({ ok: false, error: "unauthorized", hint: "需要 Authorization: Bearer <API_IPS_TOKEN> 或 <ADMIN_TOKEN>" }, { status: 401 });
  }
  return rateLimitByIp(request, env, "api_ips", "API_IPS_RATE_LIMIT", 60);
}
async function requireSubAccess(request, env) {
  // 订阅被 DDNS/客户端高频轮询，加宽松限流防刷；ADMIN/API token 持有者豁免
  return rateLimitByIp(request, env, "sub", "SUB_RATE_LIMIT", 30);
}

/**
 * /api/ech-report 鉴权：只认独立的 ECH_REPORT_TOKEN（Bearer 头，常量时间比较）。
 * @returns {Response | null} 未配置 → 503；token 不符 → 401；通过 → null
 */
function requireEchReportAuth(request, env) {
  // 独立 secret，不复用 ADMIN/REFRESH token；未配置即视为接口禁用
  if (!env.ECH_REPORT_TOKEN) {
    return json({ ok: false, error: "ech-report-disabled", hint: "请先配置 ECH_REPORT_TOKEN secret" }, { status: 503 });
  }
  if (!constantTimeEqual(bearerToken(request), env.ECH_REPORT_TOKEN)) {
    return json({ ok: false, error: "unauthorized", hint: "需要 Authorization: Bearer <ECH_REPORT_TOKEN>" }, { status: 401 });
  }
  return null;
}
/**
 * 请求是否携带有效的 ECH_REPORT_TOKEN（Bearer 头，常量时间比较；未配置 secret 时恒为 false）。
 * 只用于给探测器放宽 /api/ips 的行数上限；token 错误时调用方按公共请求处理，不返回 401。
 * @returns {boolean}
 */
function isEchReportAuthorized(request, env) {
  if (!env.ECH_REPORT_TOKEN) return false;
  return constantTimeEqual(bearerToken(request), env.ECH_REPORT_TOKEN);
}
/**
 * 读取 KV ech:status；任何读取/解析失败都返回 null，保证 /api/ips 不受影响。
 * @returns {Promise<object | null>}
 */
async function loadEchStatus(env) {
  // ECH 打标只是附加信息：KV 读取失败时返回 null，/api/ips 照常输出（ech 字段为 null）
  try { return await kvGet(env, ECH_STATUS_KEY, null); }
  catch { return null; }
}

// BestCF.pages.dev 等聚合页的标题/广告行（如 "162.159.198.1:443#... | 10-16 12:39 | BestCF.pages.dev"）不是优选结果
function isPromoLine(line) {
  return /bestcf\.pages\.dev/i.test(line);
}
// BestCF 标题行固定使用的占位 IP，被其它源原样转抄（如 KafeMars JP/SG），一律剔除
const PLACEHOLDER_IPS = new Set(["162.159.197.1", "162.159.198.1"]);

const IP_RE = /\b((?:25[0-5]|2[0-4]\d|[01]?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|[01]?\d?\d)){3})\b/g;

const IPv6_RE = /(?<![\w:])([0-9a-fA-F:]{6,39})(?::(\d{1,5}))?(?:#([\w-]+))?/;

function parseLine(line) {
  const m = line.match(/(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{1,5}))?(?:#([\w-]+))?/);
  if (m) {
  let carrier = null;
  let country = null;
  if (m[3]) {
    const tag = m[3].toUpperCase().split("-")[0];
    if (["CT", "CU", "CM", "CMCC", "CF"].includes(tag)) {
      carrier = tag === "CMCC" ? "CM" : tag;
    } else if (/^[A-Z]{2}$/.test(tag)) {
      country = tag;
    }
  }
    return { ip: m[1], port: m[2] ? +m[2] : 443, carrier, country };
  }
  // IPv6 fallback
  const v6 = line.match(IPv6_RE);
  if (!v6) return null;
  let carrier6 = null, country6 = null;
  if (v6[3]) {
    const tag = v6[3].toUpperCase().split("-")[0];
    if (["CT","CU","CM","CMCC","CF"].includes(tag)) carrier6 = tag === "CMCC" ? "CM" : tag;
    else if (/^[A-Z]{2}$/.test(tag)) country6 = tag;
  }
  return { ip: v6[1], port: v6[2] ? +v6[2] : 443, carrier: carrier6, country: country6 };
}

// ============================================================
// 2b. cfnb 融合：自适应国家解析 + 可用性二次检测 + IP 风险等级
// ============================================================

// 中文国名 → 国家代码（来自 cfnb，全球覆盖）
const CN_TO_CODE = {
  "阿富汗":"AF","奥兰群岛":"AX","阿尔巴尼亚":"AL","阿尔及利亚":"DZ","美属萨摩亚":"AS","安道尔":"AD",
  "安哥拉":"AO","安圭拉":"AI","南极洲":"AQ","安提瓜和巴布达":"AG","阿根廷":"AR","亚美尼亚":"AM",
  "阿鲁巴":"AW","澳大利亚":"AU","奥地利":"AT","阿塞拜疆":"AZ","巴哈马":"BS","巴林":"BH",
  "孟加拉国":"BD","孟加拉":"BD","巴巴多斯":"BB","白俄罗斯":"BY","比利时":"BE","伯利兹":"BZ",
  "贝宁":"BJ","百慕大":"BM","不丹":"BT","玻利维亚":"BO","波黑":"BA","博茨瓦纳":"BW","巴西":"BR",
  "文莱":"BN","保加利亚":"BG","布基纳法索":"BF","布隆迪":"BI","柬埔寨":"KH","喀麦隆":"CM",
  "加拿大":"CA","佛得角":"CV","开曼群岛":"KY","中非":"CF","乍得":"TD","智利":"CL","中国":"CN",
  "圣诞岛":"CX","哥伦比亚":"CO","科摩罗":"KM","刚果(布)":"CG","刚果(金)":"CD","库克群岛":"CK",
  "哥斯达黎加":"CR","科特迪瓦":"CI","克罗地亚":"HR","古巴":"CU","塞浦路斯":"CY","捷克":"CZ",
  "丹麦":"DK","吉布提":"DJ","多米尼克":"DM","多米尼加":"DO","厄瓜多尔":"EC","埃及":"EG",
  "萨尔瓦多":"SV","赤道几内亚":"GQ","厄立特里亚":"ER","爱沙尼亚":"EE","埃塞俄比亚":"ET",
  "斐济":"FJ","芬兰":"FI","法国":"FR","加蓬":"GA","冈比亚":"GM","格鲁吉亚":"GE","德国":"DE",
  "加纳":"GH","希腊":"GR","格陵兰":"GL","格林纳达":"GD","关岛":"GU","危地马拉":"GT","几内亚":"GN",
  "几内亚比绍":"GW","圭亚那":"GY","海地":"HT","梵蒂冈":"VA","洪都拉斯":"HN","香港":"HK",
  "匈牙利":"HU","冰岛":"IS","印度":"IN","印度尼西亚":"ID","伊朗":"IR","伊拉克":"IQ","爱尔兰":"IE",
  "以色列":"IL","意大利":"IT","牙买加":"JM","日本":"JP","约旦":"JO","哈萨克斯坦":"KZ","肯尼亚":"KE",
  "基里巴斯":"KI","朝鲜":"KP","韩国":"KR","科威特":"KW","吉尔吉斯斯坦":"KG","老挝":"LA","拉脱维亚":"LV",
  "黎巴嫩":"LB","莱索托":"LS","利比里亚":"LR","利比亚":"LY","列支敦士登":"LI","立陶宛":"LT",
  "卢森堡":"LU","澳门":"MO","马其顿":"MK","马达加斯加":"MG","马拉维":"MW","马来西亚":"MY",
  "马尔代夫":"MV","马里":"ML","马耳他":"MT","马绍尔群岛":"MH","毛里塔尼亚":"MR","毛里求斯":"MU",
  "墨西哥":"MX","密克罗尼西亚":"FM","摩尔多瓦":"MD","摩纳哥":"MC","蒙古":"MN","黑山":"ME",
  "摩洛哥":"MA","莫桑比克":"MZ","缅甸":"MM","纳米比亚":"NA","瑙鲁":"NR","尼泊尔":"NP","荷兰":"NL",
  "新喀里多尼亚":"NC","新西兰":"NZ","尼加拉瓜":"NI","尼日尔":"NE","尼日利亚":"NG","纽埃":"NU",
  "挪威":"NO","阿曼":"OM","巴基斯坦":"PK","帕劳":"PW","巴勒斯坦":"PS","巴拿马":"PA","巴布亚新几内亚":"PG",
  "巴拉圭":"PY","秘鲁":"PE","菲律宾":"PH","波兰":"PL","葡萄牙":"PT","波多黎各":"PR","卡塔尔":"QA",
  "罗马尼亚":"RO","俄罗斯":"RU","卢旺达":"RW","萨摩亚":"WS","圣马力诺":"SM","沙特阿拉伯":"SA","沙特":"SA",
  "塞内加尔":"SN","塞尔维亚":"RS","塞舌尔":"SC","塞拉利昂":"SL","新加坡":"SG","斯洛伐克":"SK",
  "斯洛文尼亚":"SI","所罗门群岛":"SB","索马里":"SO","南非":"ZA","南苏丹":"SS","西班牙":"ES",
  "斯里兰卡":"LK","苏丹":"SD","苏里南":"SR","斯威士兰":"SZ","瑞典":"SE","瑞士":"CH","叙利亚":"SY",
  "台湾":"TW","塔吉克斯坦":"TJ","坦桑尼亚":"TZ","泰国":"TH","东帝汶":"TL","多哥":"TG","托克劳":"TK",
  "汤加":"TO","特立尼达和多巴哥":"TT","突尼斯":"TN","土耳其":"TR","土库曼斯坦":"TM","图瓦卢":"TV",
  "乌干达":"UG","乌克兰":"UA","阿联酋":"AE","英国":"GB","美国":"US","乌拉圭":"UY","乌兹别克斯坦":"UZ",
  "瓦努阿图":"VU","委内瑞拉":"VE","越南":"VN","西撒哈拉":"EH","也门":"YE","赞比亚":"ZM","津巴布韦":"ZW",
};

/**
 * 从任意标签提取标准两位国家代码
 * 支持 4 种格式：纯代码 (US)、中文名 (美国)、emoji 国旗 (🇺🇸)、混合 (🇺🇸 美国 LAX)
 * @param {string} label
 * @returns {string|null}
 */
function extractCountryCode(label) {
  if (!label) return null;
  const s = String(label).trim();
  if (!s) return null;

  // 运营商标签不是国家代码，提前排除
  const CARRIER_TOKENS = new Set(["CT", "CU", "CM", "CMCC", "CF", "DEF"]);

  // 1) 标准两位大写
  const tokens = s.split(/[\s,;|/_-]+/);
  for (const tk of tokens) {
    const cleaned = tk.replace(/^[\d\s\-_.|#]+/, "").trim();
    if (/^[A-Z]{2}$/.test(cleaned) && !CARRIER_TOKENS.has(cleaned)) return cleaned;
  }
  // 2) 中文名
  for (const tk of tokens) {
    const noEmoji = tk.replace(/[\u{1F1E6}-\u{1F1FF}]/gu, "").replace(/[（()）]/g, "").replace(/\d+$/, "").trim();
    if (CN_TO_CODE[noEmoji]) return CN_TO_CODE[noEmoji];
  }
  // 3) emoji 国旗（两个 regional indicator 字符）
  const emojis = [];
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (cp >= 0x1F1E6 && cp <= 0x1F1FF) emojis.push(cp);
  }
  if (emojis.length >= 2) {
    const a = emojis[0] - 0x1F1E6;
    const b = emojis[1] - 0x1F1E6;
    if (a >= 0 && a < 26 && b >= 0 && b < 26) {
      return String.fromCharCode(65 + a) + String.fromCharCode(65 + b);
    }
  }
  return null;
}

/**
 * 强化版 parseLine：兼容 emoji / 中文 / 任意混合标签。
 * 老 parseLine 只认 [A-Z]{2}，新源（wtf-359/countrymerge）大量使用 emoji 国旗，必须升级。
 */
function parseLineAdaptive(line) {
  const m = line.match(/(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{1,5}))?(?:[#@\s]+(.*))?/);
  if (!m) return null;
  const ip = m[1];
  const port = m[2] ? +m[2] : 443;
  const tail = (m[3] || "").trim();
  let carrier = null;
  let country = null;
  if (tail) {
    // 先看 carrier 关键词
    const upper = tail.toUpperCase();
    if (/\b(CT|CHINANET|TELECOM|电信)\b/.test(upper) || /电信/.test(tail)) carrier = "CT";
    else if (/\b(CU|UNICOM|联通)\b/.test(upper) || /联通/.test(tail)) carrier = "CU";
    else if (/\b(CM|CMCC|MOBILE|移动)\b/.test(upper) || /移动/.test(tail)) carrier = "CM";
    else if (/\bCF\b/.test(upper)) carrier = "CF";
    // 再抽国家
    country = extractCountryCode(tail);
  }
  return { ip, port, carrier, country, family: ip.includes(":") ? "v6" : "v4" };
}

/**
 * IP 可用性二次检测 —— 来源 cfnb：调用 api.090227.xyz/check 验证 IP 真能反代
 * 只在 cfg.availabilityCheckEnabled = true 时启用，避免烧第三方配额。
 * 返回 { passed: [...], stats: { total, ok, fail } }
 */
async function applyAvailabilityFilter(ips, cfg) {
  if (!cfg.availabilityCheckEnabled || !ips.length) {
    return { passed: ips, stats: { total: ips.length, ok: ips.length, fail: 0, skipped: true } };
  }
  const concurrency = cfg.availabilityCheckConcurrency || 16;
  const timeoutMs = cfg.availabilityCheckTimeoutMs || 4000;
  const api = cfg.availabilityCheckApi || "https://api.090227.xyz/check";

  const checkOne = async (item) => {
    try {
      const u = new URL(api);
      u.searchParams.set("proxyip", `${item.ip}:${item.port || 443}`);
      const r = await withTimeout(fetch(u.toString(), { cf: { cacheTtl: 60 } }), timeoutMs);
      if (!r.ok) return { ...item, _availability: false };
      const data = await r.json().catch(() => ({}));
      const ok = data && data.success === true;
      const stack = data?.inferred_stack || null;
      return { ...item, _availability: ok, _stack: stack };
    } catch {
      return { ...item, _availability: false };
    }
  };

  const checked = await pMap(ips, checkOne, concurrency);
  const passed = checked.filter(x => x._availability);
  return {
    passed,
    stats: { total: ips.length, ok: passed.length, fail: ips.length - passed.length },
  };
}

/**
 * IP 风险等级查询 —— 来源 cfnb：调用 ipapi.is 综合打分
 * 返回 "极度纯净" / "纯净" / "轻微风险" / "高风险" / "极度危险" / "未知"
 */
const RISK_LEVELS = ["极度纯净", "纯净", "轻微风险", "高风险", "极度危险"];
async function getIpRiskLevel(ip, cfg) {
  try {
    const api = cfg.riskCheckApi || "https://api.ipapi.is/";
    const r = await withTimeout(
      fetch(`${api}?q=${encodeURIComponent(ip)}`, { cf: { cacheTtl: 86400 } }),
      cfg.riskCheckTimeoutMs || 4000
    );
    if (!r.ok) return "未知";
    const data = await r.json();
    const parseScore = (s) => {
      if (!s) return 0;
      const m = String(s).match(/([\d.]+)/);
      return m ? parseFloat(m[1]) : 0;
    };
    const companyScore = parseScore(data?.company?.abuser_score);
    const asnScore = parseScore(data?.asn?.abuser_score);
    const base = ((companyScore + asnScore) / 2) * 5;
    const flags = ["is_crawler", "is_proxy", "is_vpn", "is_tor", "is_abuser"];
    const flagCount = flags.reduce((a, k) => a + (data?.[k] ? 1 : 0), 0);
    let final = base + flagCount * 0.15;
    if (data?.is_bogon) final += 1.0;
    const pct = final * 100;
    if (pct >= 100) return "极度危险";
    if (pct >= 20)  return "高风险";
    if (pct >= 5)   return "轻微风险";
    if (pct >= 0.25) return "纯净";
    return "极度纯净";
  } catch {
    return "未知";
  }
}

/** 给定 alive 列表筛掉风险高于阈值的 IP（cap 控制扫描总量避免烧配额） */
async function applyRiskFilter(ips, cfg, cap = 60) {
  if (!cfg.dnsRiskFilterEnabled || !ips.length) return ips;
  const maxIdx = RISK_LEVELS.indexOf(cfg.dnsRiskMaxLevel);
  if (maxIdx < 0) return ips;
  const head = ips.slice(0, cap);
  const tail = ips.slice(cap);
  const scored = await pMap(head, async (x) => {
    const lvl = await getIpRiskLevel(x.ip, cfg);
    const idx = RISK_LEVELS.indexOf(lvl);
    // 未知（idx=-1）保留；不超过 max 阈值的保留
    const passes = idx < 0 || idx <= maxIdx;
    return { item: { ...x, _risk: lvl }, passes };
  }, 8);
  return scored.filter(r => r.passes).map(r => r.item).concat(tail);
}
// ============================================================
// 3. KV 封装
// ============================================================
async function kvGet(env, key, def = null) {
  if (!env.KV) return def;
  const v = await env.KV.get(key, "json");
  return v == null ? def : v;
}
async function kvSet(env, key, val, opts) {
  if (!env.KV) return;
  await env.KV.put(key, JSON.stringify(val), opts);
}
async function getConfig(env) {
  const saved = await kvGet(env, "config", {});
  return { ...DEFAULT_CFG, ...saved };
}

const CONFIG_SCHEMA = {
  topN: { type: "int", min: 1, max: 200 },
  probeConcurrency: { type: "int", min: 1, max: 30 },
  countryBlocklist: { type: "countryArray" },
  availabilityCheckEnabled: { type: "bool", dangerousEnable: true },
  availabilityCheckApi: { type: "url" },
  availabilityCheckTimeoutMs: { type: "int", min: 1000, max: 15000 },
  availabilityCheckConcurrency: { type: "int", min: 1, max: 30 },
  dnsBlocklistEnabled: { type: "bool" },
  dnsBlocklist: { type: "countryArray" },
  dnsRiskFilterEnabled: { type: "bool", dangerousEnable: true },
  dnsRiskMaxLevel: { type: "enum", values: RISK_LEVELS },
  riskCheckApi: { type: "url" },
  riskCheckTimeoutMs: { type: "int", min: 1000, max: 15000 },
  perCountryMode: { type: "bool" },
  perCountryTopN: { type: "int", min: 1, max: 20 },
};

const SENSITIVE_CONFIG_KEYS = new Set(["availabilityCheckApi", "riskCheckApi"]);

function parseBoolConfig(value, key) {
  if (typeof value === "boolean") return value;
  if (value === "1") return true;
  if (value === "0") return false;
  throw new Error(`${key} must be boolean or "1"/"0"`);
}
function parseIntConfig(value, key, rule) {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(n) || n < rule.min || n > rule.max) {
    throw new Error(`${key} must be an integer between ${rule.min} and ${rule.max}`);
  }
  return n;
}
function parseCountryArrayConfig(value, key) {
  if (!Array.isArray(value)) throw new Error(`${key} must be an array`);
  return value.map(x => {
    const code = String(x || "").trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(code)) throw new Error(`${key} contains invalid country code: ${x}`);
    return code;
  });
}
function parseUrlConfig(value, key) {
  const url = String(value || "").trim();
  if (!/^https:\/\//i.test(url)) throw new Error(`${key} must be an https URL`);
  return url;
}
function sanitizeConfigPatch(body, current) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("request body must be an object");
  const patch = {};
  const changedKeys = [];
  const dangerous = [];
  for (const [key, rule] of Object.entries(CONFIG_SCHEMA)) {
    if (body[key] === undefined) continue;
    let value;
    if (rule.type === "bool") value = parseBoolConfig(body[key], key);
    else if (rule.type === "int") value = parseIntConfig(body[key], key, rule);
    else if (rule.type === "countryArray") value = parseCountryArrayConfig(body[key], key);
    else if (rule.type === "url") value = parseUrlConfig(body[key], key);
    else if (rule.type === "enum") {
      value = String(body[key] || "").trim();
      if (!rule.values.includes(value)) throw new Error(`${key} must be one of: ${rule.values.join(", ")}`);
    }
    if (rule.dangerousEnable && value === true && current?.[key] !== true) dangerous.push(key);
    patch[key] = value;
    changedKeys.push(key);
  }
  if (dangerous.length && body.confirm !== "I_UNDERSTAND") {
    throw new Error(`dangerous config requires confirm=I_UNDERSTAND: ${dangerous.join(",")}`);
  }
  return { patch, changedKeys, dangerousKeys: dangerous };
}
function redactConfig(cfg) {
  const out = { ...cfg };
  for (const key of SENSITIVE_CONFIG_KEYS) {
    if (out[key]) out[key] = "***redacted***";
  }
  return out;
}
async function getLatest(env) {
  return (await kvGet(env, "ips:latest", { ips: [], updatedAt: 0, sourceStats: [] }));
}
async function saveLatest(env, data) {
  await kvSet(env, "ips:latest", data);
  // 同时写一份当日历史快照（30 天 TTL）
  const day = new Date().toISOString().slice(0, 10);
  await kvSet(env, `ips:history:${day}`, data, { expirationTtl: 60 * 60 * 24 * 30 });
}

function staleInfo(updatedAt, maxAgeMs = 8 * 60 * 60 * 1000) {
  const ageMs = updatedAt ? Date.now() - updatedAt : Infinity;
  return { stale: ageMs > maxAgeMs, ageMs, maxAgeHours: Math.round(maxAgeMs / 3600000) };
}
function publicDiagnostics(data, lastDnsSync, lastError, env) {
  const ips = data.ips || [];
  return {
    ok: true,
    version: VERSION,
    serviceHostname: getServiceHostname(env),
    managedDnsNames: getManagedDnsNames(env),
    total: ips.length,
    byCarrier: countByCarrier(ips),
    sourceHealth: sourceHealth(data.sourceStats || []),
    stale: staleInfo(data.updatedAt),
    updatedAt: data.updatedAt || 0,
    lastDnsSync,
    lastError,
  };
}

// ============================================================
// 4. 数据源抓取
// ============================================================
async function fetchSource(src) {
  try {
    const fetchOpts = {
      cf: { cacheTtl: 300 },
      headers: {
        "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
        "accept": "text/plain,text/html,application/json,*/*;q=0.8",
        "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
      },
    };
    if (src.method) fetchOpts.method = src.method;
    if (src.body) {
      fetchOpts.body = JSON.stringify(src.body);
      fetchOpts.headers["content-type"] = "application/json";
    }
    const r = await withTimeout(fetch(src.url, fetchOpts), 8000);
    if (!r.ok) return { name: src.name, ips: [], error: `HTTP ${r.status}` };

    // hostmonit JSON 分支:带真实延迟/丢包/速度/colo
    if (src.type === "hostmonit_json") {
      const j = await r.json();
      const out = [];
      for (const line of ["CT", "CU", "CM"]) {
        for (const x of (j?.info?.[line] || [])) {
          out.push({
            ip: x.ip,
            port: 443,
            carrier: line,
            // hostmonit 的 IP 是 CF anycast，真实地理位置在 US/HK 等,
            // line:CT/CU/CM 只表示"最优运营商路由"，不是 IP 所在国。
            // 设 country:null 让 enrichGeo 查真实国家，避免被默认 CN blocklist 误杀。
            country: null,
            delay: x.latency,
            loss: x.loss,
            mbps: x.speed,
            colo: x.colo && x.colo !== "Default" ? x.colo : undefined,
            node: x.node,
            tested: true,
            measuredBy: "hostmonit",
            measuredIn: "cn",
            family: "v4",
            category: "cf-native",
          });
        }
      }
      return { name: src.name, ips: out };
    }

    const body = await r.text();
    const ips = [];
    const category = src.category || "cf-native";

    // IPDB BestCF/ipv4.csv: IP 地址,已发送,已接收,丢包率,平均延迟,下载速度 (MB/s)
    // 自带实测数据，MIT 许可。丢包率是百分比→转小数；速度是 MB/s→转 Mbps
    if (src.type === "ipdb_csv") {
      const lines = body.split(/[\r\n]+/);
      for (let i = 1; i < lines.length; i++) { // 跳过表头
        const parts = lines[i].split(",");
        if (parts.length < 6) continue;
        const ip = parts[0].trim();
        if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) continue;
        const lossPct = parseFloat(parts[3]);
        const delay = parseFloat(parts[4]);
        const speedMBs = parseFloat(parts[5]);
        ips.push({
          ip, port: 443, carrier: null, family: "v4", category,
          sources: [src.name],
          // IPDB 测速不在国内三网，只作参考，不参与国内延迟排序
          delay: null,
          refDelay: Number.isFinite(delay) ? delay : null,
          loss: Number.isFinite(lossPct) ? lossPct / 100 : null,
          mbps: Number.isFinite(speedMBs) ? speedMBs * 8 : null,
          tested: false,
        });
      }
      return { name: src.name, ips };
    }

    // uouin/麒麟优选：`IP:443#麒麟优选 | 电信 | IP | 43.69ms | 71.37mb/s`
    // 带运营商+延迟+速度三元实测数据
    if (src.type === "uouin_text") {
      const carrierMap = { "电信": "CT", "联通": "CU", "移动": "CM" };
      for (const raw of body.split(/[\r\n]+/)) {
        const line = raw.trim();
        if (!line || line.startsWith("#") || isPromoLine(line)) continue;
        const parts = line.split("|").map(s => s.trim());
        const m = parts[0].match(/^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})/);
        if (!m) continue;
        const carrier = carrierMap[parts[1]] || null;
        const delay = parts[3] ? parseFloat(parts[3]) : NaN;
        const mbps = parts[4] ? parseFloat(parts[4]) : NaN;
        ips.push({
          ip: m[1], port: +m[2], carrier, family: "v4", category,
          sources: [src.name],
          delay: Number.isFinite(delay) ? delay : null,
          loss: null,
          mbps: Number.isFinite(mbps) ? mbps : null,
          tested: true,
          measuredBy: "uouin",
          measuredIn: "cn",
        });
      }
      return { name: src.name, ips };
    }

    // nirevil：`IP:443#NiREvil优选 | CF | IP | SJC | 98ms | 0mbps`
    // 带 colo+延迟（速度多为 0，不取）
    if (src.type === "nirevil_text") {
      for (const raw of body.split(/[\r\n]+/)) {
        const line = raw.trim();
        if (!line || line.startsWith("#") || isPromoLine(line)) continue;
        const parts = line.split("|").map(s => s.trim());
        const m = parts[0].match(/^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})/);
        if (!m) continue;
        const colo = parts[3] && /^[A-Z]{3}$/.test(parts[3]) ? parts[3] : undefined;
        const delay = parts[4] ? parseFloat(parts[4]) : NaN;
        ips.push({
          ip: m[1], port: +m[2], carrier: null, family: "v4", category,
          sources: [src.name],
          colo,
          // nirevil 在海外（如 MSP）测速，只作参考，不参与国内延迟排序
          delay: null,
          refDelay: Number.isFinite(delay) ? delay : null,
          tested: false,
        });
      }
      return { name: src.name, ips };
    }

    if (src.type === "uouin_html") {
      // uouin 页面 IP 周围用中文标签标注 carrier
      const carrierMap = { "电信": "CT", "联通": "CU", "移动": "CM" };
      const seen = new Set();
      const re = /\b\d{1,3}(?:\.\d{1,3}){3}\b/g;
      let m;
      while ((m = re.exec(body)) !== null) {
        const ip = m[0];
        if (seen.has(ip)) continue;
        seen.add(ip);
        const before = body.slice(Math.max(0, m.index - 500), m.index);
        const tags = before.match(/电信|联通|移动/g) || [];
        const last = tags[tags.length - 1];
        ips.push({ ip, port: 443, carrier: carrierMap[last] || null, category, sources: [src.name] });
      }
      return { name: src.name, ips };
    }

    if (src.type === "v6_text") {
      // IPv6 源：每行一个 [ipv6]:port#tag，去方括号和 # 后内容
      for (const raw of body.split(/[\r\n]+/)) {
        const line = raw.trim();
        if (!line || line.startsWith("#")) continue;
        const m = line.match(/^\[?([0-9a-fA-F:]+)\]?:(\d{1,5})/);
        if (!m) continue;
        ips.push({ ip: m[1], port: +m[2], carrier: null, family: "v6", category, sources: [src.name] });
      }
      return { name: src.name, ips };
    }

    // v2.1：新源用 emoji/中文标签，需要自适应解析
    // v2.2：扩大自适应名单（IPDB/bestproxy 同样带 country 标签）
    const adaptiveSources = new Set([
      "countrymerge/all",
      "zip.cm.edu.kg/all",
      "CMLiussss/cm",
      "CMLiussss/cu",
      "CMLiussss/ct",
    ]);
    const useAdaptive = adaptiveSources.has(src.name);

    for (const raw of body.split(/[\r\n,]+/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#") || line.startsWith("//") || isPromoLine(line)) continue;
      if (useAdaptive) {
        const parsed = parseLineAdaptive(line);
        if (parsed) ips.push({ ...parsed, category: category, sources: [src.name], family: parsed.ip && parsed.ip.includes(":") ? "v6" : "v4" });
        continue;
      }
      const matches = line.match(/\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?(?:#[\w-]+)?/g) || [];
      for (const mm of matches) {
        const parsed = parseLine(mm);
        if (parsed) ips.push({ ...parsed, family: "v4", category, sources: [src.name] });
      }
    }
    return { name: src.name, ips };
  } catch (e) {
    return { name: src.name, ips: [], error: String(e && e.message || e) };
  }
}

const SOURCE_FETCH_CONCURRENCY = 8;
const SOURCE_BACKOFF_CYCLE_MS = 6 * 60 * 60 * 1000; // 与 Cron 周期对齐
const SOURCE_BACKOFF_KEY = "source:backoff";

async function aggregateSources(env) {
  const now = Date.now();
  const backoff = (await kvGet(env, SOURCE_BACKOFF_KEY, {})) || {};
  const active = [];
  const stats = [];
  for (const src of SOURCES) {
    const rec = backoff[src.name];
    if (rec && Number(rec.until || 0) > now) {
      const meta = sourceMeta(src.name);
      stats.push({ name: src.name, count: 0, skipped: `backoff:fails=${rec.fails || 1}`, critical: !!meta?.critical, aliasOf: meta?.aliasOf || null, signal: sourceSignalName(meta || src) });
      continue;
    }
    active.push(src);
  }
  // 别名源（如 CMLiussss/cm → addressesapi/cmcc）与 canonical 同信号：
  // canonical 本轮成功则跳过别名抓取，省一次出站请求；canonical 失败则照常抓，保证覆盖。
  const canonicals = active.filter(s => !s.aliasOf);
  const aliases = active.filter(s => s.aliasOf);
  const byName = new Map();
  const fetched = await pMap(canonicals, async (src) => ({ src, r: await fetchSource(src) }), SOURCE_FETCH_CONCURRENCY);
  for (const { src, r } of fetched) byName.set(src.name, r);
  for (const src of aliases) {
    const canon = byName.get(src.aliasOf);
    if (canon && !canon.error && (canon.ips || []).length) {
      byName.set(src.name, { name: src.name, ips: [], skipped: `alias-hit:${src.aliasOf}`, aliasCount: canon.ips.length });
      continue;
    }
    byName.set(src.name, await fetchSource(src));
  }
  const all = [];
  const nextBackoff = { ...backoff };
  let backoffDirty = false;
  for (const src of SOURCES) {
    const meta = sourceMeta(src.name);
    const rec = backoff[src.name];
    if (rec && Number(rec.until || 0) > now) continue; // 已记 skipped stat
    const r = byName.get(src.name) || { name: src.name, ips: [], error: "not-fetched" };
    if (r.skipped) {
      stats.push({ name: r.name, count: r.aliasCount || 0, skipped: r.skipped, critical: !!meta?.critical, aliasOf: meta?.aliasOf || null, signal: sourceSignalName(meta || src) });
      continue;
    }
    stats.push({ name: r.name, count: r.ips.length, error: r.error, critical: !!meta?.critical, aliasOf: meta?.aliasOf || null, signal: sourceSignalName(meta) });
    all.push(...r.ips);
    if (r.error) {
      const fails = (Number(rec?.fails) || 0) + 1;
      nextBackoff[src.name] = { fails, until: now + backoffSkipCycles(meta, fails) * SOURCE_BACKOFF_CYCLE_MS, error: String(r.error).slice(0, 120) };
      backoffDirty = true;
    } else if (rec) {
      delete nextBackoff[src.name];
      backoffDirty = true;
    }
  }
  if (backoffDirty) await kvSet(env, SOURCE_BACKOFF_KEY, nextBackoff, { expirationTtl: 7 * 24 * 60 * 60 });
  // 合并去重，按 ip:port 维度
  const uniq = uniqBy(all, x => `${x.ip}:${x.port}:${x.carrier || ""}`);
  // v3.0: 严格只保留落在 CF 官方 CIDR 段的 IP,反代 IP 完全丢弃
  const cfOnly = uniq.filter(x => isCfNativeIp(x.ip) && !PLACEHOLDER_IPS.has(x.ip)).map(withQuality);
  return { ips: cfOnly, stats };
}

// ============================================================
// 5. 数据整理
// ============================================================

/** 通过 ipwho.is（HTTPS，免费无 key）批量补全 IP 的地理位置，ip-api.com 作 fallback */
async function enrichGeo(ips) {
  if (!ips.length) return ips;
  const needed = ips.filter(x => !x.country);
  if (!needed.length) return ips;
  const batchSize = 100;
  for (let i = 0; i < needed.length; i += batchSize) {
    const batch = needed.slice(i, i + batchSize);
    // primary: ipwho.is（HTTPS，支持批量，无 key 限制）
    let ok = false;
    try {
      const r = await withTimeout(
        fetch("https://ipwho.is/batch", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(batch.map(x => x.ip)),
        }),
        12000,
      );
      if (r.ok) {
        const arr = await r.json();
        const byIp = new Map();
        for (const it of arr) {
          if (it && it.ip && it.success !== false) byIp.set(it.ip, it);
        }
        for (const item of batch) {
          const hit = byIp.get(item.ip);
          if (hit) {
            item.country = hit.country_code || item.country;
            item.countryName = hit.country || item.countryName;
            item.region = hit.region || item.region;
            item.city = hit.city || item.city;
            item.asn = hit.connection?.asn ? `AS${hit.connection.asn}` : item.asn;
            item.isp = hit.connection?.isp || item.isp;
            item.geoSource = "ipwho.is";
            item.geoTrusted = true;
          }
        }
        ok = true;
      }
    } catch {}
    // fallback: ip-api.com（HTTP，免费 100 次/分钟）
    if (!ok) {
      try {
        const r = await withTimeout(
          fetch("http://ip-api.com/batch?fields=status,country,countryCode,city,regionName,as,isp,query", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(batch.map(x => ({ query: x.ip }))),
          }),
          12000,
        );
        if (!r.ok) continue;
        const arr = await r.json();
        const byIp = new Map();
        for (const it of arr) if (it && it.query) byIp.set(it.query, it);
        for (const item of batch) {
          const hit = byIp.get(item.ip);
          if (hit && hit.status === "success") {
            item.country = hit.countryCode || item.country;
            item.countryName = hit.country || item.countryName;
            item.region = hit.regionName || item.region;
            item.city = hit.city || item.city;
            item.asn = hit.as || item.asn;
            item.isp = hit.isp || item.isp;
            item.geoSource = "ip-api.com";
            item.geoTrusted = false;
          }
        }
      } catch {}
    }
  }
  return ips;
}

// ============================================================
// 6. 全量测速管线
// ============================================================
async function runFullTest(env, ctx, opts = {}) {
  const cfg = await getConfig(env);
  const previous = await getLatest(env);
  const startedAt = Date.now();

  // 1. 拉源（含失败退避 + 别名去重）
  const agg = await aggregateSources(env);
  // P1: 源新鲜度告警 — 任一源连续失败 >= 3 次即 TG 告警（24h 去重）
  {
    const backoff = (await kvGet(env, SOURCE_BACKOFF_KEY, {})) || {};
    for (const [name, rec] of Object.entries(backoff)) {
      const fails = Number(rec?.fails) || 0;
      if (fails >= SOURCE_STALE_FAILS) {
        const err = String(rec?.error || "unknown").slice(0, 80);
        ctx.waitUntil(sendAlert(env, `source:${name}`,
          `cf-best-ip 数据源异常`,
          [`源: \`${name}\``, `连续失败: *${fails}* 次`, `最后错误: ${err}`]
        ).catch(() => {}));
      }
    }
  }
  // 2. 标记 / 测速
  //    注意：Cloudflare Workers 禁止 connect() 到自家 IP，
  //    所以对来源于公开池的 CF IP，我们直接信任源数据（它们都已被
  //    第三方测速站点预筛选），跳过 TCP ping；只对手动添加的非 CF IP
  //    实际跑 ping。
  const probed = await pMap(agg.ips, async (item) => {
    const port = item.port || 443;
    // 已有预测速数据（如 hostmonit）则保留;否则填空
    if (item.tested) return { ...item, port };
    return { ...item, port, delay: null, loss: 0, tested: false };
  }, cfg.probeConcurrency);

  // 3. 过滤：手动添加的要测速通过；池子里的全保留
  let alive = applyStabilityScores(probed.slice(), previous);

  // 5. 应用国家黑名单（只对已知 country 的过滤）
  if (cfg.countryBlocklist && cfg.countryBlocklist.length) {
    alive = alive.filter(x => !x.country || x.geoTrusted === false || !cfg.countryBlocklist.includes(x.country));
  }

  const enriched = await enrichGeo(alive);
  // 保留未识别国家的 IP（不丢弃，只把有国家的标记出来）
  alive = enriched;
  // 地理补全后再执行一次国家黑名单；HTTP fallback geoTrusted=false 只用于展示，不参与拦截决策。
  if (cfg.countryBlocklist && cfg.countryBlocklist.length) {
    alive = alive.filter(x => !x.country || x.geoTrusted === false || !cfg.countryBlocklist.includes(x.country));
  }
  alive = alive.map(withQuality);

  // 6b. v2.1 cfnb：可用性二次检测（默认 off,需通过 KV config 打开 availabilityCheckEnabled）
  let availabilityStats = { skipped: true, total: alive.length, ok: alive.length };
  if (cfg.availabilityCheckEnabled) {
    const r = await applyAvailabilityFilter(alive, cfg);
    alive = r.passed;
    availabilityStats = r.stats;
  }

  if (!alive.length) {
    const errorPayload = {
      ...(previous || {}),
      ips: previous?.ips || [],
      sourceStats: agg.stats,
      availabilityStats,
      updatedAt: previous?.updatedAt || Date.now(),
      elapsedMs: Date.now() - startedAt,
      version: VERSION,
      refreshError: "no-usable-ips",
      refreshFailedAt: Date.now(),
    };
    await kvSet(env, "refresh:lastError", {
      ok: false,
      error: "no-usable-ips",
      message: "本次刷新没有拿到可用 IP，已保留上一批稳定结果，未同步 DNS。",
      failedAt: errorPayload.refreshFailedAt,
      sourceStats: agg.stats,
    });
    return { ...errorPayload, dnsSync: { ok: false, skipped: true, error: "no-usable-ips" } };
  }

  const qualityIssue = qualityGuard(alive, previous, agg.stats, carrierName);
  if (qualityIssue) {
    const keptPayload = {
      ...(previous || {}),
      ips: previous?.ips || [],
      sourceStats: agg.stats,
      availabilityStats,
      updatedAt: previous?.updatedAt || Date.now(),
      elapsedMs: Date.now() - startedAt,
      version: VERSION,
      refreshError: qualityIssue.error,
      refreshFailedAt: Date.now(),
    };
    await kvSet(env, "refresh:lastError", {
      ok: false,
      ...qualityIssue,
      failedAt: keptPayload.refreshFailedAt,
      previousCount: previous?.ips?.length || 0,
      currentCount: alive.length,
      sourceStats: agg.stats,
    });
    return { ...keptPayload, dnsSync: { ok: false, skipped: true, ...qualityIssue } };
  }

  // 7. 持久化
  const payload = {
    ips: alive,
    sourceStats: agg.stats,
    availabilityStats,
    updatedAt: Date.now(),
    elapsedMs: Date.now() - startedAt,
    version: VERSION,
  };
  await saveLatest(env, payload);

  // 8. DNS 同步
  let dnsSync = null;
  if (env.CF_API_TOKEN && env.CF_ZONE_ID && env.CF_RECORD_NAME) {
    const sync = syncAllDns(env, alive);
    if (opts.waitForDns) {
      try { dnsSync = await sync; }
      catch (e) { dnsSync = await kvGet(env, "dns:lastSync", { ok: false, error: String(e && e.message || e) }); }
    } else {
      ctx.waitUntil(sync.catch(async e => {
        const now = Date.now();
        const prev = await kvGet(env, "dns:lastSync", null);
        await kvSet(env, "dns:lastSync", {
          ok: false,
          startedAt: prev?.startedAt || now,
          finishedAt: now,
          elapsedMs: prev?.startedAt ? now - prev.startedAt : 0,
          topN: Number(env.DNS_TOP_N || 10),
          results: prev?.results || [],
          error: String(e && e.message || e),
        });
      }).catch(() => {}));
    }
  }
  // 9. Webhook
  ctx.waitUntil(notify(env, { ...payload, dnsSync }).catch(() => {}));
  // P1: DNS 限流告警 — 同步因限流跳过即 TG 告警（24h 去重）
  {
    const d = dnsSync;
    const rateLimited = d?.reason === "rate-limit-backoff" ||
      (d?.ok === false && /rate.limit|throttl/i.test(String(d?.error || "")));
    if (rateLimited) {
      const retry = d?.retryAfterSec ? `，${d.retryAfterSec} 秒后重试` : "";
      ctx.waitUntil(sendAlert(env, "dns-ratelimit",
        `cf-best-ip DNS 同步被限流跳过`,
        [`原因: 限流退避中${retry}`, `DNS 记录未更新，IP 池数据正常`]
      ).catch(() => {}));
    }
  }
  // P1: 运营商保底告警 — 任一运营商 < 5 个即 TG 告警（24h 去重）
  {
    const byCarrier = countByCarrier(payload.ips || []);
    for (const code of ["CT", "CU", "CM"]) {
      const n = byCarrier[code] || 0;
      if (n < CARRIER_MIN_COUNT) {
        const names = { CT: "电信", CU: "联通", CM: "移动" };
        ctx.waitUntil(sendAlert(env, `carrier:${code}`,
          `cf-best-ip ${names[code]}池不足`,
          [`当前: *${n}* 个（保底 ${CARRIER_MIN_COUNT} 个）`, `可能影响${names[code]}用户优选质量`]
        ).catch(() => {}));
      }
    }
  }
  return { ...payload, dnsSync };
}

// ============================================================
// 7. Cloudflare DNS 同步
// ============================================================
async function cfApi(env, path, init = {}) {
  return fetch(`https://api.cloudflare.com/client/v4${path}`, {
    ...init,
    headers: { "authorization": `Bearer ${env.CF_API_TOKEN}`, "content-type": "application/json", ...(init.headers || {}) },
  });
}
async function cfApiJson(env, path, init = {}) {
  const r = await cfApi(env, path, init);
  let j = null;
  try { j = await r.json(); } catch {}
  if (!r.ok || j?.success === false) {
    const msg = j?.errors?.map(e => e.message || e.code).filter(Boolean).join("; ") || r.statusText || `HTTP ${r.status}`;
    throw new Error(`Cloudflare API ${init.method || "GET"} ${path} failed: ${msg}`);
  }
  return j || { success: true, result: null };
}
async function listRecords(env, name, type = "A") {
  const j = await cfApiJson(env, `/zones/${env.CF_ZONE_ID}/dns_records?type=${encodeURIComponent(type)}&name=${encodeURIComponent(name)}&per_page=100`);
  return j.result || [];
}
async function listAllRecords(env, type = "A") {
  const all = [];
  let page = 1;
  while (true) {
    const j = await cfApiJson(env, `/zones/${env.CF_ZONE_ID}/dns_records?type=${encodeURIComponent(type)}&per_page=100&page=${page}`);
    const rows = j.result || [];
    all.push(...rows);
    const info = j.result_info || {};
    if (!rows.length || page >= (info.total_pages || 1)) break;
    page++;
  }
  return all;
}
async function listManagedRecords(env, names, type = "A") {
  const byName = new Map();
  const unique = [...new Set((names || []).filter(Boolean))];
  if (!unique.length) return byName;
  if (unique.length > 12) {
    const managed = new Set(unique);
    const allRecords = await listAllRecords(env, type);
    for (const r of allRecords) {
      if (!managed.has(r.name)) continue;
      if (!byName.has(r.name)) byName.set(r.name, []);
      byName.get(r.name).push(r);
    }
    byName.cfApiRequests = 1;
    return byName;
  }
  const rows = await pMap(unique, async name => ({ name, records: await listRecords(env, name, type) }), 4);
  for (const row of rows) {
    if (row?.name) byName.set(row.name, Array.isArray(row.records) ? row.records : []);
  }
  byName.cfApiRequests = unique.length;
  return byName;
}
async function listManagedARecords(env, names) {
  return listManagedRecords(env, names, "A");
}
function getRootFromRecord(recordName) {
  return recordName && recordName.includes(".") ? recordName.split(".").slice(1).join(".") : "";
}
function normalizeHostname(name) {
  return String(name || "").trim().toLowerCase().replace(/\.$/, "");
}
function getRootDomain(env) {
  return normalizeHostname(env.ROOT_DOMAIN) || normalizeHostname(getRootFromRecord(env.CF_RECORD_NAME));
}
function isHostnameUnderRoot(name, root) {
  name = normalizeHostname(name);
  root = normalizeHostname(root);
  return Boolean(name && root && (name === root || name.endsWith(`.${root}`)));
}
function assertManagedDnsNamesAllowed(env, names) {
  const root = getRootDomain(env);
  if (!root) throw new Error("ROOT_DOMAIN or CF_RECORD_NAME is required for DNS sync");
  const invalid = (names || []).filter(name => !isHostnameUnderRoot(name, root));
  if (invalid.length) throw new Error(`managed DNS name outside ROOT_DOMAIN ${root}: ${invalid.join(",")}`);
}
function getServiceHostname(env) {
  const root = getRootDomain(env);
  return normalizeHostname(env.SERVICE_HOSTNAME) || (root ? `bestip.${root}` : "");
}
function getAutoRecordName(env) {
  const root = getRootDomain(env);
  return normalizeHostname(env.AUTO_RECORD_NAME) || (root ? `auto.${root}` : "");
}
function getManagedDnsNames(env) {
  const root = getRootDomain(env);
  const names = [];
  const add = (name) => { name = normalizeHostname(name); if (name && !names.includes(name)) names.push(name); };
  add(getAutoRecordName(env));
  add(env.CF_RECORD_NAME);
  if (env.CF_DNS_BY_CARRIER === "1" && root) {
    add(`ct.${root}`);
    add(`cu.${root}`);
    add(`cm.${root}`);
  }
  assertManagedDnsNamesAllowed(env, names);
  return names;
}

async function resolveViaDoh(url) {
  const r = await withTimeout(fetch(url, { headers: { accept: "application/dns-json" } }), 5000);
  if (!r.ok) return [];
  const j = await r.json();
  return (j.Answer || []).filter(x => (x.type === 1 || x.type === 28) && x.data).map(x => x.data);
}
async function verifyDnsRecords(results) {
  const targets = results.filter(r => r?.name && r.ips?.length);
  const checks = await pMap(targets, async (r) => {
    const type = r.type || "A";
    const cfUrl = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(r.name)}&type=${encodeURIComponent(type)}`;
    const googleUrl = `https://dns.google/resolve?name=${encodeURIComponent(r.name)}&type=${encodeURIComponent(type)}`;
    const [cf, google] = await Promise.all([
      resolveViaDoh(cfUrl).catch(() => []),
      resolveViaDoh(googleUrl).catch(() => []),
    ]);
    const expected = new Set(r.ips);
    const matched = Array.from(new Set([...cf, ...google])).filter(ip => expected.has(ip));
    return { name: r.name, type, expected: r.ips.length, cloudflare: cf.length, google: google.length, matched: matched.length, ok: matched.length > 0 };
  }, 3);
  return { ok: checks.every(x => x.ok), checkedAt: Date.now(), checks };
}
async function batchDnsRecords(env, deletes, posts) {
  if (!deletes.length && !posts.length) return null;
  const body = {};
  if (deletes.length) body.deletes = deletes.map(id => ({ id }));
  if (posts.length) body.posts = posts;
  return cfApiJson(env, `/zones/${env.CF_ZONE_ID}/dns_records/batch`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}
const DNS_BACKOFF_KEY = "dns:backoffUntil";
const DNS_BACKOFF_MS = 30 * 60 * 1000;
async function syncAllDns(env, alive) {
  const startedAt = Date.now();
  const topN = Number(env.DNS_TOP_N || 10);
  const cfg = await getConfig(env);
  const results = [];
  try {
    // 429 退避中：不动 dns:lastSync（保持上一次 ok 状态），直接跳过
    const backoffUntil = Number(await kvGet(env, DNS_BACKOFF_KEY, 0) || 0);
    if (backoffUntil > Date.now()) {
      return { ok: true, skipped: true, reason: "rate-limit-backoff", retryAfterSec: Math.ceil((backoffUntil - Date.now()) / 1000), startedAt, finishedAt: Date.now(), topN, cfApiRequests: 0, results };
    }
    let pool = alive.slice();
    if (cfg.dnsBlocklistEnabled && cfg.dnsBlocklist?.length) {
      const block = new Set(cfg.dnsBlocklist);
      pool = pool.filter(x => !x.country || !block.has(x.country));
    }
    if (cfg.dnsRiskFilterEnabled) {
      pool = await applyRiskFilter(pool, cfg, Math.max(60, topN * 4));
    }
    const root = getRootDomain(env);
    const managedNames = getManagedDnsNames(env);
    const byName = await listManagedARecords(env, managedNames);
    let cfApiRequests = Number(byName.cfApiRequests || 0);

    const v4pool = pool.filter(x => !(x.ip || "").includes(":"));
    // 先全部算 plan，不写；最后合并成一次 batch 调用
    const jobs = [];
    const autoName = getAutoRecordName(env);
    if (autoName) jobs.push({ name: autoName, ips: v4pool, type: "A", existing: byName.get(autoName) || [] });
    jobs.push({ name: env.CF_RECORD_NAME, ips: v4pool, type: "A", existing: byName.get(env.CF_RECORD_NAME) || [] });

    if (env.CF_DNS_BY_CARRIER === "1" && root) {
      const groups = { CT: "ct", CU: "cu", CM: "cm" };
      for (const [carrier, prefix] of Object.entries(groups)) {
        const name = `${prefix}.${root}`;
        const subset = pool.filter(x => x.carrier === carrier && !(x.ip || "").includes(":"));
        if (subset.length) jobs.push({ name, ips: subset, type: "A", existing: byName.get(name) || [] });
      }
    }
    let byNameV6 = null;
    if (env.CF_DNS_IPV6 === "1") {
      const v6Pool = pool.filter(x => (x.ip || "").includes(":"));
      if (v6Pool.length) {
        byNameV6 = await listManagedRecords(env, managedNames, "AAAA");
        cfApiRequests += Number(byNameV6.cfApiRequests || 0);
        if (autoName) jobs.push({ name: autoName, ips: v6Pool, type: "AAAA", existing: byNameV6.get(autoName) || [] });
        jobs.push({ name: env.CF_RECORD_NAME, ips: v6Pool, type: "AAAA", existing: byNameV6.get(env.CF_RECORD_NAME) || [] });
      }
    }
    const plans = jobs.map(j => {
      if (!j.ips.length) return { ...j, skipped: true };
      return { ...j, ...planDnsRecordSync(j.name, j.ips, topN, j.existing, env.DNS_MAX_CHANGE_RATIO || 0.3, j.type) };
    });
    const allDeletes = plans.flatMap(p => p.deletes || []);
    const allPosts = plans.flatMap(p => p.posts || []);
    const changed = allDeletes.length > 0 || allPosts.length > 0;
    if (changed) {
      try {
        await batchDnsRecords(env, allDeletes, allPosts);
        cfApiRequests += 1;
      } catch (e) {
        if (isRateLimitError(e)) await kvSet(env, DNS_BACKOFF_KEY, Date.now() + DNS_BACKOFF_MS, { expirationTtl: 3600 });
        throw e;
      }
    }
    for (const p of plans) {
      if (p.skipped) { results.push({ name: p.name, type: p.type, skipped: true }); continue; }
      results.push({ name: p.name, type: p.type, ips: p.ips, kept: p.kept, added: p.added, removed: p.removed, maxChanges: p.maxChanges, unchanged: !((p.deletes || []).length || (p.posts || []).length) });
    }
    // 无任何变化：跳过 DoH 验证（省 2×N 次外部请求），直接记 ok
    const verification = changed
      ? await verifyDnsRecords(results).catch(e => ({ ok: false, error: String(e && e.message || e), checkedAt: Date.now(), checks: [] }))
      : { ok: true, skipped: true, reason: "no-change", checkedAt: Date.now(), checks: [] };
    const summary = { ok: true, startedAt, finishedAt: Date.now(), elapsedMs: Date.now() - startedAt, topN, cfApiRequests, ipv6Enabled: env.CF_DNS_IPV6 === "1", changed, results, verification };
    await kvSet(env, "dns:lastSync", summary);
    // 写入当日 DNS 同步历史（7 天 TTL）
    const day = new Date().toISOString().slice(0, 10);
    await kvSet(env, `dns:history:${day}`, summary, { expirationTtl: 60 * 60 * 24 * 7 });
    return results;
  } catch (e) {
    // 读阶段（list）被限流同样退避，避免接下来几个周期反复撞墙
    if (isRateLimitError(e)) await kvSet(env, DNS_BACKOFF_KEY, Date.now() + DNS_BACKOFF_MS, { expirationTtl: 3600 }).catch(() => {});
    const summary = { ok: false, startedAt, finishedAt: Date.now(), elapsedMs: Date.now() - startedAt, topN, results, error: String(e && e.message || e) };
    await kvSet(env, "dns:lastSync", summary);
    throw e;
  }
}

// ============================================================
// 7b. 探针子域池 —— 让任意访问者在自己网络下测真实 IP 延迟
// ============================================================


// ============================================================
// 8. Webhook 通知
// ============================================================
async function notify(env, payload) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  const ips = payload.ips || [];
  const total = ips.length;
  // 按运营商分布
  const byCarrier = {};
  for (const x of ips) { const k = x.carrier || "CF"; byCarrier[k] = (byCarrier[k] || 0) + 1; }
  // 国家 top 5
  const byCountry = {};
  for (const x of ips) { if (x.country) byCountry[x.country] = (byCountry[x.country] || 0) + 1; }
  const topCountries = Object.entries(byCountry).sort((a, b) => b[1] - a[1]).slice(0, 5);
  // 域名
  const serviceHostname = getServiceHostname(env);
  const homeUrl = serviceHostname ? `https://${serviceHostname}/` : "";
  const dnsRows = Array.isArray(payload.dnsSync) ? payload.dnsSync : [];
  const changed = dnsRows.reduce((n, r) => n + (r.added || 0) + (r.removed || 0), 0);
  const verified = payload.dnsVerification || payload.lastDnsSync?.verification;
  const lines = [
    `🚀 *cf-best-ip 刷新完成*`,
    `时间: ${new Date(payload.updatedAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}`,
    `节点池: *${total}* 个`,
    `运营商: 电信 ${byCarrier.CT || 0} · 联通 ${byCarrier.CU || 0} · 移动 ${byCarrier.CM || 0} · 通用 ${byCarrier.CF || 0}`,
    `DNS 变更: ${changed} 项${dnsRows.length ? ` · ${dnsRows.map(r => `${r.name}:${r.added || 0}/${r.removed || 0}`).join(" ")}` : ""}`,
    verified ? `DNS 验证: ${verified.ok ? "通过" : "待传播"}` : "",
    `国家 Top: ${topCountries.map(([c, n]) => `${flag(c)}${c}×${n}`).join(" ")}`,
    homeUrl ? `🌐 ${homeUrl}` : "",
  ].filter(Boolean);
  const md = lines.join("\n");
  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text: md, parse_mode: "Markdown", disable_web_page_preview: true }),
    });
    let result = null;
    try { result = await r.json(); } catch {}
    if (!r.ok || result?.ok === false) {
      const error = result?.description || r.statusText || `HTTP ${r.status}`;
      await kvSet(env, "notify:lastError", { ok: false, error, failedAt: Date.now() });
      throw new Error(`Telegram notify failed: ${error}`);
    }
    await kvSet(env, "notify:lastStatus", { ok: true, sentAt: Date.now() });
  }
}

// ============================================================
// 8b. P1 新鲜度告警（带 24h 去重）
// ============================================================
const ALERT_DEDUP_MS = 24 * 60 * 60 * 1000;
const SOURCE_STALE_FAILS = 3;      // 源连续失败 N 次告警
const CARRIER_MIN_COUNT = 5;       // 运营商保底数量

async function sendAlert(env, key, title, lines) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return false;
  const kvKey = `alert:${key}`;
  const last = await kvGet(env, kvKey, null);
  const now = Date.now();
  if (last && (now - last.sentAt) < ALERT_DEDUP_MS) return false; // 24h 内已告警
  const md = [`⚠️ *${title}*`, ...lines,
    `时间: ${new Date(now).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}`,
  ].join("\n");
  try {
    const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text: md, parse_mode: "Markdown", disable_web_page_preview: true }),
    });
    const result = await r.json().catch(() => null);
    if (!r.ok || result?.ok === false) return false;
    await kvSet(env, kvKey, { sentAt: now, title });
    return true;
  } catch { return false; }
}

// ============================================================
// 9. 筛选 / 输出格式
// ============================================================
// 稳定分优先；同分时国内实测延迟低者在前。海外 refDelay 不参与排序。
function rankCompare(a, b) {
  if ((b._score || 0) !== (a._score || 0)) return (b._score || 0) - (a._score || 0);
  const ad = a.tested && a.delay != null ? a.delay : 9999;
  const bd = b.tested && b.delay != null ? b.delay : 9999;
  if (ad !== bd) return ad - bd;
  return (b.sources?.length || 0) - (a.sources?.length || 0);
}
/** 公共请求单次最多返回的行数（/sub、/api/ips、/api/preferred-ips）。 */
const PUBLIC_MAX_TOP = 200;
/** 携带有效 ECH_REPORT_TOKEN 的 /api/ips 请求可取的最大行数（探测器一次取全池）。 */
const ECH_READER_MAX_TOP = 2000;

/**
 * 按查询参数筛选、排序并截断 IP 列表。
 * @param {object[]} ips 池子
 * @param {URLSearchParams} params 查询参数
 * @param {string | undefined} requesterColo 访问者 colo（smart=1 用）
 * @param {object} cfg 运行配置
 * @param {number} [maxTop=PUBLIC_MAX_TOP] top/limit 的上限；只有已鉴权的调用方才会放宽
 * @returns {object[]}
 */
function applyFilter(ips, params, requesterColo, cfg, maxTop = PUBLIC_MAX_TOP) {
  const country = (params.get("country") || "").toUpperCase();
  const colo = (params.get("colo") || "").toUpperCase();
  const carrier = (params.get("carrier") || "").toUpperCase();
  const port = params.get("port");
  const maxDelay = params.get("maxDelay") ? Number(params.get("maxDelay")) : null;
  const minMbps = params.get("minMbps") ? Number(params.get("minMbps")) : null;
  const exclude = (params.get("exclude") || "").toUpperCase().split(",").map(v => v.trim()).filter(Boolean);
  let top = Number(params.get("top") || params.get("limit") || 20);
  if (!Number.isFinite(top) || top < 1) top = 20;
  if (top > maxTop) top = maxTop;

  // 分国家 top-N 模式（来自 cfnb）：?perCountry=1 或 cfg.perCountryMode
  const perCountryQuery = params.get("perCountry");
  const perCountryEnabled = perCountryQuery
    ? ["1", "true", "yes"].includes(perCountryQuery.toLowerCase())
    : !!(cfg && cfg.perCountryMode);
  const perCountryN = Math.max(
    1,
    Number(params.get("perCountryN")) || (cfg && cfg.perCountryTopN) || 1,
  );

  let out = ips.slice();
  if (country) {
    const set = new Set(country.split(",").filter(Boolean));
    out = out.filter(x => x.country && set.has(x.country));
  }
  if (colo) {
    const set = new Set(colo.split(",").filter(Boolean));
    out = out.filter(x => x.colo && set.has(x.colo));
  }
  if (carrier) {
    const set = new Set(carrier.split(",").filter(Boolean).map(c => c === "CMCC" ? "CM" : c));
    out = out.filter(x => x.carrier && set.has(x.carrier));
  }
  if (port) {
    const set = new Set(port.split(",").filter(Boolean).map(Number));
    out = out.filter(x => set.has(x.port));
  }
  if (maxDelay) out = out.filter(x => x.delay != null && x.delay <= maxDelay);
  if (minMbps) out = out.filter(x => x.mbps != null && x.mbps >= minMbps);
  if (exclude.length) {
    // 按 IP 排除；两位字母仍按国家代码排除（兼容旧用法）
    const ex = new Set(exclude);
    out = out.filter(x => !ex.has((x.ip || "").toUpperCase()) && !(x.country && ex.has(x.country)));
  }
  const familyParam = (params.get("family") || "").toLowerCase();
  if (familyParam === "v4") out = out.filter(x => !x.family || x.family === "v4");
  else if (familyParam === "v6") out = out.filter(x => x.family === "v6");

  // 智能就近：按访问者 colo 推断的国家做优先级
  if (params.get("smart") === "1" && requesterColo) {
    const myCountry = COLO_TO_COUNTRY[requesterColo];
    out.sort((a, b) => {
      const ai = a.country === myCountry ? 0 : 1;
      const bi = b.country === myCountry ? 0 : 1;
      if (ai !== bi) return ai - bi;
      return rankCompare(a, b);
    });
  } else {
    out.sort(rankCompare);
  }

  // 分国家模式：每国最多取 perCountryN 个，再按国家总量降序铺开
  if (perCountryEnabled) {
    const byC = new Map();
    for (const x of out) {
      const k = x.country || "??";
      if (!byC.has(k)) byC.set(k, []);
      byC.get(k).push(x);
    }
    const countries = [...byC.entries()].sort((a, b) => b[1].length - a[1].length);
    const merged = [];
    let depth = 0;
    while (merged.length < top && depth < perCountryN) {
      for (const [, arr] of countries) {
        if (arr[depth]) merged.push(arr[depth]);
        if (merged.length >= top) break;
      }
      depth++;
    }
    return merged;
  }

  return out.slice(0, top);
}

function fmtAddr(x) {
  const ip = x.family === "v6" || (x.ip || "").includes(":") ? `[${x.ip}]` : x.ip;
  return `${ip}:${x.port}`;
}
function fmtSub(ips, withComment) {
  return ips.map(x => {
    // 任播 IP 的地理库国家没有意义（几乎都显示 CA/US），备注只保留 colo 与运营商
    const tag = [x.colo, x.carrier && carrierName(x.carrier)].filter(Boolean).join("-");
    return withComment ? `${fmtAddr(x)}#${tag || "CF"}` : fmtAddr(x);
  }).join("\n");
}
function csvCell(v) {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}
function fmtSubCsv(ips) {
  const rows = [["ip", "port", "carrier", "country", "colo", "delay", "loss", "mbps", "score", "testedBy", "confidence"]];
  for (const x of ips) {
    const q = x.quality || qualityForIp(x);
    rows.push([x.ip, x.port || 443, x.carrier || "CF", x.country || "", x.colo || "", x.delay ?? "", x.loss ?? "", x.mbps ?? "", x._score ?? "", q.testedBy, q.confidence]);
  }
  return rows.map(row => row.map(csvCell).join(",")).join("\n");
}
function fmtSubJsonl(ips) {
  return ips.map(x => {
    const q = x.quality || qualityForIp(x);
    return JSON.stringify({
      ip: x.ip,
      port: x.port || 443,
      carrier: x.carrier || "CF",
      country: x.country || null,
      colo: x.colo || null,
      delay: x.delay ?? null,
      loss: x.loss ?? null,
      mbps: x.mbps ?? null,
      score: x._score ?? null,
      quality: q,
    });
  }).join("\n");
}
function fmtEDT(ips) { return ips.map(fmtAddr).join("\n"); }

// ============================================================
// 10. 鉴权
// ============================================================

// ============================================================
// 11. 路由
// ============================================================
/**
 * 主路由：按 path 分发到页面、订阅、JSON API 与受保护的管理/上报接口。
 * @param {Request} request
 * @param {object} env Worker 绑定与变量
 * @param {ExecutionContext} ctx
 * @returns {Promise<Response>}
 */
async function handle(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;
  const params = url.searchParams;
  const data = await getLatest(env);
  const ips = data.ips || [];
  const cfg = await getConfig(env);
  const requesterColo = request.cf?.colo;
  const visitor = getVisitor(request);
  if (env.CF_RECORD_NAME && env.CF_RECORD_NAME.includes(".")) {
    visitor.root = getRootDomain(env);
    visitor.serviceHostname = getServiceHostname(env);
    visitor.autoRecordName = getAutoRecordName(env);
    visitor.cfRecordName = normalizeHostname(env.CF_RECORD_NAME);
  }

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: responseHeaders({ "access-control-allow-origin": "*", "access-control-allow-methods": "GET,POST,DELETE,OPTIONS", "access-control-allow-headers": "content-type,authorization" }) });
  }

  if (path === "/robots.txt") {
    return text("User-agent: *\nAllow: /$\nDisallow: /admin\nDisallow: /api/\nDisallow: /sub\nDisallow: /ips.txt\n");
  }

  if (path !== "/health") {
    const hostError = requireAllowedHost(request, env);
    if (hostError) return hostError;
  }

  if (path === "/health") {
    const [lastDnsSync, lastError] = await Promise.all([
      kvGet(env, "dns:lastSync", null),
      kvGet(env, "refresh:lastError", null),
    ]);
    const info = staleInfo(data.updatedAt);
    const sh = sourceHealth(data.sourceStats || []);
    const sourceOk = sh.total === 0 || sh.ok >= Math.ceil(sh.total * 0.4);
    const dnsError = String(lastDnsSync?.error || "");
    const dnsRateLimited = lastDnsSync?.ok === false && /rate limit|rate limited|throttl/i.test(dnsError);
    const reasons = [];
    if (!ips.length) reasons.push("empty-pool");
    if (info.stale) reasons.push("stale");
    // Cloudflare DNS batch API may be temporarily rate limited. The IP pool is still fresh
    // and usable, so do not fail the public health check only because DNS sync was throttled.
    if (lastDnsSync?.ok === false && !dnsRateLimited) reasons.push("dns-failed");
    if (!sourceOk) reasons.push("source-health-low");
    const criticalSourceFatal = !sh.criticalSourcesOk && (ips.length < 50 || sh.independentSignals < 5 || sh.ok < Math.ceil(sh.total * 0.6));
    // A critical speed-test source such as hostmonit may fail temporarily while the pool remains
    // fresh and backed by many independent sources. Treat that as degraded metadata, not outage.
    if (criticalSourceFatal) reasons.push("critical-source-failed");
    const ok = reasons.length === 0;
    const status = ok ? "ok" : "degraded";
    return json({
      ok, status, reasons, total: ips.length, stale: info.stale, ageMs: info.ageMs,
      updatedAt: data.updatedAt || 0, dnsOk: lastDnsSync?.ok ?? null, dnsRateLimited, criticalSourceFatal,
      sourceHealth: { ok: sh.ok, total: sh.total, failed: sh.failed, criticalSourcesOk: sh.criticalSourcesOk, independentSignals: sh.independentSignals },
      lastErrorAt: lastError?.failedAt || null,
    }, { status: ok ? 200 : 503 });
  }

  if (path === "/api/diagnostics") {
    const authError = requireAdminAuth(request, env);
    if (authError) return authError;
    const [lastDnsSync, lastError] = await Promise.all([
      kvGet(env, "dns:lastSync", null),
      kvGet(env, "refresh:lastError", null),
    ]);
    return json(publicDiagnostics(data, lastDnsSync, lastError, env));
  }

  // ---- 订阅 ----
  if (path === "/sub" || path === "/sub.txt" || path === "/api/ips.txt" || path === "/ips.txt") {
    const accessError = await requireSubAccess(request, env);
    if (accessError) return accessError;
    const filtered = applyFilter(ips, params, requesterColo, cfg);
    const format = (params.get("format") || "plain").toLowerCase();
    if (format === "csv") {
      return text(fmtSubCsv(filtered), { headers: { ...SUB_CACHE_HEADERS, "content-type": "text/csv; charset=utf-8" } });
    }
    if (format === "jsonl") {
      return text(fmtSubJsonl(filtered), { headers: { ...SUB_CACHE_HEADERS, "content-type": "application/x-ndjson; charset=utf-8" } });
    }
    return text(fmtSub(filtered, params.get("comment") !== "0"), { headers: SUB_CACHE_HEADERS });
  }
  if (path === "/api/preferred-ips") {
    return text(fmtEDT(applyFilter(ips, params, requesterColo, cfg)));
  }

  // ---- JSON 列表 ----
  if (path === "/api/ips") {
    const accessError = await requireApiIpsAccess(request, env);
    if (accessError) return accessError;
    const echStatus = await loadEchStatus(env);
    const echOf = makeEchLookup(echStatus);
    // ?ech=1：排除最近确认 ECH 受限（ech === false）的 IP；true 与 null（未知/过期）保留
    const echOnly = ["1", "true", "yes"].includes((params.get("ech") || "").toLowerCase());
    const pool = echOnly ? ips.filter(x => echOf(x.ip) !== false) : ips;
    // 带有效 ECH_REPORT_TOKEN 的探测器可一次取到 ECH_READER_MAX_TOP 行；其它请求（含 token 错误）仍按公共上限 200
    const maxTop = isEchReportAuthorized(request, env) ? ECH_READER_MAX_TOP : PUBLIC_MAX_TOP;
    const filtered = applyFilter(pool, params, requesterColo, cfg, maxTop);
    return json({
      ok: true,
      total: ips.length,
      returned: filtered.length,
      updatedAt: data.updatedAt,
      echUpdatedAt: Number.isFinite(echStatus?.updatedAt) ? echStatus.updatedAt : null,
      qualityNote: "testedBy=hostmonit/uouin 表示国内三网来源实测；testedBy=source 表示来源推荐，非本 Worker TCP 实测；refDelay 为海外测速，仅供参考。",
      echNote: "ech=true 表示最近 36 小时内带 ECH 实测可用；ech=false 表示带 ECH 会被 Cloudflare 1034 拒绝（不带 ECH 仍可用）；null 表示未知或过期。",
      ips: filtered.map(x => ({ ...withQuality(x), ech: echOf(x.ip) })),
    });
  }

  // ---- ECH 探测器上报（独立 ECH_REPORT_TOKEN）----
  if (path === "/api/ech-report") {
    if (request.method !== "POST") {
      return json({ ok: false, error: "method-not-allowed", hint: "请使用 POST" }, { status: 405, headers: { allow: "POST" } });
    }
    const authError = requireEchReportAuth(request, env);
    if (authError) return authError;
    const limitError = await rateLimitByIp(request, env, "ech_report", "ECH_REPORT_RATE_LIMIT", 10);
    if (limitError) return limitError;
    if (!env.KV) return json({ ok: false, error: "kv-not-configured" }, { status: 503 });
    let body;
    try {
      body = JSON.parse(await readBodyLimited(request, ECH_MAX_BODY_BYTES));
    } catch (e) {
      if (e?.code === "body-too-large") {
        return json({ ok: false, error: "payload-too-large", maxBytes: ECH_MAX_BODY_BYTES }, { status: 413 });
      }
      return json({ ok: false, error: "invalid-json" }, { status: 400 });
    }
    const checked = validateEchReport(body);
    if (!checked.ok) return json({ ok: false, error: "invalid-report", detail: checked.error }, { status: 400 });
    let prev;
    try { prev = await kvGet(env, ECH_STATUS_KEY, null); }
    catch { return json({ ok: false, error: "kv-read-failed" }, { status: 503 }); }
    const { next, accepted, counts, pruned } = mergeEchStatus(prev, checked.report, Date.now());
    try {
      await kvSet(env, ECH_STATUS_KEY, next);
    } catch {
      // KV 同 key 每秒只能写一次（以及偶发的 KV 故障）：没写成功就不报成功，返回可重试的 503
      return json({ ok: false, error: "kv-write-failed", retryAfter: 2 }, { status: 503, headers: { "retry-after": "2" } });
    }
    return json({ ok: true, accepted, counts, stored: Object.keys(next.ips).length, pruned });
  }

  // ---- 维度统计 ----
  if (path === "/api/stats") {
    const by = (key) => {
      const m = {};
      for (const x of ips) { const k = x[key] || "?"; m[k] = (m[k] || 0) + 1; }
      return Object.entries(m).map(([k, v]) => ({ key: k, count: v })).sort((a, b) => b.count - a.count);
    };
    const [lastError, lastDnsSync] = await Promise.all([
      kvGet(env, "refresh:lastError", null),
      kvGet(env, "dns:lastSync", null),
    ]);
    return json({
      ok: true,
      version: VERSION,
      total: ips.length,
      updatedAt: data.updatedAt,
      elapsedMs: data.elapsedMs,
      sourceStats: data.sourceStats,
      availabilityStats: data.availabilityStats,
      sourceHealth: sourceHealth(data.sourceStats || []),
      qualityStats: { tested: testedCount(ips), sourceOnly: Math.max(0, ips.length - testedCount(ips)) },
      publicRefreshEnabled: env.ALLOW_PUBLIC_REFRESH === "1",
      stale: staleInfo(data.updatedAt),
      lastError,
      lastDnsSync,
      byCountry: by("country"),
      byColo: by("colo"),
      byCarrier: by("carrier"),
      yourColo: requesterColo,
    });
  }

  // ---- 单 IP 测速 ----

  // ---- 历史 ----
  if (path === "/api/history") {
    const days = Math.min(Number(params.get("days") || 7), 30);
    const out = [];
    for (let i = 0; i < days; i++) {
      const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
      const snap = await kvGet(env, `ips:history:${d}`);
      if (snap) out.push({ date: d, count: snap.ips.length, byCarrier: countByCarrier(snap.ips), top1: snap.ips[0], updatedAt: snap.updatedAt });
    }
    return json({ days, history: out });
  }

  // ---- 配置管理（需 ADMIN_TOKEN）----
  if (path === "/api/config") {
    const authError = requireAdminAuth(request, env);
    if (authError) return authError;
    if (request.method === "GET") {
      const cfg = await getConfig(env);
      const raw = params.get("raw") === "1";
      if (raw && request.headers.get("x-config-raw-confirm") !== "I_UNDERSTAND") {
        return json({ ok: false, error: "raw-config-confirm-required", hint: "Set X-Config-Raw-Confirm: I_UNDERSTAND" }, { status: 400 });
      }
      const payload = { ok: true, config: raw ? cfg : redactConfig(cfg), defaults: raw ? DEFAULT_CFG : redactConfig(DEFAULT_CFG), redacted: !raw };
      if (params.get("export") === "1") {
        return json({ ...payload, exportedAt: Date.now(), format: "cf-best-ip-config-v1" });
      }
      return json(payload);
    }
    if (request.method === "POST" || request.method === "PUT") {
      try {
        const body = await request.json();
        const current = await getConfig(env);
        const input = body?.config && typeof body.config === "object" && !Array.isArray(body.config) ? { ...body.config, confirm: body.confirm } : body;
        const { patch, changedKeys, dangerousKeys } = sanitizeConfigPatch(input, current);
        const next = { ...current, ...patch };
        await kvSet(env, "config", next);
        return json({ ok: true, config: redactConfig(next), changedKeys, dangerousKeys, imported: Boolean(body?.config) });
      } catch (e) {
        return json({ ok: false, error: String(e && e.message || e) }, { status: 400 });
      }
    }
    return json({ ok: false, error: "method-not-allowed" }, { status: 405 });
  }

  // ---- 受保护：手动刷新（60s 冷却）----
  if (path === "/api/refresh") {
    const authError = requireRefreshAuth(request, env);
    if (authError) return authError;
    const prevRaw = await env.KV?.get("refresh:cooldown");
    const prev = prevRaw ? Number(prevRaw) : 0;
    const remain = 60 - Math.floor((Date.now() - prev) / 1000);
    if (remain > 0) {
      return json({ ok: false, error: "rate-limited", retryAfter: remain, hint: `请 ${remain} 秒后再试` }, { status: 429 });
    }
    const doLock = await acquireRefreshLock(env);
    if (doLock?.locked) {
      return json({ ok: false, error: "refresh-running", retryAfter: doLock.retryAfter || 60, hint: "已有刷新任务正在运行，请稍后再试" }, { status: 409 });
    }
    const runningRaw = doLock ? null : await env.KV?.get("refresh:running");
    const runningAt = runningRaw ? Number(runningRaw) : 0;
    if (runningAt && Date.now() - runningAt < 5 * 60 * 1000) {
      return json({ ok: false, error: "refresh-running", hint: "已有刷新任务正在运行，请稍后再试" }, { status: 409 });
    }
    await env.KV?.put("refresh:cooldown", String(Date.now()), { expirationTtl: 300 });
    if (!doLock) await env.KV?.put("refresh:running", String(Date.now()), { expirationTtl: 300 });
    try {
      const result = await runFullTest(env, ctx, { waitForDns: true });
      if (!doLock) await env.KV?.delete("refresh:running");
      await doLock?.release?.();
      return json({ ok: true, count: result.ips.length, elapsedMs: result.elapsedMs, dnsSync: result.dnsSync, sourceStats: result.sourceStats });
    } catch (e) {
      if (!doLock) await env.KV?.delete("refresh:running");
      await doLock?.release?.();
      throw e;
    }
  }

  if (path === "/api/dns/current") {
    const authError = requireAdminAuth(request, env);
    if (authError) return authError;
    if (!env.CF_API_TOKEN || !env.CF_ZONE_ID || !env.CF_RECORD_NAME) {
      return json({ ok: false, error: "DNS sync not configured" });
    }
    const names = getManagedDnsNames(env);
    const result = [];
    for (const n of names) {
      try {
        const recs = await listRecords(env, n);
        result.push({ name: n, records: recs.map(r => r.content) });
      } catch (e) {
        result.push({ name: n, records: [], error: String(e).slice(0, 80) });
      }
    }
    return json({ ok: true, topN: Number(env.DNS_TOP_N || 10), lastSync: await kvGet(env, "dns:lastSync", null), dns: result });
  }
  if (path === "/admin") {
    const authError = requireAdminAuth(request, env);
    if (authError) return html(renderAdminLogin);
    const lastDnsSync = await kvGet(env, "dns:lastSync", null);
    const lastError = await kvGet(env, "refresh:lastError", null);
    const history = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
      const snap = await kvGet(env, `ips:history:${d}`);
      if (snap) history.push({ date: d, count: snap.ips.length, byCarrier: countByCarrier(snap.ips), updatedAt: snap.updatedAt });
    }
    return html((nonce) => renderAdmin({ ...data, lastDnsSync, lastError, history }, visitor, nonce));
  }

  // ---- 页面 ----
  if (path === "/" || path === "/index.html") {
    const lastDnsSync = await kvGet(env, "dns:lastSync", null);
    const pageData = { ...data, lastDnsSync, publicRefreshEnabled: env.ALLOW_PUBLIC_REFRESH === "1" };
    if (params.get("plain") === "1") return html(renderPlainHome(pageData, visitor));
    return html((nonce) => renderHome(pageData, visitor, nonce));
  }

  return new Response("Not Found", { status: 404 });
}

// ============================================================
// 12. 入口
// ============================================================
export class RefreshLock {
  constructor(state) {
    this.state = state;
  }
  async fetch(request) {
    const url = new URL(request.url);
    const ttlMs = Math.max(1, Number(url.searchParams.get("ttlMs") || 300000));
    if (request.method === "DELETE") {
      await this.state.storage.delete("runningAt");
      return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
    }
    if (request.method !== "POST") {
      return new Response(JSON.stringify({ ok: false, error: "method-not-allowed" }), { status: 405, headers: { "content-type": "application/json" } });
    }
    const now = Date.now();
    const runningAt = await this.state.storage.get("runningAt");
    if (runningAt && now - Number(runningAt) < ttlMs) {
      return new Response(JSON.stringify({ ok: false, error: "refresh-running", runningAt, retryAfter: Math.ceil((ttlMs - (now - Number(runningAt))) / 1000) }), { status: 409, headers: { "content-type": "application/json" } });
    }
    await this.state.storage.put("runningAt", now);
    return new Response(JSON.stringify({ ok: true, runningAt: now }), { headers: { "content-type": "application/json" } });
  }
}
async function acquireRefreshLock(env) {
  if (!env.REFRESH_LOCK) return null;
  const id = env.REFRESH_LOCK.idFromName("global");
  const stub = env.REFRESH_LOCK.get(id);
  const r = await stub.fetch("https://refresh-lock/lock?ttlMs=300000", { method: "POST" });
  const body = await r.json().catch(() => ({}));
  if (!r.ok || body.ok === false) return { locked: true, ...body };
  return { locked: false, release: () => stub.fetch("https://refresh-lock/lock", { method: "DELETE" }).catch(() => {}) };
}

export default {
  async fetch(request, env, ctx) {
    try { return await handle(request, env, ctx); }
    catch (e) {
      const requestId = crypto.randomUUID();
      console.error("unhandled-error", requestId, e?.stack || e);
      return json({ ok: false, error: "internal-error", requestId }, { status: 500 });
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runFullTest(env, ctx));
  },
};

// ============================================================
// 13. CIDR 展开
// ============================================================
// ============================================================
// 14. HTML 模板
// ============================================================
function renderAdminLogin(nonce) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>管理控制台登录</title><style>body{margin:0;background:#0a0d12;color:#e6edf3;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;display:grid;place-items:center;min-height:100vh}.card{width:min(420px,calc(100vw - 32px));background:#11161d;border:1px solid #1f2630;border-radius:14px;padding:20px}h1{font-size:22px;margin:0 0 10px}.mut{color:#8b949e;font-size:13px;line-height:1.7}input{width:100%;box-sizing:border-box;margin:14px 0 10px;padding:11px;border-radius:8px;border:1px solid #1f2630;background:#0d1117;color:#e6edf3}.btn{width:100%;background:#1f6feb;color:#fff;border:0;border-radius:8px;padding:11px;cursor:pointer}</style></head><body><div class="card"><h1>管理控制台</h1><div class="mut">请输入 ADMIN_TOKEN。Token 只保存在当前浏览器会话，不会写入服务器。</div><input id="token" type="password" placeholder="ADMIN_TOKEN"><button class="btn" id="go">进入</button></div><script nonce="${nonce}">globalThis.__cfBestIpAdminToken='';document.getElementById('go').onclick=async()=>{const t=document.getElementById('token').value.trim();if(!t)return;globalThis.__cfBestIpAdminToken=t;try{const r=await fetch('/admin',{headers:{'Authorization':'Bearer '+t}});if(r.ok){document.open();document.write(await r.text());document.close();globalThis.__cfBestIpAdminToken=t}else{globalThis.__cfBestIpAdminToken='';alert('认证失败，请检查 Token')}}catch(e){alert('请求失败: '+e.message)}};</script></body></html>`;
}

function renderAdmin(data, visitor, nonce) {
  const ips = (data.ips || []).slice().sort((a, b) => (b._score || 0) - (a._score || 0));
  const serviceHost = visitor.serviceHostname || "bestip.leilaomi.cc.cd";
  const root = visitor.root || "leilaomi.cc.cd";
  const hosts = [visitor.autoRecordName || `auto.${root}`, visitor.cfRecordName || `cf.${root}`, `ct.${root}`, `cu.${root}`, `cm.${root}`];
  const lastSync = data.lastDnsSync || null;
  const lastError = data.lastError || null;
  const history = data.history || [];
  const sourceStats = data.sourceStats || [];
  const health = sourceHealth(sourceStats);
  const stale = staleInfo(data.updatedAt);
  const top = ips.slice(0, 20);
  const fmtTime = (ts) => ts ? new Date(ts).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }) : "—";
  const syncRows = (lastSync?.results || []).filter(x => x?.name);
  const verifyRows = new Map((lastSync?.verification?.checks || []).map(x => [x.name, x]));
  const sourceRows = sourceStats.map(s => `<tr><td>${s.name}</td><td>${s.count || 0}</td><td>${s.error ? `<span class="bad">${s.error}</span>` : '<span class="ok">正常</span>'}</td></tr>`).join("");
  const topRows = top.map((x, i) => `<tr><td>${i + 1}</td><td>${x.ip}</td><td>${carrierName(x.carrier || "CF")}</td><td>${x.country || "—"}</td><td>${x._score ?? "—"}</td><td>${x.delay != null ? x.delay + "ms" : "—"}</td><td>${x.sources?.length || 0}</td></tr>`).join("");
  const syncHtml = syncRows.length ? syncRows.map(r => {
    const v = verifyRows.get(r.name);
    const vText = v ? (v.ok ? `已生效 ${v.matched}/${v.expected}` : `待传播 ${v.matched}/${v.expected}`) : "未验证";
    return `<div class="card"><b>${r.name}</b><span>DNS only · 保留 ${r.kept || 0} · 新增 ${r.added || 0} · 删除 ${r.removed || 0} · 上限 ${r.maxChanges || "—"} · ${vText}</span></div>`;
  }).join("") : '<div class="empty">暂无 DNS 同步记录</div>';
  const histRows = history.map(h => `<tr><td>${h.date}</td><td>${h.count}</td><td>${h.byCarrier?.CT || 0}</td><td>${h.byCarrier?.CU || 0}</td><td>${h.byCarrier?.CM || 0}</td><td>${h.byCarrier?.CF || 0}</td></tr>`).join("");
  const trendSvg = (() => {
    const rows = history.slice().reverse();
    if (!rows.length) return '<div class="empty">暂无趋势数据</div>';
    const max = Math.max(1, ...rows.map(x => x.count || 0));
    const points = rows.map((x, i) => {
      const px = rows.length === 1 ? 20 : 20 + i * (260 / (rows.length - 1));
      const py = 90 - ((x.count || 0) / max) * 70;
      return `${px},${py}`;
    }).join(' ');
    const labels = rows.map((x, i) => `<text x="${rows.length === 1 ? 20 : 20 + i * (260 / (rows.length - 1))}" y="112" text-anchor="middle">${x.date.slice(5)}</text>`).join('');
    return `<svg viewBox="0 0 300 120" role="img" aria-label="7天节点数量趋势"><polyline points="${points}" fill="none" stroke="#3fb950" stroke-width="3"/>${rows.map((x, i) => { const px = rows.length === 1 ? 20 : 20 + i * (260 / (rows.length - 1)); const py = 90 - ((x.count || 0) / max) * 70; return `<circle cx="${px}" cy="${py}" r="3" fill="#3fb950"><title>${x.date}: ${x.count}</title></circle>`; }).join('')}<line x1="20" y1="90" x2="280" y2="90" stroke="#30363d"/>${labels}</svg>`;
  })();
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>cf-best-ip 管理控制台</title><style>
body{margin:0;background:#0a0d12;color:#e6edf3;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}.wrap{max-width:1180px;margin:0 auto;padding:18px}.hero{display:flex;justify-content:space-between;gap:12px;align-items:flex-start;margin-bottom:16px}.hero h1{margin:0;font-size:26px}.mut{color:#8b949e;font-size:13px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px;margin-bottom:16px}.card,.panel{background:#11161d;border:1px solid #1f2630;border-radius:12px;padding:14px}.card b{display:block;margin-bottom:6px}.card span{color:#8b949e;font-size:12px;line-height:1.6}.actions{display:flex;flex-wrap:wrap;gap:8px}.btn{background:#1f6feb;color:#fff;border:0;border-radius:8px;padding:9px 12px;cursor:pointer}.btn.secondary{background:#222b36}.ok{color:#3fb950}.bad{color:#f85149}table{width:100%;border-collapse:collapse;font-size:12px}th,td{padding:8px;border-bottom:1px solid #1f2630;text-align:left}th{color:#8b949e;font-weight:500}.section{margin:18px 0}.section h2{font-size:16px;margin:0 0 10px}.empty{color:#8b949e;padding:12px}.host{font-family:ui-monospace,monospace;color:#79c0ff;word-break:break-all}</style></head><body><div class="wrap">
<div class="hero"><div><h1>cf-best-ip 管理控制台</h1><div class="mut">${serviceHost} · 最近刷新 ${fmtTime(data.updatedAt)}</div></div><div class="actions"><a class="btn secondary" href="/">返回首页</a><button class="btn" id="refresh">手动刷新</button></div></div>
<div class="grid"><div class="card"><b>总节点</b><span>${ips.length} 个${stale.stale ? ` · <span class="bad">数据超过 ${stale.maxAgeHours} 小时未刷新</span>` : ''}</span></div><div class="card"><b>DNS 状态</b><span>${lastSync?.ok ? '最近同步成功' : '暂无成功同步'} · ${lastSync?.verification?.ok ? '验证通过' : '等待验证/传播'}</span></div><div class="card"><b>数据源健康</b><span>正常 ${health.ok}/${health.total} · 失败 ${health.failed} · 空结果 ${health.empty}</span></div><div class="card"><b>最近错误</b><span>${lastError ? `${lastError.error || 'error'} · ${lastError.message || ''}` : '无记录'}</span></div><div class="card"><b>入口域名</b><span class="host">${hosts.join('<br>')}</span></div></div>
<div class="section"><h2>DNS 同步详情</h2><div class="grid">${syncHtml}</div></div>
<div class="section"><h2>7 天趋势</h2><div class="panel">${trendSvg}<table><thead><tr><th>日期</th><th>总数</th><th>电信</th><th>联通</th><th>移动</th><th>通用</th></tr></thead><tbody>${histRows || '<tr><td colspan="6">暂无历史</td></tr>'}</tbody></table></div></div>
<div class="section"><h2>稳定分 Top 20</h2><div class="panel"><table><thead><tr><th>#</th><th>IP</th><th>线路</th><th>国家</th><th>稳定分</th><th>延迟</th><th>来源</th></tr></thead><tbody>${topRows}</tbody></table></div></div>
<div class="section"><h2>数据源健康</h2><div class="panel"><table><thead><tr><th>数据源</th><th>数量</th><th>状态</th></tr></thead><tbody>${sourceRows}</tbody></table></div></div>
</div><script nonce="${nonce}">
let adminToken=globalThis.__cfBestIpAdminToken||'';document.getElementById('refresh').onclick=async(e)=>{const btn=e.target;const token=adminToken||prompt('输入 ADMIN_TOKEN');if(!token)return;adminToken=token;globalThis.__cfBestIpAdminToken=token;btn.disabled=true;btn.textContent='刷新中…';try{const r=await fetch('/api/refresh',{method:'POST',headers:{authorization:'Bearer '+token}}).then(r=>r.json());if(r.ok){btn.textContent='完成';setTimeout(()=>location.reload(),800)}else{if(r.error==='unauthorized'){adminToken='';globalThis.__cfBestIpAdminToken=''}btn.textContent=r.hint||r.error||'失败';setTimeout(()=>{btn.disabled=false;btn.textContent='手动刷新'},3000)}}catch(err){btn.textContent=err.message;btn.disabled=false}}
</script></body></html>`;
}

function renderPlainHome(data, visitor) {
  const ips = (data.ips || []).slice(0, 50);
  const updated = data.updatedAt ? new Date(data.updatedAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }) : "未运行";
  const root = visitor.root || "你的域名";
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CloudFlare 优选 IP 极简页</title><style>body{font-family:ui-monospace,monospace;margin:16px;line-height:1.6}a{color:#0969da}pre{white-space:pre-wrap}</style></head><body><h1>CloudFlare 优选 IP 极简页</h1><p>更新：${updated} · 总数：${data.ips?.length || 0}</p><p>推荐域名：auto.${root} / ct.${root} / cu.${root} / cm.${root}</p><p><a href="/">返回完整页面</a> · <a href="/sub?format=csv">CSV</a> · <a href="/sub?format=jsonl">JSONL</a></p><pre>${ips.map(x => `${fmtAddr(x)} ${x.carrier || "CF"} ${x.country || ""} ${x.delay != null ? x.delay + "ms" : ""}`).join("\n")}</pre></body></html>`;
}

function renderHome(data, visitor, nonce) {
  const ips = data.ips || [];
  const updated = data.updatedAt ? new Date(data.updatedAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }) : "（未运行）";
  const total = ips.length;
  const health = sourceHealth(data.sourceStats || []);
  const stale = staleInfo(data.updatedAt);
  const publicRefreshEnabled = data.publicRefreshEnabled === true;
  const measuredCount = testedCount(ips);

  // 取每类 top 30；hostmonit 来的有真实 delay/loss/mbps/colo，会优先排在前面
  const sortFn = (a, b) => {
    if ((b._score || 0) !== (a._score || 0)) return (b._score || 0) - (a._score || 0);
    if (a.tested && !b.tested) return -1;
    if (!a.tested && b.tested) return 1;
    if (a.tested && b.tested) return (a.delay || 9999) - (b.delay || 9999);
    return (b.sources || []).length - (a.sources || []).length;
  };
  const ct = ips.filter(x => x.carrier === "CT").sort(sortFn).slice(0, 30);
  const cu = ips.filter(x => x.carrier === "CU").sort(sortFn).slice(0, 30);
  const cm = ips.filter(x => x.carrier === "CM" || x.carrier === "CMCC").sort(sortFn).slice(0, 30);
  const allNative = ips.filter(x => !["CT","CU","CM","CMCC"].includes(x.carrier)).sort(sortFn).slice(0, 30);
  const all = ips.slice().sort(sortFn).slice(0, 30);

  const nativeCount = ips.length;
  const root = visitor.root || "你的域名";
  const autoHost = visitor.autoRecordName || `auto.${root}`;
  const cfHost = visitor.cfRecordName || `cf.${root}`;
  const ctHost = `ct.${root}`;
  const cuHost = `cu.${root}`;
  const cmHost = `cm.${root}`;
  const serviceHost = visitor.serviceHostname || (visitor.root ? `bestip.${visitor.root}` : "");
  const recommendedHost = visitor.carrier === "CT" ? ctHost : visitor.carrier === "CU" ? cuHost : visitor.carrier === "CM" ? cmHost : autoHost;
  const recommendedLabel = visitor.carrier ? `${carrierName(visitor.carrier)}线路` : "默认自动推荐";
  const subUrl = serviceHost ? `https://${serviceHost}/sub` : "/sub";
  const preferredUrl = serviceHost ? `https://${serviceHost}/api/preferred-ips` : "/api/preferred-ips";
  const lastSync = data.lastDnsSync || null;
  const dnsOk = data.dnsSync?.ok || lastSync?.ok;
  const verifyOk = lastSync?.verification?.ok;
  const dnsText = dnsOk ? (verifyOk ? "同步并验证正常" : "DNS 同步正常") : "查看 /api/stats 获取同步状态";
  const syncRows = (lastSync?.results || []).filter(x => x?.name && !x.skipped);
  const verifyRows = new Map((lastSync?.verification?.checks || []).map(x => [x.name, x]));
  const renderSyncDetails = () => syncRows.length ? `<section class="syncbox">
    <div class="sync-title">最近一次 DNS 同步</div>
    <div class="sync-grid">${syncRows.map(r => {
      const v = verifyRows.get(r.name);
      const vText = v ? (v.ok ? `已生效 ${v.matched}/${v.expected}` : `待传播 ${v.matched}/${v.expected}`) : "未验证";
      return `<div class="sync-item"><b>${r.name}</b><span>DNS only · 保留 ${r.kept || 0} · 新增 ${r.added || 0} · 删除 ${r.removed || 0} · ${vText}</span></div>`;
    }).join("")}</div>
  </section>` : "";

  const fmtDelay = (x) => x.delay != null ? `${x.delay}ms` : "—";
  const fmtSpeed = (x) => x.mbps != null ? `${x.mbps}M` : "—";
  const fmtQuality = (x) => {
    const q = x.quality || qualityForIp(x);
    if (x.tested) return `国内实测 · ${q.testedBy}`;
    if (q.confidence === "medium") return "多源推荐未测";
    return "来源推荐未测";
  };

  const renderRow = (x, i) => `<tr data-ip="${x.ip}" data-tested="${x.delay != null ? 1 : 0}">
    <td class="num">${i + 1}</td>
    <td><span class="badge badge-${(x.carrier || "CF").toLowerCase()}">${carrierName(x.carrier || "CF")}</span></td>
    <td class="ipcell"><span class="ip" data-ip="${x.ip}">${x.ip}</span></td>
    <td class="cell-loss">${x.loss != null ? (x.loss * 100).toFixed(0) + "%" : "—"}</td>
    <td class="cell-delay">${fmtDelay(x)}</td>
    <td class="cell-speed">${fmtSpeed(x)}</td>
    <td class="cell-quality">${fmtQuality(x)}</td>
    <td class="cell-score">${x._score != null ? x._score : "—"}</td>
    <td><button class="copybtn" data-copy="${x.ip}">📋</button></td>
  </tr>`;

  const renderTable = (rows) => rows.length
    ? `<table class="iptbl"><thead><tr>
        <th>#</th><th>线路</th><th>IP</th>
        <th class="cell-loss">丢包</th>
        <th class="cell-delay">延迟</th>
        <th class="cell-speed">速度</th>
        <th class="cell-quality">测速来源</th>
        <th class="cell-score">稳定分</th>
        <th>复制</th>
      </tr></thead><tbody>${rows.map(renderRow).join("")}</tbody></table>`
    : `<div class="empty">⏳ 该分类暂无数据，等待下次刷新…</div>`;

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<title>CloudFlare 优选 IP · ${visitor.root || ""}</title>
<meta name="description" content="电信、联通、移动 优质 Cloudflare 节点 IP,真实测速数据,每 6 小时自动刷新">
<style>
:root { --bg:#0a0d12; --card:#11161d; --bd:#1f2630; --fg:#e6edf3; --mut:#8b949e;
  --ct:#3fb950; --cu:#a371f7; --cm:#388bfd; --cf:#f9826c; --pr:#d29922;
  --hero:#000; --hero-edge:#0a0d12; --hero-fg:#ffffff; --hero-mut:#9aa4af; }
@media (prefers-color-scheme: light) {
  :root { --bg:#ffffff; --card:#f6f8fa; --bd:#eaeef2; --fg:#24292e; --mut:#586069;
    --ct:#28a745; --cu:#6f42c1; --cm:#007bff; --cf:#fd7e14; --pr:#ffc107;
    --hero:#eef2f6; --hero-edge:#ffffff; --hero-fg:#1f2328; --hero-mut:#57606a; }
}
html[data-theme="dark"] { --bg:#0a0d12; --card:#11161d; --bd:#1f2630; --fg:#e6edf3; --mut:#8b949e;
  --ct:#3fb950; --cu:#a371f7; --cm:#388bfd; --cf:#f9826c; --pr:#d29922;
  --hero:#000; --hero-edge:#0a0d12; --hero-fg:#ffffff; --hero-mut:#9aa4af; }
html[data-theme="light"] { --bg:#ffffff; --card:#f6f8fa; --bd:#eaeef2; --fg:#24292e; --mut:#586069;
  --ct:#28a745; --cu:#6f42c1; --cm:#007bff; --cf:#fd7e14; --pr:#ffc107;
  --hero:#eef2f6; --hero-edge:#ffffff; --hero-fg:#1f2328; --hero-mut:#57606a; }
html[data-theme="aurora"] { --bg:#07111f; --card:#0e1b2d; --bd:#1d3a55; --fg:#ecfeff; --mut:#9fb7c8;
  --ct:#2dd4bf; --cu:#c084fc; --cm:#38bdf8; --cf:#fb7185; --pr:#facc15;
  --hero:#05101f; --hero-edge:#0b2434; --hero-fg:#ecfeff; --hero-mut:#a5f3fc; }
html[data-theme="amber"] { --bg:#140f08; --card:#21180d; --bd:#3b2a16; --fg:#fff7ed; --mut:#c9ab82;
  --ct:#84cc16; --cu:#d946ef; --cm:#38bdf8; --cf:#f97316; --pr:#f59e0b;
  --hero:#090603; --hero-edge:#21180d; --hero-fg:#fff7ed; --hero-mut:#fed7aa; }
*{box-sizing:border-box}
body{background:var(--bg);color:var(--fg);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;margin:0}
.hero{padding:36px 16px;background:linear-gradient(180deg,var(--hero) 0%,var(--hero-edge) 100%);text-align:center;border-bottom:1px solid var(--bd)}
.hero h1{margin:0 0 8px;font-size:30px;letter-spacing:1px;color:var(--hero-fg)}
.hero .sub{color:var(--hero-mut);font-size:13px;margin-bottom:18px;line-height:1.7;padding:0 8px}
.hero-stats{display:flex;flex-wrap:wrap;gap:8px 24px;justify-content:center;font-size:12px;color:var(--hero-mut)}
.hero-stats b{color:var(--hero-fg);font-size:16px;font-weight:600;margin-left:4px}
.theme-switch{display:flex;flex-wrap:wrap;justify-content:center;gap:7px;margin-top:18px}
.themebtn{border:1px solid color-mix(in srgb,var(--hero-fg) 22%,transparent);background:color-mix(in srgb,var(--hero-fg) 8%,transparent);color:var(--hero-fg);border-radius:999px;padding:6px 10px;font-size:12px;cursor:pointer}
.themebtn:hover,.themebtn.active{background:#1f6feb;border-color:#1f6feb;color:#fff}
.wrap{max-width:1100px;margin:0 auto;padding:16px}
.recommend{margin:0 0 16px;padding:16px;background:linear-gradient(135deg,rgba(31,111,235,.18),rgba(63,185,80,.10));border:1px solid #2f6feb;border-radius:14px;display:grid;gap:14px;grid-template-columns:minmax(0,1.3fr) minmax(220px,.7fr)}
.rec-kicker{font-size:12px;color:#9fb7ff;margin-bottom:6px}
.rec-host{font-family:ui-monospace,monospace;font-size:24px;color:#fff;word-break:break-all;font-weight:700;margin-bottom:8px}
.rec-desc{font-size:13px;color:var(--mut);line-height:1.7}
.rec-actions{display:flex;flex-wrap:wrap;gap:8px;align-content:center;justify-content:flex-end}
.rec-actions .copybtn{background:#1f6feb;border-color:#1f6feb;color:#fff;padding:8px 12px;font-size:12px}
.statusline{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 16px}
.statuspill{background:var(--card);border:1px solid var(--bd);border-radius:999px;padding:7px 11px;color:var(--mut);font-size:12px}
.statuspill b{color:var(--fg)}
.netgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:8px}
.netitem{background:#0d1117;border:1px solid var(--bd);border-radius:9px;padding:10px;font-size:12px}
.netitem b{display:block;color:var(--fg);margin-bottom:4px}.netitem span{color:var(--mut)}
.syncbox{margin:0 0 16px;padding:14px;background:var(--card);border:1px solid var(--bd);border-radius:12px}
.sync-title{font-size:13px;font-weight:700;margin-bottom:10px}
.sync-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:8px}
.sync-item{padding:10px;border:1px solid var(--bd);border-radius:9px;background:#0d1117}
.sync-item b{display:block;font-size:12px;margin-bottom:5px;color:#79c0ff;word-break:break-all}
.sync-item span{font-size:11px;color:var(--mut)}
.tabs{display:flex;gap:6px;margin-bottom:14px;overflow-x:auto;-webkit-overflow-scrolling:touch;padding-bottom:4px}
.tab{flex-shrink:0;padding:9px 14px;background:var(--card);border:1px solid var(--bd);border-radius:8px;cursor:pointer;color:var(--mut);font-size:13px;white-space:nowrap}
.tab.active{background:#1f6feb;border-color:#1f6feb;color:#fff;font-weight:600}
.tab .n{margin-left:4px;font-size:11px;opacity:.8}
.refresh-bar{display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;font-size:12px;color:var(--mut);margin-bottom:10px}
.refresh-bar button{background:var(--card);border:1px solid var(--bd);color:var(--fg);padding:6px 14px;border-radius:6px;cursor:pointer;font-size:12px}
.refresh-bar button:hover{background:#1f6feb;border-color:#1f6feb;color:#fff}
.iptbl{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--bd);border-radius:10px;overflow:hidden;font-size:13px}
.iptbl th,.iptbl td{padding:11px 8px;text-align:left;border-bottom:1px solid var(--bd)}
.iptbl th{background:#0d1117;font-size:12px;color:var(--mut);font-weight:500}
.iptbl tr:last-child td{border-bottom:0}
.iptbl tr:hover td{background:rgba(31,111,235,.06)}
.iptbl .num{color:var(--mut);width:40px;text-align:center}
.iptbl .ip{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:#79c0ff;cursor:pointer;font-size:13px}
.iptbl .ip:hover{text-decoration:underline}
.iptbl .ipcell{min-width:120px}
.iptbl .flagcc{white-space:nowrap}
.badge{display:inline-block;padding:3px 9px;border-radius:5px;font-size:11px;font-weight:600;letter-spacing:.3px;color:#fff;white-space:nowrap}
.badge-ct{background:var(--ct)}.badge-cu{background:var(--cu)}.badge-cm{background:var(--cm)}.badge-cmcc{background:var(--cm)}.badge-cf{background:var(--cf)}.badge-def{background:#6e7681}
.copybtn{background:transparent;border:1px solid var(--bd);color:var(--mut);padding:4px 9px;border-radius:5px;cursor:pointer;font-size:11px;white-space:nowrap}
.copybtn:hover{background:#1f6feb;border-color:#1f6feb;color:#fff}
.copybtn.ok{background:var(--ct);border-color:var(--ct);color:#fff}
.empty{padding:36px;text-align:center;color:var(--mut);background:var(--card);border:1px solid var(--bd);border-radius:10px;font-size:13px}
.subs{margin:20px 0;display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(240px,1fr))}
.subcard{padding:14px;background:var(--card);border:1px solid var(--bd);border-radius:10px}
.subcard .sublabel{color:var(--mut);font-size:11px;margin-bottom:6px;display:flex;justify-content:space-between;align-items:center}
.subcard .subhost{font-family:ui-monospace,monospace;font-size:13px;color:#79c0ff;word-break:break-all;line-height:1.5}
.guide{margin:20px 0;padding:16px;background:var(--card);border:1px solid var(--bd);border-radius:12px}
.guide h2{margin:0 0 10px;font-size:16px}
.guide-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px}
.guide-item{padding:12px;background:#0d1117;border:1px solid var(--bd);border-radius:10px}
.guide-item b{display:block;margin-bottom:6px;font-size:13px}
.guide-item span{display:block;color:var(--mut);font-size:12px;line-height:1.6}
.footer{text-align:center;padding:24px 16px;color:var(--mut);font-size:11px}
.footer a{color:var(--mut);text-decoration:none}
.footer a:hover{color:#79c0ff}
/* 移动端：6.6 寸屏 (≈ 400px wide) */
@media (max-width: 720px) {
  .hero{padding:24px 14px}
  .hero h1{font-size:22px}
  .hero .sub{font-size:11px}
  .hero-stats{gap:6px 16px;font-size:11px}
  .hero-stats b{font-size:14px}
  .wrap{padding:10px}
  .recommend{grid-template-columns:1fr;padding:13px}
  .rec-host{font-size:18px}
  .rec-actions{justify-content:flex-start}
  .iptbl{font-size:12px;border-radius:8px}
  .iptbl th,.iptbl td{padding:8px 5px}
  .iptbl .num{width:26px}
  .iptbl .ip{font-size:12px}
  /* 移动端紧凑展示：所有列都显示，padding/字号缩小 */
  .iptbl th,.iptbl td{padding:7px 3px;font-size:11px}
  .cell-loss{text-align:center;min-width:30px}
  .cell-delay{min-width:46px}
  .cell-speed{min-width:42px;color:var(--ct)}
  .cell-quality{display:none}
  .cell-score{display:none}
  .badge{padding:2px 6px;font-size:10px}
  .iptbl .ip{font-size:11px}
  .tabs{margin-bottom:10px}
  .tab{padding:7px 11px;font-size:12px}
  .copybtn{padding:3px 7px;font-size:10px}
  .subcard{padding:11px}
}
/* 极小屏：< 360px */
@media (max-width: 380px) {
  .hero h1{font-size:18px}
  .iptbl .num{display:none}
  .iptbl th:first-child{display:none}
  .iptbl th,.iptbl td{padding:6px 2px;font-size:10.5px}
  .iptbl .ip{font-size:10.5px}
}
</style>

<div class="hero">
  <h1>☁️ CloudFlare 优选 IP</h1>
  <p class="sub">电信、联通、移动 优质 Cloudflare 节点 IP<br>聚合 ${SOURCES.length} 个公开源 · 全部经 CF 官方 CIDR 段二次校验 · 明确区分来源实测/来源推荐 · 每 6 小时自动刷新</p>
  <div class="hero-stats">
    <div>总节点 <b>${total}</b></div>
    <div>CF 自家 <b>${nativeCount}</b></div>
    
    <div>数据源 <b>${health.ok}/${health.total}</b></div>
    <div>实测节点 <b>${measuredCount}</b></div>
    <div>更新于 <b id="upd">${updated}</b></div>
  </div>
  ${stale.stale ? `<div style="margin-top:12px;color:#f85149;font-size:13px">⚠️ 数据已超过 ${stale.maxAgeHours} 小时未刷新，请到 /admin 检查刷新状态</div>` : ""}
  ${health.criticalSourcesOk ? "" : `<div style="margin-top:12px;color:#d29922;font-size:13px">⚠️ 核心测速源异常，当前结果处于 degraded 状态</div>`}
  ${publicRefreshEnabled ? `<div class="public-refresh-warning" style="margin-top:12px;color:#f85149;font-size:13px">⚠️ 当前启用了公开刷新 ALLOW_PUBLIC_REFRESH=1，仅建议临时调试，线上不推荐。</div>` : ""}
  <div class="theme-switch" aria-label="页面主题">
    <button class="themebtn active" data-theme-choice="system" type="button">跟随系统</button>
    <button class="themebtn" data-theme-choice="dark" type="button">深海</button>
    <button class="themebtn" data-theme-choice="light" type="button">浅色</button>
    <button class="themebtn" data-theme-choice="aurora" type="button">极光</button>
    <button class="themebtn" data-theme-choice="amber" type="button">琥珀</button>
  </div>
</div>

<div class="wrap">
  <section class="recommend">
    <div>
      <div class="rec-kicker">推荐使用 · ${recommendedLabel}</div>
      <div class="rec-host">${recommendedHost}</div>
      <div class="rec-desc">新手优先复制这个域名；高级用户可按运营商选择 ct/cu/cm。管理页和 API 使用 ${serviceHost || "Worker 入口域名"}，不会再和优选 IP 池混用。</div>
    </div>
    <div class="rec-actions">
      <button class="copybtn" data-copy="${recommendedHost}">复制推荐域名</button>
      <button class="copybtn" data-copy="${subUrl}">复制订阅</button>
      <button class="copybtn" data-copy="${preferredUrl}">复制 API</button>
    </div>
  </section>

  <div class="statusline">
    <div class="statuspill">刷新：<b>${updated}</b></div>
    <div class="statuspill">DNS：<b>${dnsText}</b></div>
    <div class="statuspill">电信 <b>${ct.length}</b></div>
    <div class="statuspill">联通 <b>${cu.length}</b></div>
    <div class="statuspill">移动 <b>${cm.length}</b></div>
    <div class="statuspill">通用 <b>${allNative.length}</b></div>
    <div class="statuspill">实测 <b>${measuredCount}</b></div>
  </div>
  ${renderSyncDetails()}
  <section class="syncbox"><div class="sync-title">我的网络信息</div><div class="netgrid">
    <div class="netitem"><b>${visitor.country || "未知"}${visitor.city ? " · " + visitor.city : ""}</b><span>访问国家/城市</span></div>
    <div class="netitem"><b>${visitor.asn || "未知"}</b><span>ASN</span></div>
    <div class="netitem"><b>${visitor.asOrg || "未知"}</b><span>运营商组织</span></div>
    <div class="netitem"><b>${visitor.carrier ? carrierName(visitor.carrier) : "未识别"}</b><span>推荐线路：${recommendedLabel}</span></div>
    <div class="netitem"><b>${visitor.colo || "未知"}</b><span>Cloudflare 入口机房</span></div>
  </div></section>
  <section class="syncbox"><div class="sync-title">测速可信度说明</div><div style="font-size:12px;color:var(--mut);line-height:1.7">` +
  `hostmonit 实测` + ` 表示来源包含延迟/丢包/速度；` + `来源推荐未测` + ` 表示本 Worker 只做 CF CIDR 和地理过滤，不做 TCP 测速。表格里的 ms* 是你的浏览器临时连接耗时，不等于业务可用性保证。</div></section>
  <div class="tabs" id="tabs">
    <div class="tab active" data-tab="all">🌐 全部<span class="n">${all.length}</span></div>
    <div class="tab" data-tab="ct">📡 电信<span class="n">${ct.length}</span></div>
    <div class="tab" data-tab="cu">📶 联通<span class="n">${cu.length}</span></div>
    <div class="tab" data-tab="cm">📲 移动<span class="n">${cm.length}</span></div>
    <div class="tab" data-tab="cf">☁️ 通用<span class="n">${allNative.length}</span></div>
    
  </div>

  <div class="refresh-bar">
    <div>下次自动刷新倒计时 <b id="cd" style="color:var(--fg)">--:--</b></div>
    <button id="manualRefresh" title="需要 REFRESH_TOKEN">🔐 手动刷新</button>
  </div>

  <div id="pane-all" class="pane">${renderTable(all)}</div>
  <div id="pane-ct" class="pane" style="display:none">${renderTable(ct)}</div>
  <div id="pane-cu" class="pane" style="display:none">${renderTable(cu)}</div>
  <div id="pane-cm" class="pane" style="display:none">${renderTable(cm)}</div>
  <div id="pane-cf" class="pane" style="display:none">${renderTable(allNative)}</div>
  

  <div class="subs">
    <div class="subcard">
      <div class="sublabel"><span>📡 电信</span><button class="copybtn" data-copy="${ctHost}">复制域名</button></div>
      <div class="subhost">${ctHost}</div>
    </div>
    <div class="subcard">
      <div class="sublabel"><span>📶 联通</span><button class="copybtn" data-copy="${cuHost}">复制域名</button></div>
      <div class="subhost">${cuHost}</div>
    </div>
    <div class="subcard">
      <div class="sublabel"><span>📲 移动</span><button class="copybtn" data-copy="${cmHost}">复制域名</button></div>
      <div class="subhost">${cmHost}</div>
    </div>
    <div class="subcard">
      <div class="sublabel"><span>✨ 自动推荐</span><button class="copybtn" data-copy="${autoHost}">复制域名</button></div>
      <div class="subhost">${autoHost}</div>
    </div>
    <div class="subcard">
      <div class="sublabel"><span>☁️ 通用</span><button class="copybtn" data-copy="${cfHost}">复制域名</button></div>
      <div class="subhost">${cfHost}</div>
    </div>
    <div class="subcard">
      <div class="sublabel"><span>🔗 订阅</span><button class="copybtn" data-copy="${subUrl}">复制链接</button></div>
      <div class="subhost">${subUrl}</div>
    </div>
    
  </div>

  <section class="guide">
    <h2>怎么用</h2>
    <div class="guide-grid">
      <div class="guide-item"><b>新手默认</b><span>复制 ${autoHost}。不确定自己线路时优先用它。</span></div>
      <div class="guide-item"><b>按运营商</b><span>电信用 ${ctHost}，联通用 ${cuHost}，移动用 ${cmHost}。</span></div>
      <div class="guide-item"><b>高级订阅</b><span>订阅链接 ${subUrl}；EDT/API 使用 ${preferredUrl}。</span></div>
      <div class="guide-item"><b>管理入口</b><span>打开 /admin 查看刷新、错误、DNS、历史趋势和稳定分 Top。</span></div>
    </div>
  </section>

  <div class="footer">
    数据源:hostmonit · IPDB/bestcf · joname1/BestCFip · KafeMars · 164746.xyz · addressesapi<br>
    <a href="https://github.com/LeilaoMi/cf-best-ip" target="_blank">📦 GitHub</a> · 基于 Cloudflare Workers
  </div>
</div>

<script nonce="${nonce}">
const tabs = document.querySelectorAll('.tab');
const panes = document.querySelectorAll('.pane');
const themeButtons = document.querySelectorAll('.themebtn');
const themeKey = 'cf-best-ip-theme';
function applyTheme(theme) {
  const next = ['dark','light','aurora','amber'].includes(theme) ? theme : 'system';
  if (next === 'system') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.dataset.theme = next;
  themeButtons.forEach(btn => btn.classList.toggle('active', btn.dataset.themeChoice === next));
  try { localStorage.setItem(themeKey, next); } catch {}
}
try { applyTheme(localStorage.getItem(themeKey) || 'system'); } catch { applyTheme('system'); }
themeButtons.forEach(btn => btn.onclick = () => applyTheme(btn.dataset.themeChoice));
tabs.forEach(t => t.onclick = () => {
  tabs.forEach(x => x.classList.remove('active'));
  t.classList.add('active');
  panes.forEach(p => p.style.display = 'none');
  document.getElementById('pane-' + t.dataset.tab).style.display = '';
});

document.body.addEventListener('click', async (e) => {
  const btn = e.target.closest('.copybtn');
  const ipEl = e.target.closest('.ip');
  const text = btn ? btn.dataset.copy : (ipEl ? ipEl.dataset.ip : null);
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    if (btn) {
      const old = btn.textContent;
      btn.textContent = '✓ 已复制';
      btn.classList.add('ok');
      setTimeout(() => { btn.textContent = old; btn.classList.remove('ok'); }, 1500);
    }
  } catch { prompt('复制此内容', text); }
});


/* ===== 客户端实测延迟 =====
 * 使用 <img> 触发 HTTPS 挡包计时量你浏览器到该 IP 的实际连接延迟。
 * 所有尝试中可能因 TLS 证书不匹配/服务器拒绝在 onerror 出调，
 * 但出调之前 TCP+TLS 握手已完成，计时仍可用。
 */
function clientTestIp(ip) {
  return new Promise((resolve) => {
    const start = performance.now();
    const img = new Image();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      const ms = Math.round(performance.now() - start);
      resolve({ ok, ms });
    };
    const timer = setTimeout(() => finish(false), 3000);
    img.onload = () => { clearTimeout(timer); finish(true); };
    img.onerror = () => { clearTimeout(timer); finish(true); };
    img.src = 'https://' + ip + '/cdn-cgi/trace?cb=' + Date.now();
  });
}

let clientTestQueue = [];
let clientTestEnqueued = new Set();
let clientTestActive = 0;
function getClientTestConcurrency() {
  const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
  return isMobile ? 2 : 6;
}
const MAX_CLIENT_TEST_ROWS = 10;

function colorForDelay(ms) {
  if (ms < 100) return '#3fb950';
  if (ms < 300) return '#d29922';
  return '#f85149';
}

async function processClientTestQueue() {
  if (document.hidden) return;
  const limit = getClientTestConcurrency();
  while (clientTestQueue.length && clientTestActive < limit) {
    const row = clientTestQueue.shift();
    if (!row || row.dataset.tested === '1') continue;
    clientTestActive++;
    (async () => {
      const ip = row.dataset.ip;
      const cell = row.querySelector('.cell-delay');
      if (!cell) { clientTestActive--; return; }
      cell.textContent = '测速中…';
      cell.style.color = '#888';
      const r = await clientTestIp(ip);
      if (r.ok && r.ms > 0 && r.ms < 3000) {
        cell.textContent = r.ms + 'ms*';
        cell.style.color = colorForDelay(r.ms);
        cell.title = '从你的浏览器到该 IP 的实测延迟（* 表示客户端测试）';
        row.dataset.tested = '1';
      } else {
        cell.textContent = '超时';
        cell.style.color = '#888';
      }
      clientTestActive--;
      processClientTestQueue();
    })();
  }
}

function startClientTestsForActivePane() {
  const activeTab = document.querySelector('.tab.active');
  if (!activeTab) return;
  const pane = document.getElementById('pane-' + activeTab.dataset.tab);
  if (!pane) return;
  const rows = Array.from(pane.querySelectorAll('tr[data-tested="0"]')).slice(0, MAX_CLIENT_TEST_ROWS);
  // 插到队列但避免重复
  rows.forEach(r => {
    if (!clientTestEnqueued.has(r)) {
      clientTestEnqueued.add(r);
      clientTestQueue.push(r);
    }
  });
  processClientTestQueue();
}

// 页面加载后启动(当前 active tab)
window.addEventListener('load', () => setTimeout(startClientTestsForActivePane, 500));
window.addEventListener('visibilitychange', () => { if (!document.hidden) processClientTestQueue(); });

// 切 tab 时动启新 pane 的测试
tabs.forEach(t => {
  const orig = t.onclick;
  t.onclick = (e) => {
    if (orig) orig(e);
    setTimeout(startClientTestsForActivePane, 50);
  };
});

// 倒计时 (下次 Cron: 每 6 小时整 UTC)
function tickCountdown() {
  const now = new Date();
  const totalMin = now.getUTCHours() * 60 + now.getUTCMinutes();
  const nextH = Math.ceil((totalMin - 14) / 360) * 6;
  const nh = ((nextH % 24) + 24) % 24;
  const nextMin = nh * 60 + 15;
  const dayOffset = nextMin <= totalMin ? 1 : 0;
  const next = new Date(Date.UTC(
    now.getUTCFullYear(), now.getUTCMonth(),
    now.getUTCDate() + dayOffset, nh, 15, 0
  ));
  const s = Math.max(0, Math.floor((next - now) / 1000));
  const h = String(Math.floor(s / 3600)).padStart(2, '0');
  const m = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const sec = String(s % 60).padStart(2, '0');
  document.getElementById('cd').textContent = h + ':' + m + ':' + sec;
}
tickCountdown();
setInterval(tickCountdown, 1000);

let refreshToken = '';
document.getElementById('manualRefresh').onclick = async (e) => {
  const btn = e.target;
  const token = refreshToken || prompt('输入 REFRESH_TOKEN（仅保存在当前页面内存）');
  if (!token) return;
  refreshToken = token;
  btn.disabled = true; btn.textContent = '⏳ 抓取中…';
  try {
    const r = await fetch('/api/refresh', { method: 'POST', headers: { authorization: 'Bearer ' + token } }).then(r => r.json());
    if (r.ok) { btn.textContent = '✓ 完成，刷新页面'; setTimeout(() => location.reload(), 800); }
    else {
      if (r.error === 'unauthorized') refreshToken = '';
      btn.textContent = '✗ ' + (r.hint || r.error || '失败');
      setTimeout(() => { btn.disabled = false; btn.textContent = '🔐 手动刷新'; }, 3000);
    }
  } catch (err) { btn.textContent = '✗ ' + err.message; btn.disabled = false; }
};
</script>

</body></html>`;
}