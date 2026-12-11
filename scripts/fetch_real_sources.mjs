import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import vm from "node:vm";
import { loadBusinessProfile } from "../experiments/news-filter-v3/business-profile.mjs";
import { loadDeferredQueue, mergeDeferredQueue, recordDeferredOutcomes, reusableArticleSnapshot, saveDeferredQueue } from "../experiments/news-filter-v3/deferred-queue.mjs";
import { planFairProcessing, prepareCandidates } from "../experiments/news-filter-v3/funnel-planner.mjs";
import { canonicalNewsTitle, createCandidateId, evaluateArticleV3, hideDuplicateHomepageEvents } from "../experiments/news-filter-v3/news-filter-v3.mjs";
import { retainReviewedArticles } from "../experiments/gemini-homepage-review/retention.mjs";
import { mergeGeminiReviewStore } from "../experiments/gemini-homepage-review/cache.mjs";
import { SCREENING_RULE_VERSION } from "../config/news-screening-rules-v2.mjs";
import { isConsumerStory } from "../experiments/news-screening/scope.mjs";
import { inputFailure, originalDisclosureUrl, publicSummary } from "../experiments/gemini-homepage-review/evidence-input.mjs";
import { extractBody } from "../experiments/news-screening/extract.mjs";

function configuredFileUrl(environmentName, fallbackUrl) {
  return process.env[environmentName] ? pathToFileURL(path.resolve(process.env[environmentName])) : fallbackUrl;
}

const outputPath = configuredFileUrl("NEWS_OUTPUT_PATH", new URL("../real-data.js", import.meta.url));
const taxonomyPath = configuredFileUrl("NEWS_TAXONOMY_PATH", new URL("../taxonomy.js", import.meta.url));
const sourcesPath = new URL("../sources.js", import.meta.url);
const funnelOutputPath = configuredFileUrl("NEWS_FUNNEL_OUTPUT_PATH", new URL("../outputs/news-source-funnel/latest.json", import.meta.url));
const v3ShadowOutputPath = configuredFileUrl("NEWS_V3_SHADOW_OUTPUT_PATH", new URL("../outputs/news-filter-v3/latest-shadow.json", import.meta.url));
const v3QueuePath = process.env.NEWS_V3_QUEUE_PATH || path.resolve("outputs/news-filter-v3/deferred-queue.json");
const newsFilterMode = ["legacy", "v3-shadow", "v3"].includes(process.env.NEWS_FILTER_MODE) ? process.env.NEWS_FILTER_MODE : "legacy";
const v3Enabled = newsFilterMode === "v3" || newsFilterMode === "v3-shadow";
const codeVersion = sanitizeCodeVersion(process.env.NEWS_CODE_VERSION || process.env.GITHUB_SHA || "unknown");
const collectionAsOfDate = process.argv[2] || getShanghaiDateString();
const collectionLastUpdatedAt = getShanghaiDateTimeString();
const funnelPipelineVersion = "news-source-funnel-v1";
// Bump when article fetching or body extraction changes; data-only commits must reuse completed snapshots.
const articleSnapshotVersion = "v3-article-body-2";
const sourceMetrics = new Map();
const funnelWarnings = [];

function sanitizeCodeVersion(value) {
  const normalized = String(value || "").trim();
  return /^[A-Za-z0-9._-]{1,80}$/.test(normalized) ? normalized : "unknown";
}

function sanitizeDiagnosticError(error) {
  const causeDetail = [error?.cause?.code, error?.cause?.message].filter(Boolean).join(": ");
  return [error?.message || String(error), causeDetail].filter(Boolean).join(" — ")
    .replace(/([?&](?:access_token|api_key|apikey|key|token|signature)=)[^&\s]+/gi, "$1[redacted]")
    .replace(/\b(?:authorization|bearer)\s+[^\s]+/gi, "[redacted credential]")
    .replace(/file:\/{2,3}[^\s]+/gi, "[local path]")
    .replace(/\/Users\/[^\s]+/g, "[local path]")
    .slice(0, 300);
}

function createSourceMetric({ sourceId, sourceName, processType, feedUrls = [], limit = null, status = "executed" }) {
  const isRss = processType === "rss" || processType === "html";
  return {
    sourceId,
    sourceName,
    status,
    processType,
    feedUrls: [...feedUrls],
    feeds: feedUrls.map((url) => ({ url, fetchStatus: "pending", rawParsed: null, fetchError: "" })),
    limit,
    feedFetchSuccess: isRss ? 0 : null,
    feedFetchFailure: isRss ? 0 : null,
    jsonFetchSuccess: processType === "json" ? 0 : null,
    jsonFetchFailure: processType === "json" ? 0 : null,
    fetchError: [],
    rawParsed: 0,
    latestArticleDate: null,
    bodyFetchAttempted: 0,
    bodyFetchSuccess: 0,
    bodyFeedFullText: 0,
    bodyCachedFullText: 0,
    bodyFetchFailure: 0,
    bodyExtractInsufficient: 0,
    reviewedHomepage: null,
    zeroResultReason: null,
    discoveredExamples: [],
    retainedExamples: [],
    sourceDeduped: isRss ? 0 : null,
    requiredFieldsPassed: isRss ? 0 : null,
    recentPassed: isRss ? 0 : null,
    includePassed: isRss ? 0 : null,
    excludePassed: isRss ? 0 : null,
    includeSignalMissed: isRss ? 0 : null,
    excludeSignalMatched: isRss ? 0 : null,
    beforeLimit: 0,
    afterLimit: 0,
    deferredForDetail: 0,
    articleTransformSucceeded: 0,
    articleTransformFailure: 0,
    globalDeduped: 0,
    globalDuplicateDropped: 0,
    dropped: 0,
    safetyHidden: 0,
    retained: 0,
    defaultVisible: 0
  };
}

function registerSourceMetric(config) {
  const metric = createSourceMetric(config);
  sourceMetrics.set(config.sourceId, metric);
  return metric;
}

function getSourceMetric(sourceId) {
  return sourceMetrics.get(sourceId);
}

function recordFunnelWarning(sourceId, message) {
  const warning = `${sourceId}: ${message}`;
  funnelWarnings.push(warning);
  return warning;
}

function getShanghaiDateString() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
}

function getShanghaiDateTimeString() {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false
    })
      .formatToParts(new Date())
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value])
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:00+08:00`;
}

const secHeaders = {
  "User-Agent": "HardwareRadarMVP/0.1 elodie@example.com",
  Accept: "application/json,text/plain,*/*"
};

const watchlist = [
  { ticker: "NVDA", cik: "0001045810", company: "NVIDIA", industry: "数据中心硬件" },
  { ticker: "MSFT", cik: "0000789019", company: "Microsoft", industry: "数据中心硬件" },
  { ticker: "AMD", cik: "0000002488", company: "AMD", industry: "核心零部件" },
  { ticker: "INTC", cik: "0000050863", company: "Intel", industry: "核心零部件" },
  { ticker: "AMZN", cik: "0001018724", company: "Amazon", industry: "数据中心硬件" },
  { ticker: "GOOGL", cik: "0001652044", company: "Google", industry: "数据中心硬件" },
  { ticker: "META", cik: "0001326801", company: "Meta", industry: "数据中心硬件" },
  { ticker: "DELL", cik: "0001571996", company: "Dell", industry: "数据中心硬件" },
  { ticker: "HPE", cik: "0001645590", company: "HPE", industry: "数据中心硬件" },
  { ticker: "SMCI", cik: "0001375365", company: "Supermicro", industry: "数据中心硬件" },
  { ticker: "APH", cik: "0000820313", company: "Amphenol", industry: "核心零部件" },
  { ticker: "MU", cik: "0000723125", company: "Micron", industry: "核心零部件" }
];

const chineseTrialSources = new Set(["eet_china","ijiwei","technews_tw","yicai_news","kr36_news"]);

const editorialRssSources = [
  {
    sourceId: "supermicro_newsroom",
    sourceName: "Supermicro Newsroom",
    feedUrls: ["https://www.supermicro.com/en/newsroom"],
    fallbackIndustry: "数据中心硬件",
    limit: 10,
    include: /server|rack|liquid cool|data center|datacenter|shipment|shipping|ai infrastructure|power|storage/i,
    exclude: /webinar|event|award|appointment/i
  },
  {
    sourceId: "cfol_news",
    sourceName: "光纤在线",
    feedUrls: ["https://www.c-fol.net/news/rss.php"],
    feedEncoding: "gbk",
    originalLanguage: "zh",
    fallbackIndustry: "数据中心硬件",
    limit: 15,
    include: /光模块|光互连|光连接|光器件|硅光|CPO|800G|1\.6T|数据中心|智算|光通信|产能|扩产|订单|量产/i,
    exclude: /招聘|奖项|获奖|高尔夫|展会预告|广告|专稿|峰会邀请/i
  },
  {
    sourceId: "wiring_harness_news",
    sourceName: "Wiring Harness News",
    feedUrls: ["https://wiringharnessnews.com/feed/"],
    fallbackIndustry: "汽车电子",
    limit: 10,
    include: /automotive|vehicle|harness|wire|cable|connector|assembly|manufactur|test|production/i,
    exclude: /webinar|conference|expo|register|event calendar|workshop/i
  },
  {
    sourceId: "three_d_incites",
    sourceName: "3D InCites",
    feedUrls: ["https://www.3dincites.com/feed/"],
    fallbackIndustry: "核心零部件",
    limit: 10,
    include: /sip|system.in.package|advanced packaging|micro.?assembl|heterogeneous integrat|packaging|test|reliability/i,
    exclude: /webinar|podcast|conference|award|sponsored/i
  },
  {
    sourceId: "light_reading",
    sourceName: "Light Reading",
    feedUrls: ["https://www.lightreading.com/rss.xml"],
    fallbackIndustry: "数据中心硬件",
    limit: 12,
    include: /optical|fiber|fibre|interconnect|data center|datacenter|network|cpo|transceiver|800g|1\.6t/i,
    exclude: /broadcast|tv ownership|advertis|webinar|podcast/i
  },
  {
    sourceId: "lenovo_press",
    sourceName: "Lenovo Press Releases",
    feedUrls: ["https://news.lenovo.com/feed/"],
    fallbackIndustry: "数据中心硬件",
    limit: 10,
    include: /thinksystem|neptune|server|data center|datacenter|liquid cool|rack|infrastructure|hyperscal/i,
    exclude: /laptop|thinkpad|tablet|smartphone|pc gaming|award|pledge/i
  },
  {
    sourceId: "wiwynn_news",
    sourceName: "Wiwynn News",
    feedUrls: ["https://www.wiwynn.com/news/rss.xml"],
    fallbackIndustry: "数据中心硬件",
    limit: 12,
    include: /server|rack|data center|datacenter|ai infrastructure|interconnect|power|cooling|thermal|financial results|revenue|capacity/i,
    exclude: /campus tree|community event|award|talent development/i
  },
  {
    sourceId: "hpe_newsroom",
    sourceName: "HPE Newsroom",
    feedUrls: ["https://www.hpe.com/us/en/newsroom/rss.xml"],
    fallbackIndustry: "数据中心硬件",
    limit: 12,
    include: /server|rack|supercomput|data center|datacenter|liquid cool|power|order|contract|financial results|guidance|ai infrastructure/i,
    exclude: /board of directors|investor conference|award|appointment/i
  },
  {
    sourceId: "dell_press",
    sourceName: "Dell Technologies Press Releases",
    feedUrls: ["https://investors.delltechnologies.com/news-events/press-releases/rss"],
    fallbackIndustry: "数据中心硬件",
    limit: 10,
    include: /server|rack|data center|datacenter|liquid cool|power|infrastructure|financial results|ai factory|ai server|orders|backlog/i,
    exclude: /investor conference|present at|webcast|dividend|share repurchase/i
  },
  {
    sourceId: "open_compute_project",
    sourceName: "Open Compute Project",
    feedUrls: ["https://www.opencompute.org/news/feed/"],
    fallbackIndustry: "数据中心硬件",
    limit: 10,
    include: /rack|power|cool|interconnect|network|server|data center|datacenter|specification|standard/i,
    exclude: /voting|election|summit registration|event registration|award/i
  },
  {
    sourceId: "marvell_newsroom",
    sourceName: "Marvell Newsroom",
    feedUrls: ["https://investor.marvell.com/news-events/press-releases/rss"],
    fallbackIndustry: "数据中心硬件",
    limit: 10,
    filterTitleOnly: true,
    exclude: /\b(?:webinar|conference|event|fireside chat|to showcase|will showcase|presentation)\b/i,
    fetchArticlePage: true,
    useArticlePageForAnalysis: true,
    requireArticlePageWhenDescriptionMissing: true
  },
  {
    sourceId: "vertiv_news",
    sourceName: "Vertiv News & Insights",
    feedUrls: ["https://www.vertiv.com/rssfeed"],
    fallbackIndustry: "数据中心硬件",
    limit: 12,
    filterTitleOnly: true,
    exclude: /\b(?:award|awards|appoints|appointment|named|joins|webinar|guide|white paper|ebook)\b/i,
    fetchArticlePage: true
  },
  {
    sourceId: "eetimes",
    sourceName: "EE Times",
    feedUrls: ["https://www.eetimes.com/feed/"],
    fallbackIndustry: "核心零部件",
    limit: 10,
    include: /semiconductor|chip|packaging|connector|sensor|power|automotive|manufacturing|server|data center|memory|eda|gpu|processor/i,
    exclude: /magazine|podcast|webinar|opinion|tapes out|tape out|startup|claims huge/i
  },
  {
    sourceId: "semiconductor_engineering",
    sourceName: "Semiconductor Engineering",
    feedUrls: ["https://semiengineering.com/feed/"],
    fallbackIndustry: "核心零部件",
    limit: 10,
    include: /chip|semiconductor|advanced packaging|chiplet|eda|test|manufacturing|foundry|memory|interconnect|ai/i,
    exclude: /technical paper roundup|paper roundup|research bits|survey|academic|university|et al\.?|fault injection|timing analysis|lithography defect|conference agenda/i
  },
  {
    sourceId: "trendforce_news",
    sourceName: "TrendForce News",
    feedUrls: ["https://www.trendforce.com/presscenter/news"],
    discoveryType: "html",
    articleUrlPattern: /\/presscenter\/news\/20\d{6}-\d+\.html/i,
    fallbackIndustry: "核心零部件",
    limit: 10,
    include: /hbm|server|ai infrastructure|data center|optical interconnect|automotive|car maker/i
  },
  {
    sourceId: "tomshardware",
    sourceName: "Tom's Hardware",
    feedUrls: ["https://www.tomshardware.com/feeds/all"],
    fallbackIndustry: "核心零部件",
    limit: 8,
    include: /server|data center|rack|hbm|ai infrastructure|liquid cooling|epyc|xeon|instinct|automotive/i,
    exclude: /best|deal|coupon|discount|premium|laptop|macbook|xps|desktop|gaming|console|undersea cable|deepseek|entity list|rtx remix|robot|gas turbines|naacp|lawsuit|pubg|consumer ryzen|memory encryption|rtx spark|consumer pcie|nova lake-s|oc sku|pl2 mode|windows defender|malware campaigns|cisa|scalper|scalpers|bundle|bundles|blowout|save|anniversary edition|5800x3d|b&h|slopfix|ai-generated code|code bloat|software team|messy repositories|tenda routers?|dog tracker|pet tracker|fi ultra/i
  },
  {
    sourceId: "techpowerup",
    sourceName: "TechPowerUp",
    feedUrls: ["https://www.techpowerup.com/rss/news"],
    fallbackIndustry: "核心零部件",
    limit: 8,
    include: /server|data center|rack|hbm|ai infrastructure|liquid cooling|epyc|xeon|instinct|blackwell|rubin|automotive/i,
    exclude: /giveaway|deal|discount|claude|kde|chromeos|software|ui polish|e-degree|mini pc|playstation|console|gaming|geforce|radeon|\(pr\)|cable matters|kvm|atx|mid-tower|case|gpu-z|exceria|raptor lake|portable|enclosure|driver|drivers|whql|arc gpu|pubg|rtx remix|ace ai|robot|gas turbines|lawsuit|consumer ryzen|memory encryption|rtx spark|consumer pcie|nova lake-s|oc sku|pl2 mode/i
  },
  {
    sourceId: "servethehome",
    sourceName: "ServeTheHome",
    feedUrls: ["https://www.servethehome.com/feed/"],
    fallbackIndustry: "数据中心硬件",
    limit: 10,
    include: /server|rack|switch|network|dpu|storage|liquid|cooling|gpu|accelerator|ai|data center|power/i,
    exclude: /keynote coverage|keynote live|live blog/i
  },
  {
    sourceId: "storagereview",
    sourceName: "StorageReview",
    feedUrls: ["https://www.storagereview.com/feed"],
    fallbackIndustry: "数据中心硬件",
    limit: 8,
    include: /enterprise|server|storage|ssd|gpu|ai|data center|network|infrastructure/i,
    exclude: /consumer|portable|giveaway/i
  },
  {
    sourceId: "ithome",
    sourceName: "IT之家",
    feedUrls: ["https://www.ithome.com/rss/"],
    fallbackIndustry: "核心零部件",
    limit: 20,
    filterTitleOnly: true,
    originalLanguage: "zh",
    include:
      /AI\s*服务器|服务器|数据中心|机柜|液冷|冷板|电源架|光模块|高速互连|高速线缆|汽车电子|车载|汽车线束|高压连接器|智能驾驶|智能座舱|ADAS|自动驾驶/i,
    exclude: /游戏|手游|影视|直播|优惠|促销|补贴|降价|车主|充电桩|机器人|飞行汽车|无人机|应用更新|版本更新|微信|支付宝|鸿蒙应用|显卡驱动|驱动|模拟器|耳机新品|音箱|电视|投影|steam deck|win11|蓝牙|被盗|防诈骗|官方支持文档|京东|自营|免息|智能戒指|iring|galaxy ring|偷窃|饼干|员工被控|解雇|劳动纠纷|机模曝光|机模/i
  },
  {
    sourceId: "electronics_cooling", sourceName: "Electronics Cooling",
    feedUrls: ["https://www.electronics-cooling.com/category/technologies/liquid-cooling/feed/"],
    fallbackIndustry: "数据中心硬件", limit: 8,
    include: /data center|rack|server|liquid cool|cold plate|heat exchanger|air cool|thermal/i
  },
  {
    sourceId: "te_connectivity", sourceName: "TE Connectivity",
    feedUrls: ["https://teconnectivity.mediaroom.com/index.php?s=28396&pagetemplate=rss"],
    fallbackIndustry: "数据中心硬件", limit: 8,
    include: /connector|interconnect|cable|optical|automotive|vehicle|power|data center|server/i
  },
  {
    sourceId: "gasgoo", sourceName: "盖世汽车",
    feedUrls: ["https://auto.gasgoo.com/"], discoveryType: "html",
    articleUrlPattern: /auto\.gasgoo\.com\/news\/20\d{4}\/\d+[A-Z][A-Z0-9]+\.shtml/i,
    originalLanguage: "zh", fallbackIndustry: "汽车电子", limit: 10,
    include: /线束|连接器|汽车电子|供应商|定点|域控|区域架构|车载通信|电气架构|智能驾驶|电驱|产能|扩产/i
  },
  {
    sourceId: "data_center_frontier", sourceName: "Data Center Frontier",
    feedUrls: ["https://www.datacenterfrontier.com/"], discoveryType: "html",
    articleUrlPattern: /datacenterfrontier\.com\/(?:energy|cooling|facilities|hyperscale|news)\//i,
    fallbackIndustry: "数据中心硬件", limit: 8
  },
  {
    sourceId: "cabling_installation", sourceName: "Cabling Installation & Maintenance",
    feedUrls: ["https://www.cablinginstall.com/data-center"], discoveryType: "html",
    articleUrlPattern: /cablinginstall\.com\/(?:data-center|cable|fiber|wireless)\/article\//i,
    fallbackIndustry: "数据中心硬件", limit: 8
  },
  {
    sourceId: "lightwave_data_center", sourceName: "Lightwave",
    feedUrls: ["https://www.lightwaveonline.com/data-center"], discoveryType: "html",
    articleUrlPattern: /lightwaveonline\.com\/data-center\/article\//i,
    fallbackIndustry: "数据中心硬件", limit: 8
  },
  {
    sourceId: "automotive_manufacturing_solutions", sourceName: "Automotive Manufacturing Solutions",
    feedUrls: ["https://www.automotivemanufacturingsolutions.com/tag/wire%20harness"], discoveryType: "html",
    articleUrlPattern: /automotivemanufacturingsolutions\.com\/[^?#]+\/\d+\.article/i,
    fallbackIndustry: "汽车电子", limit: 8
  },
  {
    sourceId: "molex_news", sourceName: "Molex",
    feedUrls: ["https://www.prnewswire.com/news/molex-incorporated/"], discoveryType: "html",
    articleUrlPattern: /prnewswire\.com\/news-releases\/[^?#]+\.html/i,
    fallbackIndustry: "数据中心硬件", limit: 8
  },
  {
    sourceId: "samtec_news", sourceName: "Samtec",
    feedUrls: ["https://www.samtec.com/about/media-room/"], discoveryType: "html",
    articleUrlPattern: /pr\.ezwire\.com\/Samtec\/[^?#]+\.html/i,
    fallbackIndustry: "数据中心硬件", limit: 8
  },
  {
    sourceId: "coherent_news", sourceName: "Coherent",
    feedUrls: ["https://www.coherent.com/company/newsroom/press-releases"], discoveryType: "html",
    articleUrlPattern: /coherent\.com\/(?:company\/newsroom\/press-releases|news)\/[^?#]+/i,
    fallbackIndustry: "数据中心硬件", limit: 8
  },
  {
    sourceId: "lumentum_news", sourceName: "Lumentum",
    feedUrls: ["https://www.lumentum.com/en/newsroom/news-releases"], discoveryType: "html",
    articleUrlPattern: /lumentum\.com\/en\/(?:newsroom\/news-releases|news-releases)\/[^?#]+/i,
    fallbackIndustry: "数据中心硬件", limit: 8
  },
  {
    sourceId: "delta_news", sourceName: "Delta",
    feedUrls: ["https://www.deltaww.com/en-US/press"], discoveryType: "html",
    articleUrlPattern: /deltaww\.com\/en-US\/(?:news|press)\/[^?#]+/i,
    fallbackIndustry: "数据中心硬件", limit: 8
  },
  {
    sourceId: "coolit_news", sourceName: "CoolIT",
    feedUrls: ["https://www.coolitsystems.com/resources/news/"], discoveryType: "html",
    articleUrlPattern: /coolitsystems\.com\/resources\/news\/[^?#]+/i,
    fallbackIndustry: "数据中心硬件", limit: 8
  },
  {
    sourceId: "schneider_news", sourceName: "Schneider Electric",
    feedUrls: ["https://www.se.com/ww/en/about-us/newsroom/"], discoveryType: "html",
    articleUrlPattern: /se\.com\/[^?#]+\/news\/press-releases\/[^?#]+/i,
    fallbackIndustry: "数据中心硬件", limit: 8
  },
  {
    sourceId: "aptiv_news", sourceName: "Aptiv",
    feedUrls: ["https://www.aptiv.com/en/newsroom"], discoveryType: "html",
    articleUrlPattern: /aptiv\.com\/en\/(?:newsroom|news)\/[^?#]+/i,
    fallbackIndustry: "汽车电子", limit: 8
  },
  {
    sourceId: "eet_china", sourceName: "电子工程专辑",
    feedUrls: ["https://www.eet-china.com/news/"], discoveryType: "html",
    articleUrlPattern: /^https:\/\/(?:www\.)?eet-china\.com\/news\/20\d{8,}\.html$/i,
    originalLanguage: "zh", fallbackIndustry: "核心零部件", discoveryLimit: 20, limit: 6
  },
  {
    sourceId: "ijiwei", sourceName: "爱集微",
    feedUrls: ["https://www.laoyaoba.com/"], discoveryType: "html",
    articleUrlPattern: /^https:\/\/(?:www\.)?laoyaoba\.com\/n\/\d+$/i,
    originalLanguage: "zh", fallbackIndustry: "核心零部件", discoveryLimit: 16, limit: 6
  },
  {
    sourceId: "technews_tw", sourceName: "科技新报 TechNews",
    feedUrls: ["https://technews.tw/category/pcnotebook/%E4%BC%BA%E6%9C%8D%E5%99%A8/feed/"],
    fallbackFeedUrls: ["https://technews.tw/category/pcnotebook/%E4%BC%BA%E6%9C%8D%E5%99%A8/"],
    articleUrlPattern: /^https:\/\/(?:[\w-]+\.)?technews\.tw\/20\d{2}\/\d{2}\/\d{2}\/[^/?#]+\/?$/i,
    originalLanguage: "zh", fallbackIndustry: "数据中心硬件", discoveryLimit: 12, limit: 6
  },
  {
    sourceId: "yicai_news", sourceName: "第一财经",
    feedUrls: ["https://www.yicai.com/news/"], discoveryType: "html",
    articleUrlPattern: /^https:\/\/(?:www\.)?yicai\.com\/news\/\d+\.html$/i,
    originalLanguage: "zh", fallbackIndustry: "核心零部件", discoveryLimit: 18, limit: 6,
    include: /数据中心|算力|服务器|电网|光通信|光芯片|光模块|散热|液冷|连接器|线束|汽车电子|半导体|晶圆|封装|供应链/i
  },
  {
    sourceId: "kr36_news", sourceName: "36氪",
    feedUrls: ["https://www.36kr.com/feed-article", "https://www.36kr.com/feed-newsflash"],
    fallbackFeedUrls: ["https://www.36kr.com/newsflashes/catalog/0"],
    articleUrlPattern: /^https:\/\/(?:www\.)?36kr\.com\/(?:newsflashes|p)\/\d+$/i,
    originalLanguage: "zh", fallbackIndustry: "核心零部件", discoveryLimit: 12, limit: 6,
    include: /数据中心|算力|服务器|光通信|光模块|散热|液冷|连接器|线束|汽车电子|半导体|晶圆|封装|供应链/i
  },
  {
    sourceId: "inventec_server_news", sourceName: "Inventec Enterprise Business Group",
    feedUrls: ["https://ebg.inventec.com/en/news"], discoveryType: "html",
    articleUrlPattern: /^https:\/\/ebg\.inventec\.com\/en\/news\/Press%20Release\/20\d{2}\/\d+$/i,
    cardListing: true, fallbackIndustry: "数据中心硬件", limit: 8
  },
  {
    sourceId: "ase_press", sourceName: "ASE Press Room",
    feedUrls: ["https://ase.aseglobal.com/"], discoveryType: "html",
    articleUrlPattern: /^https:\/\/ase\.aseglobal\.com\/press-room\/[\w-]+\/?$/i,
    fallbackIndustry: "核心零部件", limit: 6
  },
  {
    sourceId: "lear_news", sourceName: "Lear",
    feedUrls: ["https://www.lear.com/newsroom"], discoveryType: "html",
    articleUrlPattern: /lear\.com\/newsroom\/[^?#]+/i,
    fallbackIndustry: "汽车电子", limit: 8,
    include: /e-systems|electrical|power distribution|connection|connector|harness|automotive/i,
    exclude: /seat comfort|seating award/i
  },
  {
    sourceId: "leoni_news", sourceName: "LEONI",
    feedUrls: ["https://www.leoni.com/press"], discoveryType: "html",
    articleUrlPattern: /leoni\.com\/press\/press-releases\/[^?#]+/i,
    fallbackIndustry: "汽车电子", limit: 8
  },
  {
    sourceId: "data_center_dynamics", sourceName: "DatacenterDynamics",
    feedUrls: ["https://www.datacenterdynamics.com/en/rss/"],
    fallbackIndustry: "数据中心硬件", limit: 10
  },
  {
    sourceId: "blocks_and_files", sourceName: "Blocks & Files",
    feedUrls: ["https://www.blocksandfiles.com/"], discoveryType: "html",
    articleUrlPattern: /blocksandfiles\.com\/20\d{2}\/\d{2}\/\d{2}\//i,
    fallbackIndustry: "数据中心硬件", limit: 8
  },
  {
    sourceId: "the_register", sourceName: "The Register",
    feedUrls: ["https://www.theregister.com/systems"], discoveryType: "html",
    articleUrlPattern: /theregister\.com\/20\d{2}\/\d{2}\/\d{2}\//i,
    fallbackIndustry: "数据中心硬件", limit: 8
  }
];

const sourceWeights = {
  nvidia_newsroom: 5,
  supermicro_newsroom: 5,
  sec_edgar: 5,
  trendforce_news: 4,
  cfol_news: 4,
  open_compute_project: 4,
  lenovo_press: 4,
  wiwynn_news: 4,
  hpe_newsroom: 4,
  dell_press: 4,
  light_reading: 3,
  wiring_harness_news: 3,
  three_d_incites: 3,
  servethehome: 4,
  storagereview: 4,
  eetimes: 3,
  semiconductor_engineering: 3,
  ithome: 3,
  tomshardware: 2,
  techpowerup: 2
};

const sourceCategories = {
  inventec_server_news: "official",
  ase_press: "official",
  nvidia_newsroom: "official",
  supermicro_newsroom: "official",
  lenovo_press: "official",
  wiwynn_news: "official",
  hpe_newsroom: "official",
  dell_press: "official",
  open_compute_project: "official",
  marvell_newsroom: "official",
  vertiv_news: "official",
  sec_edgar: "regulatory",
  trendforce_news: "research",
  cfol_news: "discovery",
  wiring_harness_news: "discovery",
  three_d_incites: "discovery",
  light_reading: "discovery",
  servethehome: "discovery",
  storagereview: "discovery",
  eetimes: "discovery",
  semiconductor_engineering: "discovery",
  ithome: "discovery",
  tomshardware: "discovery",
  techpowerup: "discovery"
};

const topicUniverse = {
  aiInfrastructure: /nvidia|amd|broadcom|marvell|asic|gpu|hbm|ai server|ai服务器|accelerator|rack-scale|rack scale|nvl72|gb300|b300|blackwell|rubin|vera rubin|hyperscaler|training cluster|inference|ai infrastructure|ai factory|算力|智算/i,
  dataCenterHardware: /liquid cooling|液冷|cdu|cold plate|冷板|quick connector|快接|power supply|power module|电源|pdu|busbar|rack|机柜|optical module|光模块|800g|1\.6t|cpo|lpo|lro|copper interconnect|铜互连|high-speed connector|高速连接器|switch|networking|ethernet|infiniband|散热/i,
  threeC: /apple|iphone|ipad|mac|macbook|airpods|apple watch|watch|ai pc|smartphone|wearable|xr|vision pro|consumer electronics|3c|苹果|手机|折叠|oled|面板|摄像头|光学/i,
  luxshareEcosystem: /luxshare|luxshare precision|立讯|立讯精密|立讯ict|apple supplier|iphone supplier|airpods supplier/i,
  customersAndPlatforms: /nvidia|amd|broadcom|marvell|microsoft|meta|google|amazon|aws|openai|oracle|tesla|apple|微软|亚马逊|谷歌|英伟达/i,
  competitors: /foxconn|hon hai|鸿海|富士康|quanta|广达|wistron|纬创|wiwynn|纬颖|inventec|英业达|pegatron|和硕|byd electronics|比亚迪电子|goertek|歌尔|aac|瑞声|lens technology|蓝思|jabil|捷普|compal|仁宝/i,
  businessSignals: /capex|capital expenditure|资本开支|order|orders|订单|backlog|guidance|指引|revenue|营收|margin|毛利|shipment|shipments|出货|mass production|量产|ramp|爬坡|capacity|产能|expansion|扩产|customer validation|客户认证|qualification|认证|shortage|短缺|price hike|涨价|acquisition|收购|investment|投资|ipo|fundraising|融资|供应链|代工|中标|集采/i
};

const genericNewsPenalty = /celebrity|gaming review|rumor only|stock meme|price target only|technical analysis|crypto|纯股价|目标价|股价|概念|标题党|无来源|优惠|促销|游戏|手游|console|playstation|steam machine|geforce now|软件更新|应用更新|防诈骗|被盗怎么办|scalper|scalpers|bundle|bundles|blowout|save on|anniversary edition|5800x3d|b&h|智能戒指|iring|galaxy ring|bionemo|agent toolkit|agent framework|repository-level code evolution|nvidia research|telecom operations|scientific discovery|arc pro.*available|now available.*\\$|turns waves into watts|digital twins|file explorer|windows 11/i;
const coreIndustrySignal = /立讯|luxshare|apple\s*供应链|苹果.*供应链|iphone.*供应链|供应链|supply chain|供应商|supplier|零部件|component|富士康|foxconn|鸿海|代工|ems|jdm|odm|产能|扩产|量产|订单|服务器|数据中心|ai\s*服务器|ai服务器|半导体|芯片|晶圆|封装|soc|hbm|dram|nand|oled|pcb|连接器|线束|光模块|电源|液冷|散热|机柜|玻璃基板|mlcc|server|data center|datacenter|semiconductor|chip|wafer|packaging|connector|optical module|power supply|liquid cooling|rack|busbar|pdu|blackwell|gb300|gb200|nvl72|nvl4|gpu rack|ai accelerator|nm node|mass production|氧化镓|gallium oxide|ga2o3|外延|epitaxy|epitaxial|同质外延|homoepitaxy|化合物半导体|compound semiconductor|宽禁带|wide bandgap|超宽禁带|ultra-wide bandgap|衬底|substrate|声学|acoustic|speaker|microphone|audio module|camera module|lens|sensor module|vcsel|tof|sip|module packaging|fatp|final assembly|组装|整机组装|wiring harness|automotive harness|wire harness|汽车线束|高压线束|低压线束|automotive connector|automotive electronics|\bemi\b|\bemc\b|electromagnetic shielding|shielding|电磁屏蔽|电磁兼容/i;
const weakFactorySignal = /(?:工厂|factory)/i;
const factoryContextSignal = /代工|产能|扩产|量产|供应链|apple|苹果|iphone|服务器|数据中心|半导体|封装|组件|零部件/i;
const irrelevantConsumerOrSocialNoise = /偷窃|饼干|员工被控|解雇|劳动纠纷|诉讼八卦|机模曝光|机模|驱动|模拟器|游戏|手游|影视|直播|消费维权|车型|大众汽车|就业岗位|裁员/i;
const defaultFeedNegativeSignal = /cuda emulator|emulator|zluda|drivers?|software tools?|software stack|token cost|open-source tools?|legacy gpu|returns to retail|retail graphics card|gaming gpu|world cup streams?|illegal streams?|domains seized|lunar orbit|aerospace|science program|research program|hollow-core fiber trial|lawsuit|patent dispute|consumer retail|retro hardware|vintage computer|apple ii(?: plus)?|6502 cpu|ev battery|blade battery|power battery|electric vehicle battery|automotive battery|car battery|lithium carbonate|lithium mine|catl|game|streaming|file transfer tool|productivity app|lifetime deal|sponsored deal|paid promo|marketplace promo|app subscription deal|software subscription deal|cloud storage promo|for life with|just \$\d+|slopfix|ai-generated code|code bloat|software team|messy repositories|consumer router|home router|tenda router|hidden backdoor|router backdoor|consumer networking security|home network security|dog tracker|pet tracker|fi ultra|consumer iot tracker|wearable pet device|satellite pet tracker|rgb macropad|macropad|macro pad|developer peripheral|novelty hardware|demo hardware|keyboard accessory|programmable keyboard|software feature accessory|codex micro feature|模拟器|驱动|软件工具|软件栈|token cost|开源工具|消费显卡|零售|返场|航天|月球轨道|科研项目|试验|非法直播|域名查封|专利诉讼|复古硬件|老电脑|复刻电脑|爱好者产品|新能源汽车电池|锂矿|碳酸锂|宁德时代|动力电池|刀片电池|车企电池|电动车电池|汽车电池|锂矿|碳酸锂|宁德时代|西咸基地|整车产能|车企产能|游戏|直播|软件促销|软件订阅|软件优惠|终身订阅|家用路由器|消费路由器|路由器后门|家庭网络安全|宠物追踪器|狗狗追踪器|消费\s*iot|宠物设备|卫星宠物追踪/i;
const softwareOnlySignal = /software stack|inference software|token cost|软件栈/i;
const strongCoreIndustrySignal = /data center rack|ai server|ai\s*服务器|ai factory|gpu factory|physical ai|liquid cooling|power supply|connector|optical module|hbm|advanced packaging|foundry capacity|apple supplier|ems|odm|jdm|luxshare|立讯|服务器|数据中心|液冷|电源|连接器|光模块|封装|代工|富士康|foxconn|鸿海|机柜|busbar|pdu|gb300|gb200|nvl72|blackwell|rubin|vera rubin|gpu|ai accelerator|声学|acoustic|speaker|microphone|audio module|camera module|lens|sensor module|vcsel|tof|sip|module packaging|fatp|final assembly|组装|整机组装|wiring harness|automotive harness|wire harness|汽车线束|高压线束|低压线束|automotive connector|automotive electronics|\bemi\b|\bemc\b|electromagnetic shielding|shielding|电磁屏蔽|电磁兼容/i;
const luxshareBusinessFitSignal = /声学|acoustic|speaker|microphone|audio module|光学模组|optical module|camera module|lens|sensor module|vcsel|tof|封装|advanced packaging|sip|module packaging|fatp|final assembly|final assembly test and pack|组装|整机组装|rack|rack-scale|server rack|ai rack|机柜|整机柜|liquid cooling|cold plate|cdu|rear-door heat exchanger|散热|液冷|电源|power supply|power module|800v dc|busbar|connector|high-speed connector|copper interconnect|copper cable|dac|aec|optical interconnect|aoc|cpo|osfp|qsfp|连接器|铜连接|光连接|光模块|线缆|wiring harness|automotive harness|wire harness|线束|汽车线束|高压线束|低压线束|automotive connector|automotive electronics|\bemi\b|\bemc\b|electromagnetic shielding|shielding|电磁屏蔽|电磁兼容/i;
const automotiveNoiseSignal = /ev battery|blade battery|power battery|electric vehicle battery|automotive battery|car battery|lithium carbonate|lithium mine|catl|整车|整车产能|车企产能|新能源汽车电池|锂矿|碳酸锂|宁德时代|动力电池|刀片电池|车企电池|电动车电池|汽车电池|锂矿|碳酸锂|宁德时代|西咸基地/i;
const automotiveSignal = /\b(?:automotive|vehicle|vehicles|electric vehicle|ev|car|cars|cockpit|adas|autonomous driving|zonal architecture|48v|wire harness|wiring harness|vehicle electrical architecture|e\/e architecture)\b|汽车|整车|车企|新能源汽车|电动车|智驾|智能驾驶|自动驾驶|座舱|鸿蒙座舱|经销商|量产车|车载|车载电子|车载模组/i;
const aiDataCenterNonAutomotiveSignal = /\b(?:ai factor(?:y|ies)|gigascale ai factories|data center|datacenter|ai infrastructure|vera rubin|spectrum-6|gpu|networking|switch|ethernet|infiniband|blackwell|rubin|gb300|gb200|nvl|ai server)\b/i;
const memoryStorageNonAutomotiveSignal = /\b(?:ddr\d?|ddr5|dram|hbm|nand|lpddr|memory|ssd|storage|semiconductor pricing|price surge|prices surge|memory prices?)\b/i;
const explicitAutomotiveHardwareSignal = /\b(?:zonal architecture|48v|vehicle electrical architecture|e\/e architecture|wire harness|wiring harness|automotive harness|automotive connector|automotive electronics|adas hardware|sensor hardware|power distribution|high-voltage harness|charging (?:hardware|connector|module|inlet|system|architecture)|vehicle thermal|battery thermal)\b|线束|汽车线束|高压线束|低压线束|汽车连接器|车载电子|车载模组|电气架构|电源分配|电磁屏蔽|电磁兼容/i;
const automotiveLuxshareFitSignal = /zonal architecture|48v|vehicle electrical architecture|e\/e architecture|wiring harness|automotive harness|wire harness|power distribution|high-voltage harness|charging (?:hardware|connector|module|inlet|system|architecture)|vehicle thermal|battery thermal|adas hardware|sensor hardware|线束|汽车线束|高压线束|低压线束|汽车连接器|电气架构|电源分配|automotive connector|automotive electronics|\bemi\b|\bemc\b|electromagnetic shielding|shielding|电磁屏蔽|电磁兼容/i;
const semiconductorAutomotiveHardSignal = /\b(?:foundry|fab|semiconductor|chip|soc|ai chip|ai accelerator|node|wafer|tsmc|samsung foundry|intel foundry|mass produce|mass production|production|tape-out|tape out|advanced process|advanced node)\b|(?:\b[2345]\s*nm\b)/i;
const productLeakSignal = /爆料|渲染图|机模|外观|普通参数|参数爆料|跌落测试|prototype|render|dummy unit/i;
const hardSupplyChainSignal = /供应链|代工|供应商|产能|扩产|量产|订单|工厂|组装|整机组装|fatp|final assembly|光学模组|摄像头模组|camera module|audio module|连接器|线束|connector|harness|封装|packaging|氧化镓|gallium oxide|ga2o3|外延|epitaxy|epitaxial|同质外延|homoepitaxy|化合物半导体|compound semiconductor|宽禁带|wide bandgap|超宽禁带|ultra-wide bandgap|衬底|substrate/i;
const compoundSemiconductorHardSignal = /(?:氧化镓|gallium oxide|ga2o3|外延|epitaxy|epitaxial|同质外延|homoepitaxy|化合物半导体|compound semiconductor|宽禁带|wide bandgap|超宽禁带|ultra-wide bandgap|衬底|substrate|晶圆|wafer).*(?:量产线|production line|mass production line|6\s*英寸|8\s*英寸|6-inch|8-inch|半导体|semiconductor|晶圆|wafer|外延|epitaxy|epitaxial|氧化镓|gallium oxide|ga2o3)|(?:量产线|production line|mass production line|6\s*英寸|8\s*英寸|6-inch|8-inch).*(?:氧化镓|gallium oxide|ga2o3|外延|epitaxy|epitaxial|同质外延|homoepitaxy|化合物半导体|compound semiconductor|宽禁带|wide bandgap|超宽禁带|ultra-wide bandgap|衬底|substrate|晶圆|wafer|半导体|semiconductor)/i;
const ithomeHardSignal = /立讯|luxshare|歌尔|goertek|富士康|foxconn|和硕|pegatron|纬创|wistron|比亚迪电子|byd electronics|apple supplier|供应商|订单|量产|扩产|产能|产能爬坡|爬坡|良率|成本|涨价|降价|bom|供应链迁移|印度生产|越南生产|中国工厂转移|fatp|final assembly|camera module|optical module|acoustic module|connector|连接器|线束|光学模组|声学|封装|hbm|advanced packaging|液冷|机柜|电源|氧化镓|gallium oxide|ga2o3|外延|epitaxy|epitaxial|同质外延|homoepitaxy|化合物半导体|compound semiconductor|宽禁带|wide bandgap|超宽禁带|ultra-wide bandgap|衬底|substrate/i;
const ithomeLowValueSignal = /探秘|走进工厂|亲手组装|科普|体验|评测|拆解|维修|参数爆料|渲染图|机模|售价|促销|消费新品|趣闻|社会新闻|专利|patent|发售|预售|宣传物料曝光|参数曝光|国补价|售\s*\d|元起|欧元|移动电源|充电宝|平板|智能手表/i;
const weakDefaultFeedSignal = /\b(?:linux kernel patch|kernel patch|patch|weekly roundup|news roundup|roundup|gptfuzz|jailbreak|fuzzing|llm safety|llm security|ai safety|ai security testing|prompt injection|software-defined vehicle|sdv|vehicle trust|automotive cybersecurity|ota security|vehicle software security|rx 7900|rx 7900 xtx|radeon rx|geforce rtx consumer|engineering sample|gpu engineering sample|graphics card engineering sample|leaked gpu|gpu leak|graphics card leak|benchmark leak|overclocking|oc sku|desktop gpu|consumer gpu|gaming gpu|retail gpu|ifixit|teardown|repair team|repair video|factory tour|assemble a battery|battery assembly video|file transfer tool|productivity app|lifetime deal|sponsored deal|paid promo|marketplace promo|app subscription deal|software subscription deal|slopfix|ai-generated code|code bloat|software team|messy repositories|consumer router|home router|tenda router|hidden backdoor|router backdoor|consumer networking security|home network security|dog tracker|pet tracker|fi ultra|consumer iot tracker|wearable pet device|satellite pet tracker|rgb macropad|macropad|macro pad|developer peripheral|novelty hardware|demo hardware|keyboard accessory|programmable keyboard|software feature accessory|codex micro feature)\b|week in review|edge ai acquisition|edge ai is for real|cloud storage promo|for life with|just \$\d+|openai(?:'s)? first hardware device|显卡工程样品|工程样品|显卡泄露|跑分泄露|消费显卡|游戏显卡|拆解|维修团队|维修视频|工厂探访|探秘|走进工厂|亲手组装|科普视频|生产线探秘|软件促销|软件订阅|软件优惠|终身订阅|家用路由器|消费路由器|路由器后门|家庭网络安全|宠物追踪器|狗狗追踪器|消费\s*iot|宠物设备|卫星宠物追踪/i;
const weakRoundupSignal = /\b(?:week in review|weekly roundup|news roundup|roundup)\b/i;
const strongBusinessLandingSignal = /data center hardware|data center gpu|epyc server|server platform|server gpu|gpu cluster|data center|datacenter|ai server|ai\s*服务器|ai accelerator|rack|rack-scale|gb200|gb300|b200|b300|h100|h200|mi300|mi350|mi400|instinct|rubin|vera rubin|nvl|nvlink|hbm|cowos|advanced packaging|advanced packaging capacity|memory-on-package|packaging capacity|csp deployment|cloud deployment|firmware resiliency|bmc|bios|secure boot|hardware root of trust|supply chain security|supplier|order|capacity|production ramp|mass production|yield|bom|cost|supply chain shift|india production|china factory transfer|vietnam production|apple supplier|luxshare|goertek|foxconn|pegatron|wistron|byd electronics|立讯|歌尔|富士康|和硕|纬创|比亚迪电子|ems|odm|jdm|fatp|final assembly|connector|cable|wire harness|power module|power supply|liquid cooling|cold plate|sensor module|camera module|optical module|acoustic module|audio module|automotive connector|automotive harness|electronic module|\bemi\b|\bemc\b|electromagnetic shielding|服务器|数据中心|机柜|整机柜|ai加速器|先进封装|先进封装产能|封装产能|固件韧性|硬件信任根|供应链安全|供应商|订单|产能|量产|爬坡|良率|成本|供应链迁移|印度生产|中国工厂转移|越南生产|连接器|线缆|线束|电源模块|电源|液冷|冷板|传感器模组|摄像头模组|光学模组|声学模组|汽车连接器|电子模组|电磁屏蔽|电磁兼容/i;
const technicalExplainerSignal = /\b(?:how to|guide|best practices?|explainer|primer|tutorial|thought leadership|white ?paper|opinion|perspective|framework|why|what is|technical overview|technical deep dive)\b|技术解读|科普|指南|最佳实践|白皮书|观点|深度解析/i;
const newsEventSignal = /\b(?:filed|launched|announced|unveiled|released|started mass production|mass production|capacity|production ramp|order|supplier|customer|acquisition|investment|capex|funding|shipment|vulnerability|breach|cyberattack|outage|recall|regulatory|sanctions|export control|filed 10-q|filed 8-k)\b|量产|扩产|订单|供应商|客户|收购|投资|资本开支|融资|出货|漏洞|攻击|停摆|制裁|出口管制/i;
const hobbyistRetroSignal = /ancient apollo-era|apollo-era|maker to construct|build his own memory|diy memory|retro computing|hobbyist|vintage|ancient tech|复古|爱好者|diy|自制内存|老技术/i;
const retroSecurityExperimentSignal = /gameboy advance|gameboy|password cracker|hashcat|hashes a second|retro security experiment|复古.*安全/i;
const explicitHobbyistDiySignal = /ancient apollo-era|apollo-era|maker to construct|build his own memory|hand-threaded magnetic core memory|salvaged russian computer parts|diy memory|自制内存|复古|爱好者/i;
const memoryHardSignal = /dram price|hbm|nand|server memory|data center memory|memory capacity|memory shortage|supplier|order|capacity|price hike|price increase|存储器价格|dram|服务器内存|数据中心内存|供应商|订单|产能|涨价/i;
const consumerGamingHardwareSignal = /ps5|playstation|xbox|nintendo|game console|disc drive|purchase cap|retail limit|gaming console|rtx 50 super|geforce rtx 50 super|游戏主机|光驱|购买限制|消费硬件零售/i;
const gameContentSignal = /video game|gaming title|game studio|game ip|racing game|need for speed|burnout|battlefield|criterion|electronic arts|ea games|esports?|game release|game development|game launch|players?|concurrent players?|fps|rpg|steam|console|halo|warframe|campaign evolved|goes gold|gta vi|grand theft auto|palworld|dlss.*gaming|gaming.*dlss|geforce driver.*gaming|游戏工作室|赛车游戏|电竞/i;
const softwarePlatformSignal = /omniverse|free for production use|software platform|production use|software pricing|software license|platform free|软件平台|软件授权|软件免费|商业策略/i;
const nvidiaSoftwareEcosystemSignal = /\b(?:dlss|graphics demo|simulation demo|siggraph graphics|siggraph|nemotron|open models?|cosmos|robotics software|ai agent framework|developer software|sdk|benchmark-only|model benchmark|graphics and simulation)\b/i;
const developerPeripheralSignal = /rgb macropad|macropad|macro pad|developer peripheral|novelty hardware|demo hardware|keyboard accessory|programmable keyboard|software feature accessory|codex micro feature|openai(?:'s)? first hardware device/i;
const openAiHardwareLandingSignal = /openai.*(?:manufacturing partner|hardware supply chain|custom chip|ai accelerator|asic|server|data center|datacenter|stargate|capex|mass production|supplier|odm|ems|module|component|production ramp|shipment|bom)|(?:manufacturing partner|hardware supply chain|custom chip|ai accelerator|asic|server|data center|datacenter|stargate|capex|mass production|supplier|odm|ems|module|component|production ramp|shipment|bom).*openai/i;
const edgeAiModuleSignal = /jetson|jetson thor|edge ai module|embedded ai module|developer kit|dev kit|ai module lineup|robotics kit|compact ai module|edge ai appliance/i;
const edgeAiModuleLandingSignal = /ai server|data center|datacenter|data center gpu|server gpu|rack-scale|gb300|blackwell|rubin|vera rubin|customer deployment|hyperscaler deployment|industrial deployment|volume|shipment|mass production|production ramp|automotive module|factory deployment|robotics deployment|hardware supplier|module supplier|supplier|odm|ems|component supplier|capacity|bom|supermicro|dell|hpe|lenovo|edge server|enterprise deployment/i;
const edgeAiModuleGenericFallbackSignal = /supply-chain signal around capacity, production ramp or supplier positioning|industry signal that should be reviewed|demand, supply, cost, technology or customer implications/i;
const softwarePromoSignal = /transfr pro|send unlimited files|file transfer tool|productivity app|lifetime deal|sponsored deal|paid promo|marketplace promo|app subscription deal|software subscription deal|cloud storage promo|for life with|just \$\d+|slopfix|ai-generated code|code bloat|software team|messy repositories|软件促销|软件订阅|软件优惠|终身订阅/i;
const consumerSecuritySignal = /consumer router|home router|tenda router|hidden backdoor|router backdoor|consumer networking security|home network security|家用路由器|消费路由器|路由器后门|家庭网络安全/i;
const enterpriseSecurityLandingSignal = /data center firmware|server firmware|bmc|bios|hardware root of trust|supply chain security|enterprise server|server platform|cloud infrastructure|ai server|data center networking|rack infrastructure|enterprise networking|供应链安全|数据中心固件|服务器固件|企业级网络设备/i;
const consumerIotSatelliteSignal = /dog tracker|pet tracker|fi ultra|starlink satellite dog tracker|consumer iot tracker|wearable pet device|satellite pet tracker|宠物追踪器|狗狗追踪器|消费\s*iot|宠物设备|卫星宠物追踪/i;
const communicationsHardwareLandingSignal = /satellite communications infrastructure|enterprise iot module|automotive connectivity module|antenna module|rf module|supply chain|component supplier|module supplier|车载通信模组|通信模组|天线模组|rf\s*模组|供应商|订单|产能/i;
const nvidiaHardwareLandingSignal = /data center|datacenter|ai factory|ai infrastructure|data center gpu|ai server|gpu deployment|cloud deployment|gb300|blackwell|rubin|vera rubin|ai accelerator|rack-scale|rack scale|nvlink|spectrum|ethernet|infiniband|networking|network switch|ethernet switch|spectrum switch|hbm|cowos|ddr|nand|ssd|memory|semiconductor|foundry|packaging|advanced packaging|cpo|power supply|power delivery|800vdc|800v dc|liquid cooling|server|production|shipment|deployment|customer capex|plant|manufacturing plant|factory deployment|industrial deployment|hardware supplier|supplier|order|capacity|csp deployment/i;
const consumerCoolingSignal = /noctua|consumer cooler|cpu cooler|pc cooler|desktop cooler|retail cooler|nl-lc1|猫头鹰|消费级散热|pc 散热器|桌面散热器|零售散热器/i;
const dataCenterCoolingLandingSignal = /data center|ai server|server|rack|rack-scale|cdu|cold plate|direct-to-chip|rear-door heat exchanger|immersion cooling|dell poweredge|supermicro|wiwynn|hyperscale|机柜|服务器|数据中心|整机柜|冷板|液冷服务器|直接到芯片|后门换热器/i;
const secFilingHardSignal = /\b(?:capex|capital expenditure|capital expenditures|inventory|inventories|customer concentration|major customer|supply risk|supplier risk|material agreement|material definitive agreement|revenue by segment|segment revenue|product revenue|gross margin|cost pressure|manufacturing|supply chain|ai infrastructure|data center|datacenter|server|gpu|capacity|order|customer agreement|purchase agreement|supply agreement)\b|资本开支|库存|客户集中度|供应风险|重大协议|分部收入|产品收入|毛利|成本压力|制造|供应链|数据中心|服务器|产能|订单/i;
const secBusinessRelevantItemSignal = /\bitem\s*(?:1\.01|2\.01|2\.02|7\.01|8\.01)\b/i;
const secBusinessContextSignal = /\b(?:agreement|acquisition|customer|order|capacity|financing|investment|supply|supplier|manufacturing|data center|datacenter|server|gpu|ai infrastructure|material)\b|协议|收购|客户|订单|产能|融资|投资|供应|供应商|制造|数据中心|服务器|重大/i;
const genericSecFilingAlert = /filing is kept as a regulatory alert only|filing item requires source review|requires source review before drawing conclusions/i;
const explicitDefaultFeedBans = /cuda emulator|zluda|rtx 3060.*returns to retail|world cup streams?|lunar orbit|hollow-core fiber trial|apple ii(?: plus)?|6502 cpu|blade battery|power battery|transfr pro|send unlimited files|lifetime deal|file transfer tool|software subscription deal|for life with|just \$\d+|slopfix|ai-generated code|code bloat|software team|messy repositories|tenda routers?|hidden backdoor|dog tracker|pet tracker|fi ultra|rgb macropad|macropad|macro pad|developer peripheral|novelty hardware|keyboard accessory|codex micro feature|刀片电池|动力电池|新能源汽车电池|锂矿|碳酸锂|宁德时代|车企产能|复古硬件|复刻电脑|软件促销|终身订阅|路由器后门|宠物追踪器|狗狗追踪器/i;
const genericCompanyOnlyPattern = /^(?:nvidia|amd|google|apple|microsoft|amazon|meta|openai|英伟达|苹果|谷歌|微软|亚马逊)(?:\s|$)/i;
const substantiveSupplyChainActionSignal = /\b(?:new (?:and )?expanded partnerships?|expand(?:s|ed|ing)? (?:its |their )?partnership|supplier agreement|supply(?:ing)?|produce|producing|manufacture|manufacturing|invest(?:s|ed|ing|ment)?|capital investment|expand(?:s|ed|ing)? capacity|moderniz(?:e|es|ed|ing)|scale(?:s|d|ing)? production|production ramp|broke ground|began construction|build(?:s|ing)? (?:a |the )?(?:factory|facility|fab|production line))\b|新增(?:并扩大)?合作|扩大合作|供应商协议|供应(?:关键)?(?:材料|零部件)|生产|制造|投资|资本投入|扩产|产能爬坡|工厂(?:建设|投产)|开工|建设生产线/i;
const substantiveSupplyChainObjectSignal = /\b(?:suppliers?|critical materials?|components?|camera components?|camera technology|titanium|specialty glass|wireless chips?|semiconductors?|advanced packaging|packaging and test|vcsel|radio frequency components?|printed circuit board assembly|final assembly|factory|facility|fab|production line|manufacturing site|manufacturing capacity)\b|供应商|关键材料|零部件|摄像头(?:技术|模组|零部件)|钛材|特种玻璃|无线芯片|半导体|先进封装|封装测试|射频组件|印刷电路板组装|最终组装|工厂|制造基地|生产线|制造产能/i;
const ithomeAutomotiveTitleSignal = /智己|奕境|量产车|整车|车企|汽车|新能源汽车|电动车|智驾|智能驾驶|自动驾驶|华为\s*ads|鸿蒙座舱|座舱|经销商|交付|门店|4s店/i;
const sportsOrEntertainmentSummarySignal = /足球|比赛|联赛|球员|进球|赛事|俱乐部|主场|客场|冠军|直播|影视|综艺|票房/i;
const briefingValueRules = [
  ["Demand signal", /demand|shipment|shipments|order|orders|backlog|procurement|purchase|qualification|customer validation|订单|需求|出货|集采|采购|客户认证|认证|ramp|爬坡/i],
  ["Supply signal", /supply|capacity|expansion|mass production|shortage|foundry|wafer|packaging|hbm|dram|nand|fab|production line|mass production line|epitaxy|epitaxial|substrate|compound semiconductor|wide bandgap|ultra-wide bandgap|gallium oxide|ga2o3|供应|产能|扩产|量产|量产线|短缺|晶圆|封装|外延|同质外延|衬底|化合物半导体|宽禁带|超宽禁带|氧化镓/i],
  ["Cost signal", /price|cost|bom|margin|price hike|涨价|成本|价格|毛利/i],
  ["Technology shift", /new architectur(?:e|al)|next-generation architecture|platform shift|technology roadmap|blackwell|gb300|gb200|rubin|nvl72|nvl4|liquid cooling|cold plate|cdu|busbar|pdu|connector|interconnect|optical module|cpo|pcie|epyc|dragonfly|ai accelerator|advanced packaging|hbm|ddr\d*|rdimm|mrdimm|rack-scale|800v dc|epitaxy|epitaxial|compound semiconductor|wide bandgap|ultra-wide bandgap|gallium oxide|ga2o3|新架构|新工艺|新材料|技术路线|液冷|冷板|电源|连接器|互连|光模块|先进封装|机柜|外延|同质外延|化合物半导体|宽禁带|超宽禁带|氧化镓/i],
  ["Risk event", /risk|shortage|attack|breach|investigation|tariff|export control|geopolitical|风险|短缺|攻击|调查|关税|出口管制|合规/i]
];

const customerEntitySignal = /\b(?:customer|apple|nvidia|amd|qualcomm|microsoft|google|meta|amazon|aws|openai|oracle|dell|hpe|tesla)\b|客户|苹果|英伟达|微软|谷歌|亚马逊/i;
const competitorEntitySignal = /\b(?:foxconn|hon hai|quanta|wiwynn|jabil|pegatron|wistron|inventec|compal|byd electronic|goertek|aac|lens technology|ems|odm|jdm)\b|富士康|鸿海|广达|纬颖|捷普|和硕|纬创|英业达|仁宝|比亚迪电子|歌尔|瑞声|蓝思/i;
const customerActionSignal = /\b(?:adopt(?:s|ed|ing)?|deploy(?:s|ed|ing|ment)?|order(?:s|ed|ing)?|purchase(?:s|d|ing)?|procure(?:s|d|ment)?|qualif(?:y|ies|ied|ication)|validate(?:s|d|ion)?|ramp(?:s|ed|ing)?|ship(?:s|ped|ment|ments)?|launch(?:es|ed|ing)?|select(?:s|ed|ion)?|switch(?:es|ed|ing)?|award(?:s|ed)?|contract(?:s|ed)?|mass produc(?:e|es|ed|tion)|standardiz(?:e|es|ed|ation))\b|采用|部署|订单|采购|集采|认证|量产|爬坡|出货|选用|切换|中标|合同|备货/i;
const competitorActionSignal = /\b(?:open(?:s|ed|ing)?|build(?:s|ing)?|expand(?:s|ed|ing|ion)?|invest(?:s|ed|ing|ment)?|acquir(?:e|es|ed|ing)|win(?:s|ning)?|order(?:s|ed)?|contract(?:s|ed)?|ramp(?:s|ed|ing)?|mass produc(?:e|es|ed|tion)|capacity|plant|factory|manufactur(?:e|es|ed|ing))\b|开工|开厂|建厂|扩产|投资|收购|订单|中标|合同|量产|爬坡|产能|工厂|制造|招工/i;
const customerMoveSignal = /(?:\b(?:customer|apple|nvidia|amd|qualcomm|microsoft|google|meta|amazon|aws|openai|oracle|dell|hpe|tesla)\b|客户|苹果|英伟达|微软|谷歌|亚马逊).{0,100}(?:adopt(?:s|ed|ing)?|deploy(?:s|ed|ing|ment)?|order(?:s|ed|ing)?|purchase(?:s|d|ing)?|procure(?:s|d|ment)?|qualif(?:y|ies|ied|ication)|validate(?:s|d|ion)?|ramp(?:s|ed|ing)?|ship(?:s|ped|ment|ments)?|launch(?:es|ed|ing)?|select(?:s|ed|ion)?|switch(?:es|ed|ing)?|award(?:s|ed)?|contract(?:s|ed)?|mass produc(?:e|es|ed|tion)|standardiz(?:e|es|ed|ation)|采用|部署|订单|采购|集采|认证|量产|爬坡|出货|选用|切换|中标|合同|备货)/i;
const competitorMoveSignal = /(?:\b(?:foxconn|hon hai|quanta|wiwynn|jabil|pegatron|wistron|inventec|compal|byd electronic|goertek|aac|lens technology|ems|odm|jdm)\b|富士康|鸿海|广达|纬颖|捷普|和硕|纬创|英业达|仁宝|比亚迪电子|歌尔|瑞声|蓝思).{0,100}(?:open(?:s|ed|ing)?|build(?:s|ing)?|expand(?:s|ed|ing|ion)?|invest(?:s|ed|ing|ment)?|acquir(?:e|es|ed|ing)|win(?:s|ning)?|order(?:s|ed)?|contract(?:s|ed)?|ramp(?:s|ed|ing)?|mass produc(?:e|es|ed|tion)|capacity|plant|factory|manufactur(?:e|es|ed|ing)|开工|开厂|建厂|扩产|投资|收购|订单|中标|合同|量产|爬坡|产能|工厂|制造|招工)/i;
const negatedCustomerMoveSignal = /\b(?:no|not|without)\s+(?:customer\s+)?(?:adoption|deployment|order|purchase|qualification|validation|shipment|mass production)\b|尚无客户采用|没有客户采用|未获客户采用|尚未部署|尚未量产/i;
const capitalAllocationSignal = /\b(?:capex|capital expenditure|investment|invests|invested|acquisition|acquires|acquired|merger|ipo|fundraising|financing)\b|资本开支|投资|收购|并购|上市|融资/i;
const directLuxshareChainSignal = /\b(?:optical module|optical wafer|cpo|co-packaged optics|optical interconnect|high-speed interconnect|connector|high-speed cable|copper cable|wire harness|wiring harness|acoustic|speaker|microphone|camera module|lens module|liquid cooling|cold plate|cdu|thermal management|power supply|power module|power delivery architecture|pdu|busbar|server system|server manufacturing|server assembly|ai server system|server rack|ai rack|rack-scale system|rack-scale architecture|integrated rack|full-rack system|fatp|final assembly|advanced packaging|automotive electrical architecture|vehicle electrical architecture|zonal architecture|48v|high-voltage harness|emi|emc)\b|光模块|光学晶圆|共封装光学|光互连|高速互连|连接器|高速线缆|铜缆|线束|声学|扬声器|麦克风|摄像头模组|光学模组|镜头模组|液冷|冷板|热管理|电源|供电架构|服务器整机|AI\s*服务器整机|服务器制造|服务器组装|机柜系统|整机柜|整机组装|先进封装|汽车电气架构|区域架构|高压线束|电磁屏蔽|电磁兼容/i;
const customerProductChainSignal = /\b(?:iphone|airpods|apple watch|vision pro|ai server|ai systems?|data center server|gpu rack|server rack|rack-scale platform|ai factory|cpo|optical module|liquid cooling|power delivery|800vdc)\b|苹果供应链|iPhone\s*供应链|AI\s*服务器|AI\s*系统|数据中心服务器|整机柜|光模块|液冷|电源|连接器|声学|光学|线束/i;
const memoryComponentSignal = /\b(?:ddr\d?|dram|hbm|nand|lpddr|server memory|enterprise ssd|data center memory)\b|服务器内存|企业级\s*SSD|数据中心内存|存储器/i;
const adjacentDataCenterComponentSignal = /\b(?:smartnic|dpu|network interface card|network adapter|nic|gpu|ai accelerator|accelerator card|cpu|server processor|server memory|ddr\d?|dram|mrdimm|rdimm|enterprise ssd|enterprise storage|storage array|storage appliance|add-in card|board-level specification|board specification)\b|智能网卡|数据处理器|网卡|AI\s*加速卡|加速卡|服务器处理器|服务器内存|企业级\s*SSD|企业存储|存储阵列|板卡参数/i;
const adjacentComponentBusinessLandingSignal = /\b(?:luxshare|customer demand|customer order|manufacturing order|contract manufacturing|odm opportunity|ems opportunity|bom change|bom impact|supply shortage impact|procurement impact|supplier change|volume production order)\b|立讯|客户需求|客户订单|制造订单|代工机会|BOM\s*(?:变化|影响)|短缺影响|采购影响|供应商切换|量产订单/i;
const systemLevelDataCenterArchitectureSignal = /(?:\b(?:gpu[- ]to[- ]rack|rack-scale architecture|system-level architecture|system-level design|integrated rack architecture|full-rack architecture)\b|整机柜架构|系统级架构|系统级设计).{0,180}(?:\b(?:power delivery|power architecture|interconnect|connector|cable|liquid cooling|thermal management)\b|供电|电源架构|互连|连接器|线缆|液冷|热管理)|(?:\b(?:power delivery|power architecture|interconnect|connector|cable|liquid cooling|thermal management)\b|供电|电源架构|互连|连接器|线缆|液冷|热管理).{0,180}(?:\b(?:gpu[- ]to[- ]rack|rack-scale architecture|system-level architecture|system-level design|integrated rack architecture|full-rack architecture)\b|整机柜架构|系统级架构|系统级设计)/i;
const manufacturingPolicyImpactSignal = /(?:climate|energy|environmental|trade|tariff|export|气候|能源|环保|贸易|关税|出口).{0,100}(?:electronics manufacturing|electronic components?|supply chain|customer production|manufacturing cost|电子制造|电子元件|供应链|客户生产|制造成本)|(?:electronics manufacturing|electronic components?|supply chain|customer production|manufacturing cost|电子制造|电子元件|供应链|客户生产|制造成本).{0,100}(?:climate|energy|environmental|trade|tariff|export|气候|能源|环保|贸易|关税|出口)/i;
const supplyCostImpactSignal = /\b(?:shortage|supply constraint|allocation|price hike|price increase|prices? surge|cost pressure|bom increase|capacity constraint|delivery delay|inventory correction)\b|短缺|供应受限|配额|涨价|价格上涨|成本压力|BOM\s*上涨|产能受限|交付延迟|库存调整/i;
const materialBusinessActionSignal = /\b(?:order|orders|backlog|ship|ships|shipped|shipment|shipments|mass production|capacity|expansion|production ramp|supplier change|supply chain shift|manufacturing transfer|plant|factory|fab|customer validation|qualification|deployment|adoption)\b|订单|在手订单|出货|量产|产能|扩产|产能爬坡|供应商切换|供应链调整|产能迁移|工厂|晶圆厂|客户认证|部署|采用/i;
const technologyIncrementSignal = /\b(?:new|next-generation|next generation|novel|breakthrough|architecture|roadmap|new material|new process|process node|performance improvement|efficiency improvement|power reduction|cost reduction|yield improvement|higher density|smaller footprint)\b|新技术|新方向|新架构|新材料|新工艺|新路线|突破|性能提升|效率提升|功耗降低|成本降低|良率提升|密度提升|尺寸缩小/i;
const quantifiedScaleSignal = /\b(?:at scale|large-scale|mass deployment|volume production|hundreds of thousands|millions?|record shipments?|national ai infrastructure|major customer)\b|规模部署|大规模|批量生产|数十万|百万|创纪录出货|国家级\s*AI\s*基础设施|主要客户/i;
const significantPriceSupplySignal = /(?:price|cost|价格|成本).{0,24}(?:surge|jump|increase|rise|上涨|大涨|攀升|\d+(?:\.\d+)?\s*%)|(?:shortage|supply constraint|短缺|供应受限)/i;
const majorCapacityAllocationSignal = /\b(?:new plant|new factory|opens? .*plant|capacity expansion|manufacturing transfer|supply chain shift|major investment|capex program|acquisition)\b|新工厂|新厂|扩产|产能迁移|供应链调整|重大投资|资本开支计划|收购/i;
const scaledCustomerChangeSignal = /(?:customer|apple|nvidia|amd|microsoft|google|meta|amazon|aws|openai|oracle|dell|hpe|客户|苹果|英伟达|微软|谷歌|亚马逊).{0,80}(?:at scale|mass deployment|major order|platform switch|大规模|规模部署|重大订单|平台切换)|(?:at scale|mass deployment|major order|platform switch|大规模|规模部署|重大订单|平台切换).{0,80}(?:customer|apple|nvidia|amd|microsoft|google|meta|amazon|aws|openai|oracle|dell|hpe|客户|苹果|英伟达|微软|谷歌|亚马逊)/i;
const quantifiedBreakthroughSignal = /(?:performance|efficiency|power|cost|yield|性能|效率|功耗|成本|良率).{0,40}(?:\d+(?:\.\d+)?\s*%|\d+(?:\.\d+)?x|record|breakthrough|提升|降低|突破)/i;
const majorOrderSignal = /(?:order|orders|backlog|contract|订单|在手订单|合同).{0,60}(?:\$|€|£|¥|krw|rmb|cny|\d+(?:\.\d+)?\s*(?:billion|million|trillion|bn|mn|b|m|亿|万亿)|record|创新高)|(?:\$|€|£|¥|krw|rmb|cny|\d+(?:\.\d+)?\s*(?:billion|million|trillion|bn|mn|b|m|亿|万亿)).{0,60}(?:order|orders|backlog|contract|订单|在手订单|合同)/i;
const quantifiedCapitalExpansionSignal = /(?:investment|capex|expansion|投资|资本开支|扩产).{0,60}(?:\$|€|£|¥|krw|rmb|cny|\d+(?:\.\d+)?\s*(?:billion|million|trillion|bn|mn|b|m|亿|万亿))|(?:\$|€|£|¥|krw|rmb|cny|\d+(?:\.\d+)?\s*(?:billion|million|trillion|bn|mn|b|m|亿|万亿)).{0,60}(?:investment|capex|expansion|投资|资本开支|扩产)/i;
const technologyProductionSignal = /(?:cpo|co-packaged optics|advanced packaging|optical wafer|compound semiconductor|wide bandgap|gallium oxide|wafer|共封装光学|先进封装|光学晶圆|化合物半导体|宽禁带|氧化镓|晶圆).{0,100}(?:enters? mass production|starts? mass production|commenced production|volume production|mass-production line|进入量产|开始量产|投产|量产线)|(?:enters? mass production|starts? mass production|commenced production|volume production|mass-production line|进入量产|开始量产|投产|量产线).{0,100}(?:cpo|co-packaged optics|advanced packaging|optical wafer|compound semiconductor|wide bandgap|gallium oxide|wafer|共封装光学|先进封装|光学晶圆|化合物半导体|宽禁带|氧化镓|晶圆)/i;
const nationalScaleProjectSignal = /\b(?:national ai infrastructure|sovereign ai infrastructure|government-led ai infrastructure|national computing infrastructure)\b|国家级\s*(?:AI|人工智能|算力)\s*基础设施|国家人工智能基础设施/i;
const nationalProjectHardwareLandingSignal = /\b(?:server manufacturing|server supplier|server order|rack|rack-scale|power supply|power distribution|liquid cooling|connector|interconnect|optical module|cpo|co-packaged optics)\b|服务器制造|服务器供应商|服务器订单|机柜|整机柜|电源|液冷|连接器|互连|光模块|共封装光学/i;
const dataCenterSecurityOrGeopoliticalSignal = /(?:data center|datacenter|cloud site|数据中心|云设施).{0,120}(?:cyberattack|attack|breach|missile|war|geopolitical|security incident|攻击|导弹|战争|地缘|安全事件)|(?:cyberattack|attack|breach|missile|war|geopolitical|security incident|攻击|导弹|战争|地缘|安全事件).{0,120}(?:data center|datacenter|cloud site|数据中心|云设施)/i;
const explicitHardwareBusinessConsequenceSignal = /\b(?:hardware supply (?:change|disruption|shortage)|capex (?:change|cut|increase|delay)|expansion (?:change|delay|cancellation)|equipment procurement|hardware replacement|replacement demand|supply chain disruption|delivery disruption|cost increase|capital spending change)\b|硬件供应变化|资本开支调整|扩建调整|设备采购变化|硬件替换需求|供应链中断|成本影响|交付影响/i;
const adjacentMaterialProductionSignal = /(?:gallium oxide|ga2o3|compound semiconductor|wide bandgap|ultra-wide bandgap|new material|氧化镓|化合物半导体|宽禁带|超宽禁带|新材料).{0,120}(?:mass production|production line|comes online|commenced production|volume production|量产|量产线|投产)|(?:mass production|production line|comes online|commenced production|volume production|量产|量产线|投产).{0,120}(?:gallium oxide|ga2o3|compound semiconductor|wide bandgap|ultra-wide bandgap|new material|氧化镓|化合物半导体|宽禁带|超宽禁带|新材料)/i;
const adjacentMaterialValidationSignal = /\b(?:major customer adoption|customer qualification|customer order|volume shipment|commercial shipment|mainstream process shift|replaces? silicon|replaces? silicon carbide)\b|主要客户采用|客户认证|明确订单|规模出货|商业出货|主流技术路线切换|替代硅|替代碳化硅/i;
const largeComponentContractSignal = /(?:mlcc|passive component|capacitor|resistor|inductor|被动元件|电容|电阻|电感).{0,120}(?:contract|agreement|订单|合同).{0,80}(?:\$|€|£|¥|krw|rmb|cny|\d+(?:\.\d+)?\s*(?:billion|million|trillion|bn|mn|b|m|亿|万亿))|(?:\$|€|£|¥|krw|rmb|cny|\d+(?:\.\d+)?\s*(?:billion|million|trillion|bn|mn|b|m|亿|万亿)).{0,80}(?:contract|agreement|订单|合同).{0,120}(?:mlcc|passive component|capacitor|resistor|inductor|被动元件|电容|电阻|电感)/i;
const componentContractImpactSignal = /\b(?:named customer|apple|iphone|airpods|automotive platform|vehicle platform|ai server platform|server platform)\b|明确客户|苹果|iPhone|AirPods|汽车平台|车型平台|AI\s*服务器平台|服务器平台|(?:supply|price|capacity|供应|价格|产能).{0,40}(?:impact|change|shortage|constraint|increase|decrease|影响|变化|短缺|受限|上涨|下降)/i;
const consumerProductSignal = /\b(?:consumer monitor|monitor|display|television|smartphone|mobile phone|tablet|laptop|desktop pc|consumer pc|headphones?|earbuds?|smart speaker|home audio device|keyboard|mouse|accessor(?:y|ies))\b|消费显示器|显示器|电视|手机|平板|笔记本|台式机|消费电脑|耳机|智能音箱|家庭音频设备|键盘|鼠标|配件/i;
const routineConsumerProductUpdateSignal = /\b(?:announc(?:es|ed)?|launch(?:es|ed)?|introduc(?:es|ed)?|unveil(?:s|ed)?|price|priced at|specification|specs?|resolution|refresh rate|usb|hdmi|type-c|power supply|connector|connection|panel|module)\b|宣布|推出|发布|售价|价格|参数|规格|外观|分辨率|刷新率|内置电源|接口|连接|面板|模组/i;
const consumerProductBusinessIncrementSignal = /\b(?:new architecture|new material|new process|new manufacturing process|structural redesign|supplier change|supply chain shift|customer qualification|major order|production ramp|capacity expansion|manufacturing transfer|odm|ems|fatp|mass production)\b|新架构|新材料|新工艺|新制造工艺|结构革新|供应商切换|供应链调整|客户认证|重大订单|产能爬坡|扩产|产能迁移|代工|整机组装|量产/i;
const componentBusinessImpactSignal = /(?:connector|power supply|display module|optical module|acoustic module|连接器|电源|显示模组|光学模组|声学模组).{0,80}(?:redesign|architecture|supplier|order|production|capacity|cost reduction|performance improvement|重新设计|架构|供应商|订单|量产|产能|成本降低|性能提升)/i;
const consumerHardwareProductSignal = /\b(?:aio liquid cooler|all-in-one liquid cooler|cpu liquid cooler|pc liquid cooler|consumer cooler|motherboard|consumer motherboard|chipset add-in card|consumer add-in card|graphics card|gaming gpu|consumer gpu|retail gpu|sdxc|memory card|consumer storage|pc accessory|pc component|consumer power supply|desktop power supply|pc power supply|atx power supply|modular pc power supply|non-modular power supply)\b|一体式水冷|消费级水冷|消费级散热器|主板|消费级扩展卡|游戏显卡|消费级显卡|存储卡|装机配件|消费级电源|电脑电源|台式机电源|PC\s*电源|ATX\s*电源|模组电源|非模组电源/i;
const consumerRetailActivitySignal = /\b(?:launch(?:es|ed)?|introduc(?:es|ed)?|unveil(?:s|ed)?|release(?:s|d)?|retail|marketplace|buyer|refund(?:ed)?|order canc(?:el|ell)(?:ed|ation)?|single order|msrp|priced? at|prices?|raise prices?|higher prices?|price hike|price increase|specification|specs?|interface|cooling feature)\b|推出|发布|零售|商城|买家|退款|单笔订单|订单取消|建议零售价|售价|涨价|价格上涨|参数|规格|接口|散热|普通功能/i;
const consumerHardwareIndustryLandingSignal = /\b(?:data center|datacenter|enterprise|server|hyperscale|industrial|upstream component shortage|critical component shortage|wafer shortage|memory shortage|supplier change|supply chain shift|enterprise procurement|customer procurement|major order|mass production|production ramp|capacity expansion|manufacturing transfer|new material|new process|new architecture|bom impact|delivery impact)\b|数据中心|企业级|服务器|工业|上游关键部件短缺|关键部件短缺|晶圆短缺|存储器短缺|供应商切换|供应链调整|企业采购|客户采购|重大订单|量产|产能爬坡|扩产|产能迁移|新材料|新工艺|新架构|BOM\s*影响|交付影响/i;
const consumerPcCoolingContextSignal = /(?:\b(?:liquid cooling|liquid cooler|cooler)\b|液冷|水冷).{0,80}(?:\b(?:cpu|vrm|m\.2|desktop|pc build|motherboard)\b|处理器|主板|装机|风扇)|(?:\b(?:cpu|vrm|m\.2|desktop|pc build|motherboard)\b|处理器|主板|装机|风扇).{0,80}(?:\b(?:liquid cooling|liquid cooler|cooler)\b|液冷|水冷)/i;
const consumerGpuRetailContextSignal = /\bgpu\b.{0,180}\b(?:retail|marketplace|buyer|refund(?:ed)?|single order|msrp|graphics card order)\b|\b(?:retail|marketplace|buyer|refund(?:ed)?|single order|msrp|graphics card order)\b.{0,180}\bgpu\b/i;
const softwareProductSignal = /\b(?:software|ide|coding tool|developer tool|developer software|productivity app|software subscription|app subscription|coding agent)\b|软件|集成开发环境|编程工具|开发者工具|生产力应用|软件订阅/i;
const softwarePromotionTermsSignal = /\b(?:deal|discount|sale|promo(?:tion)?|lifetime|for life|subscription offer|coupon|save\s+\$?\d+)\b|(?:\$|€|£|¥)\s*\d+(?:\.\d+)?|促销|折扣|优惠|终身授权|终身订阅|订阅优惠/i;
const softwareHardwareBusinessLandingSignal = /\b(?:hardware demand|ai infrastructure investment|data center investment|enterprise deployment|enterprise procurement|customer deployment|hardware procurement|semiconductor supply chain|electronics manufacturing supply chain)\b|硬件需求|AI\s*基础设施投入|数据中心投入|企业部署|企业采购|客户部署|硬件采购|半导体供应链|电子制造供应链/i;
const unconfirmedInformationSignal = /\b(?:rumou?red|reportedly|leak(?:ed)?|exposed|exposure|prototype rumou?r|unconfirmed|report claims?|sources? claim)\b|传闻|曝光|爆料|据称|消息称|尚未确认|未经确认/i;
const formalConfirmationSignal = /\b(?:officially confirmed|officially announced|company confirmed|company announced|confirmed by|announced by)\b|正式确认|官方确认|官方宣布|公司确认|公司宣布/i;
const industrialValidationSignal = /\b(?:mass production|customer adoption|customer qualification|major order|volume shipment|commercial shipment|supply chain shift|supplier change)\b|量产|客户采用|客户认证|明确订单|重大订单|规模出货|商业出货|供应链变化|供应商切换/i;
const storageMarketOutlookSignal = /(?:\b(?:nand|dram|ddr\d?|lpddr\d?|ssd|storage|memory)\b|存储|存储器).{0,120}(?:forecast|outlook|prediction|cycle|trend|price|shortage|supply|demand|expected|预测|展望|周期|趋势|价格|短缺|供给|需求|预计)|(?:forecast|outlook|prediction|cycle|trend|price|shortage|supply|demand|expected|预测|展望|周期|趋势|价格|短缺|供给|需求|预计).{0,120}(?:\b(?:nand|dram|ddr\d?|lpddr\d?|ssd|storage|memory)\b|存储|存储器)/i;
const storageDownstreamImpactSignal = /(?:\b(?:server|iphone|smartphone|pc|customer|procurement|purchase|order|delivery|bom|supply chain)\b|服务器|手机|客户|采购|订单|交付|BOM|供应链).{0,100}(?:cost impact|cost increase|procurement change|order change|delivery impact|supply disruption|成本影响|成本上涨|采购变化|订单变化|交付影响|供应中断)|(?:cost impact|cost increase|procurement change|order change|delivery impact|supply disruption|成本影响|成本上涨|采购变化|订单变化|交付影响|供应中断).{0,100}(?:\b(?:server|iphone|smartphone|pc|customer|procurement|purchase|order|delivery|bom|supply chain)\b|服务器|手机|客户|采购|订单|交付|BOM|供应链)/i;
const upstreamManufacturingMaterialSignal = /\b(?:glass fiber cloth|fiberglass cloth|epitaxial wafer|epi wafer|resin|copper foil|substrate material|pcb substrate|electronic manufacturing raw material|upstream material)\b|玻纤布|玻璃纤维布|外延片|外延晶圆|树脂|铜箔|基板材料|PCB\s*基板|电子制造上游原材料|上游材料/i;
const upstreamMaterialMarketChangeSignal = /(?:\b(?:glass fiber cloth|fiberglass cloth|epitaxial wafer|epi wafer|resin|copper foil|substrate material|pcb substrate|electronic manufacturing raw material|upstream material)\b|玻纤布|玻璃纤维布|外延片|外延晶圆|树脂|铜箔|基板材料|PCB\s*基板|电子制造上游原材料|上游材料).{0,120}(?:price|inflation|cost|shortage|tight supply|supply constraint|supply demand|forecast|涨价|价格|成本|短缺|供应紧张|供需|预测)|(?:price|inflation|cost|shortage|tight supply|supply constraint|supply demand|forecast|涨价|价格|成本|短缺|供应紧张|供需|预测).{0,120}(?:\b(?:glass fiber cloth|fiberglass cloth|epitaxial wafer|epi wafer|resin|copper foil|substrate material|pcb substrate|electronic manufacturing raw material|upstream material)\b|玻纤布|玻璃纤维布|外延片|外延晶圆|树脂|铜箔|基板材料|PCB\s*基板|电子制造上游原材料|上游材料)/i;
const explicitMaterialTransmissionSignal = /\b(?:supplier price notice|formal price notice|procurement price increase|purchase cost increase|customer price adjustment|delivery disruption|production disruption|capacity reduction|material substitution|alternative material|procurement strategy change|supply chain disruption)\b|明确涨价通知|供应商涨价通知|采购价格上涨|采购成本上涨|产品报价调整|客户价格调整|交付中断|生产中断|产能下降|替代材料切换|材料替代|采购策略变化|供应链中断/i;
const materialProductImpactSignal = /(?:\b(?:luxshare|apple|iphone|airpods|server|rack|connector|optical module|display module|pcb|customer|order|delivery|capacity|manufacturing)\b|立讯|苹果|iPhone|AirPods|服务器|机柜|连接器|光模块|显示模组|PCB|客户|订单|交付|产能|制造).{0,100}(?:cost impact|price impact|shortage impact|supply impact|delivery risk|capacity risk|procurement impact|成本影响|报价影响|短缺影响|供应影响|交付风险|产能风险|采购影响)|(?:cost impact|price impact|shortage impact|supply impact|delivery risk|capacity risk|procurement impact|成本影响|报价影响|短缺影响|供应影响|交付风险|产能风险|采购影响).{0,100}(?:\b(?:luxshare|apple|iphone|airpods|server|rack|connector|optical module|display module|pcb|customer|order|delivery|capacity|manufacturing)\b|立讯|苹果|iPhone|AirPods|服务器|机柜|连接器|光模块|显示模组|PCB|客户|订单|交付|产能|制造)/i;
const companyProjectSupportSignal = /(?:\b(?:oracle|amazon|aws|microsoft|google|meta|apple|nvidia|amd|tesla)\b|甲骨文|亚马逊|微软|谷歌|苹果|英伟达).{0,140}(?:data center project|power guarantee|power infrastructure guarantee|infrastructure guarantee|project financing|energy agreement|power agreement|construction support|local policy support|subsidy|tax incentive|数据中心项目|电力(?:基础设施|基建)?担保|基础设施担保|项目融资|能源协议|电力协议|建设支持|地方政策支持|补贴|税收优惠)|(?:data center project|power guarantee|power infrastructure guarantee|infrastructure guarantee|project financing|energy agreement|power agreement|construction support|local policy support|subsidy|tax incentive|数据中心项目|电力(?:基础设施|基建)?担保|基础设施担保|项目融资|能源协议|电力协议|建设支持|地方政策支持|补贴|税收优惠).{0,140}(?:\b(?:oracle|amazon|aws|microsoft|google|meta|apple|nvidia|amd|tesla)\b|甲骨文|亚马逊|微软|谷歌|苹果|英伟达)/i;
const explicitDataCenterDemandImpactSignal = /\b(?:server procurement|rack procurement|equipment procurement|power equipment order|liquid cooling order|connector order|optical module order|hardware purchase|construction schedule|buildout schedule|capacity schedule|procurement pace|deployment pace)\b|服务器采购|机柜采购|设备采购|电源设备订单|液冷订单|连接器订单|光模块订单|硬件采购|建设节奏|扩建节奏|产能节奏|采购节奏|部署节奏/i;
const routineAppleProductionRampSignal = /(?:iphone|苹果).{0,80}(?:量产|production ramp|ramp).{0,80}(?:富士康|foxconn|招工|hiring)|(?:富士康|foxconn).{0,80}(?:招工|hiring).{0,80}(?:iphone|苹果)/i;
const matureTechnicalExplainerTitleSignal = /^(?:how\b|what is\b|why\b)|\b(?:explainer|primer|guide to|introduction to|fundamentals of|basics of|overview of|choosing the right|selecting the right|design considerations?|selection criteria|violations?|trade-?offs?|versus|vs\.)\b|\bscaling\b.{0,100}\bwithout\b|^(?:如何|什么是|为何|为什么)|(?:原理|基础科普|入门|技术综述|选型指南|设计指南|实施指南|常见问题|违规项|方法比较)/i;
const explicitTechnicalNewsIncrementSignal = /\b(?:new (?:technology|architecture|standard|product|material|process)|next-generation architecture|standard (?:published|released|ratified|approved)|officially (?:published|released|ratified|approved|announced)|mass production|volume production|customer adoption|customer qualification|commercial deployment|production deployment|supplier change|supply chain shift|supply chain disruption|component shortage|capacity constraint|manufacturing change|price increase|performance breakthrough|efficiency breakthrough|yield breakthrough)\b|(?:performance|efficiency|power|cost|yield).{0,40}(?:\d+(?:\.\d+)?\s*%|\d+(?:\.\d+)?x|record|breakthrough)|新技术|新架构|新标准(?:发布|获批)|正式发布|正式批准|新产品|新材料|新工艺|量产|客户采用|客户认证|商业部署|供应商切换|供应链调整|供应链中断|关键部件短缺|产能受限|制造变化|价格上涨|性能突破|效率突破|功耗突破|成本突破|良率突破/i;
const formalStandardIncrementSignal = /\b(?:standard|specification)\s+(?:was\s+|has been\s+)?(?:formally\s+|officially\s+)?(?:published|released|ratified|approved)\b|(?:标准|规范)(?:已|正式)?(?:发布|获批|批准|通过)/i;
const defaultFeedIncrementRules = [
  ["量产", "mass_production", /\b(?:mass[- ]production|volume production|production ramp|enters? production|starts? production|commenced production)\b|量产|投产|产能爬坡/i],
  ["规模部署", "commercial_deployment", /\b(?:commercial deployment|mass deployment|large-scale deployment|deployed at scale|rollout at scale|volume deployment)\b|规模部署|大规模部署|商业部署|批量部署/i],
  ["明确订单或合同", "order_or_contract", /\b(?:major order|customer order|purchase order|supply order|contract award|awarded a contract|wins? a contract|secures? a contract|signs? a contract|signed contract|supply contract|purchase agreement|definitive agreement)\b|明确订单|重大订单|采购订单|供货合同|中标|签署合同|正式合同|采购协议|\b(?:order|contract|订单|合同)\b.{0,60}(?:\$|€|£|¥|krw|rmb|cny|\d+(?:\.\d+)?\s*(?:billion|million|trillion|bn|mn|b|m|亿|万亿))/i],
  ["客户采用", "customer_adoption", /\b(?:customer adoption|customer qualification|customer validation|selected by|adopted by|customer deployment|customer rollout|design win)\b|客户采用|客户认证|客户验证|客户部署|定点/i],
  ["明确价格变化", "price_change", /(?:spot prices?|contract prices?|selling prices?|purchase prices?|现货价格|合约价格|售价|采购价格).{0,48}(?:gain|gains|rise|rose|rises|increase|increased|jump|surge|fall|fell|decline|drop|上涨|上调|下降|下调|跌)|(?:price|prices|价格).{0,32}(?:\d+(?:\.\d+)?\s*%|gain|gains|rise|rose|rises|increase|increased|jump|surge|fall|fell|decline|drop|上涨|上调|下降|下调|跌)/i],
  ["供需变化或短缺", "supply_demand_change", /\b(?:shortage|supply shortage|supply constraint|tight supply|supply disruption|demand surge|demand decline|inventory correction|allocation)\b|短缺|供应紧张|供应受限|供应中断|需求激增|需求下降|库存调整|配额/i],
  ["新技术路线或新架构", "technology_route_change", /\b(?:new technology route|new technical route|new architecture|next-generation architecture|architecture shift|platform transition|roadmap shift|new process architecture)\b|新技术路线|新技术方向|新架构|架构切换|平台切换|路线转变|工艺架构变化/i],
  ["新标准正式发布", "standard_release", /\b(?:standard (?:published|released|ratified|approved)|specification (?:published|released|ratified|approved)|official standard)\b|新标准正式发布|标准正式发布|标准获批|规范正式发布/i],
  ["CAPEX、扩产或新工厂", "capacity_expansion", /\b(?:capex|capital expenditure|capacity expansion|new factory|new plant|factory expansion|plant expansion|fab expansion|builds? a factory|opens? a factory)\b|资本开支|扩产|产能扩张|新工厂|新建工厂|新厂|建厂|晶圆厂扩建/i],
  ["实质竞争格局变化", "competitive_change", /\b(?:acquires?|acquisition|overtakes?|surpasses?|loses? market share|gains? market share|market share (?:rose|fell|increased|declined)|supplier displacement|replaces? .*supplier)\b|收购|并购|超越|反超|市场份额上升|市场份额下降|份额大幅变化|供应商替代|取代.{0,24}供应商/i],
  ["明确风险事件", "risk_event", /\b(?:recall|production halt|factory shutdown|supply disruption|delivery disruption|sanction|export control|regulatory ban|material breach|major outage)\b|召回|停产|工厂停摆|供应中断|交付中断|制裁|出口管制|监管禁令|重大违约|重大停机/i],
  ["客户自研路线变化", "customer_in_house_route_change", /\b(?:in-house (?:cpu|gpu|chip|processor|accelerator|silicon)|custom (?:cpu|gpu|chip|processor|accelerator|silicon)|self-developed (?:cpu|gpu|chip|processor|accelerator|silicon)|develops? its own (?:cpu|gpu|chip|processor|accelerator|silicon))\b|自研\s*(?:CPU|GPU|芯片|处理器|加速器)|自主研发\s*(?:CPU|GPU|芯片|处理器|加速器)/i],
  ["供应链或产能迁移", "supply_chain_migration", /\b(?:supply chain shift|supplier switch|supplier change|manufacturing transfer|capacity transfer|production transfer|moves? production|shifts? production)\b|供应链迁移|供应链调整|供应商切换|供应商变更|制造迁移|产能迁移|生产迁移/i]
];
const enterpriseHardwareCommercializationSignal = /\b(?:general availability|generally available|commercially available|available for (?:commercial )?deployment|enters? service|entered service)\b|正式商用|全面商用|可商业部署|投入运行/i;
const enterpriseHardwareInfrastructureContextSignal = /\b(?:ai infrastructure|data center infrastructure|datacenter infrastructure|server platform|ai server|rack-scale|full-rack|gpu platform|vera rubin|blackwell|power delivery|liquid cooling|optical interconnect|cpo|ai factory)\b|AI\s*基础设施|数据中心基础设施|服务器平台|AI\s*服务器|整机柜|机柜级|电源架构|液冷|光互连|光电共封装/i;
const softwareCommercializationContextSignal = /\b(?:software|sdk|api|open models?|world models?|framework|developer tools?|observability|ide|coding agent)\b|软件|开发工具|可观测性|开放模型|世界模型/i;
const capacityExpansionActionSignal = /\b(?:expand(?:s|ed|ing)? capacity|capacity buildout|production ramp(?:-up)?|ramp(?:s|ed|ing)? production|factory expansion|plant expansion|fab expansion)\b|扩充产能|扩大产能|产能建设|产能爬坡|工厂扩建|晶圆厂扩建/i;
const industrialCapacityContextSignal = /\b(?:supply chain partners?|ai infrastructure|semiconductor|chipmaking|wafer|substrate|advanced packaging|factory|plant|fab|manufacturing)\b|供应链伙伴|AI\s*基础设施|半导体|晶圆|基板|先进封装|工厂|晶圆厂|制造/i;
const externalCustomerDeploymentSignal = /\b(?:first external customer|external commercial deployment|runs? in (?:a |the )?customer(?:'s)? data centers?|now runs? in .{0,80}?data centers?)\b|首个外部客户|首次对外商用|外部商业部署|在客户数据中心运行/i;
const deployedHardwarePlatformSignal = /\b(?:tpus?|gpus?|cpus?|accelerator|custom silicon|server|rack|hardware platform|processor)\b|加速器|自研芯片|服务器|机柜|硬件平台|处理器/i;
const hardwareRoadmapTerminationSignal = /\b(?:pulls? the plug on|abandons?|abandons? development of|discontinues? development of|ends? development of|replaces? .{0,60}architecture)\b|终止开发|停止研发|放弃.{0,40}(?:路线|架构|工艺)|替换.{0,40}(?:路线|架构|工艺)/i;
const establishedHardwareRouteSignal = /\b(?:dram|nand|memory architecture|semiconductor process|chip architecture|transistor architecture|packaging architecture|cpo|optical interconnect)\b|存储架构|半导体工艺|芯片架构|晶体管架构|封装架构|光互连|光电共封装/i;
const manufacturingStageAdvanceSignal = /\b(?:equipment installation|tool move-in|tools? move in|pilot production|risk production|qualification start|begins? qualification)\b|设备安装|设备搬入|机台搬入|试产|风险生产|启动认证|开始认证/i;
const manufacturingFacilityContextSignal = /\b(?:fab|factory|plant|production line|manufacturing site)\b|晶圆厂|工厂|厂区|生产线|制造基地/i;
const constrainedSourcingChangeSignal = /\b(?:sourcing requirements? change|seeks? alternatives?|seeking alternatives?|supplier replacement|replace(?:s|d|ing)? (?:a |the )?supplier|non-[a-z-]+ components?)\b|采购要求变化|寻求替代|供应商替换|替代供应商|非.{0,20}(?:部件|元件|材料)/i;
const exclusionaryEquipmentSourcingSignal = /\b(?:seeks?|seeking)\b.{0,80}\b(?:equipment|components?|materials?)\b.{0,80}\b(?:does not|doesn't|without|excluding|free of)\b|\b(?:does not|doesn't|without|excluding|free of)\b.{0,80}\b(?:equipment|components?|materials?)\b/i;
const supplyConstraintContextSignal = /\b(?:chipmaking|semiconductor|manufacturing|equipment|component|material|rare[- ]earth|export control|supply chain)\b|芯片制造|半导体|制造设备|零部件|原材料|稀土|出口管制|供应链/i;
const quantifiedSystemMetricSignal = /\b\d+(?:\.\d+)?\s*(?:kw|mw|w\/?rack|kw\/?rack|x|u|days?)\b|\b\d+(?:\.\d+)?\s*(?:倍|千瓦|兆瓦|天)\b/i;
const systemLevelInfrastructureSignal = /\b(?:rack|rack-scale|full-rack|pod|ai factory|server system|system-level|reference architecture)\b|机柜|整机柜|机柜级|服务器系统|系统级|参考架构|AI\s*工厂/i;
const directSystemArchitectureChangeSignal = /\b(?:liquid-cooled|liquid cooling|power delivery|power architecture|interconnect|optical interconnect|substrate buildout|deployment cycle|buildout cycle|reference architecture)\b|液冷|供电架构|电源架构|互连|光互连|基板产能建设|部署周期|建设周期|参考架构/i;
const eventNegationSignal = /\b(?:no|not|never|without|hasn'?t|haven'?t|didn'?t|doesn'?t|won'?t|cancel(?:led|s)? plans? to)\b.{0,48}\b(?:production|deployment|adoption|qualification|shipment|expansion|construction|availability)\b|(?:尚未|未|没有|并未|不会|取消).{0,32}(?:量产|投产|部署|采用|认证|出货|扩产|建设|商用)/i;
const eventPreparationValidationSignal = /\b(?:prepar(?:e|es|ed|ing|ation)|early talks?|early discussions?|initial discussions?|prototype|sample(?:s| production)?|pilot production|risk production|production readiness|qualification(?: start)?|validation(?: start)?|tool preparation|equipment preparation)\b|前期准备|准备(?:量产|投产|生产)|早期(?:磋商|洽谈|讨论)|规格尚未确定|试产|风险生产|生产准备|量产准备|认证(?:启动|阶段)?|验证(?:启动|阶段)?|样品|设备准备/i;
const eventOccurredSignal = /\b(?:has|have|had)\s+(?:already\s+)?(?:begun|started|commenced|completed|entered|deployed|shipped|signed|secured|adopted|expanded)|\b(?:now|currently)\s+(?:runs?|operates?|ships?|deploys?|uses?)\b|\b(?:begins?|starts?|commences?|enters?|completed|entered|deployed|shipped|signed|secured|awarded|adopted|selected|opened|launched)\b|已(?:开始|启动|完成|进入|部署|采用|签署|获得|投产|量产|出货|扩产)|正式(?:投产|量产|商用|部署|采用)|开始(?:建设|安装|部署|量产|投产)|完成(?:建设|安装|认证)|投入(?:运行|生产)|现已|正在(?:运行|部署|建设|安装|寻找)/i;
const eventConfirmedFutureSignal = /\b(?:announced plans?\b|plans? (?:with\b.{0,100}\b)?to|plans? (?:production|deployment|construction|shipment|capacity expansion)|(?:production|deployment|construction|shipment|capacity expansion) plans?|announces? (?:an?\s+)?(?:(?:capacity|factory|fab|production)\s+)?expansion|will|scheduled to|set to|target(?:s|ing)?|aims? to|expects? to|expected to|projected to|due to|coming next|by (?:the end of )?(?:q[1-4]\s*)?20\d{2}|in 20\d{2}|next (?:month|quarter|year))\b|宣布.{0,32}(?:计划|扩产|扩建)|计划(?:于|在|将|量产|投产|生产|扩产)?|扩产计划|扩建计划|预计(?:于|在|将)?|将于|拟于|目标(?:于|在)?|有望于|定于|明年|下月|未来\s*\d+\s*年/i;
const formalEventConfirmationSignal = /\b(?:officially confirmed|officially announced|company confirmed|company announced|announced by|press release|regulatory filing|board approved|approved investment)\b|正式确认|官方确认|官方宣布|公司确认|公司宣布|公告(?:称|显示)?|董事会批准|投资获批/i;
const attributedEventReportSignal = /\b(?:according to|reported by|the report said|the company said|the company stated|industry sources?)\b|据.{0,24}(?:报道|消息)|报道称|报告称|公司(?:表示|称)|业界消息|业内人士/i;
const eventRumorSignal = /\b(?:rumou?red|leak(?:ed)?|unconfirmed|anonymous sources?|sources? claim|report claims?)\b|\breportedly\b.{0,60}\b(?:prepar(?:e|es|ed|ing)|plans?|expects?|expected|may|might|could)\b|传闻|爆料|消息称|据称|匿名消息|未经确认|尚未确认/i;
const futurePlanSubstanceSignal = /\b(?:signed agreement|definitive agreement|capacity reservation|approved investment|committed investment|customer commitment|contracted capacity|funding approved|next month|next quarter|next year|by (?:the end of )?(?:q[1-4]\s*)?20\d{2}|in 20\d{2}|over the next \d+ years?|\d+(?:\.\d+)?x|\d+(?:\.\d+)?\s*%|\$\s*\d|€\s*\d|£\s*\d|¥\s*\d|global manufacturing capacity|supply chain partners?)\b|签署(?:协议|合同)|正式协议|产能预留|投资获批|客户承诺|明确时间表|明年|下月|20\d{2}\s*年|\d+(?:\.\d+)?\s*倍|\d+(?:\.\d+)?\s*%|全球制造产能|供应链伙伴/i;
const officialEventSourceIds = new Set(["nvidia_newsroom", "sec_edgar"]);

function hasCoreIndustrySignal(value = "") {
  return coreIndustrySignal.test(value) || (weakFactorySignal.test(value) && factoryContextSignal.test(value));
}

function hasCustomerMove(value = "") {
  return customerMoveSignal.test(value) && !negatedCustomerMoveSignal.test(value);
}

function hasCompetitorMove(value = "") {
  return competitorMoveSignal.test(value);
}

function hasIrrelevantConsumerOrSocialNoise(value = "") {
  return irrelevantConsumerOrSocialNoise.test(value);
}

function hasDefaultFeedNegativeSignal(value = "") {
  return defaultFeedNegativeSignal.test(value);
}

function hasStrongCoreIndustrySignal(value = "") {
  return strongCoreIndustrySignal.test(value);
}

function hasLuxshareBusinessFit(value = "") {
  return luxshareBusinessFitSignal.test(value);
}

function hasAutomotiveValidationSignal(value = "") {
  if (!automotiveSignal.test(value)) {
    return false;
  }
  if ((aiDataCenterNonAutomotiveSignal.test(value) || memoryStorageNonAutomotiveSignal.test(value)) && !explicitAutomotiveHardwareSignal.test(value)) {
    return false;
  }
  return true;
}

function hasAutomotiveNoiseWithoutLuxshareFit(value = "") {
  return automotiveNoiseSignal.test(value) && !hasLuxshareBusinessFit(value) && !semiconductorAutomotiveHardSignal.test(value);
}

function hasSoftwareOnlySignal(value = "") {
  return softwareOnlySignal.test(value) && !hasLuxshareBusinessFit(value);
}

function hasProductLeakWithoutSupplyChainSignal(value = "") {
  return productLeakSignal.test(value) && !hardSupplyChainSignal.test(value);
}

function hasIthomeProductLeakTitleWithoutSupplyChainSignal(article = {}) {
  return article.sourceId === "ithome" && hasProductLeakWithoutSupplyChainSignal(article.title || "");
}

function hasIthomeHardSignal(value = "") {
  return ithomeHardSignal.test(value) || compoundSemiconductorHardSignal.test(value);
}

function hasIthomeLowValueSignal(value = "") {
  return ithomeLowValueSignal.test(value);
}

function isRawSecFiling(article = {}) {
  return article.sourceId === "sec_edgar";
}

function hasSecFilingHardSignal(value = "") {
  return secFilingHardSignal.test(value) || (secBusinessRelevantItemSignal.test(value) && secBusinessContextSignal.test(value));
}

function secFilingAlertSummary(article = {}) {
  const company = article.companies?.[0] || article.title?.split(" ")?.[0] || "This company";
  const form = article.topic || "SEC";
  return `${company} ${form} filing is kept as a regulatory alert only; no concrete business disclosure was extracted from the source.`;
}

function shouldHideIthomeByDefault(article = {}, value = "") {
  return article.sourceId === "ithome" && (!hasCoreIndustrySignal(value) || !hasIthomeHardSignal(value) || hasIthomeLowValueSignal(value));
}

function hasWeakDefaultFeedSignal(value = "") {
  return weakDefaultFeedSignal.test(value);
}

function hasStrongBusinessLandingSignal(value = "") {
  return strongBusinessLandingSignal.test(value);
}

function hasTechnicalExplainerWithoutNewsEvent(value = "") {
  return technicalExplainerSignal.test(value) && !newsEventSignal.test(value);
}

function hasWeakTopicWithoutLandingSignal(value = "") {
  const edgeLandingText = value.replace(edgeAiModuleGenericFallbackSignal, "");
  return explicitHobbyistDiySignal.test(value) ||
    retroSecurityExperimentSignal.test(value) ||
    (hobbyistRetroSignal.test(value) && !memoryHardSignal.test(value)) ||
    consumerGamingHardwareSignal.test(value) ||
    gameContentSignal.test(value) ||
    softwarePromoSignal.test(value) ||
    isPureSoftwarePromotionWithoutHardwareLanding(value) ||
    isOrdinaryConsumerHardwareWithoutIncrement(value) ||
    (developerPeripheralSignal.test(value) && !openAiHardwareLandingSignal.test(value)) ||
    (edgeAiModuleSignal.test(value) && !edgeAiModuleLandingSignal.test(edgeLandingText)) ||
    (consumerSecuritySignal.test(value) && !enterpriseSecurityLandingSignal.test(value)) ||
    (consumerIotSatelliteSignal.test(value) && !communicationsHardwareLandingSignal.test(value)) ||
    (nvidiaSoftwareEcosystemSignal.test(value) && !nvidiaHardwareLandingSignal.test(value)) ||
    (softwarePlatformSignal.test(value) && !nvidiaHardwareLandingSignal.test(value)) ||
    (consumerCoolingSignal.test(value) && !dataCenterCoolingLandingSignal.test(value));
}

function hasQuarantineWeakTopicWithoutLandingSignal(value = "") {
  return explicitHobbyistDiySignal.test(value) ||
    retroSecurityExperimentSignal.test(value) ||
    (hobbyistRetroSignal.test(value) && !memoryHardSignal.test(value)) ||
    consumerGamingHardwareSignal.test(value) ||
    gameContentSignal.test(value) ||
    softwarePromoSignal.test(value) ||
    isPureSoftwarePromotionWithoutHardwareLanding(value) ||
    isOrdinaryConsumerHardwareWithoutIncrement(value) ||
    (developerPeripheralSignal.test(value) && !openAiHardwareLandingSignal.test(value)) ||
    (consumerSecuritySignal.test(value) && !enterpriseSecurityLandingSignal.test(value)) ||
    (consumerIotSatelliteSignal.test(value) && !communicationsHardwareLandingSignal.test(value)) ||
    (nvidiaSoftwareEcosystemSignal.test(value) && !nvidiaHardwareLandingSignal.test(value)) ||
    (softwarePlatformSignal.test(value) && !nvidiaHardwareLandingSignal.test(value)) ||
    (consumerCoolingSignal.test(value) && !dataCenterCoolingLandingSignal.test(value));
}

function hasActionableWeakDefaultFeedException(article = {}, value = "") {
  if (!hasWeakDefaultFeedSignal(value)) {
    return true;
  }
  if (/vbios/i.test(value) && /rx 7900|radeon rx|engineering sample|gpu leak|graphics card leak|consumer gpu|gaming gpu/i.test(value)) {
    return false;
  }
  const title = article.title || "";
  if (weakRoundupSignal.test(title)) {
    return hasStrongBusinessLandingSignal(title);
  }
  return hasStrongBusinessLandingSignal(value);
}

function hasSubstantiveSupplyChainManufacturingEvidence(value = "") {
  return String(value || "")
    .split(/(?<=[.!?。！？；;])\s+|[\r\n]+/)
    .some((segment) =>
      segment.length <= 800 &&
      substantiveSupplyChainActionSignal.test(segment) &&
      substantiveSupplyChainObjectSignal.test(segment)
    );
}

function inferBriefingValue(value = "") {
  const values = briefingValueRules
    .filter(([, pattern]) => pattern.test(value))
    .map(([label]) => label);
  if (hasCustomerMove(value)) {
    values.push("Customer move");
  }
  if (hasCompetitorMove(value)) {
    values.push("Competitor move");
  }
  if (capitalAllocationSignal.test(value)) {
    values.push("Capital allocation");
  }
  if (hasLuxshareBusinessFit(value)) {
    values.push("Luxshare business fit");
  }
  return Array.from(new Set(values));
}

const companyPatterns = [
  ["Apple", /\bapple\b|苹果|iphone|ipad|mac\b/i],
  ["Samsung", /\bsamsung\b|三星/i],
  ["Samsung Display", /三星显示|samsung display/i],
  ["Google", /\bgoogle\b|deepmind/i],
  ["Meta", /\bmeta\b/i],
  ["Amazon", /\bamazon\b|aws\b/i],
  ["Microsoft", /\bmicrosoft\b|azure\b/i],
  ["NVIDIA", /\bnvidia\b|blackwell|cuda|geforce/i],
  ["AMD", /\bamd\b|epyc|radeon/i],
  ["Intel", /\bintel\b|xeon/i],
  ["Qualcomm", /\bqualcomm\b|snapdragon/i],
  ["ByteDance", /\bbytedance\b|字节跳动/i],
  ["China Mobile", /china mobile|中国移动/i],
  ["Transcend", /\btranscend\b|创见/i],
  ["STMicroelectronics", /stmicroelectronics|意法半导体/i],
  ["Unisoc", /\bunisoc\b|紫光展锐/i],
  ["vivo", /\bvivo\b/i],
  ["Nothing", /\bnothing phone\b|\bnothing\b/i],
  ["MediaTek", /\bmediatek\b/i],
  ["Broadcom", /\bbroadcom\b/i],
  ["Marvell", /\bmarvell\b/i],
  ["Corning", /\bcorning\b|康宁/i],
  ["TSMC", /\btsmc\b|taiwan semiconductor/i],
  ["SK hynix", /\bsk hynix\b|hynix/i],
  ["Micron", /\bmicron\b/i],
  ["Supermicro", /\bsupermicro\b/i],
  ["Dell", /\bdell\b/i],
  ["HPE", /\bhpe\b|hewlett packard enterprise/i],
  ["Vertiv", /\bvertiv\b/i],
  ["Schneider Electric", /\bschneider electric\b/i],
  ["Eaton", /\beaton\b/i],
  ["Delta Electronics", /\bdelta electronics\b/i],
  ["Foxconn", /\bfoxconn\b|hon hai|富士康|鸿海/i],
  ["Quanta", /\bquanta\b|广达/i],
  ["Wiwynn", /\bwiwynn\b|纬颖/i],
  ["Wistron", /\bwistron\b|纬创/i],
  ["Inventec", /\binventec\b|英业达/i],
  ["Pegatron", /\bpegatron\b|和硕/i],
  ["Compal", /\bcompal\b|仁宝/i],
  ["Jabil", /\bjabil\b|捷普/i],
  ["BYD Electronic", /byd electronic|比亚迪电子/i],
  ["Goertek", /goertek|歌尔/i],
  ["AAC Technologies", /aac technologies|瑞声/i],
  ["Sunny Optical", /sunny optical|舜宇/i],
  ["Lens Technology", /lens technology|蓝思/i],
  ["Luxshare", /\bluxshare\b|立讯/i]
];

function decodeHtml(value = "") {
  return value
    .replaceAll("<![CDATA[", "")
    .replaceAll("]]>", "")
    .replace(/<[^>]*>/g, " ")
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", "\"")
    .replaceAll("&nbsp;", " ")
    .replaceAll("&ndash;", "–")
    .replaceAll("&mdash;", "—")
    .replaceAll("&lsquo;", "‘")
    .replaceAll("&rsquo;", "’")
    .replaceAll("&ldquo;", "“")
    .replaceAll("&rdquo;", "”")
    .replaceAll("&trade;", "™")
    .replaceAll("&oslash;", "ø")
    .replaceAll("&#39;", "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/\s+/g, " ")
    .trim();
}

function toDateString(value) {
  const dateOnlyMatch = String(value || "").trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (dateOnlyMatch) {
    const [, month, day, year] = dateOnlyMatch;
    return `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  return date.toISOString().slice(0, 10);
}

function daysBetweenDates(asOfDate, itemDate) {
  const asOf = new Date(`${asOfDate}T00:00:00`);
  const date = new Date(`${itemDate}T00:00:00`);
  if (Number.isNaN(asOf.getTime()) || Number.isNaN(date.getTime())) {
    return Number.POSITIVE_INFINITY;
  }
  return Math.floor((asOf - date) / 86400000);
}

function isRecentEnough(dateString, maxAgeDays = 45) {
  const diff = daysBetweenDates(collectionAsOfDate, dateString);
  return diff >= 0 && diff <= maxAgeDays;
}

function createId(parts) {
  return parts
    .join("_")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 96);
}

function normalizeTitle(title = "") {
  return canonicalNewsTitle(decodeHtml(title))
    .toLowerCase()
    .replace(/\b(exclusive|breaking|update|analysis)\b/g, "")
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function scoreText(value, rules) {
  return rules.reduce((score, [pattern, weight]) => score + (pattern.test(value) ? weight : 0), 0);
}

function classifyText(text, sourceId = "") {
  const value = text.toLowerCase();
  if (sourceId === "sec_edgar" || /\b(10-k|10-q|8-k)\b|earnings|revenue|quarterly results|annual report|capex|capital expenditure|guidance/.test(value)) {
    return "财报";
  }
  if (/partnership|collaboration|agreement|acquisition|appoints|joins|stockholder meeting|annual meeting/.test(value)) {
    return "公司动态";
  }
  if (/gpu|server|rack|data center|datacenter|networking|hbm|memory|supply|cooling|power|nvl|dgx|blackwell|inference/.test(value)) {
    return "供应链";
  }
  return "产品";
}

function inferIndustry(text, fallback = "数据中心硬件") {
  const value = text.toLowerCase();

  if (/stockholder meeting|annual meeting|shareholder meeting/.test(value)) {
    return "财报/产业信号";
  }
  if (/服务器|数据中心|ai服务器|集采|机柜|液冷|算力基础设施|\bdata cent(?:er|re)\b|\bdatacenter\b|\bhpc\b|supercomputer|supercomputing|gpu rack|ai rack|server rack|full[- ]rack|cpu rack|\b(?:4[0-9]|5[0-9])u\s+racks?\b|liquid-cooled rack|factory-built data cent(?:er|re)|poweredge|rack-scale|rack scale|jalapeño|jalapeno|inference processor|inferencing accelerator|dragonfly data center|computex.*rack|diamond cooling/.test(value)) {
    return "数据中心硬件";
  }
  if (/折叠.*iphone|iphone|苹果|oled|三星显示|代工|印度|越南|供应链/.test(value)) {
    return "3C 产品";
  }

  const dataCenterScore = scoreText(value, [
    [/data center|datacenter|数据中心|ai infrastructure|cloud|server|服务器|rack|机柜|nvl|dgx|blackwell|inference|training/, 3],
    [/gpu|accelerated computing|confidential computing|networking|ethernet|infiniband/, 2],
    [/power|电源|cooling|散热|liquid|液冷|cluster|集采/, 1]
  ]);
  const componentScore = scoreText(value, [
    [/hbm|dram|memory|soc|cpu|chip|semiconductor|foundry|packaging|wafer/, 3],
    [/gpu|processor|silicon|interconnect/, 2]
  ]);
  const consumerScore = scoreText(value, [
    [/iphone|ipad|mac|smartphone|mobile|android|wearable|xr|ar|geforce now|gaming/, 3],
    [/\bpc\b|rtx|snapdragon|laptop/, 2]
  ]);

  if (dataCenterScore >= Math.max(componentScore, consumerScore) && dataCenterScore >= 3) {
    return "数据中心硬件";
  }
  if (componentScore >= Math.max(dataCenterScore, consumerScore) && componentScore >= 3) {
    return "核心零部件";
  }
  if (consumerScore >= 3) {
    return "3C 产品";
  }
  if (/server|rack|data center|datacenter|networking|ethernet|infiniband|cooling|power/.test(value)) {
    return "数据中心硬件";
  }
  return fallback;
}

function hasExplicitLuxshareImpactChain(value = "") {
  return directLuxshareChainSignal.test(value) ||
    memoryComponentSignal.test(value) && supplyCostImpactSignal.test(value) ||
    hasCustomerMove(value) && customerProductChainSignal.test(value) ||
    hasCompetitorMove(value) && customerProductChainSignal.test(value) ||
    manufacturingPolicyImpactSignal.test(value);
}

function isAdjacentDataCenterComponentWithoutDirectLanding(value = "") {
  return adjacentDataCenterComponentSignal.test(value) &&
    !/\bhbm\b/i.test(value) &&
    !adjacentComponentBusinessLandingSignal.test(value) &&
    !systemLevelDataCenterArchitectureSignal.test(value);
}

function isOrdinaryConsumerProductWithoutIncrement(value = "") {
  const hasEnterpriseOrIndustrialContext = /\b(?:data center|datacenter|server|rack|enterprise|industrial|automotive|ai accelerator)\b|数据中心|服务器|机柜|企业级|工业|汽车|AI\s*加速器/i.test(value);
  return consumerProductSignal.test(value) &&
    routineConsumerProductUpdateSignal.test(value) &&
    !consumerProductBusinessIncrementSignal.test(value) &&
    !componentBusinessImpactSignal.test(value) &&
    !hasEnterpriseOrIndustrialContext;
}

function isOrdinaryConsumerHardwareWithoutIncrement(value = "") {
  const evidenceText = value.replace(edgeAiModuleGenericFallbackSignal, "");
  return (
    consumerHardwareProductSignal.test(evidenceText) ||
    consumerPcCoolingContextSignal.test(evidenceText) ||
    consumerGpuRetailContextSignal.test(evidenceText)
  ) &&
    consumerRetailActivitySignal.test(evidenceText) &&
    !consumerHardwareIndustryLandingSignal.test(evidenceText);
}

function isPureSoftwarePromotionWithoutHardwareLanding(value = "") {
  const evidenceText = value.replace(edgeAiModuleGenericFallbackSignal, "");
  return softwareProductSignal.test(evidenceText) &&
    softwarePromotionTermsSignal.test(evidenceText) &&
    !softwareHardwareBusinessLandingSignal.test(evidenceText);
}

function hasConfirmedIndustrialValidation(value = "") {
  return formalConfirmationSignal.test(value) &&
    (industrialValidationSignal.test(value) || quantifiedBreakthroughSignal.test(value));
}

function isIndirectStorageMarketSignal(value = "") {
  return storageMarketOutlookSignal.test(value) && !storageDownstreamImpactSignal.test(value);
}

function isIndirectUpstreamMaterialSignal(value = "") {
  return upstreamManufacturingMaterialSignal.test(value) &&
    upstreamMaterialMarketChangeSignal.test(value) &&
    !explicitMaterialTransmissionSignal.test(value) &&
    !materialProductImpactSignal.test(value);
}

function isCompanyProjectWithoutLuxshareImpact(value = "") {
  return companyProjectSupportSignal.test(value) && !explicitDataCenterDemandImpactSignal.test(value);
}

function isScaleSignalWithoutBusinessImpact(value = "") {
  return nationalScaleProjectSignal.test(value) && !nationalProjectHardwareLandingSignal.test(value) ||
    adjacentMaterialProductionSignal.test(value) && !adjacentMaterialValidationSignal.test(value) && !quantifiedBreakthroughSignal.test(value) ||
    largeComponentContractSignal.test(value) && !componentContractImpactSignal.test(value);
}

function getPatternEvidence(pattern, value = "") {
  return String(value).match(pattern)?.[0]?.replace(/\s+/g, " ").trim() || "";
}

function cleanEventEvidenceText(value = "") {
  return String(value)
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;|&#34;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function getPatternEvidenceContexts(patterns = [], value = "") {
  const source = cleanEventEvidenceText(value);
  const contexts = [];
  for (const pattern of patterns.filter(Boolean)) {
    const flags = [...new Set(`${pattern.flags}g`.split(""))].join("");
    const matcher = new RegExp(pattern.source, flags);
    let match;
    while ((match = matcher.exec(source)) && contexts.length < 12) {
      const start = Math.max(0, match.index - 180);
      const end = Math.min(source.length, match.index + match[0].length + 320);
      contexts.push({
        actionEvidence: match[0].replace(/\s+/g, " ").trim(),
        eventEvidenceText: source.slice(start, end).replace(/\s+/g, " ").trim()
      });
      if (match[0].length === 0) {
        matcher.lastIndex += 1;
      }
    }
  }
  return contexts;
}

function scoreEventEvidenceContext(context = {}) {
  const value = context.eventEvidenceText || "";
  return (
    Number(eventNegationSignal.test(value)) * 100 +
    Number(eventPreparationValidationSignal.test(value)) * 80 +
    Number(eventConfirmedFutureSignal.test(value)) * 60 +
    Number(eventOccurredSignal.test(value)) * 40 +
    Number(eventRumorSignal.test(value)) * 20 +
    Number(formalEventConfirmationSignal.test(value)) * 10 +
    Math.min(value.length, 500) / 1000
  );
}

function getEventEvidence(patterns = [], value = "") {
  return getPatternEvidenceContexts(patterns, value)
    .sort((left, right) => scoreEventEvidenceContext(right) - scoreEventEvidenceContext(left))[0] || {
      actionEvidence: "",
      eventEvidenceText: ""
    };
}

function inferEventStage(eventType = "", eventEvidenceText = "", actionEvidence = "") {
  const evidence = `${actionEvidence} ${eventEvidenceText}`.trim();
  if (!eventType || !evidence || eventNegationSignal.test(evidence)) {
    return "unknown";
  }
  if (eventPreparationValidationSignal.test(evidence)) {
    return "preparation_validation";
  }
  if (
    /\b(?:now|currently)\s+(?:runs?|operates?|ships?|deploys?|uses?)\b|\b(?:pulls? the plug on|abandons?|discontinues? development of)\b|已(?:开始|启动|完成|进入|部署|采用|签署|获得|投产|量产|出货|扩产)|现已/i.test(actionEvidence) ||
    eventType === "manufacturing_milestone" && /\b(?:(?:has begun|begins?|currently underway)\b.{0,80}\b(?:installing|installation|tool move-in|construction)|(?:installing|installation|tool move-in|construction)\b.{0,80}\b(?:has begun|begins?|is|are)?\s*(?:now\s+)?(?:underway|in progress))\b|开始.{0,32}(?:安装|建设)|正在.{0,32}(?:安装|建设)/i.test(evidence)
  ) {
    return "occurred";
  }
  if (eventConfirmedFutureSignal.test(evidence)) {
    return "confirmed_future";
  }
  if (eventOccurredSignal.test(evidence)) {
    return "occurred";
  }
  if ([
    "price_change",
    "supply_demand_change",
    "technology_route_change",
    "standard_release",
    "competitive_change",
    "risk_event",
    "sourcing_change",
    "system_architecture_change"
  ].includes(eventType)) {
    return "occurred";
  }
  return "unknown";
}

function inferEvidenceConfidence(article = {}, eventEvidenceText = "") {
  if (!eventEvidenceText) {
    return "unknown";
  }
  const confidenceText = `${article.title || ""} ${eventEvidenceText}`;
  if (officialEventSourceIds.has(article.sourceId) || formalEventConfirmationSignal.test(confidenceText)) {
    return "official";
  }
  if (eventRumorSignal.test(confidenceText)) {
    return "rumor";
  }
  if (attributedEventReportSignal.test(confidenceText) || article.sourceId) {
    return "attributed_report";
  }
  return "unknown";
}

function hasSufficientConfirmedFutureEvidence(decision = {}, evidenceText = "") {
  if (decision.eventStage !== "confirmed_future") {
    return false;
  }
  const hasReliableConfirmation = decision.evidenceConfidence === "official" ||
    (decision.evidenceConfidence === "attributed_report" && formalEventConfirmationSignal.test(decision.eventEvidenceText));
  return hasReliableConfirmation && futurePlanSubstanceSignal.test(`${decision.eventEvidenceText} ${evidenceText}`);
}

function makeDefaultFeedIncrementDecision({
  detectedIncrementType = "",
  detectedIncrementEvidence = "",
  eventType = "",
  eventStage = "unknown",
  evidenceConfidence = "unknown",
  eventEvidenceText = "",
  qualifiesDefaultFeedIncrement = false
} = {}) {
  return {
    detectedIncrementType,
    detectedIncrementEvidence,
    eventType,
    eventStage,
    evidenceConfidence,
    eventEvidenceText,
    qualifiesDefaultFeedIncrement,
    defaultHideReason: ""
  };
}

function makeEventDecision(article, evidenceText, rule) {
  const evidence = getEventEvidence([rule.action, rule.alternateAction], rule.evidence || evidenceText);
  const eventStage = inferEventStage(rule.eventType, evidence.eventEvidenceText, evidence.actionEvidence);
  const evidenceConfidence = inferEvidenceConfidence(article, evidence.eventEvidenceText);
  const decision = makeDefaultFeedIncrementDecision({
    detectedIncrementType: rule.type,
    detectedIncrementEvidence: evidence.actionEvidence,
    eventType: rule.eventType,
    eventStage,
    evidenceConfidence,
    eventEvidenceText: evidence.eventEvidenceText
  });
  const occurredAndCredible = eventStage === "occurred" && evidenceConfidence !== "rumor";
  decision.qualifiesDefaultFeedIncrement = occurredAndCredible || hasSufficientConfirmedFutureEvidence(decision, evidenceText);
  return decision;
}

function getDefaultFeedIncrementDecision(article = {}, rawText = "") {
  // Use source evidence only. Generated summaries and briefing labels must not create homepage eligibility.
  const headlineText = [
    article.title,
    article.titleZh,
    article.titleEn
  ].filter(Boolean).join(" ");
  const evidenceText = [
    headlineText,
    rawText
  ].filter(Boolean).join(" ");
  const isStaticMarketShareDescription = /\b(?:continues?|remains?|retains?|holds?)\b.{0,50}\bmarket share (?:lead|leadership)|\bmarket share (?:lead|leader|leadership|ranking)\b|(?:继续|保持|稳居).{0,30}市场份额(?:领先|首位)|市场份额排名/i.test(headlineText);
  const hasMaterialShareChange = /\b(?:overtakes?|surpasses?|loses? market share|gains? market share|market share (?:rose|fell|increased|declined))\b|超越|反超|市场份额上升|市场份额下降|份额大幅变化/i.test(headlineText);
  if (isStaticMarketShareDescription && !hasMaterialShareChange) {
    return makeDefaultFeedIncrementDecision({});
  }

  const contextualRules = [
    {
      type: "商业可用性",
      eventType: "commercial_availability",
      action: enterpriseHardwareCommercializationSignal,
      evidence: evidenceText,
      matches: enterpriseHardwareInfrastructureContextSignal.test(headlineText) && !softwareCommercializationContextSignal.test(headlineText)
    },
    {
      type: "产能扩张",
      eventType: "capacity_expansion",
      action: capacityExpansionActionSignal,
      evidence: evidenceText,
      matches: industrialCapacityContextSignal.test(evidenceText)
    },
    {
      type: "客户首次采用或外部商业化",
      eventType: "customer_adoption",
      action: externalCustomerDeploymentSignal,
      evidence: evidenceText,
      matches: deployedHardwarePlatformSignal.test(evidenceText)
    },
    {
      type: "技术路线变化",
      eventType: "technology_route_change",
      action: hardwareRoadmapTerminationSignal,
      evidence: evidenceText,
      matches: establishedHardwareRouteSignal.test(evidenceText) && !gameContentSignal.test(evidenceText)
    },
    {
      type: "制造阶段里程碑",
      eventType: "manufacturing_milestone",
      action: manufacturingStageAdvanceSignal,
      evidence: evidenceText,
      matches: manufacturingFacilityContextSignal.test(evidenceText)
    },
    {
      type: "采购约束或供应链替代",
      eventType: "sourcing_change",
      action: constrainedSourcingChangeSignal,
      alternateAction: exclusionaryEquipmentSourcingSignal,
      evidence: evidenceText,
      matches: supplyConstraintContextSignal.test(evidenceText)
    },
    {
      type: "系统级架构变化",
      eventType: "system_architecture_change",
      action: quantifiedSystemMetricSignal,
      evidence: headlineText,
      matches: systemLevelInfrastructureSignal.test(headlineText) && directSystemArchitectureChangeSignal.test(headlineText)
    }
  ];

  for (const rule of contextualRules) {
    if (!rule.matches) {
      continue;
    }
    const actionEvidence = getPatternEvidence(rule.action, rule.evidence) || getPatternEvidence(rule.alternateAction, rule.evidence);
    if (actionEvidence) {
      return makeEventDecision(article, evidenceText, rule);
    }
  }

  const genericRule = defaultFeedIncrementRules.find(([, , pattern]) => pattern.test(evidenceText));
  return genericRule
    ? makeEventDecision(article, evidenceText, {
      type: genericRule[0],
      eventType: genericRule[1],
      action: genericRule[2],
      evidence: evidenceText
    })
    : makeDefaultFeedIncrementDecision({});
}

function isDefaultFeedScoreEligible(article = {}, incrementDecision = {}) {
  if (article.relevance === "高") {
    return article.importance === "高" || article.importance === "中";
  }
  if (article.relevance !== "中") {
    return false;
  }
  if (article.importance === "高") {
    return true;
  }
  return article.importance === "中" && incrementDecision.qualifiesDefaultFeedIncrement === true;
}

function inferImportance(text, form, article = {}, relevance = article.relevance || inferRelevance(text, article)) {
  const value = String(text || "").toLowerCase();
  if (
    relevance === "低" ||
    isLowManagementValue(value) ||
    isMatureTechnicalExplainer(article, value) ||
    isOrdinaryConsumerProductWithoutIncrement(value) ||
    isOrdinaryConsumerHardwareWithoutIncrement(value) ||
    isPureSoftwarePromotionWithoutHardwareLanding(value)
  ) {
    return "低";
  }

  if (isCompanyProjectWithoutLuxshareImpact(value)) {
    return "低";
  }

  if (isIndirectStorageMarketSignal(value)) {
    return "中";
  }

  if (isIndirectUpstreamMaterialSignal(value)) {
    return "中";
  }

  if (dataCenterSecurityOrGeopoliticalSignal.test(value) && !explicitHardwareBusinessConsequenceSignal.test(value)) {
    return "低";
  }

  if (isScaleSignalWithoutBusinessImpact(value)) {
    return "中";
  }

  if (isAdjacentDataCenterComponentWithoutDirectLanding(value)) {
    return "中";
  }

  if (unconfirmedInformationSignal.test(value) && !hasConfirmedIndustrialValidation(value)) {
    return "中";
  }

  if (routineAppleProductionRampSignal.test(value) && !majorOrderSignal.test(value) && !majorCapacityAllocationSignal.test(value)) {
    return "中";
  }

  const hasExplicitImpactChain = hasExplicitLuxshareImpactChain(value);
  const hasHighManagementSignal =
    significantPriceSupplySignal.test(value) ||
    majorCapacityAllocationSignal.test(value) && hasExplicitImpactChain ||
    majorOrderSignal.test(value) && hasExplicitImpactChain ||
    quantifiedCapitalExpansionSignal.test(value) && hasExplicitImpactChain ||
    technologyProductionSignal.test(value) && (directLuxshareChainSignal.test(value) || adjacentMaterialValidationSignal.test(value)) ||
    scaledCustomerChangeSignal.test(value) && hasExplicitImpactChain ||
    quantifiedBreakthroughSignal.test(value) && hasMeaningfulTechnologyIncrement(value) ||
    capitalAllocationSignal.test(value) && quantifiedScaleSignal.test(value) && hasExplicitImpactChain ||
    quantifiedScaleSignal.test(value) && materialBusinessActionSignal.test(value) && hasExplicitImpactChain ||
    (directLuxshareChainSignal.test(value) && /\b(?:enters? mass production|starts? mass production|volume production|mass deployment)\b|进入量产|开始量产|批量生产|规模部署/i.test(value));

  if (hasHighManagementSignal) {
    return "高";
  }

  if (
    materialBusinessActionSignal.test(value) ||
    customerActionSignal.test(value) ||
    competitorActionSignal.test(value) ||
    technologyIncrementSignal.test(value) ||
    supplyCostImpactSignal.test(value) ||
    briefingValueRules.some(([, pattern]) => pattern.test(value))
  ) {
    return "中";
  }

  return "低";
}

function getRecencyScore(dateString) {
  const ageDays = daysBetweenDates(collectionAsOfDate, dateString);
  if (!Number.isFinite(ageDays)) return 0.5;
  if (ageDays <= 1) return 5;
  if (ageDays <= 3) return 3;
  if (ageDays <= 7) return 1;
  return -2;
}

function sourceWeightFor(article = {}) {
  return sourceWeights[article.sourceId] || 2;
}

function getLuxshareImpactScore(text, form = "", article = {}) {
  const relevance = inferRelevance(text, article);
  return relevance === "高" ? 20 : relevance === "中" ? 10 : 0;
}

function isLowManagementValue(value) {
  return gameContentSignal.test(value) || /technical paper roundup|research bits|paper roundup|survey|academic paper|university|et al\.?|fault injection|timing analysis|radiation hydrodynamic|lithography defect|vision-language models|conference agenda|magazine|podcast|webinar|mini pc|playstation|console|游戏|手游|geforce now|summer sale|swift package index|软件包|开发者工具|应用商店|diffusiongemma|local ai|sovereign ai|keynote coverage|tape out|tapes out|laptop|macbook|xps|kvm|mid-tower|atx case|gpu-z|exceria|raptor lake|undersea cable|portable|enclosure|drivers?|whql|arc gpu|deepseek|entity list|rtx remix|pubg|ace ai|gas turbines|naacp|lawsuit|robots? that taught themselves|fab roadmap examined|built-in memory|consumer ryzen|memory encryption|rtx spark|consumer pcie|nova lake-s|oc sku|pl2 mode|greenlake|file explorer|windows 11|bionemo|agent toolkit|agent framework|repository-level code evolution|nvidia research|scientific discovery|telecom operations|arc pro.*available|now available.*\$|turns waves into watts|digital twins|scalper|scalpers|bundle|bundles|blowout|anniversary edition|5800x3d|b&h|transfr pro|send unlimited files|lifetime deal|slopfix|ai-generated code|code bloat|software team|messy repositories|防诈骗|被盗怎么办|官方支持文档|国补|免息|自营|优惠|促销|另类营销|下水玩|手机曝光|galaxy z flip|galaxy m|vivo y|nothing phone|智能戒指|iring|galaxy ring|steam machine|ldlc|rx 9060|发电装机容量/.test(value);
}

function evaluateDefaultFeedDecision(article, rawText = "") {
  const value = `${article.title} ${rawText || ""}`.toLowerCase();
  const incrementDecision = getDefaultFeedIncrementDecision(article, rawText);
  const incrementReason = incrementDecision.detectedIncrementType;
  let defaultHideReason = "";
  if (!isDefaultFeedScoreEligible(article, incrementDecision)) {
    if (article.relevance === "中" && article.importance === "中" && incrementReason) {
      if (incrementDecision.evidenceConfidence === "rumor") {
        defaultHideReason = "增量事件未经正式确认";
      } else if (incrementDecision.eventStage === "preparation_validation") {
        defaultHideReason = "增量事件处于前期准备或验证阶段";
      } else if (incrementDecision.eventStage === "confirmed_future") {
        defaultHideReason = "未来计划缺少明确范围、时间表或正式承诺";
      } else if (incrementDecision.eventStage === "unknown") {
        defaultHideReason = "增量事件阶段证据不足";
      } else {
        defaultHideReason = "无实质增量";
      }
    } else {
      defaultHideReason = article.relevance === "中" && article.importance === "中" && !incrementReason
        ? "无实质增量"
        : "relevance/Priority 不符合默认准入";
    }
  } else if (article.lowValueReason || article.safetyReason) {
    defaultHideReason = "safety hidden";
  } else if (isLowManagementValue(value)) {
    defaultHideReason = "低管理价值内容";
  } else if (hasDefaultFeedNegativeSignal(value) && !hasStrongCoreIndustrySignal(value)) {
    defaultHideReason = "默认 feed 负向信号且缺少强产业落点";
  } else if (hasAutomotiveNoiseWithoutLuxshareFit(value)) {
    defaultHideReason = "汽车内容缺少立讯硬件业务落点";
  } else if (hasSoftwareOnlySignal(value)) {
    defaultHideReason = "软件内容缺少硬件业务落点";
  } else if (!hasActionableWeakDefaultFeedException(article, value)) {
    defaultHideReason = "弱信号内容缺少可行动业务落点";
  } else if (hasWeakTopicWithoutLandingSignal(value)) {
    defaultHideReason = "弱主题缺少明确业务落点";
  } else if (shouldHideIthomeByDefault(article, value)) {
    defaultHideReason = "IT之家内容缺少默认 feed 硬信号";
  } else if (article.sourceId === "ithome" && (hasProductLeakWithoutSupplyChainSignal(value) || hasIthomeProductLeakTitleWithoutSupplyChainSignal(article))) {
    defaultHideReason = "产品曝光缺少供应链信号";
  } else if (hasIrrelevantConsumerOrSocialNoise(value)) {
    defaultHideReason = "消费或社会噪音";
  } else if (!["高", "中"].includes(article.relevance) || !["高", "中"].includes(article.importance)) {
    defaultHideReason = "relevance/Priority 不符合默认准入";
  } else if (genericNewsPenalty.test(value)) {
    defaultHideReason = "泛新闻或弱信息";
  } else if (/stockholder meeting|annual meeting|shareholder meeting|geforce now summer sale|membership savings/.test(value)) {
    defaultHideReason = "例行会议或促销信息";
  } else if (article.sourceId === "sec_edgar" && article.topic === "8-K" && !/capex|capital expenditure|data center|datacenter|server|ai|cloud|gpu|financing|acquisition|agreement|customer|order|capacity/.test(value)) {
    defaultHideReason = "SEC filing 缺少具体业务事件";
  } else if (isRawSecFiling(article) && !hasSecFilingHardSignal(value)) {
    defaultHideReason = "SEC 原始 filing 缺少硬信号";
  } else if (article.sourceId === "ithome" && !hasCoreIndustrySignal(value)) {
    defaultHideReason = "IT之家内容缺少核心产业信号";
  }
  return {
    ...incrementDecision,
    defaultHideReason,
    showByDefault: !defaultHideReason
  };
}

function getLowValueReason(article, rawText) {
  const value = `${article.title} ${rawText || ""}`.toLowerCase();
  if (isPureSoftwarePromotionWithoutHardwareLanding(value)) {
    return "纯软件、IDE 或个人开发者促销缺少硬件需求和企业采购落点";
  }
  if (isOrdinaryConsumerHardwareWithoutIncrement(value)) {
    return "普通消费硬件新品、零售价格或参数信息缺少产业链增量";
  }
  if (isLowManagementValue(value)) {
    return "技术论文或研究合集，管理层决策价值低";
  }
  if (gameContentSignal.test(value)) {
    return "游戏内容或游戏工作室动态，不属于管理层硬件产业链简报";
  }
  if (/stockholder meeting|annual meeting|shareholder meeting/.test(value)) {
    return "股东会日程，对业务经营影响低";
  }
  if (/mini pc|playstation|console|geforce now|gaming/.test(value)) {
    return "消费硬件或娱乐内容，对立讯管理层当前决策价值低";
  }
  if (/diffusiongemma|local ai|sovereign ai/.test(value)) {
    return "单点模型或软件优化，对订单、产能和硬件链条影响不直接";
  }
  if (/keynote coverage|tape out|tapes out|laptop|macbook|xps|kvm|mid-tower|atx case|gpu-z|exceria|raptor lake|undersea cable|portable|enclosure|drivers?|whql|arc gpu|deepseek|entity list|rtx remix|pubg|ace ai|gas turbines|naacp|lawsuit|robots? that taught themselves|fab roadmap examined|built-in memory|consumer ryzen|memory encryption|rtx spark|consumer pcie|nova lake-s|oc sku|pl2 mode|greenlake/.test(value)) {
    return "泛产品或发布会信息，尚未形成明确订单、产能或供应链变化";
  }
  if (/robotaxi/.test(value)) {
    return "车载应用离当前 3C/机柜链条较远";
  }
  return "";
}

function hasMeaningfulTechnologyIncrement(value = "") {
  return technologyIncrementSignal.test(value) && (
    directLuxshareChainSignal.test(value) ||
    customerProductChainSignal.test(value) ||
    hasCoreIndustrySignal(value)
  );
}

function isMatureTechnicalExplainer(article = {}, value = "") {
  const title = article.title || article.titleEn || article.titleZh || "";
  const isExplainer = technicalExplainerSignal.test(value) || matureTechnicalExplainerTitleSignal.test(title);
  const genericUnattributedAction = /\b(?:companies|organizations|businesses|enterprises|customers)(?:\s+around the world)?\s+(?:are\s+)?(?:building|deploying|adopting|using)\b/i.test(value);
  const hasIndustrialAction = (
    customerActionSignal.test(value) ||
    competitorActionSignal.test(value)
  ) && (
    directLuxshareChainSignal.test(value) ||
    customerProductChainSignal.test(value) ||
    hasCoreIndustrySignal(value)
  ) && !genericUnattributedAction;
  return isExplainer &&
    !explicitTechnicalNewsIncrementSignal.test(value) &&
    !formalStandardIncrementSignal.test(value) &&
    !hasIndustrialAction;
}

function inferRelevance(text = "", article = {}) {
  const value = String(text).toLowerCase();
  if (
    isLowManagementValue(value) ||
    isRawSecFiling(article) && !hasSecFilingHardSignal(value) ||
    hasDefaultFeedNegativeSignal(value) && !hasStrongCoreIndustrySignal(value) ||
    hasAutomotiveNoiseWithoutLuxshareFit(value) ||
    hasSoftwareOnlySignal(value) ||
    hasProductLeakWithoutSupplyChainSignal(value) ||
    hasIthomeProductLeakTitleWithoutSupplyChainSignal(article) ||
    hasIrrelevantConsumerOrSocialNoise(value) ||
    isOrdinaryConsumerProductWithoutIncrement(value) ||
    isOrdinaryConsumerHardwareWithoutIncrement(value) ||
    isPureSoftwarePromotionWithoutHardwareLanding(value)
  ) {
    return "低";
  }

  if (isCompanyProjectWithoutLuxshareImpact(value)) {
    return "低";
  }

  if (isIndirectStorageMarketSignal(value)) {
    return "中";
  }

  if (isIndirectUpstreamMaterialSignal(value)) {
    return "中";
  }

  if (dataCenterSecurityOrGeopoliticalSignal.test(value) && !explicitHardwareBusinessConsequenceSignal.test(value)) {
    return "低";
  }

  if (isScaleSignalWithoutBusinessImpact(value)) {
    return "中";
  }

  if (isAdjacentDataCenterComponentWithoutDirectLanding(value)) {
    return "中";
  }

  const hasDirectChain = directLuxshareChainSignal.test(value);
  const hasCustomerProductChain = customerProductChainSignal.test(value);
  const hasCustomerAction = hasCustomerMove(value);
  const hasCompetitorAction = hasCompetitorMove(value);
  const hasBusinessAction = materialBusinessActionSignal.test(value) || supplyCostImpactSignal.test(value);
  const hasTechnologyIncrement = hasMeaningfulTechnologyIncrement(value);
  const explicitlyNamesLuxshare = topicUniverse.luxshareEcosystem.test(value);

  if (
    explicitlyNamesLuxshare ||
    hasDirectChain && (hasBusinessAction || hasTechnologyIncrement) ||
    memoryComponentSignal.test(value) && supplyCostImpactSignal.test(value) ||
    hasCustomerAction && hasCustomerProductChain ||
    hasCompetitorAction && hasCustomerProductChain
  ) {
    return "高";
  }

  if (
    hasDirectChain ||
    hasCustomerProductChain ||
    hasCustomerAction ||
    hasCompetitorAction ||
    hasTechnologyIncrement ||
    manufacturingPolicyImpactSignal.test(value) ||
    hasCoreIndustrySignal(value)
  ) {
    return "中";
  }

  return "低";
}

function conciseText(value = "", maxLength = 180) {
  const text = decodeHtml(value)
    .replace(/<[^>]+>/g, " ")
    .replace(/\[[^\]]+\]/g, "")
    .replace(/\s+/g, " ")
    .trim();

  const safeText = trimToCompleteSentence(text, maxLength);
  return safeText;
}

function hasIncompleteEnding(value = "") {
  if (/(?:\.\.\.|…)[”"']?$/.test(value.trim())) {
    return true;
  }
  const text = value.trim().replace(/[。！？；.!?]+$/u, "").trim();
  return /(?:包括|其中|以及|而|与|和|在|向|投|非|Br|iPhone|\d+)$/u.test(text);
}

function hasBrokenChineseSummaryStart(value = "") {
  return /^(?:数据显示[，,]?\s*其中|报告称[，,]?\s*其中|，?其中|并且?|以及|同时|此外|另外|该|其|这也|这意味着)/u.test(value.trim());
}

const protectedSentenceDot = "\uE000";

function protectEnglishSentenceDots(value = "") {
  return value
    .replace(/(\d)\.(\d)/g, `$1${protectedSentenceDot}$2`)
    .replace(/\bU\.S\./g, `U${protectedSentenceDot}S${protectedSentenceDot}`)
    .replace(/\b(?:Co|Inc|Ltd|Corp|Dr|Mr|Ms|St)\./g, (match) => match.replace(".", protectedSentenceDot))
    .replace(/\b(Wi-Fi)\s+(\d)/gi, `$1 ${protectedSentenceDot}$2`);
}

function unprotectEnglishSentenceDots(value = "") {
  return value.replaceAll(protectedSentenceDot, ".");
}

function hasBrokenEnglishSummaryStart(value = "") {
  const text = value.trim();
  return (/(?:^\d+\s*nm\b|^\d+\s*(?:gb\/s|tb\/s|mb\/s)\b|^nm node\b|^according to\b|^reports from\b|^recent reports from\b)/i.test(text) || /^[a-z][a-z]+(?:\s+[a-z][a-z]+){0,3}\b/.test(text)) &&
    !/^(?:this|the|a|an|at|inside|intel|amd|nvidia|samsung|apple|sk hynix|asrock|jetcool|bytedance|goertek|infineon|ase|microsoft)\b/i.test(text) &&
    !/^[A-Z][\p{L}\p{N}&.'’\-]*(?:\s+[A-Z][\p{L}\p{N}&.'’\-]*){0,4}\s+(?:announced|introduced|launched|expanded|qualified|deployed|is|are|has|have|will|plans?|expects?|targets?|supplies|manufactures|produces|ships|samples)\b/u.test(text);
}

function trimToCompleteSentence(value = "", maxLength = 180) {
  const text = value.trim();
  if (!text) {
    return "";
  }

  const isChineseText = hasChinese(text);
  const sentenceSource = isChineseText ? text : protectEnglishSentenceDots(text);
  const sentencePattern = isChineseText
    ? /[^。！？；]+[。！？；]+/gu
    : /[^.!?]+[.!?]+/gu;
  const matches = Array.from(sentenceSource.matchAll(sentencePattern));
  const completeSentences = matches
    .map((match) => ({
      sentence: unprotectEnglishSentenceDots(match[0].trim()),
      end: match.index + match[0].length
    }))
    .filter(({ sentence, end }) => end <= maxLength && !hasIncompleteEnding(sentence) && !hasBrokenEnglishSummaryStart(sentence) && !(isChineseText && hasBrokenChineseSummaryStart(sentence)));

  if (completeSentences.length) {
    return completeSentences.map(({ sentence }) => sentence).join(" ").trim();
  }

  if (text.length <= maxLength && !hasIncompleteEnding(text) && !hasBrokenEnglishSummaryStart(text) && !(isChineseText && hasBrokenChineseSummaryStart(text))) {
    return text;
  }

  return "";
}

function makeSummary(title, rawText = "") {
  const text = conciseText(rawText.replace(title, ""), 180);
  if (text && text.length > 20 && /[\u4e00-\u9fa5]/.test(text)) {
    return text;
  }
  return inferTitlePoint(title);
}

function cleanSummaryText(value = "") {
  return decodeHtml(value)
    .replace(/<[^>]+>/g, " ")
    .replace(/^(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s+\d{4}\s+Download as PDF\s*/i, "")
    .replace(/\bThe post\b[\s\S]*?\bappeared first on\b[\s\S]*?\.?$/i, "")
    .replace(/\b(Read more|Continue reading)\b[\s\S]*$/i, "")
    .replace(/\[[^\]]+\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function escapeRegex(value = "") {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripCompleteTitlePrefix(title = "", summary = "") {
  const cleanTitle = cleanSummaryText(title);
  const cleanSummary = cleanSummaryText(summary);
  if (!cleanTitle || !cleanSummary) {
    return cleanSummary;
  }

  const exactPattern = new RegExp(`^${escapeRegex(cleanTitle).replace(/\s+/g, "\\s+")}\\s*(?:[:：.。\\-–—|]+\\s*)?`, "iu");
  let stripped = cleanSummary;
  while (exactPattern.test(stripped)) {
    const next = stripped.replace(exactPattern, "").trim();
    if (next === stripped) break;
    stripped = next;
  }
  if (stripped !== cleanSummary) {
    return stripped;
  }

  const lowerTitle = cleanTitle.toLowerCase();
  const lowerSummary = cleanSummary.toLowerCase();
  if (lowerSummary.startsWith(lowerTitle)) {
    return cleanSummary
      .slice(cleanTitle.length)
      .replace(/^\s*[:：.。\-–—|]+\s*/, "")
      .trim();
  }

  return cleanSummary;
}

function normalizeForReplay(value = "") {
  return cleanSummaryText(value)
    .toLowerCase()
    .replace(/^\[news\]\s*/i, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isTitleReplay(title = "", summary = "") {
  const cleanTitle = normalizeForReplay(title);
  const cleanSummary = normalizeForReplay(summary);
  if (!cleanTitle || !cleanSummary) {
    return false;
  }
  if (cleanTitle === cleanSummary) {
    return true;
  }
  if (cleanSummary.startsWith(cleanTitle)) {
    return cleanSummary.slice(cleanTitle.length).trim().length < 48;
  }

  let common = 0;
  const max = Math.min(cleanTitle.length, cleanSummary.length);
  while (common < max && cleanTitle[common] === cleanSummary[common]) {
    common += 1;
  }
  return common >= cleanTitle.length * 0.8 && cleanSummary.slice(common).trim().length < 48;
}

function fallbackSummaryFromTitle(title = "") {
  return "The source did not provide enough attributable summary evidence; open the original article before drawing conclusions.";
}

const factlessGeneratedSummarySignal = /^(?:The source did not provide enough attributable summary evidence|来源未提供足够的可归因摘要证据|This update(?: on )?.*?(?:points to|signals|highlights|reflects|is relevant as|requires source review)|围绕“.*”，这条信息(?:反映|已命中)|这条信息(?:反映|已命中))/i;

function hasFactlessGeneratedSummary(article = {}) {
  return [article.summary, article.summaryZh, article.summaryEn]
    .filter(Boolean)
    .some((value) => factlessGeneratedSummarySignal.test(cleanSummaryText(value)));
}

function templateSummaryFromTitle(title, summary) {
  const cleanedSummary = stripCompleteTitlePrefix(title, summary);
  if (cleanedSummary && !isTitleReplay(title, cleanedSummary)) {
    return cleanedSummary;
  }
  return fallbackSummaryFromTitle(title);
}

function templateSummary(article, summary) {
  if (article.originalLanguage !== "zh") {
    return fallbackSummaryFromTitle(article.title);
  }
  return templateSummaryFromTitle(article.title, summary);
}

function extractRawEnglishSummary(article, rawText = "") {
  const title = decodeHtml(article.title || "").replace(/\s+/g, " ").trim();
  const source = cleanSummaryText(rawText);
  const withoutTitle = stripCompleteTitlePrefix(title, source);
  const factualSummary = selectFactualEvidenceSentences(withoutTitle);
  const summary = factualSummary || conciseText(withoutTitle, 320);
  if (!summary || summary.length < 48) {
    return "";
  }
  if (summary.toLowerCase() === title.toLowerCase()) {
    return "";
  }
  if (isTitleReplay(title, summary)) {
    return "";
  }
  if (hasBrokenEnglishSummaryStart(summary)) {
    return "";
  }
  if (/^(read more|continue reading|click here|subscribe|sign up)\b/i.test(summary)) {
    return "";
  }
  if ((summary.match(/\s+/g) || []).length < 7) {
    return "";
  }
  return summary;
}

function splitCompleteEvidenceSentences(value = "") {
  const text = cleanSummaryText(value);
  const protectedText = protectEnglishSentenceDots(text);
  const seen = new Set();
  return Array.from(protectedText.matchAll(/[^.!?]+[.!?]+/gu))
    .map((match, index) => ({
      index,
      sentence: unprotectEnglishSentenceDots(match[0].trim())
    }))
    .filter(({ sentence }) => {
      const key = normalizeForReplay(sentence);
      if (!key || seen.has(key) || sentence.length < 40 || sentence.length > 520) return false;
      if (/^(?:about |for more information|media contact|forward-looking|©|all rights reserved)/i.test(sentence)) return false;
      if (/^[“”"]/.test(sentence)) return false;
      seen.add(key);
      return !hasBrokenEnglishSummaryStart(sentence) && !hasIncompleteEnding(sentence);
    });
}

function scoreFactualEvidenceSentence(sentence = "") {
  let score = 0;
  if (/\b\d+(?:\.\d+)?\s*(?:%|mw|kw|gw|gb\/s|tb\/s|x|days?|months?|years?|billion|million)\b|[$€£¥]\s*\d/i.test(sentence)) score += 5;
  if (/\b(?:deploy(?:s|ed|ing)?|qualif(?:y|ies|ied)|supply(?:ing|ies|ied)?|manufactur(?:e|es|ed|ing)|invest(?:s|ed|ing|ment)?|expand(?:s|ed|ing)?|partner(?:s|ed|ing)?|adopt(?:s|ed|ing)?|ship(?:s|ped|ping)?|sample(?:s|d|ing)?|produce(?:s|d|ing)?|reduce(?:s|d|ing)?)\b/i.test(sentence)) score += 4;
  if (/\b(?:power|thermal|liquid cooling|liquid-cooled|coolant distribution unit|direct-to-chip|rack|connector|cable|optical|retimer|aec|cxl|semiconductor|advanced packaging|critical materials?|components?|factory|facility|production)\b/i.test(sentence)) score += 4;
  if (/\b(?:customer|supplier|project|site|phase|agreement|commitment|qualification|deployment|capacity)\b/i.test(sentence)) score += 2;
  if (/\b(?:may|might|could|plans?|planned|expected|expects|target(?:s|ed|ing)?|under defined assumptions|modeled|reportedly|rumou?red|unconfirmed)\b/i.test(sentence)) score += 1;
  if (/^[“"]|\b(?:said|according to)\b/i.test(sentence)) score -= 3;
  return score;
}

function selectFactualEvidenceSentences(value = "", maxLength = 1000) {
  const candidates = splitCompleteEvidenceSentences(value)
    .map((item) => ({ ...item, score: scoreFactualEvidenceSentence(item.sentence) }))
    .filter((item) => item.score >= 4)
    .sort((a, b) => b.score - a.score || a.index - b.index);
  const selected = [];
  let length = 0;
  const addCandidate = (item) => {
    if (!item || selected.some((selectedItem) => selectedItem.index === item.index)) return;
    const nextLength = length + (selected.length ? 1 : 0) + item.sentence.length;
    if (nextLength > maxLength) return;
    selected.push(item);
    length = nextLength;
  };
  const coveragePatterns = [
    /(?:\b(?:project|site|phase|campus|customer deployment|commercial deployment)\b.{0,180}\b\d|\b\d.{0,180}\b(?:project|site|phase|campus|customer deployment|commercial deployment)\b)/i,
    /\b(?:prefabricated power|power and thermal|coolant distribution unit|direct-to-chip cooling|critical materials?|advanced packaging)\b/i,
    /\b(?:sampling|samples?|sampled|expected to sample|qualification|qualified|general availability|commercially available|available for deployment|pilot production|risk production|mass production|volume production)\b/i,
    /\b(?:deployment period|deployment cycle|production schedule|time from|days?|weeks?|months?|years?)\b.{0,120}\b(?:to|from|reduce|faster|sooner|by)\b|\b(?:reduce|faster|sooner)\b.{0,120}\b(?:days?|weeks?|months?|years?)\b/i
  ];
  for (const pattern of coveragePatterns) {
    addCandidate(candidates.find((item) => pattern.test(item.sentence)));
  }
  for (const item of candidates) {
    if (selected.length >= 4) break;
    addCandidate(item);
  }
  return selected.sort((a, b) => a.index - b.index).map((item) => item.sentence).join(" ");
}

function inferTitlePoint(title) {
  const value = title.toLowerCase();
  if (/mlperf|benchmark|performance|training/.test(value)) {
    return templateSummaryFromTitle(title, "This benchmark update is relevant as a performance and efficiency signal for GPU platforms, server architecture and data-center deployment economics.");
  }
  if (/memory|dram|nand|hbm|ssd/.test(value)) {
    return templateSummaryFromTitle(title, "This memory update is relevant as a supply, pricing or architecture signal for server memory, HBM, NAND and downstream BOM planning.");
  }
  if (/xr|ar glasses|agents|agentic|physical ai/.test(value)) {
    return templateSummaryFromTitle(title, "This product-platform update should be reviewed for sensor, optics, connector or final-assembly implications before raising its priority.");
  }
  if (/server|data center|rack|switch|network|storage/.test(value)) {
    return templateSummaryFromTitle(title, "This data-center hardware update may affect server architecture, network or storage design and deployment requirements.");
  }
  if (/foundry|process|packaging|chiplet|wafer|semiconductor/.test(value)) {
    return templateSummaryFromTitle(title, "This semiconductor update points to process, packaging or wafer-supply changes that may affect upstream availability and technology roadmaps.");
  }
  if (/power|cooling|liquid|thermal|pdu|busbar/.test(value)) {
    return templateSummaryFromTitle(title, "This power or thermal update is relevant to rack-level integration, cooling modules, power delivery and related component demand.");
  }
  return fallbackSummaryFromTitle(title);
}

function makeWhyItMatters(article) {
  const text = [
    article.title,
    article.summary,
    article.industry,
    article.signalCategory,
    ...article.companies,
    ...article.tags
  ].join(" ").toLowerCase();

  if (/coherent|optical|transceiver|optics|800g|1\.6t/.test(text)) {
    return "对立讯的意义在于高速互连从服务器内部延伸到光链路，需观察光器件产能、客户认证和连接方案是否改变。";
  }
  if (/apple|private cloud compute|iphone|airpods/.test(text)) {
    return "苹果链信号优先看两点：端侧硬件规格是否升级，以及云端 AI 投入是否带来新的服务器和互连需求。";
  }
  if (/印度|india|越南|vietnam/.test(text) && /苹果|apple|代工|工厂|供应链|jabil|捷普|foxconn|富士康|oled|三星显示/.test(text)) {
    return "对立讯来说，这是客户供应链区域化和竞品产能迁移信号，影响印度/越南产能布局、客户审计、订单分配和备选供应商策略。";
  }
  if (/hpe|ai factory|blackwell|nvl|mlperf|agentic ai|graviton|epyc|xeon|diamond rapids/.test(text)) {
    return "这类信息关系到 AI 服务器从单卡采购转向整机柜交付，立讯应关注电源、散热、线束、连接器和组装复杂度变化。";
  }
  if (/cxmt|ymtc|homegrown|china-produced ddr5|chinese memory brands/.test(text)) {
    return "国产存储进入品牌和 OEM 采购后，立讯需要关注客户物料认证、区域供应链配置和出口管制下的替代风险。";
  }
  if (/ssd|nand|dram|hbm|memory|silicon motion|smi/.test(text)) {
    return "存储供给被 AI 数据中心吸走时，会同时影响服务器 BOM 和消费电子备货成本，需看缺货是否传导到客户排产。";
  }
  if (/tsmc|cowos|panel packaging|advanced packaging|foundry|18a/.test(text)) {
    return "先进封装和制程节奏会决定 AI 芯片交付能力，间接影响服务器整机和机柜组件订单能见度。";
  }

  if (article.signalCategory === "财报") {
    return article.topic === "8-K"
      ? "8-K 只有在涉及客户、产能、融资、并购或重大合作时才值得升权；否则只作为背景信息保留。"
      : "10-K/10-Q 要重点抽取资本开支、库存、客户集中度、毛利和风险因素，不能只停留在 filing 本身。";
  }
  if (article.signalCategory === "公司动态") {
    return "公司动态需要判断是否改变客户关系、技术路线或订单归属；没有落到这些变量上就不应放大解读。";
  }
  if (article.industry === "数据中心硬件") {
    return "立讯需要把重点放在整机柜、供电、散热、高速线缆和连接器，而不是只看 GPU 或服务器品牌。";
  }
  if (article.industry === "核心零部件") {
    return "核心零部件信号要落到供给瓶颈、BOM 成本、客户认证和量产节奏上，否则容易变成技术噪音。";
  }
  return "产品信号只有在带来规格升级、备货变化或供应商切换时，才应进入管理层优先阅读。";
}

function summarizeArticle(article, rawText) {
  if (article.sourceId === "sec_edgar") {
    const text = `${article.title || ""} ${rawText || ""}`.toLowerCase();
    if (!hasSecFilingHardSignal(text)) {
      return secFilingAlertSummary(article);
    }
    const company = article.companies[0];
    if (article.topic !== "10-Q") {
      return `${company} ${article.topic} filing contains a business-relevant disclosure signal; review the filing for customer, agreement, capacity, financing or supply-chain implications before promoting conclusions.`;
    }
    if (company === "Apple") {
      return "Apple 10-Q contains a filing-level signal that should be reviewed for inventory, capex, customer demand, gross margin and supply-chain risk before drawing conclusions.";
    }
    if (company === "NVIDIA") {
      return "NVIDIA 10-Q contains a filing-level signal that should be reviewed for data-center revenue, inventory commitments, customer concentration and AI infrastructure supply exposure.";
    }
    if (company === "HPE") {
      return "HPE 10-Q contains a filing-level signal that should be reviewed for AI Factory demand, server-networking backlog, margins and data-center hardware order conversion.";
    }
    if (company === "Qualcomm") {
      return "Qualcomm 10-Q contains a filing-level signal that should be reviewed for handset SoC, AI PC and automotive-chip demand before inferring BOM or stocking changes.";
    }
    return `${company} ${article.topic} contains a filing-level signal; review capex, inventory, order visibility, gross margin and customer-risk disclosures before drawing conclusions.`;
  }

  const rawSummary = extractRawEnglishSummary(article, rawText);
  if (rawSummary) {
    return rawSummary;
  }

  const text = rawText.toLowerCase();
  if (/coherent|optical|transceiver|optics/.test(text)) {
    return templateSummary(article, "Coherent 扩建德州光器件产能，说明 AI 数据中心的瓶颈正在从 GPU 扩散到光互连和高速链路供给。");
  }
  if (/苹果|apple/.test(text) && /印度|india/.test(text) && /网络攻击|泄露|文件|调查|supply chain|供应链/.test(text)) {
    return templateSummary(article, "苹果印度供应链出现数据安全或合规事件，核心不是单次攻击，而是印度制造扩张后供应商治理、文件权限和客户审计压力上升。");
  }
  if (/苹果|apple|iphone/.test(text) && /折叠|foldable|量产|发布/.test(text)) {
    return templateSummary(article, "苹果折叠 iPhone 进入量产窗口，重点不是新品传闻，而是显示、铰链、结构件、连接器和组装良率会提前进入供应商验证。");
  }
  if (/三星显示|samsung display|oled/.test(text) && /苹果|apple|iphone/.test(text) && /越南|vietnam|量产|许可|工厂/.test(text)) {
    return templateSummary(article, "Samsung Display 获苹果折叠 iPhone OLED 量产许可并启动越南产线，说明苹果新形态终端供应链正在提前锁定显示和组装配套。");
  }
  if (/中国移动|移动/.test(text) && /服务器|集采|中标/.test(text)) {
    return templateSummary(article, "中国移动大规模服务器集采反映国内运营商算力基础设施采购仍在放量，需关注服务器整机、线缆、连接器和电源配套的国产供应链机会。");
  }
  if (/鸿海|foxconn|hon hai/.test(text) && /夏普|sharp|战略合作/.test(text)) {
    return templateSummary(article, "鸿海与夏普扩大合作说明头部 EMS 仍在通过显示、AI、EV 等平台扩张能力边界，立讯需要持续跟踪竞品的客户和产能布局。");
  }
  if (/jabil|捷普/.test(text) && /苹果|apple/.test(text) && /ai\s*服务器|ai服务器|服务器|server|印度|india/.test(text)) {
    return templateSummary(article, "Jabil 退出苹果印度工厂后转向印度 AI 服务器制造，说明印度制造正在从手机组装外溢到服务器硬件，EMS 竞争边界会重新划分。");
  }
  if (/供应链周报|苹果印度供应链/.test(text) || (/苹果|apple/.test(text) && /歌尔|蓝思|同异光电|xr|光学/.test(text))) {
    return templateSummary(article, "苹果链周度信息要重点看印度制造、XR 光学、显示和声学零部件的产能迁移，这些会影响立讯的客户份额和区域产能配置。");
  }
  if (/hpe ai factory|ai factory portfolio/.test(text)) {
    return templateSummary(article, "HPE 把 NVIDIA 平台继续包装成 AI Factory 方案，信号不是单机服务器发布，而是企业采购正在转向整套基础设施交付。");
  }
  if (/self-driving networks/.test(text)) {
    return templateSummary(article, "HPE 将园区、边缘和数据中心网络纳入 AI Factory 管理体系，说明 AI 机房交付越来越依赖网络自动化和整柜协同。");
  }
  if (/mlperf|benchmark|agentic ai infrastructure benchmark|blackwell|nvl/.test(text)) {
    return templateSummary(article, fallbackSummaryFromTitle(article.title));
  }
  if (/confidential computing|private cloud compute/.test(text)) {
    return templateSummary(article, "Apple Private Cloud Compute 引入 NVIDIA 机密计算能力，显示苹果 AI 不只发生在端侧，也在形成受控云端算力需求。");
  }
  if (/lg group|physical ai|mobility/.test(text)) {
    return templateSummary(article, "NVIDIA 与 LG 推进 AI Factory 合作，重点在制造、机器人和移动场景的物理 AI 基础设施，而不是普通企业 IT 升级。");
  }
  if (/globalfoundries|open standard|scale up/.test(text)) {
    return templateSummary(article, "GlobalFoundries 支持 AI scale-up 开放标准，反映非 NVIDIA 阵营也在争夺集群互连生态的话语权。");
  }
  if (/retail ssd market has almost disappeared|direct nand supply dries up/.test(text)) {
    return templateSummary(article, "Silicon Motion 指出零售 SSD 被挤压、PC OEM 转向第三方方案，背后是 NAND 供给被数据中心和大客户重新分配。");
  }
  if (/pcie 6\.0 ssd controller|nand shortages/.test(text)) {
    return templateSummary(article, "SMI 把 PCIe 6.0 SSD 控制器与 2027 年 NAND 短缺放在一起，信号是 AI 数据中心正在提前锁定存储供给。");
  }
  if (/cxmt|ymtc|chinese memory brands|homegrown/.test(text)) {
    return templateSummary(article, "中国内存品牌转向 CXMT 和 YMTC，说明国产存储替代正在从政策叙事进入品牌和 PC OEM 采购环节。");
  }
  if (/18a-p|foundry node|diamond rapids/.test(text)) {
    return templateSummary(article, "Intel 18A-P 进入风险生产，核心看 Diamond Rapids 是否按节奏推进，以及服务器平台切换是否带来新一轮配套设计。");
  }
  if (/panel packaging|cowos/.test(text)) {
    return templateSummary(article, "TSMC 表态面板级封装短期不会替代 CoWoS，说明 AI 大芯片供给仍受先进封装产能和良率约束。");
  }
  if (/sp7|epyc venice|lga9324|diamond rapids/.test(text)) {
    return templateSummary(article, "AMD SP7 和 Intel LGA9324-1 插座曝光，说明下一代 AI 服务器平台会带来主板、供电、散热和结构件重新设计。");
  }
  if (/graviton5/.test(text)) {
    return templateSummary(article, "AWS Graviton5 曝光表明云厂商继续自研服务器 CPU，长期会影响服务器主板、供电和整机设计的标准化路径。");
  }
  if (/geforce now|gaming|rtx/.test(text)) {
    return templateSummary(article, "消费端 GPU 或云游戏变化偏产品侧，只有在带来显卡、PC 或终端备货变化时才值得提高优先级。");
  }
  if (/robotaxi|automotive|autonomous vehicle|driving safety/.test(text)) {
    return templateSummary(article, "汽车智能化更多影响车载计算和边缘硬件，对立讯当前 3C 与机柜链条的直接影响较弱。");
  }
  if (/processor|xeon|epyc|graviton|socket|cpu/.test(text)) {
    return templateSummary(article, fallbackSummaryFromTitle(article.title));
  }
  if (/hbm|dram|nand|memory/.test(text)) {
    return templateSummary(article, fallbackSummaryFromTitle(article.title));
  }
  if (/server|rack|switch|network|storage|liquid|cooling|power/.test(text)) {
    return templateSummary(article, fallbackSummaryFromTitle(article.title));
  }
  if (/semiconductor|chiplet|advanced packaging|eda|foundry|wafer/.test(text)) {
    return templateSummary(article, fallbackSummaryFromTitle(article.title));
  }
  return makeSummary(article.title, rawText);
}

function translateChineseTitle(title, article) {
  return title;
}

function translateChineseSummary(summary, article) {
  return summary;
}

function translateChineseWhy(whyItMatters, article) {
  const value = `${article.title} ${article.summary} ${whyItMatters}`.toLowerCase();
  if (/鸿海|foxconn|jabil|捷普|ems|夏普|sharp/.test(value)) {
    return "This is a competitor and EMS capacity signal; track whether it changes customer coverage, geography, or product mix.";
  }
  if (/苹果|apple|iphone|oled|折叠/.test(value)) {
    return "For the Apple chain, the key is whether new device form factors change component specifications, assembly yield, or supplier qualification.";
  }
  if (/服务器|server|机柜|电源|线缆|连接器|数据中心/.test(value)) {
    return "For Luxshare, the focus should be rack integration, power, thermal, high-speed cable, and connector demand rather than only server brands.";
  }
  if (/印度|india|越南|vietnam|供应链|代工|工厂/.test(value)) {
    return "For Luxshare, this affects regional capacity planning, customer audits, order allocation, and backup supplier strategy.";
  }
  return "For Luxshare, track this only if it changes orders, specifications, qualification paths, customer allocation, or supply risk.";
}

function extractTags(text, companies = []) {
  const tagRules = [
    ["AI", /ai|artificial intelligence/i],
    ["GPU", /gpu|blackwell|cuda/i],
    ["Data Center", /data center|datacenter/i],
    ["Server", /server|rack/i],
    ["HBM", /hbm|memory|dram/i],
    ["Networking", /network|ethernet|infiniband/i],
    ["Smartphone", /iphone|smartphone|mobile|android/i],
    ["Filings", /10-k|10-q|8-k|filing/i],
    ["CAPEX", /capex|capital expenditure/i],
    ["Cloud", /cloud|inference/i],
    ["Automotive", /robotaxi|automotive|driving/i],
    ["Gaming", /geforce now|gaming/i],
    ["Packaging", /advanced packaging|chiplet|osat/i],
    ["Storage", /storage|ssd|nand/i],
    ["Power", /power|pdu|busbar|ups/i],
    ["Cooling", /cooling|liquid|cdu/i]
  ];
  const tags = tagRules.filter(([, pattern]) => pattern.test(text)).map(([tag]) => tag);
  return Array.from(new Set([...tags, ...companies.slice(0, 2)])).slice(0, 5);
}

function extractCompanies(text, fallback = []) {
  const companies = companyPatterns.filter(([, pattern]) => pattern.test(text)).map(([company]) => company);
  return Array.from(new Set([...companies, ...fallback])).slice(0, 6);
}

function fallbackChineseSummaryFromTitle(title = "") {
  return "来源未提供足够的可归因摘要证据，请打开原文后再作判断。";
}

function summarizeChineseSource(title, rawText = "") {
  const sourceText = rawText
    .replaceAll(title, "")
    .replace(/^IT之家\s*\d+\s*月\s*\d+\s*日消息[，,]?\s*/, "")
    .trim();
  const cleaned = conciseText(sourceText, 180);
  if (cleaned && hasChinese(cleaned)) {
    return cleaned;
  }
  return fallbackChineseSummaryFromTitle(title);
}

function analyzeArticle(article, rawText, sourceName, summaryEvidence = rawText) {
  const text = `${article.title} ${rawText || ""}`;
  const industryEvidence = `${text} ${summaryEvidence || ""}`;
  article.originalLanguage = article.originalLanguage || (hasChinese(article.title) ? "zh" : "en");
  article.signalCategory = classifyText(text, article.sourceId);
  article.industry = inferIndustry(industryEvidence, article.industry);
  article.sourceWeight = sourceWeightFor(article);
  article.sourceCategory = sourceCategories[article.sourceId] || "discovery";
  article.briefingValue = (
    isOrdinaryConsumerProductWithoutIncrement(text) ||
    isOrdinaryConsumerHardwareWithoutIncrement(text) ||
    isPureSoftwarePromotionWithoutHardwareLanding(text)
  ) ? [] : inferBriefingValue(text);
  article.relevance = inferRelevance(text, article);
  article.impactScore = getLuxshareImpactScore(text, article.topic, article);
  article.importance = inferImportance(text, article.topic, article, article.relevance);
  article.businessDropReason = isMatureTechnicalExplainer(article, text)
    ? "成熟技术科普缺少新路线、新突破、新应用或新事实"
    : "";
  article.summary = article.originalLanguage === "zh" ? summarizeChineseSource(article.title, text) : summarizeArticle(article, summaryEvidence);
  article.whyItMatters = makeWhyItMatters(article);
  article.titleZh = article.originalLanguage === "zh" ? article.title : "";
  article.titleEn = article.originalLanguage === "zh" ? translateChineseTitle(article.title, article) : article.title;
  article.summaryZh = article.originalLanguage === "zh" ? article.summary : "";
  article.summaryEn = article.originalLanguage === "zh" ? translateChineseSummary(article.summary, article) : "";
  article.whyZh = article.originalLanguage === "zh" ? article.whyItMatters : "";
  article.whyEn = article.originalLanguage === "zh" ? translateChineseWhy(article.whyItMatters, article) : "";
  article.tags = extractTags(text, article.companies);
  article._hasSubstantiveSupplyChainEvidence = hasSubstantiveSupplyChainManufacturingEvidence(text);
  article._defaultFeedDecision = evaluateDefaultFeedDecision(article, rawText);
  article.showByDefault = article._defaultFeedDecision.showByDefault;
  return article;
}

function hasChinese(value = "") {
  return /[\u4e00-\u9fa5]/.test(value);
}

async function fetchSourceResponse(url, options) {
  const response = await fetch(url, options);
  if (response.ok) return response;
  // Release unread error bodies while preserving the original HTTP status in diagnostics.
  await response.body?.cancel().catch(() => {});
  throw new Error(`${response.status} ${response.statusText}: ${url}`);
}

async function fetchText(url, headers = {}, { timeoutMs = 0, encoding = "utf-8" } = {}) {
  const response = await fetchSourceResponse(url, { headers, signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined });
  return encoding === "utf-8" ? response.text() : new TextDecoder(encoding).decode(await response.arrayBuffer());
}

async function fetchJson(url, headers = {}) {
  const response = await fetchSourceResponse(url, { headers });
  return response.json();
}

function parseRssItems(xml, sourceId = "") {
  const usePublisherDate = ["kr36_news","technews_tw"].includes(sourceId);
  const publicationDate = value => {
    if (!usePublisherDate) return toDateString(value);
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "" : new Intl.DateTimeFormat("en-CA",{
      timeZone:"Asia/Shanghai",year:"numeric",month:"2-digit",day:"2-digit"
    }).format(date);
  };
  const normalizeItemUrl = (value = "") => {
    const decoded = decodeHtml(value).trim();
    try {
      const outer = new URL(decoded);
      const nestedMatch = outer.pathname.match(/^\/(https?:\/\/.*)$/i);
      if (!nestedMatch) return decoded;
      const nested = new URL(nestedMatch[1]);
      if (nested.hostname !== outer.hostname) return decoded;
      if (outer.protocol === "https:") nested.protocol = "https:";
      return nested.href;
    } catch {
      return decoded;
    }
  };

  const rssItems = Array.from(xml.matchAll(/<item\b[\s\S]*?<\/item>/gi)).map((match) => {
    const item = match[0];
    const get = (tag) => {
      const result = item.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
      return decodeHtml(result?.[1] || "");
    };

    const link = normalizeItemUrl(get("link"));
    const entry = {title:get("title"),link,publishedAt:publicationDate(get("pubDate")),description:get("description")};
    if (sourceId==="kr36_news" && /^https:\/\/(?:www\.)?36kr\.com\/p\/\d+/iu.test(link)) {
      const html = item.match(/<description>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/description>/iu)?.[1] || "";
      const body = extractBody(`<article>${html}</article>`);
      if (body.bodyStatus==="ok" && body.bodyEvidence.length>=3
        && !/全文(?:见|查看)|继续阅读|点击阅读全文/u.test(body.bodyEvidence.at(-1))) {
        entry.feedBody = body.bodyEvidence;
        entry.originalDisclosureUrl = originalDisclosureUrl(html,link);
      }
    }
    return entry;
  });

  const atomItems = Array.from(xml.matchAll(/<entry\b[\s\S]*?<\/entry>/gi)).map((match) => {
    const item = match[0];
    const get = (tag) => {
      const result = item.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
      return decodeHtml(result?.[1] || "");
    };
    const href = item.match(/<link[^>]+href=["']([^"']+)["'][^>]*>/i)?.[1] || "";
    return {
      title: get("title"),
      link: normalizeItemUrl(href),
      publishedAt: toDateString(get("updated") || get("published")),
      description: get("summary") || get("content")
    };
  });

  return [...rssItems, ...atomItems];
}

function parseSupermicroListing(html) {
  return Array.from(html.matchAll(/<article\b[^>]*\bpress-release-field\b[^>]*>([\s\S]*?)<\/article>/gi)).map((match) => {
    const item = match[1];
    const titleLink = item.match(/<h3\b[^>]*class=["'][^"']*post-title[^"']*["'][^>]*>\s*<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
    const href = titleLink?.[1] || "";
    return {
      title: decodeHtml(titleLink?.[2] || ""),
      link: href ? new URL(href, "https://www.supermicro.com").href : "",
      publishedAt: toDateString(item.match(/<time\b[^>]*datetime=["']([^"']+)/i)?.[1]),
      description: decodeHtml(item.match(/<div\b[^>]*class=["'][^"']*post-description[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)?.[1] || "")
    };
  });
}

function parseListingDate(value) {
  const compact = String(value || "").match(/\b(20\d{2})(0[1-9]|1[0-2])([0-2]\d|3[01])\b/);
  if (compact) return `${compact[1]}-${compact[2]}-${compact[3]}`;
  const datedPath = String(value || "").match(/\b(20\d{2})[-/](0[1-9]|1[0-2])[-/](0[1-9]|[12]\d|3[01])(?!\d)/);
  if (datedPath) return `${datedPath[1]}-${datedPath[2]}-${datedPath[3]}`;
  const gasgoo = String(value || "").match(/\/news\/(20\d{2})(0[1-9]|1[0-2])\/([0-2]\d|3[01])[A-Z]/i);
  return gasgoo ? `${gasgoo[1]}-${gasgoo[2]}-${gasgoo[3]}` : "";
}

function extractHtmlMetadata(html, url, sourceId) {
  const getMeta = (name) => {
    const tag = Array.from(html.matchAll(/<meta\b[^>]*>/gi)).map((match) => match[0])
      .find((entry) => new RegExp(`(?:property|name)=["']${name}["']`, "i").test(entry));
    return decodeHtml(tag?.match(/content=["']([^"']+)["']/i)?.[1] || "");
  };
  const title = getMeta("og:title") || decodeHtml(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "");
  const published = getMeta("article:published_time") || getMeta("datePublished")
    || html.match(/"datePublished"\s*:\s*"([^"]+)"/i)?.[1]
    || html.match(/<time\b[^>]*datetime=["']([^"']+)/i)?.[1] || "";
  const sourceDate = sourceId==="ijiwei" ? html.match(/"published_time"\s*:\s*"?(20\d{2})(\d{2})(\d{2})\d{6}/u)?.slice(1,4).join("-")
    : sourceId==="yicai_news" ? html.match(/\['actime',\s*'(20\d{2}-\d{2}-\d{2})T/u)?.[1]
      : sourceId==="eet_china" ? url.match(/\/news\/(20\d{2})(\d{2})(\d{2})\d+\.html/u)?.slice(1,4).join("-") : "";
  return {title:normalizeListingTitle(title),publishedAt:sourceDate || toDateString(published) || parseListingDate(url),
    description:getMeta("description") || getMeta("og:description")};
}

function normalizeListingTitle(value) {
  const title = decodeHtml(value);
  const middle = Math.floor(title.length / 2);
  return title.length >= 40 && title.length % 2 === 0
    && title.slice(0, middle).toLowerCase() === title.slice(middle).toLowerCase()
    ? title.slice(0, middle) : title;
}

function parseHtmlListingLinks(html, sourceConfig) {
  if (sourceConfig.cardListing) {
    return html.split(/<div class="news-list">/iu).slice(1).flatMap(card=>{
      const href = card.match(/<a[^>]+href="([^"]+)"/iu)?.[1];
      const date = decodeHtml(card.match(/<div class="date[^"]*">([^<]+)</iu)?.[1] || "");
      const title = normalizeListingTitle(card.match(/<div class="news-title[^"]*">([^<]+)</iu)?.[1] || "");
      const link = href ? new URL(href,sourceConfig.feedUrls[0]).href : "";
      if (!title || !sourceConfig.articleUrlPattern.test(link)) return [];
      return [{title,link,publishedAt:toDateString(date.replace(/\./gu,"")),description:""}];
    }).slice(0,sourceConfig.discoveryLimit || 8);
  }
  const candidates = [];
  for (const match of html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    let link;
    try { link = new URL(decodeHtml(match[1]), sourceConfig.feedUrls[0]).href; } catch { continue; }
    if (!sourceConfig.articleUrlPattern.test(link) || sourceConfig.feedUrls.includes(link)) continue;
    if (sourceConfig.sourceId==="kr36_news") link=link.replace("https://36kr.com/","https://www.36kr.com/");
    const title = normalizeListingTitle(match[2]);
    if (title.length < (sourceConfig.originalLanguage==="zh" ? 6 : 12) || title.length > 250) continue;
    candidates.push({ title, link, publishedAt: parseListingDate(link), description: "" });
  }
  const unique = dedupeArticles(candidates);
  if (sourceConfig.include && sourceConfig.originalLanguage==="zh") {
    unique.sort((a,b)=>Number(sourceConfig.include.test(b.title))-Number(sourceConfig.include.test(a.title)));
  }
  return unique.slice(0, sourceConfig.discoveryLimit || 8);
}

async function parseHtmlListingItems(sourceConfig, feeds) {
  const metric = getSourceMetric(sourceConfig.sourceId);
  const links = feeds.flatMap((feed) => parseHtmlListingLinks(feed.text, sourceConfig));
  if (metric) metric.rawParsed = links.length;
  const settled = await mapWithConcurrency(links, 4, async (item) => {
    if (item.publishedAt) return item;
    if (sourceConfig.sourceId==="eet_china") {
      const date = item.link.match(/\/news\/(20\d{2})(\d{2})(\d{2})\d+\.html/u);
      if (date) return {...item,publishedAt:date.slice(1,4).join("-")};
    }
    const detail = await fetchText(item.link, {}, { timeoutMs: 10000 });
    const metadata = extractHtmlMetadata(detail, item.link, sourceConfig.sourceId);
    return { ...item, title: metadata.title || item.title, publishedAt: metadata.publishedAt, description: metadata.description || item.description };
  });
  const items = settled.flatMap((result, index) => {
    if (result.status === "fulfilled") return [result.value];
    if (metric) metric.fetchError.push(`listing date unavailable: ${sanitizeDiagnosticError(result.reason)}`);
    return [{ ...links[index], publishedAt: "" }];
  });
  if (metric) metric.discoveredExamples = items.slice(0, 5).map(({ title, link, publishedAt }) => ({ title, url: link, publishedAt }));
  return items;
}

function warningMessage(error) {
  return error?.message || String(error);
}

function warnSkippedFeed(sourceId, url, error) {
  const message = sanitizeDiagnosticError(error);
  console.warn(`Feed skipped for ${sourceId}: ${url} — ${message}`);
  recordFunnelWarning(sourceId, `feed skipped: ${url} — ${message}`);
}

function warnSkippedArticle(sourceId, item, error) {
  const label = item?.title || item?.link || item?.sourceUrl || item?.id || "unknown article";
  const message = sanitizeDiagnosticError(error);
  console.warn(`Article skipped for ${sourceId}: ${label} — ${message}`);
  recordFunnelWarning(sourceId, `article skipped: ${label} — ${message}`);
}

function warnArticleDetailFailure(sourceId, item, error) {
  const label = item?.title || item?.link || "unknown article";
  const message = sanitizeDiagnosticError(error);
  console.warn(`Article detail unavailable for ${sourceId}: ${label} — ${message}`);
  recordFunnelWarning(sourceId, `article detail unavailable: ${label} — ${message}`);
  const metric = getSourceMetric(sourceId);
  if (metric) metric.fetchError.push(`article detail unavailable: ${message}`);
}

async function fetchFeedTexts(sourceId, feedUrls = [], encoding = "utf-8") {
  const metric = getSourceMetric(sourceId);
  const feedResults = await Promise.allSettled(feedUrls.map(async (url) => ({
    url,
    text: await fetchText(url, {}, { timeoutMs: 12000, encoding })
  })));
  const feeds = [];
  for (const result of feedResults) {
    if (result.status === "fulfilled") {
      feeds.push(result.value);
      if (metric) {
        metric.feedFetchSuccess += 1;
        const feedMetric = metric.feeds.find((feed) => feed.url === result.value.url);
        if (feedMetric) feedMetric.fetchStatus = "success";
      }
    } else {
      const url = feedUrls[feedResults.indexOf(result)] || "unknown feed";
      if (metric) {
        const message = sanitizeDiagnosticError(result.reason);
        metric.feedFetchFailure += 1;
        metric.fetchError.push(message);
        const feedMetric = metric.feeds.find((feed) => feed.url === url);
        if (feedMetric) {
          feedMetric.fetchStatus = "failure";
          feedMetric.fetchError = message;
        }
      }
      warnSkippedFeed(sourceId, url, result.reason);
    }
  }
  if (!feeds.length) {
    console.warn(`Source skipped after all feeds failed: ${sourceId}`);
    if (metric) metric.status = "fetch_failed";
  }
  return feeds;
}

function parseFeedItems(sourceId, feeds = []) {
  const metric = getSourceMetric(sourceId);
  const items = [];
  for (const feed of feeds) {
    try {
      const parsedItems = sourceId === "supermicro_newsroom" ? parseSupermicroListing(feed.text) : parseRssItems(feed.text,sourceId);
      items.push(...parsedItems);
      if (metric) {
        metric.rawParsed += parsedItems.length;
        const feedMetric = metric.feeds.find((item) => item.url === feed.url);
        if (feedMetric) feedMetric.rawParsed = parsedItems.length;
      }
    } catch (error) {
      if (metric) {
        const message = sanitizeDiagnosticError(error);
        metric.fetchError.push(message);
        const feedMetric = metric.feeds.find((item) => item.url === feed.url);
        if (feedMetric) {
          feedMetric.fetchStatus = "parse_failure";
          feedMetric.fetchError = message;
          feedMetric.rawParsed = 0;
        }
      }
      warnSkippedFeed(sourceId, feed.url, error);
    }
  }
  if (metric) metric.latestArticleDate = items.map((item) => item.publishedAt).filter(Boolean).sort().at(-1) || null;
  if (metric) metric.discoveredExamples = items.slice(0, 5).map(({ title, link, publishedAt }) => ({ title, url: link, publishedAt }));
  return items;
}

async function settleArticles(sourceId, items, createArticle) {
  const metric = getSourceMetric(sourceId);
  const results = await Promise.allSettled(items.map((item) => createArticle(item)));
  const articles = [];
  for (const [index, result] of results.entries()) {
    if (result.status === "fulfilled" && result.value) {
      articles.push(result.value);
      if (metric) metric.articleTransformSucceeded += 1;
    } else if (result.status === "rejected") {
      if (metric) metric.articleTransformFailure += 1;
      warnSkippedArticle(sourceId, items[index], result.reason);
    }
  }
  return articles;
}

function filterEditorialItems(sourceConfig, parsedItems, metric = getSourceMetric(sourceConfig.sourceId)) {
  const sourceDeduped = dedupeArticles(parsedItems);
  if (metric) metric.sourceDeduped = sourceDeduped.length;

  const requiredFieldsPassed = sourceDeduped.filter((item) => item.title && item.link && item.publishedAt);
  if (metric) metric.requiredFieldsPassed = requiredFieldsPassed.length;

  const recentPassed = requiredFieldsPassed.filter((item) => isRecentEnough(item.publishedAt, 45));
  if (metric) metric.recentPassed = recentPassed.length;

  const inScopePassed = recentPassed.filter((item) => !isConsumerStory({ title: item.title, summary: item.description }));
  const includePassed = inScopePassed.filter((item) => {
    const text = `${item.title} ${sourceConfig.filterTitleOnly ? "" : item.description} ${item.link}`;
    return !sourceConfig.include || sourceConfig.include.test(text);
  });
  if (metric) metric.includePassed = includePassed.length;

  const excludePassed = includePassed.filter((item) => {
    const text = `${item.title} ${sourceConfig.filterTitleOnly ? "" : item.description} ${item.link}`;
    return !sourceConfig.exclude || !sourceConfig.exclude.test(text);
  });
  if (metric) {
    metric.excludePassed = excludePassed.length;
    metric.beforeLimit = excludePassed.length;
  }

  const limitedItems = excludePassed.slice(0, sourceConfig.limit);
  if (metric) metric.afterLimit = limitedItems.length;
  return limitedItems;
}

function collectEditorialCandidates(sourceConfig, parsedItems, metric = getSourceMetric(sourceConfig.sourceId)) {
  const sourceDeduped = dedupeArticles(parsedItems);
  if (metric) metric.sourceDeduped = sourceDeduped.length;
  const requiredFieldsPassed = sourceDeduped.filter((item) => item.title && item.link && item.publishedAt);
  if (metric) metric.requiredFieldsPassed = requiredFieldsPassed.length;
  const recentPassed = requiredFieldsPassed.filter((item) => isRecentEnough(item.publishedAt, 45));
  if (metric) metric.recentPassed = recentPassed.length;
  const inScopePassed = recentPassed.filter((item) => !isConsumerStory({ title: item.title, summary: item.description }));

  let includeMatched = 0;
  let excludeMatched = 0;
  const candidates = inScopePassed.map((item) => {
    const filterText = `${item.title} ${sourceConfig.filterTitleOnly ? "" : item.description} ${item.link}`;
    const includeSignal = !sourceConfig.include || sourceConfig.include.test(filterText);
    const excludeSignal = Boolean(sourceConfig.exclude?.test(filterText));
    if (includeSignal) includeMatched += 1;
    if (excludeSignal) excludeMatched += 1;
    return {
      ...item,
      sourceId: sourceConfig.sourceId,
      sourceName: sourceConfig.sourceName,
      url: item.link,
      originalSummary: item.description || "",
      sourceSignal: { includeMatched: includeSignal, excludeMatched: excludeSignal, destructive: false }
    };
  });
  if (metric) {
    metric.includePassed = includeMatched;
    metric.excludePassed = inScopePassed.length - excludeMatched;
    metric.includeSignalMissed = inScopePassed.length - includeMatched;
    metric.excludeSignalMatched = excludeMatched;
    metric.beforeLimit = inScopePassed.length;
    metric.afterLimit = 0;
  }
  return candidates;
}

function applyMissingOfficialDetailFallback(article, sourceConfig, item, detailFetchError) {
  const reason = "官方详情页抓取失败且 feed 未提供摘要，仅保留标题和原始链接";
  return {
    ...article,
    summary: `${sourceConfig.sourceName} published “${item.title}” on ${item.publishedAt}; article details were unavailable during this collection run.`,
    evidenceAvailability: v3Enabled ? "unavailable" : article.evidenceAvailability,
    relevance: "低",
    importance: "低",
    briefingValue: [],
    showByDefault: false,
    lowValueReason: reason,
    _defaultFeedDecision: {
      ...(article._defaultFeedDecision || {}),
      showByDefault: false,
      defaultHideReason: reason,
      detectedIncrementType: "",
      detectedIncrementEvidence: "",
      eventType: "",
      eventStage: "unknown",
      evidenceConfidence: detailFetchError ? "unknown" : "official",
      eventEvidenceText: ""
    }
  };
}

async function fetchEditorialRssArticles(sourceConfig) {
  registerSourceMetric({
    sourceId: sourceConfig.sourceId,
    sourceName: sourceConfig.sourceName,
    processType: "rss",
    feedUrls: sourceConfig.feedUrls,
    limit: sourceConfig.limit
  });
  const feeds = await fetchFeedTexts(sourceConfig.sourceId, sourceConfig.feedUrls, sourceConfig.feedEncoding);
  const items = filterEditorialItems(sourceConfig, parseFeedItems(sourceConfig.sourceId, feeds));

  const articles = await settleArticles(sourceConfig.sourceId, items, async (item) => (
    await createEditorialArticle(sourceConfig, item, { fetchDetail: true })
  ).article);

  return articles;
}

async function fetchEditorialRssCandidates(sourceConfig) {
  registerSourceMetric({
    sourceId: sourceConfig.sourceId,
    sourceName: sourceConfig.sourceName,
    processType: sourceConfig.discoveryType === "html" ? "html" : "rss",
    feedUrls: [...sourceConfig.feedUrls,...(sourceConfig.fallbackFeedUrls || [])],
    limit: sourceConfig.limit
  });
  const feeds = await fetchFeedTexts(sourceConfig.sourceId, sourceConfig.feedUrls, sourceConfig.feedEncoding);
  let items = sourceConfig.discoveryType === "html"
    ? await parseHtmlListingItems(sourceConfig, feeds)
    : parseFeedItems(sourceConfig.sourceId, feeds);
  if (!items.length && sourceConfig.fallbackFeedUrls?.length) {
    const backup = await fetchFeedTexts(sourceConfig.sourceId,sourceConfig.fallbackFeedUrls,sourceConfig.feedEncoding);
    items = await parseHtmlListingItems(sourceConfig,backup);
    if (items.length) getSourceMetric(sourceConfig.sourceId).status = "executed";
  }
  if (sourceConfig.sourceId==="kr36_news") items = items.flatMap(item=>{
    try {
      const url=new URL(item.link);
      if (url.hostname==="36kr.com") url.hostname="www.36kr.com";
      if (url.searchParams.get("f")==="rss") url.searchParams.delete("f");
      url.hash="";
      return sourceConfig.articleUrlPattern.test(url.href) ? [{...item,link:url.href}] : [];
    } catch { return []; }
  });
  const metric = getSourceMetric(sourceConfig.sourceId);
  if (metric) metric.latestArticleDate = items.map((item) => item.publishedAt).filter(Boolean).sort().at(-1) || null;
  return collectEditorialCandidates(sourceConfig, items);
}

async function createEditorialArticle(sourceConfig, item, { fetchDetail = true, detailFetcher = fetchArticleText } = {}) {
  let bodyEvidence = v3Enabled ? item.feedBody || [] : [];
  let pageText = bodyEvidence.join(" ").slice(0,6000);
  let detailFetchError = null;
  let disclosedUrl = item.originalDisclosureUrl || "";
  // V3 evaluates events across the article body. The source's legacy detail
  // flag must not silently turn a selected V3 candidate into an RSS-only one.
  const detailAttempted = Boolean(fetchDetail && !bodyEvidence.length && (v3Enabled || sourceConfig.fetchArticlePage));
  let bodyStatus = bodyEvidence.length ? "full_text" : detailAttempted ? "unavailable" : "not_requested";
  if (detailAttempted) {
    const metric = getSourceMetric(sourceConfig.sourceId);
    if (metric) metric.bodyFetchAttempted += 1;
    try {
      const detail = await detailFetcher(item.link, sourceConfig.sourceId);
      pageText = typeof detail === 'string' ? detail : detail.text;
      bodyEvidence = Array.isArray(detail.bodyEvidence) ? detail.bodyEvidence : [];
      disclosedUrl = detail.originalDisclosureUrl || "";
      bodyStatus = bodyEvidence.length ? "full_text" : "unavailable";
      if (metric && !bodyEvidence.length) metric.bodyExtractInsufficient += 1;
    } catch (error) {
      detailFetchError = error;
      if (metric) metric.bodyFetchFailure += 1;
      warnArticleDetailFailure(sourceConfig.sourceId, item, error);
    }
  }
  const analysisEvidence = `${item.description || ""} ${sourceConfig.useArticlePageForAnalysis ? pageText : ""}`.trim();
  const summaryEvidence = `${item.description || ""} ${pageText}`.trim();
  const companies = extractCompanies(`${item.title} ${analysisEvidence}`);
  let article = analyzeArticle({
        id: createId(["real", sourceConfig.sourceId, item.publishedAt, item.title]),
        title: item.title,
        signalCategory: "产品",
        industry: sourceConfig.fallbackIndustry,
        topic: "",
        companies: companies.length ? companies : [sourceConfig.sourceName],
        importance: "中",
        sourceId: sourceConfig.sourceId,
        sourceUrl: item.link,
        publishedAt: item.publishedAt,
        summary: "",
        whyItMatters: "",
        tags: [],
        dataSourceType: "真实采集",
        originalLanguage: sourceConfig.originalLanguage || (hasChinese(item.title) ? "zh" : "en"),
        _candidateId: item.candidateId || null,
        _v3DetailDeferred: v3Enabled && !fetchDetail,
        evidenceAvailability: v3Enabled ? bodyStatus : undefined,
        _v3DetailError: detailFetchError ? sanitizeDiagnosticError(detailFetchError) : ""
      }, analysisEvidence, sourceConfig.sourceName, summaryEvidence);

  if (v3Enabled && process.env.NEWS_FULL_REVIEW_BODIES) {
    article._reviewOriginalUrls = disclosedUrl;
    article._reviewSourceSummary = publicSummary(item.title,item.description);
    article._reviewBodyFailure = bodyEvidence.length ? "" : inputFailure(article._v3DetailError,detailAttempted);
  }
  if (v3Enabled && bodyEvidence.length) article.bodyEvidence = bodyEvidence;
  if (v3Enabled) article.evidenceAvailability = bodyStatus === "full_text" ? "full_text" : "summary_only";

  if (sourceConfig.requireArticlePageWhenDescriptionMissing && !(item.description || "").trim() && !pageText.trim()) {
    article = applyMissingOfficialDetailFallback(article, sourceConfig, item, detailFetchError);
  }
  return {
    article,
    detailOutcome: detailFetchError
      ? { status: "failed", error: sanitizeDiagnosticError(detailFetchError) }
      : { status: "completed", detailAttempted, evidenceFailure: bodyEvidence.length ? "" : inputFailure("",detailAttempted) }
  };
}

function normalizeArticleBodyHtml(html, sourceId) {
  if (sourceId === "inventec_server_news") {
    const body = html.match(/<div\b[^>]*class=["']txt-editor pt-3[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)?.[1];
    if (body) return `<article>${body}</article>`;
  }
  const articleHtml = sourceId === "cfol_news"
    ? html.match(/<div\b[^>]*class=["']news_text["'][^>]*>([\s\S]*?)<div\b[^>]*class=["']news_kw\b/i)?.[1]
    : null;
  // 光纤在线的正文是 news_text 中的裸文本与 <br>，通用段落解析器无法识别。
  return articleHtml
    ? `<article><p>${articleHtml.split(/<b>\s*(?:进一步了解|关于和光荟)/i)[0].replace(/<br\s*\/?>/gi, "</p><p>")}</p></article>`
    : html;
}

async function fetchArticleText(url, sourceId) {
  const html = await fetchText(url, {
    "User-Agent": "Mozilla/5.0 HardwareRadar/0.1",
    Accept: "text/html,application/xhtml+xml"
  }, { timeoutMs: 12000 });
  const readableHtml = normalizeArticleBodyHtml(html, sourceId);
  const body = v3Enabled ? extractBody(readableHtml,{includeMarkup:chineseTrialSources.has(sourceId)}) : null;
  return { text: body?.bodyStatus === 'ok' ? body.bodyEvidence.join(' ').slice(0, 6000)
    : v3Enabled ? "" : extractArticleText(html, sourceId),
    bodyEvidence: body?.bodyStatus === 'ok' ? body.bodyEvidence : [],
    originalDisclosureUrl: body?.bodyStatus === 'ok' && chineseTrialSources.has(sourceId) ? originalDisclosureUrl(body.bodyHtml, url) : "" };
}

function htmlFragmentToText(value = "") {
  return decodeHtml(
    String(value)
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<[^>]+>/g, " ")
  ).replace(/\s+/g, " ").trim();
}

function extractArticleText(html, sourceId) {
  if (sourceId === "marvell_newsroom") {
    const articleHtml = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1]
      || html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)?.[1]
      || html;
    return decodeHtml(
      articleHtml
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
        .replace(/<[^>]+>/g, " ")
    ).replace(/\s+/g, " ").slice(0, 6000).trim();
  }

  if (sourceId === "vertiv_news") {
    const introHtml = html.match(/<h3\b[^>]*class=["'][^"']*article__intro[^"']*["'][^>]*>([\s\S]*?)<\/h3>/i)?.[1] || "";
    const embeddedBodyHtml = html.match(/<body>\s*<div>\s*([\s\S]*?)<\/div>\s*<\/body>\s*<\/html>/i)?.[1] || "";
    const articleText = htmlFragmentToText(`${introHtml} ${embeddedBodyHtml}`);
    if (articleText) return articleText.slice(0, 16000);
  }

  if (sourceId === "apple_newsroom") {
    const subheadHtml = html.match(/<div\b[^>]*class=["'][^"']*featured-subhead[^"']*["'][^>]*>[\s\S]*?<div\b[^>]*class=["'][^"']*component-content[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)?.[1] || "";
    const bodyHtml = Array.from(html.matchAll(/<div\b[^>]*class=["'][^"']*pagebody-copy[^"']*["'][^>]*>([\s\S]*?)<\/div>/gi))
      .map((match) => match[1])
      .join(" ");
    const articleText = htmlFragmentToText(`${subheadHtml} ${bodyHtml}`);
    if (articleText) return articleText.slice(0, 16000);
  }

  const cleaned = decodeHtml(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
  );

  if (sourceId === "ithome") {
    const markers = [
      /IT之家\s*\d+\s*月\s*\d+\s*日消息[\s\S]{0,900}/,
      /据[\s\S]{0,700}/
    ];
    const match = markers.map((pattern) => cleaned.match(pattern)?.[0] || "").find((value) => value.length > 80);
    if (match) {
      return match.replace(/\s+/g, " ").trim();
    }
  }

  return cleaned.replace(/\s+/g, " ").slice(0, 1200).trim();
}

async function fetchNvidiaArticles() {
  const feedUrls = [
    "https://nvidianews.nvidia.com/releases.xml",
    "https://nvidianews.nvidia.com/cats/cloud.xml",
    "https://nvidianews.nvidia.com/cats/enterprise_hpc.xml",
    "https://nvidianews.nvidia.com/cats/ai_platforms_deployment.xml"
  ];
  const sourceConfig = {
    sourceId: "nvidia_newsroom",
    sourceName: "NVIDIA Newsroom",
    feedUrls,
    limit: 12
  };
  registerSourceMetric({
    sourceId: sourceConfig.sourceId,
    sourceName: sourceConfig.sourceName,
    processType: "rss",
    feedUrls,
    limit: sourceConfig.limit
  });

  const feeds = await fetchFeedTexts("nvidia_newsroom", feedUrls);
  const items = filterEditorialItems(sourceConfig, parseFeedItems("nvidia_newsroom", feeds));

  return settleArticles("nvidia_newsroom", items, async (item) => {
      if (v3Enabled) {
        const { article } = await createEditorialArticle({
          ...sourceConfig,
          fallbackIndustry: "数据中心硬件",
          useArticlePageForAnalysis: true
        }, item);
        article.id = createId(["real", "nvidia", item.publishedAt, item.title]);
        if (article.evidenceAvailability === "full_text") getSourceMetric("nvidia_newsroom").bodyFetchSuccess += 1;
        return article;
      }
      const text = `${item.title} ${item.description}`;
      return analyzeArticle({
        id: createId(["real", "nvidia", item.publishedAt, item.title]),
        title: item.title,
        signalCategory: "产品",
        industry: "数据中心硬件",
        topic: "",
        companies: ["NVIDIA"],
        importance: "中",
        sourceId: "nvidia_newsroom",
        sourceUrl: item.link,
        publishedAt: item.publishedAt,
        summary: "",
        whyItMatters: "",
        tags: [],
        dataSourceType: "真实采集",
        evidenceAvailability: v3Enabled ? "summary_only" : undefined
      }, text, "NVIDIA Newsroom");
    });
}

function secFilingUrl(cik, accessionNumber, primaryDocument) {
  const cikNoLeadingZeros = String(Number(cik));
  const accessionNoDashes = accessionNumber.replaceAll("-", "");
  return `https://www.sec.gov/Archives/edgar/data/${cikNoLeadingZeros}/${accessionNoDashes}/${primaryDocument}`;
}

async function fetchSecArticles() {
  const forms = new Set(["10-K", "10-Q", "8-K"]);
  const results = [];
  const metric = registerSourceMetric({
    sourceId: "sec_edgar",
    sourceName: "SEC EDGAR",
    processType: "json",
    limit: 40
  });

  for (const company of watchlist) {
    try {
      const paddedCik = company.cik.padStart(10, "0");
      const url = `https://data.sec.gov/submissions/CIK${paddedCik}.json`;
      const data = await fetchJson(url, secHeaders);
      metric.jsonFetchSuccess += 1;
      const recent = data.filings?.recent || {};
      const count = Math.min(recent.form?.length || 0, 20);

      for (let index = 0; index < count; index += 1) {
        metric.rawParsed += 1;
        try {
          const form = recent.form[index];
          if (!forms.has(form)) {
            continue;
          }

          const filingDate = recent.filingDate[index];
          const accessionNumber = recent.accessionNumber[index];
          const primaryDocument = recent.primaryDocument[index];
          const title = `${company.company} filed ${form}`;
          const text = `${title} ${recent.primaryDocDescription?.[index] || ""}`;
          const article = analyzeArticle({
            id: createId(["real", "sec", company.ticker, form, filingDate, accessionNumber]),
            title,
            signalCategory: "财报",
            industry: company.industry,
            topic: form,
            companies: [company.company],
            importance: inferImportance(text, form),
            sourceId: "sec_edgar",
            sourceUrl: secFilingUrl(company.cik, accessionNumber, primaryDocument),
            publishedAt: filingDate,
            summary: "",
            whyItMatters: "",
            tags: [],
            dataSourceType: "真实采集",
            evidenceAvailability: v3Enabled ? "summary_only" : undefined
          }, `${text} filing`, "SEC EDGAR");
          if (v3Enabled) article._reviewFiling = {accessionNumber, reportDate:recent.reportDate?.[index],
            items:recent.items?.[index] || ""};
          results.push(article);
          metric.articleTransformSucceeded += 1;
        } catch (error) {
          metric.articleTransformFailure += 1;
          warnSkippedArticle("sec_edgar", { title: `${company.company} filing`, link: accessionNumber }, error);
        }
      }
    } catch (error) {
      const message = sanitizeDiagnosticError(error);
      metric.jsonFetchFailure += 1;
      metric.fetchError.push(message);
      recordFunnelWarning("sec_edgar", `${company.ticker} JSON request failed — ${message}`);
      console.warn(`Source skipped for sec_edgar company ${company.ticker}: ${message}`);
    }
  }

  metric.beforeLimit = results.length;
  const limitedResults = results.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt)).slice(0, 40);
  metric.afterLimit = limitedResults.length;
  if (metric.jsonFetchSuccess === 0) metric.status = "fetch_failed";
  return limitedResults;
}

function dedupeArticles(articles, onDecision) {
  const seenUrl = new Set();
  const seenTitle = new Set();
  const seenSemantic = new Set();
  return articles.filter((article) => {
    const urlKey = (article.sourceUrl || article.link || "").replace(/[?#].*$/, "");
    const titleKey = normalizeTitle(article.title);
    const semanticKey = getSemanticDedupeKey(article);
    if (
      (urlKey && seenUrl.has(urlKey)) ||
      (titleKey && seenTitle.has(titleKey)) ||
      (semanticKey && seenSemantic.has(semanticKey))
    ) {
      onDecision?.(article, false);
      return false;
    }
    if (urlKey) seenUrl.add(urlKey);
    if (titleKey) seenTitle.add(titleKey);
    if (semanticKey) seenSemantic.add(semanticKey);
    onDecision?.(article, true);
    return true;
  });
}

function getSemanticDedupeKey(article) {
  const value = `${article.title} ${article.summary || ""}`.toLowerCase();
  if (/18a-p|diamond rapids/.test(value)) {
    return "intel_18a_diamond_rapids";
  }
  if (/hpe ai factory|ai factory portfolio/.test(value)) {
    return "hpe_ai_factory";
  }
  if (/blackwell.*agentic ai|agentic ai infrastructure benchmark/.test(value)) {
    return "blackwell_agentic_benchmark";
  }
  if (/retail ssd market|pcie 6\.0 ssd controller|nand shortages/.test(value)) {
    return "ai_datacenter_nand_shortage";
  }
  return "";
}

function getArticleValidationText(article = {}) {
  return [
    article.title,
    article.titleZh,
    article.titleEn,
    article.summary,
    article.summaryZh,
    article.summaryEn,
    ...(article.tags || []),
    ...(article.companies || [])
  ].filter(Boolean).join(" ");
}

function hasSummarySafetyIssue(article = {}, value = "") {
  const summary = cleanSummaryText(value);
  if (!summary) {
    return false;
  }
  if (/\b(?:The post|appeared first on|Read more|Continue reading)\b/i.test(summary)) {
    return true;
  }
  if (article.originalLanguage === "en" && (isTitleReplay(article.title || "", summary) || hasBrokenEnglishSummaryStart(summary))) {
    return true;
  }
  if (hasChinese(summary) && (hasBrokenChineseSummaryStart(summary) || hasIncompleteEnding(summary))) {
    return true;
  }
  return false;
}

function repairSummaryFields(article = {}) {
  const repaired = { ...article };
  let changed = false;
  const fallback = repaired.originalLanguage === "zh"
    ? fallbackChineseSummaryFromTitle(repaired.title || "")
    : fallbackSummaryFromTitle(repaired.title || "");

  for (const field of ["summary", "summaryZh", "summaryEn"]) {
    if (!repaired[field]) {
      continue;
    }
    let value = cleanSummaryText(repaired[field]);
    if (repaired.originalLanguage === "en") {
      value = stripCompleteTitlePrefix(repaired.title || "", value);
    }
    if (hasSummarySafetyIssue(repaired, value)) {
      value = fallback;
    }
    if (value !== repaired[field]) {
      repaired[field] = value;
      changed = true;
    }
  }

  if (!repaired.summary || hasSummarySafetyIssue(repaired, repaired.summary)) {
    repaired.summary = fallback;
    changed = true;
  }

  return { article: repaired, changed };
}

function getDefaultSummaryIssue(article = {}) {
  if (article.showByDefault !== true) {
    return "";
  }
  const title = article.titleZh || article.title || article.titleEn || "";
  const summary = article.summary || article.summaryZh || article.summaryEn || "";
  if (!summary) {
    return "默认 feed 文章缺少摘要";
  }
  if (normalizeForReplay(title) === normalizeForReplay(summary)) {
    return "默认 feed 摘要等于标题";
  }
  if (article.originalLanguage === "en" && isTitleReplay(title, summary)) {
    return "英文摘要复读标题";
  }
  if (article.originalLanguage === "en" && hasBrokenEnglishSummaryStart(summary)) {
    return "英文摘要存在残缺开头";
  }
  if (/\b(?:The post|appeared first on|Read more|Continue reading)\b/i.test(summary)) {
    return "摘要包含 RSS footer";
  }
  const cleanSummary = cleanSummaryText(summary);
  if (article.sourceId !== "sec_edgar") {
    if (hasChinese(cleanSummary) && cleanSummary.length < 20) {
      return "默认 feed 中文摘要过短";
    }
    if (!hasChinese(cleanSummary) && cleanSummary.length < 50) {
      return "默认 feed 英文摘要过短";
    }
  }
  return "";
}

function hasIthomeTitleSummaryMismatch(article = {}) {
  if (article.sourceId !== "ithome") {
    return false;
  }
  const title = `${article.title || ""} ${article.titleZh || ""}`;
  const summary = `${article.summary || ""} ${article.summaryZh || ""} ${article.summaryEn || ""}`;
  return ithomeAutomotiveTitleSignal.test(title) && sportsOrEntertainmentSummarySignal.test(summary);
}

function getArticleLevelValidationHideReason(article = {}) {
  const text = getArticleValidationText(article);
  const defaultSummaryIssue = getDefaultSummaryIssue(article);
  if (defaultSummaryIssue) {
    return defaultSummaryIssue;
  }
  if (article.showByDefault === true && hasAutomotiveValidationSignal(text) && !automotiveLuxshareFitSignal.test(text) && !semiconductorAutomotiveHardSignal.test(text)) {
    return "汽车泛新闻缺少立讯汽车硬件或半导体硬信号";
  }
  if (article.showByDefault === true && hasSoftwareOnlySignal(text)) {
    return "软件栈信息缺少硬件或供应链落点";
  }
  if (article.showByDefault === true && !hasActionableWeakDefaultFeedException(article, text)) {
    return "弱信号文章未命中强业务落点";
  }
  if (article.relevance === "高" && !hasActionableWeakDefaultFeedException(article, text)) {
    return "弱信号文章不应标记高相关";
  }
  if (article.showByDefault === true && hasTechnicalExplainerWithoutNewsEvent(text)) {
    return "技术解读/指南类内容未绑定真实新闻事件";
  }
  if (article.relevance === "高" && hasTechnicalExplainerWithoutNewsEvent(text)) {
    return "技术解读/指南类内容不应标记高相关";
  }
  if (article.showByDefault === true && hasWeakTopicWithoutLandingSignal(text)) {
    return "弱相关主题未命中明确业务落点";
  }
  if (article.relevance === "高" && hasWeakTopicWithoutLandingSignal(text)) {
    return "弱相关主题不应标记高相关";
  }
  if (article.sourceId === "ithome" && article.showByDefault === true && !hasCoreIndustrySignal(text)) {
    return "IT之家默认文章缺少核心产业信号";
  }
  if (article.sourceId === "ithome" && article.showByDefault === true && !hasIthomeHardSignal(text)) {
    return "IT之家默认文章缺少硬供应链信号";
  }
  if (article.sourceId === "ithome" && article.showByDefault === true && hasIthomeLowValueSignal(text)) {
    return "低价值 IT之家文章不应进入默认 feed";
  }
  if (article.sourceId === "ithome" && article.relevance === "高" && !hasIthomeHardSignal(text)) {
    return "IT之家文章缺少硬信号，不应标记高相关";
  }
  if (article.sourceId === "ithome" && article.relevance === "高" && hasIthomeLowValueSignal(text)) {
    return "低价值 IT之家文章不应标记高相关";
  }
  if (hasIthomeTitleSummaryMismatch(article) && (article.showByDefault === true || article.relevance === "高")) {
    return "IT之家标题与摘要主题错配";
  }
  if (hasIrrelevantConsumerOrSocialNoise(text) && (article.relevance === "高" || article.showByDefault === true)) {
    return "消费/社会噪音不适合默认行业简报";
  }
  if (article.showByDefault === true && hasDefaultFeedNegativeSignal(text) && !hasStrongCoreIndustrySignal(text)) {
    return "命中默认 feed 禁入弱信号且缺少强产业信号";
  }
  if (article.showByDefault === true && explicitDefaultFeedBans.test(text)) {
    return "显式禁入内容不应进入默认 feed";
  }
  if (article.sourceId === "sec_edgar" && article.showByDefault === true && !hasSecFilingHardSignal(text)) {
    return "SEC 原始 filing 未抽到具体业务硬信号";
  }
  if (article.sourceId === "sec_edgar" && article.showByDefault === true && genericSecFilingAlert.test(article.summary || "")) {
    return "泛化 SEC filing alert 不应进入默认 feed";
  }
  if (article.sourceId === "sec_edgar" && article.relevance === "高" && !hasSecFilingHardSignal(text)) {
    return "SEC 原始 filing 缺少硬信号，不应标记高相关";
  }
  if (
    article.relevance === "高" &&
    genericCompanyOnlyPattern.test(text) &&
    !hasStrongCoreIndustrySignal(text) &&
    !article._hasSubstantiveSupplyChainEvidence
  ) {
    return "高相关判断仅依赖泛公司/技术词";
  }
  return "";
}

function getSafetyHideReason(article = {}) {
  const text = getArticleValidationText(article);
  const defaultSummaryIssue = getDefaultSummaryIssue(article);
  if (defaultSummaryIssue) {
    return defaultSummaryIssue;
  }
  if (/leather jacket|charity auction|trademark leather jacket/i.test(text)) {
    return "公司人物轶事或慈善拍卖，不属于硬件产业链信号";
  }
  if (isLowManagementValue(text)) {
    return getLowValueReason(article, text) || "管理层决策价值低";
  }
  if (isRawSecFiling(article) && !hasSecFilingHardSignal(text)) {
    return "SEC 原始 filing 未抽到具体业务硬信号";
  }
  if (hasQuarantineWeakTopicWithoutLandingSignal(text)) {
    return "弱相关主题未命中明确业务落点";
  }
  if (!hasActionableWeakDefaultFeedException(article, text)) {
    return "弱信号文章未命中强业务落点";
  }
  if (hasDefaultFeedNegativeSignal(text) && !hasStrongCoreIndustrySignal(text)) {
    return "命中默认 feed 禁入弱信号且缺少强产业信号";
  }
  if (hasSoftwareOnlySignal(text)) {
    return "软件栈信息缺少硬件或供应链落点";
  }
  if (hasIrrelevantConsumerOrSocialNoise(text)) {
    return "消费/社会噪音不适合默认行业简报";
  }
  if (article.sourceId === "ithome" && shouldHideIthomeByDefault(article, text)) {
    return "IT之家文章缺少明确硬信号或命中低价值内容";
  }
  if (article.showByDefault === true && automotiveNoiseSignal.test(text) && !luxshareBusinessFitSignal.test(text) && !semiconductorAutomotiveHardSignal.test(text)) {
    return "汽车泛新闻缺少立讯相关汽车硬件或半导体硬信号";
  }
  return "";
}

function evaluateArticleSafety(article = {}) {
  const validationReason = getArticleLevelValidationHideReason(article);
  if (validationReason) {
    return {
      shouldQuarantine: true,
      reason: validationReason,
      recommendedRelevance: article.relevance === "高" ? "中" : article.relevance || "低"
    };
  }

  const safetyReason = getSafetyHideReason(article);
  if (safetyReason) {
    return {
      shouldQuarantine: true,
      reason: safetyReason,
      recommendedRelevance: article.relevance === "高" ? "中" : article.relevance || "低"
    };
  }

  return {
    shouldQuarantine: false,
    reason: "",
    recommendedRelevance: article.relevance || "低"
  };
}

function getArticleDropReason(article = {}) {
  if (article.businessDropReason) {
    return article.businessDropReason;
  }
  const title = article.title || article.titleEn || article.titleZh || "";
  if (matureTechnicalExplainerTitleSignal.test(title) && isMatureTechnicalExplainer(article, getArticleValidationText(article))) {
    return "成熟技术科普标题缺少新路线、新突破、新应用或新事实";
  }
  return "";
}

function normalizeRenderableArticle(article = {}) {
  if (!article || typeof article !== "object") {
    return { article: null, warning: "文章对象无效" };
  }

  const normalized = { ...article };
  const title = normalized.title || normalized.titleEn || normalized.titleZh || "";
  const sourceId = normalized.sourceId || normalized.source || "";
  const publishedAt = normalized.publishedAt || normalized.date || "";
  const warnings = [];

  if (!title) {
    return { article: null, warning: "文章缺少标题" };
  }
  if (!sourceId) {
    return { article: null, warning: "文章缺少 sourceId" };
  }
  if (!normalized.sourceUrl) {
    return { article: null, warning: "文章缺少 sourceUrl" };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(publishedAt)) {
    return { article: null, warning: "文章 publishedAt 无效" };
  }

  normalized.title = normalized.title || title;
  normalized.sourceId = sourceId;
  normalized.publishedAt = publishedAt;
  if (!normalized.id) {
    normalized.id = createId(["real", sourceId, publishedAt, title]);
    warnings.push("文章缺少 id，已生成安全 id");
  }
  if (!["高", "中", "低"].includes(normalized.relevance)) {
    normalized.relevance = "低";
    warnings.push("文章 relevance 无效，已降为低");
  }
  if (!["高", "中", "低"].includes(normalized.importance)) {
    normalized.importance = "低";
    normalized.showByDefault = false;
    warnings.push("文章 importance 无效，已降为低并隐藏");
  }
  if (typeof normalized.showByDefault !== "boolean") {
    normalized.showByDefault = false;
    warnings.push("文章 showByDefault 无效，已隐藏");
  }
  if (!Array.isArray(normalized.briefingValue)) {
    normalized.briefingValue = [];
    normalized.showByDefault = false;
    warnings.push("文章 briefingValue 非数组，已重置并隐藏");
  }
  if (!Array.isArray(normalized.tags)) {
    normalized.tags = [];
  }
  if (!Array.isArray(normalized.companies)) {
    normalized.companies = [];
  }

  return { article: normalized, warning: warnings.join("；") };
}

function applyArticleSafetyPass(articles) {
  const diagnostics = {
    droppedArticles: [],
    hiddenBySafetyPass: [],
    articleWarnings: []
  };

  const safeArticles = [];
  for (const article of articles) {
    try {
    const normalized = normalizeRenderableArticle(article);
    if (!normalized.article) {
      diagnostics.droppedArticles.push({
        id: article?.id || "unknown",
        title: article?.title || article?.titleEn || article?.titleZh || "unknown article",
        reason: normalized.warning
      });
      console.warn(`Article dropped by structural safety: ${article?.title || article?.id || "unknown"} — ${normalized.warning}`);
      continue;
    }
    if (normalized.warning) {
      diagnostics.articleWarnings.push({
        id: normalized.article.id,
        title: normalized.article.title,
        reason: normalized.warning
      });
      console.warn(`Article repaired by structural safety: ${normalized.article.title} — ${normalized.warning}`);
    }

    const dropReason = getArticleDropReason(normalized.article);
    if (dropReason) {
      diagnostics.droppedArticles.push({
        id: normalized.article.id,
        title: normalized.article.title,
        reason: dropReason
      });
      console.warn(`Article dropped by business relevance: ${normalized.article.title} — ${dropReason}`);
      continue;
    }
    delete normalized.article.businessDropReason;

    const { article: repairedArticle } = repairSummaryFields(normalized.article);
    let safeArticle = repairedArticle;
    const reasons = [];

    const safetyEvaluation = evaluateArticleSafety(safeArticle);
    if (safetyEvaluation.shouldQuarantine) {
      reasons.push(safetyEvaluation.reason);
    }

    if (reasons.length) {
      const relevance = safetyEvaluation.recommendedRelevance || (safeArticle.relevance === "高" ? "中" : safeArticle.relevance);
      safeArticle = {
        ...safeArticle,
        showByDefault: false,
        relevance,
        importance: relevance === "低" ? "低" : safeArticle.importance,
        lowValueReason: safeArticle.lowValueReason || reasons.join("；")
      };
      diagnostics.hiddenBySafetyPass.push({
        id: safeArticle.id,
        title: safeArticle.title,
        reason: reasons.join("；")
      });
    }

    safeArticles.push(safeArticle);
    } catch (error) {
      diagnostics.droppedArticles.push({
        id: article?.id || "unknown",
        title: article?.title || article?.titleEn || article?.titleZh || "unknown article",
        reason: warningMessage(error)
      });
      warnSkippedArticle(article?.sourceId || "unknown", article, error);
    }
  }

  if (diagnostics.hiddenBySafetyPass.length > articles.length * 0.6) {
    console.warn(`Safety pass quarantined many articles: ${diagnostics.hiddenBySafetyPass.length}/${articles.length}`);
  }

  return { articles: safeArticles, diagnostics };
}

function getBriefingValueForIncrement(detectedIncrementType = "") {
  const briefingByIncrementType = {
    "商业可用性": "Technology shift",
    "产能扩张": "Supply signal",
    "客户首次采用或外部商业化": "Customer move",
    "技术路线变化": "Technology shift",
    "制造阶段里程碑": "Supply signal",
    "采购约束或供应链替代": "Supply signal",
    "系统级架构变化": "Technology shift",
    "量产": "Supply signal",
    "规模部署": "Customer move",
    "明确订单或合同": "Demand signal",
    "客户采用": "Customer move",
    "明确价格变化": "Cost signal",
    "供需变化或短缺": "Supply signal",
    "新技术路线或新架构": "Technology shift",
    "新标准正式发布": "Technology shift",
    "CAPEX、扩产或新工厂": "Capital allocation",
    "实质竞争格局变化": "Competitor move",
    "明确风险事件": "Risk event",
    "客户自研路线变化": "Customer move",
    "供应链或产能迁移": "Supply signal"
  };
  return briefingByIncrementType[detectedIncrementType] || "";
}

function applyBriefingSelection(articles) {
  const diagnostics = {
    defaultFeedDecisions: [],
    articleWarnings: []
  };
  const selectedArticles = articles.map((article) => {
    const articleText = [
      article.title,
      article.titleZh,
      article.titleEn,
      ...(article.tags || []),
      ...(article.companies || [])
    ].filter(Boolean).join(" ");
    const defaultFeedDecision = article._defaultFeedDecision || evaluateDefaultFeedDecision(article);
    const briefingValue = Array.isArray(article.briefingValue) ? [...article.briefingValue] : [];
    if (briefingValue.length === 0 && defaultFeedDecision.detectedIncrementType) {
      const supplementalBriefingValue = getBriefingValueForIncrement(defaultFeedDecision.detectedIncrementType);
      if (supplementalBriefingValue) {
        briefingValue.push(supplementalBriefingValue);
      } else {
        diagnostics.articleWarnings.push({
          id: article.id,
          title: article.title,
          reason: `存在增量证据但 briefingValue 为空：${defaultFeedDecision.detectedIncrementType}`
        });
      }
    }
    let defaultHideReason = defaultFeedDecision.defaultHideReason;
    if (!defaultHideReason && article.lowValueReason) {
      defaultHideReason = "safety hidden";
    } else if (!defaultHideReason && hasWeakTopicWithoutLandingSignal(articleText)) {
      defaultHideReason = "存在增量但被弱主题业务落点规则拦截";
    }
    const lacksAttributableSummary = hasFactlessGeneratedSummary(article);
    if (lacksAttributableSummary) {
      diagnostics.articleWarnings.push({
        id: article.id,
        title: article.title,
        reason: "来源未保留足够的可归因摘要证据"
      });
    }
    if (!defaultHideReason && lacksAttributableSummary) {
      defaultHideReason = "缺少可归因的事实摘要";
    }
    const showByDefault = !defaultHideReason;
    const defaultFeedAudit = {
      detectedIncrementType: defaultFeedDecision.detectedIncrementType,
      detectedIncrementEvidence: defaultFeedDecision.detectedIncrementEvidence,
      eventType: defaultFeedDecision.eventType,
      eventStage: defaultFeedDecision.eventStage,
      evidenceConfidence: defaultFeedDecision.evidenceConfidence,
      eventEvidenceText: defaultFeedDecision.eventEvidenceText,
      substantiveSupplyChainEvidence: Boolean(article._hasSubstantiveSupplyChainEvidence),
      defaultHideReason
    };
    diagnostics.defaultFeedDecisions.push({
      id: article.id,
      title: article.title,
      relevance: article.relevance,
      importance: article.importance,
      showByDefault,
      ...defaultFeedAudit
    });
    const { _defaultFeedDecision, _hasSubstantiveSupplyChainEvidence, ...publicArticle } = article;
    return {
      ...publicArticle,
      briefingValue,
      showByDefault,
      defaultFeedAudit
    };
  });
  return { articles: selectedArticles, diagnostics };
}

async function loadActiveConfiguredSources() {
  try {
    const sourceFile = await fs.readFile(sourcesPath, "utf8");
    const configuredSources = new vm.Script(`${sourceFile}\nradarSources;`, { filename: "sources.js" })
      .runInNewContext(Object.create(null));
    return configuredSources.filter((source) => source.active === true);
  } catch (error) {
    const message = sanitizeDiagnosticError(error);
    funnelWarnings.push(`source configuration could not be read — ${message}`);
    console.warn(`Source funnel configuration warning: ${message}`);
    return [];
  }
}

function updateFinalSourceMetrics({ dedupedArticles, safetyResult, articles }) {
  const sourceById = new Map(dedupedArticles.map((article) => [article.id, article.sourceId]));
  for (const item of safetyResult.diagnostics.droppedArticles) {
    const metric = getSourceMetric(sourceById.get(item.id));
    if (metric) metric.dropped += 1;
  }
  for (const item of safetyResult.diagnostics.hiddenBySafetyPass) {
    const metric = getSourceMetric(sourceById.get(item.id));
    if (metric) metric.safetyHidden += 1;
  }
  for (const article of articles) {
    const metric = getSourceMetric(article.sourceId);
    if (!metric) continue;
    metric.retained += 1;
    if (metric.retainedExamples.length < 10) {
      metric.retainedExamples.push({ title: article.title, url: article.sourceUrl, publishedAt: article.publishedAt });
    }
    if (article.showByDefault === true) metric.defaultVisible += 1;
  }
}

function finalizeExecutedSourceStatuses() {
  for (const metric of sourceMetrics.values()) {
    if (metric.status === "fetch_failed") {
      metric.zeroResultReason = metric.fetchError[0] || "all discovery requests failed";
      continue;
    }
    if (metric.status !== "executed") continue;
    if (["rss", "html"].includes(metric.processType) && metric.feedFetchSuccess === 0) {
      metric.status = "fetch_failed";
      metric.zeroResultReason = metric.fetchError[0] || "all discovery requests failed";
    } else if (metric.rawParsed === 0) {
      metric.status = "fetched_zero_parsed";
      metric.zeroResultReason = "discovery page or feed contained no matching article links";
    } else if (metric.afterLimit === 0 && metric.articleTransformSucceeded === 0) {
      metric.status = "fetched_zero_after_filter";
      metric.zeroResultReason = metric.requiredFieldsPassed === 0
        ? "article title, URL or publication date missing"
        : metric.recentPassed === 0
          ? "no articles within 45 days"
          : "no candidate selected for body fetch";
    }
  }
}

function sumMetric(metrics, field) {
  return metrics.reduce((total, metric) => total + (typeof metric[field] === "number" ? metric[field] : 0), 0);
}

async function writeSourceFunnelDiagnostics({ dedupedArticles, safetyResult, articles, v3Diagnostics = null }) {
  try {
    const configuredSources = await loadActiveConfiguredSources();
    for (const source of configuredSources) {
      if (!sourceMetrics.has(source.id)) {
        registerSourceMetric({
          sourceId: source.id,
          sourceName: source.name,
          processType: source.fetchType || "not_executed",
          status: "configured_not_executed"
        });
        const metric = getSourceMetric(source.id);
        for (const field of [
          "feedFetchSuccess", "feedFetchFailure", "jsonFetchSuccess", "jsonFetchFailure", "rawParsed",
          "sourceDeduped", "requiredFieldsPassed", "recentPassed", "includePassed", "excludePassed",
          "includeSignalMissed", "excludeSignalMatched",
          "beforeLimit", "afterLimit", "articleTransformSucceeded", "articleTransformFailure",
          "globalDeduped", "globalDuplicateDropped", "deferredForDetail", "bodyFetchAttempted", "bodyFetchSuccess", "bodyCachedFullText", "bodyFetchFailure", "bodyExtractInsufficient",
          "dropped", "safetyHidden", "retained", "defaultVisible", "reviewedHomepage"
        ]) metric[field] = null;
      }
    }

    updateFinalSourceMetrics({ dedupedArticles, safetyResult, articles });
    finalizeExecutedSourceStatuses();

    const configuredOrder = new Map(configuredSources.map((source, index) => [source.id, index]));
    const metrics = [...sourceMetrics.values()].sort((a, b) =>
      (configuredOrder.get(a.sourceId) ?? Number.MAX_SAFE_INTEGER) -
      (configuredOrder.get(b.sourceId) ?? Number.MAX_SAFE_INTEGER)
    );
    const executedMetrics = metrics.filter((metric) => metric.status !== "configured_not_executed");
    const rssMetrics = executedMetrics.filter((metric) => ["rss", "html"].includes(metric.processType));
    const jsonMetrics = executedMetrics.filter((metric) => metric.processType === "json");
    const diagnostic = {
      generatedAt: collectionLastUpdatedAt,
      runId: process.env.GITHUB_RUN_ID || null,
      pipelineVersion: funnelPipelineVersion,
      filterMode: newsFilterMode,
      stageOrder: v3Enabled
        ? ["feed fetch", "RSS or HTML parse", "source dedupe", "required fields", "45-day recency", "include/exclude diagnostic signals", "stable candidate ID", "fair detail budget", "article transform", "global dedupe", "V3 classification", "retained", "default visible", "cloud review"]
        : ["feed fetch", "RSS parse", "source dedupe", "required fields", "45-day recency", "include", "exclude", "limit", "article transform", "global dedupe", "drop/safety", "retained", "default visible"],
      metricNotes: {
        rawParsed: "RSS entries or HTML article links parsed across successful discovery requests; SEC counts inspected recent filing rows.",
        latestArticleDate: "Latest dated item discovered by this source; null if no dated items were found.",
        bodyFetchSuccess: "Article page requests in this run that yielded usable body evidence.",
        bodyFeedFullText: "Candidate articles supplied with full text by the publisher's RSS feed.",
        bodyCachedFullText: "Previously completed article snapshots reused with full body evidence; not fetched in this run.",
        bodyFetchAttempted: "Selected article pages requested for full-text extraction.",
        bodyFetchFailure: "Selected article page requests that failed before extraction.",
        bodyExtractInsufficient: "Selected article pages fetched, but no usable body paragraphs were extracted.",
        reviewedHomepage: "Final homepage count after cloud model review; populated only after the review application step.",
        discoveredExamples: "Up to five public article references discovered from this source.",
        retainedExamples: "Up to ten public articles retained from this source before cloud review.",
        zeroResultReason: "The earliest known reason this source produced no selected articles; use stage counts for more detail.",
        sourceDeduped: "Entries remaining after per-source URL/title/semantic dedupe; null when the source has no such stage.",
        requiredFieldsPassed: "Source-deduped RSS entries with title, link and publishedAt.",
        recentPassed: "Required-field RSS entries within the configured 45-day window.",
        includePassed: "Recent RSS entries passing include; equals the prior stage when include is not configured.",
        excludePassed: "Include-passing RSS entries not matching exclude; equals the prior stage when exclude is not configured.",
        beforeLimit: "Entries immediately before the source limit.",
        afterLimit: "Entries selected after the source limit and offered to article transformation.",
        includeSignalMissed: "V3 diagnostic only: recent entries not matching the source include expression; never removed for this reason.",
        excludeSignalMatched: "V3 diagnostic only: recent entries matching the source exclude expression; never removed for this reason.",
        deferredForDetail: "V3 candidates retained with base metadata but deferred from full-text fetching by the bounded fair queue.",
        articleTransformSucceeded: "Articles successfully produced before global dedupe.",
        globalDeduped: "Articles from this source retained by cross-source dedupe.",
        dropped: "Globally deduped articles removed by structural or business drop rules.",
        safetyHidden: "Retained articles hidden by the final safety pass.",
        retained: "Articles from this source written to real-data.js.",
        defaultVisible: "Retained articles with showByDefault=true."
      },
      sourceMetrics: metrics,
      overallMetrics: {
        configuredActiveSources: configuredSources.length,
        executedSources: executedMetrics.length,
        configuredNotExecutedSources: metrics.filter((metric) => metric.status === "configured_not_executed").length,
        rss: {
          feedFetchSuccess: sumMetric(rssMetrics, "feedFetchSuccess"),
          feedFetchFailure: sumMetric(rssMetrics, "feedFetchFailure"),
          rawParsed: sumMetric(rssMetrics, "rawParsed"),
          sourceDeduped: sumMetric(rssMetrics, "sourceDeduped"),
          requiredFieldsPassed: sumMetric(rssMetrics, "requiredFieldsPassed"),
          recentPassed: sumMetric(rssMetrics, "recentPassed"),
          includePassed: sumMetric(rssMetrics, "includePassed"),
          excludePassed: sumMetric(rssMetrics, "excludePassed"),
          beforeLimit: sumMetric(rssMetrics, "beforeLimit"),
          afterLimit: sumMetric(rssMetrics, "afterLimit")
        },
        json: {
          requestSuccess: sumMetric(jsonMetrics, "jsonFetchSuccess"),
          requestFailure: sumMetric(jsonMetrics, "jsonFetchFailure"),
          rawParsed: sumMetric(jsonMetrics, "rawParsed"),
          beforeLimit: sumMetric(jsonMetrics, "beforeLimit"),
          afterLimit: sumMetric(jsonMetrics, "afterLimit")
        },
        combined: {
          articleTransformSucceeded: sumMetric(executedMetrics, "articleTransformSucceeded"),
          articleTransformFailure: sumMetric(executedMetrics, "articleTransformFailure"),
          globalDeduped: sumMetric(executedMetrics, "globalDeduped"),
          globalDuplicateDropped: sumMetric(executedMetrics, "globalDuplicateDropped"),
          bodyFetchAttempted: sumMetric(executedMetrics, "bodyFetchAttempted"),
          bodyFetchSuccess: sumMetric(executedMetrics, "bodyFetchSuccess"),
          bodyFeedFullText: sumMetric(executedMetrics, "bodyFeedFullText"),
          bodyCachedFullText: sumMetric(executedMetrics, "bodyCachedFullText"),
          bodyFetchFailure: sumMetric(executedMetrics, "bodyFetchFailure"),
          bodyExtractInsufficient: sumMetric(executedMetrics, "bodyExtractInsufficient"),
          dropped: safetyResult.diagnostics.droppedArticles.length,
          safetyHidden: safetyResult.diagnostics.hiddenBySafetyPass.length,
          retained: articles.length,
          defaultVisible: articles.filter((article) => article.showByDefault === true).length
        }
      },
      v3Diagnostics,
      warnings: [...new Set(funnelWarnings)]
    };

    await fs.mkdir(new URL("./", funnelOutputPath), { recursive: true });
    await fs.writeFile(funnelOutputPath, `${JSON.stringify(diagnostic, null, 2)}\n`, "utf8");
    console.log(`Source funnel diagnostics written to outputs/news-source-funnel/latest.json`);
  } catch (error) {
    console.warn(`Source funnel diagnostics could not be written: ${sanitizeDiagnosticError(error)}`);
  }
}

function runFunnelEquivalenceTest() {
  const currentDate = collectionAsOfDate;
  const fixtureConfig = {
    sourceId: "fixture_source",
    sourceName: "Fixture Source",
    feedUrls: ["https://example.com/feed"],
    fallbackIndustry: "数据中心硬件",
    limit: 2,
    include: /server|connector/i,
    exclude: /deal/i
  };
  const fixtureItems = [
    { title: "AI server rack enters mass production", link: "https://example.com/1", publishedAt: currentDate, description: "server rack power connector" },
    { title: "Duplicate URL", link: "https://example.com/1?ref=duplicate", publishedAt: currentDate, description: "server" },
    { title: "Connector capacity expansion", link: "https://example.com/2", publishedAt: currentDate, description: "connector factory expansion" },
    { title: "Server deal", link: "https://example.com/3", publishedAt: currentDate, description: "server deal" },
    { title: "Unrelated item", link: "https://example.com/4", publishedAt: currentDate, description: "general software" },
    { title: "Missing date", link: "https://example.com/5", publishedAt: "", description: "server" },
    { title: "Old server item", link: "https://example.com/6", publishedAt: "2000-01-01", description: "server" }
  ];
  const legacyItems = dedupeArticles(fixtureItems)
    .filter((item) => item.title && item.link && item.publishedAt)
    .filter((item) => isRecentEnough(item.publishedAt, 45))
    .filter((item) => {
      const text = `${item.title} ${fixtureConfig.filterTitleOnly ? "" : item.description} ${item.link}`;
      return (!fixtureConfig.include || fixtureConfig.include.test(text)) && (!fixtureConfig.exclude || !fixtureConfig.exclude.test(text));
    })
    .slice(0, fixtureConfig.limit);
  const metric = createSourceMetric({
    sourceId: fixtureConfig.sourceId,
    sourceName: fixtureConfig.sourceName,
    processType: "rss",
    feedUrls: fixtureConfig.feedUrls,
    limit: fixtureConfig.limit
  });
  metric.rawParsed = fixtureItems.length;
  const instrumentedItems = filterEditorialItems(fixtureConfig, fixtureItems, metric);
  const buildArticles = (items) => applyBriefingSelection(applyArticleSafetyPass(items.map((item) => analyzeArticle({
    id: createId(["fixture", item.publishedAt, item.title]),
    title: item.title,
    signalCategory: "产品",
    industry: fixtureConfig.fallbackIndustry,
    topic: "",
    companies: ["Fixture"],
    importance: "中",
    sourceId: fixtureConfig.sourceId,
    sourceUrl: item.link,
    publishedAt: item.publishedAt,
    summary: "",
    whyItMatters: "",
    tags: [],
    dataSourceType: "真实采集"
  }, `${item.title} ${item.description}`, fixtureConfig.sourceName))).articles).articles;
  const legacyArticles = buildArticles(legacyItems);
  const instrumentedArticles = buildArticles(instrumentedItems);
  const project = (articles) => articles.map((article) => ({
    id: article.id,
    title: article.title,
    relevance: article.relevance,
    importance: article.importance,
    showByDefault: article.showByDefault
  }));
  if (JSON.stringify(project(legacyArticles)) !== JSON.stringify(project(instrumentedArticles))) {
    throw new Error("Source funnel instrumentation changed fixed-fixture article behavior.");
  }
  console.log(`Source funnel equivalence passed: ${instrumentedArticles.length} articles; IDs, titles, order, relevance, priority and showByDefault match.`);
  console.log(`Fixture funnel: ${JSON.stringify(metric)}`);
}

async function runNewSourceRegressionTest() {
  const nvidiaBody = 'NVIDIA reported fiscal third-quarter data center revenue and described confirmed AI infrastructure demand, with dated results and a specific operating change.';
  const nvidiaArticle = await createEditorialArticle({
    sourceId: 'nvidia_newsroom', sourceName: 'NVIDIA Newsroom',
    fallbackIndustry: '数据中心硬件', useArticlePageForAnalysis: true
  }, {
    title: 'NVIDIA Announces Financial Results for Third Quarter Fiscal 2027',
    link: 'https://example.com/nvidia-results', publishedAt: '2026-11-17', description: ''
  }, { detailFetcher: async () => ({ text: nvidiaBody, bodyEvidence: [nvidiaBody] }) });
  if (nvidiaArticle.article.evidenceAvailability !== 'full_text'
    || nvidiaArticle.article.bodyEvidence?.[0] !== nvidiaBody) {
    throw new Error('NVIDIA official article body was not retained for V3 screening.');
  }
  const bodyContainerFixtures = [
    ['<div class="elementor-widget-theme-post-content"><p>Wiring harness manufacturers are testing a new automated crimping process on two production lines with measured cycle-time improvements.</p><p>The tests compare defect rates and connector reliability against the current process before a decision on wider deployment.</p><p>The supplier says the process remains in validation and no volume production date has been announced.</p></div>', '.elementor-widget-theme-post-content'],
    ['<div class="post_cnt"><p>A new optical interconnect design was validated in a rack-scale system and reduced power consumption during a measured trial.</p><p>The engineering team compared signal integrity and thermal behavior against the existing connector architecture.</p><p>Further reliability testing is required before the design can be adopted in production servers.</p></div>', '.post_cnt']
  ];
  for (const [html, selector] of bodyContainerFixtures) {
    const body = extractBody(html);
    if (body.bodyStatus !== "ok" || body.bodySelector !== selector) {
      throw new Error(`Article body container not extracted: ${selector}`);
    }
  }
  const samtecConfig = editorialRssSources.find((source) => source.sourceId === 'samtec_news');
  const samtecItems = parseHtmlListingLinks(
    '<a href="https://pr.ezwire.com/Samtec/2026-11/Samtec_PR/2026-11-03_Samtec_PR.html">Samtec launches new high-speed signal and power connectors</a><a href="/about/media-room/__BLOG_URL__">Placeholder blog link</a>',
    samtecConfig
  );
  if (samtecItems.length !== 1 || samtecItems[0].publishedAt !== '2026-11-03') {
    throw new Error('Samtec media-room listing did not select its dated external news release.');
  }
  const sameReport = dedupeArticles([
    { title: 'Dell Technologies Delivers Third Quarter Fiscal 2027 Financial Results', sourceUrl: 'https://example.com/official' },
    { title: '(PR) Dell Technologies Delivers Third Quarter Fiscal 2027 Financial Results', sourceUrl: 'https://example.com/reprint' },
    { title: 'Dell Technologies Delivers Fourth Quarter Fiscal 2027 Financial Results', sourceUrl: 'https://example.com/next-quarter' }
  ]);
  if (sameReport.length !== 2) throw new Error('Press-release reprint was not removed before model review.');
  const trendforceConfig = editorialRssSources.find((source) => source.sourceId === "trendforce_news");
  if (normalizeListingTitle("Liquid cooling platform deployedLiquid cooling platform deployed") !== "Liquid cooling platform deployed") {
    throw new Error("HTML listing duplicated its article title.");
  }
  const trendforceItems = parseHtmlListingLinks(
    '<a href="/presscenter/news/20261125-13321.html">Server demand changes and liquid cooling capacity outlook</a>',
    trendforceConfig
  );
  if (trendforceItems.length !== 1 || trendforceItems[0].publishedAt !== "2026-11-25") {
    throw new Error(`TrendForce current listing parsing failed: ${JSON.stringify(trendforceItems)}`);
  }
  const gasgooConfig = editorialRssSources.find((source) => source.sourceId === "gasgoo");
  const gasgooItems = parseHtmlListingLinks(
    '<a href="/news/202611/25I123456789C108.shtml">车企新一代区域控制器进入量产车型</a>',
    gasgooConfig
  );
  if (gasgooItems.length !== 1 || gasgooItems[0].publishedAt !== "2026-11-25") {
    throw new Error(`盖世汽车 listing parsing failed: ${JSON.stringify(gasgooItems)}`);
  }
  if (new TextDecoder("gbk").decode(Uint8Array.from([0xD0, 0xC2, 0xCE, 0xC5])) !== "新闻") {
    throw new Error("GBK decoding failed for 光纤在线 RSS and article pages.");
  }
  const chineseBody = extractBody(normalizeArticleBodyHtml(`<div class="news_text">某公司宣布新的800G光模块进入客户验证，正文公布了明确的产品对象、速率、样品阶段和客户测试条件，并说明测试由服务器厂商在真实机柜环境中开展。<br><br>该模块采用新的光互连设计，厂商称已在数据中心环境完成可靠性测试，披露了传输损耗和散热表现，但后续量产时间仍未披露。<br><br>公司同时表示现阶段仅提供工程样品，尚无正式订单，因此不能将测试活动写成规模应用或客户采购。<br><br>测试还比较了原有方案的功耗与布线密度，指出需要继续验证长期运行的稳定性，相关结果将用于决定下一阶段的系统设计。<br><br>厂商将在验证结束后披露是否扩大部署，当前尚无可核实的正式采购金额。<br><b>进一步了解</b>联系人与广告</div><div class="news_kw">关键字</div>`, "cfol_news"));
  if (chineseBody.bodyStatus !== "ok" || chineseBody.bodyEvidence.some((line) => line.includes("联系人与广告"))) {
    throw new Error(`光纤在线正文抽取失败: ${JSON.stringify(chineseBody)}`);
  }
  const supermicroItems = parseSupermicroListing(`<article class="press-release-field "><time datetime="2026-11-18T14:05:00Z">November 18</time><h3 class="post-title"><a href="/en/pressreleases/server-shipping">Servers Now Shipping</a></h3><div class="post-description">Shipping server racks.</div></article>`);
  if (supermicroItems.length !== 1 || supermicroItems[0].publishedAt !== "2026-11-18" ||
      supermicroItems[0].link !== "https://www.supermicro.com/en/pressreleases/server-shipping" ||
      supermicroItems[0].description !== "Shipping server racks.") {
    throw new Error(`Supermicro listing parsing failed: ${JSON.stringify(supermicroItems)}`);
  }
  const feedFixtures = [
    {
      sourceId: "cfol_news",
      xml: `<rss><channel><item><title><![CDATA[光模块量产]]></title><link><![CDATA[http://www.c-fol.net/news/example.html]]></link><pubDate>2026-11-23 23:30:05</pubDate><description><![CDATA[800G 光模块进入量产。]]></description></item></channel></rss>`,
      expected: { title: "光模块量产", link: "http://www.c-fol.net/news/example.html", publishedAt: "2026-11-23", description: "800G 光模块进入量产。" }
    },
    {
      sourceId: "apple_newsroom",
      xml: `<feed xmlns="http://www.w3.org/2005/Atom"><entry><updated>2026-10-20T12:00:00Z</updated><title>Apple Manufacturing Program</title><link href="https://example.com/apple"/><content>Supplier expansion</content></entry></feed>`,
      expected: { title: "Apple Manufacturing Program", link: "https://example.com/apple", publishedAt: "2026-10-20", description: "Supplier expansion" }
    },
    {
      sourceId: "marvell_newsroom",
      xml: `<rss><channel><item><title>Marvell 3.2T Retimer</title><link>https://example.com/marvell</link><pubDate>Tue, 13 Oct 2026 09:05:00 -0400</pubDate><description></description></item></channel></rss>`,
      expected: { title: "Marvell 3.2T Retimer", link: "https://example.com/marvell", publishedAt: "2026-10-13", description: "" }
    },
    {
      sourceId: "vertiv_news",
      xml: `<rss><channel><item><title>Vertiv DSX Deployment</title><link>https://example.com/vertiv</link><pubDate>10/21/2026</pubDate><description>Polar applies the design to a 41 MW site.</description></item></channel></rss>`,
      expected: { title: "Vertiv DSX Deployment", link: "https://example.com/vertiv", publishedAt: "2026-10-21", description: "Polar applies the design to a 41 MW site." }
    },
    {
      sourceId: "vertiv_news_malformed_same_host_url",
      xml: `<rss><channel><item><title>Vertiv Earnings</title><link>https://www.vertiv.com/http://www.vertiv.com/third-quarter-2026-earnings-release</link><pubDate>10/28/2026</pubDate><description>Quarterly results.</description></item></channel></rss>`,
      expected: { title: "Vertiv Earnings", link: "https://www.vertiv.com/third-quarter-2026-earnings-release", publishedAt: "2026-10-28", description: "Quarterly results." }
    },
    {
      sourceId: "cross_host_nested_url_not_unwrapped",
      xml: `<rss><channel><item><title>Cross-host URL</title><link>https://example.com/https://other.example.net/article</link><pubDate>10/28/2026</pubDate><description>Untrusted nested URL.</description></item></channel></rss>`,
      expected: { title: "Cross-host URL", link: "https://example.com/https://other.example.net/article", publishedAt: "2026-10-28", description: "Untrusted nested URL." }
    }
  ];
  for (const fixture of feedFixtures) {
    const parsed = parseRssItems(fixture.xml);
    if (parsed.length !== 1 || JSON.stringify(parsed[0]) !== JSON.stringify(fixture.expected)) {
      throw new Error(`Feed fixture failed for ${fixture.sourceId}: ${JSON.stringify(parsed)}`);
    }
  }

  const articleFixtures = [
    {
      role: "positive",
      sourceId: "marvell_newsroom",
      sourceName: "Marvell Newsroom",
      industry: "数据中心硬件",
      title: "Marvell Bolsters Connectivity Portfolio with New 3.2T Protocol-aware Retimer and Second-generation 1.6T AEC DSP",
      description: "The 3nm devices are sampling to customers for 224G AI rack connectivity, active electrical cables and backplanes."
    },
    {
      role: "positive",
      sourceId: "vertiv_news",
      sourceName: "Vertiv News & Insights",
      industry: "数据中心硬件",
      title: "Vertiv targets up to 30% more cumulative AI token output using NVIDIA DSX",
      description: "Polar Data Centers is applying the factory-built power, liquid cooling and rack deployment approach to the first 41 MW phase in Norway."
    },
    {
      role: "negative",
      sourceId: "apple_newsroom",
      sourceName: "Apple Newsroom",
      industry: "3C 产品",
      title: "Apple announces American Manufacturing Program partners for latest iPhone lineup",
      description: "Apple announced new and expanded supplier partnerships for critical materials, camera components, chips and advanced packaging."
    },
    {
      role: "negative",
      sourceId: "apple_newsroom",
      sourceName: "Apple Newsroom",
      industry: "3C 产品",
      title: "Developers bring incredible new app experiences to iPhone Duo",
      description: "Users can discover apps and games optimized for the device."
    },
    {
      role: "negative",
      sourceId: "apple_newsroom",
      sourceName: "Apple Newsroom",
      industry: "3C 产品",
      title: "iPhone Duo arrives at Apple Store locations worldwide",
      description: "Customers visited stores for launch-day demonstrations and retail purchases."
    },
    {
      role: "negative",
      sourceId: "vertiv_news",
      sourceName: "Vertiv News & Insights",
      industry: "数据中心硬件",
      title: "Vertiv announces North America Partner Award winners",
      description: "The company honored channel partners for performance and collaboration."
    },
    {
      role: "negative",
      sourceId: "vertiv_news",
      sourceName: "Vertiv News & Insights",
      industry: "数据中心硬件",
      title: "Vertiv appoints executive to lead global manufacturing",
      description: "The executive joined the company to lead manufacturing and operational excellence."
    },
    {
      role: "negative",
      sourceId: "marvell_newsroom",
      sourceName: "Marvell Newsroom",
      industry: "数据中心硬件",
      title: "Marvell to showcase open AI infrastructure solutions at industry event",
      description: "The company will demonstrate products at its conference booth."
    },
    {
      role: "boundary",
      sourceId: "marvell_newsroom",
      sourceName: "Marvell Newsroom",
      industry: "数据中心硬件",
      title: "Marvell unveils second-generation CXL 3.2 memory expanders",
      description: "The six-channel controllers add PCIe 6 connectivity and are expected to sample in Q1 2027."
    },
    {
      role: "negative",
      sourceId: "apple_newsroom",
      sourceName: "Apple Newsroom",
      industry: "3C 产品",
      title: "Apple announces the next generation of HomePod mini",
      description: "Apple announced a consumer smart speaker with enhanced audio features and new colors."
    }
  ];

  const auditRows = [];
  for (const [index, fixture] of articleFixtures.entries()) {
    const sourceConfig = editorialRssSources.find((config) => config.sourceId === fixture.sourceId);
    if (!sourceConfig) {
      if (fixture.role !== "negative") throw new Error(`Active source is missing: ${fixture.sourceId}`);
      auditRows.push({ role: fixture.role, sourceId: fixture.sourceId, title: fixture.title, outcome: "source_removed", showByDefault: false });
      continue;
    }
    const filterText = `${fixture.title} ${sourceConfig?.filterTitleOnly ? "" : fixture.description}`;
    const sourceFiltered = Boolean(sourceConfig?.exclude?.test(filterText));
    if (sourceFiltered) {
      auditRows.push({
        role: fixture.role,
        sourceId: fixture.sourceId,
        title: fixture.title,
        outcome: "source_filtered",
        relevance: null,
        importance: null,
        showByDefault: false,
        lowValueReason: "",
        defaultHideReason: "source title filter"
      });
      continue;
    }
    const rawText = `${fixture.title} ${fixture.description}`;
    const analyzed = analyzeArticle({
      id: `new_source_fixture_${index + 1}`,
      title: fixture.title,
      signalCategory: "产品",
      industry: fixture.industry,
      topic: "",
      companies: extractCompanies(rawText, [fixture.sourceName]),
      importance: "中",
      sourceId: fixture.sourceId,
      sourceUrl: `https://example.com/${fixture.sourceId}/${index + 1}`,
      publishedAt: collectionAsOfDate,
      summary: "",
      whyItMatters: "",
      tags: [],
      dataSourceType: "固定测试",
      originalLanguage: "en"
    }, rawText, fixture.sourceName);
    const safetyResult = applyArticleSafetyPass([analyzed]);
    const selectionResult = applyBriefingSelection(safetyResult.articles);
    const result = selectionResult.articles[0];
    const row = {
      role: fixture.role,
      sourceId: fixture.sourceId,
      title: fixture.title,
      outcome: result ? "retained" : "dropped",
      relevance: result?.relevance || null,
      importance: result?.importance || null,
      showByDefault: result?.showByDefault ?? false,
      lowValueReason: result?.lowValueReason || "",
      defaultHideReason: result?.defaultFeedAudit?.defaultHideReason || ""
    };
    if (fixture.role === "negative" && row.showByDefault) {
      throw new Error(`Negative new-source fixture entered the default feed: ${fixture.title}`);
    }
    auditRows.push(row);
  }

  const missingDetailBase = analyzeArticle({
    id: "new_source_fixture_missing_detail",
    title: "Marvell Announces Data Infrastructure Product",
    signalCategory: "产品",
    industry: "数据中心硬件",
    topic: "",
    companies: ["Marvell"],
    importance: "中",
    sourceId: "marvell_newsroom",
    sourceUrl: "https://example.com/marvell/missing",
    publishedAt: collectionAsOfDate,
    summary: "",
    whyItMatters: "",
    tags: [],
    dataSourceType: "固定测试",
    originalLanguage: "en"
  }, "Marvell Announces Data Infrastructure Product", "Marvell Newsroom");
  const missingDetail = applyMissingOfficialDetailFallback(
    missingDetailBase,
    { sourceName: "Marvell Newsroom" },
    { title: missingDetailBase.title, publishedAt: missingDetailBase.publishedAt },
    new Error("fixture detail fetch failure")
  );
  if (missingDetail.showByDefault || missingDetail.briefingValue.length || !missingDetail.lowValueReason) {
    throw new Error("Missing Marvell detail fallback did not hide the title-only article safely.");
  }

  const repeatedTitle = "Vertiv Coolant Distribution Unit qualified as NVIDIA DSX ready";
  const repeatedTitleEvidence = "Vertiv announced its 2.3 MW coolant distribution unit qualified as NVIDIA DSX Ready for direct-to-chip cooling deployments.";
  const repeatedTitleArticle = analyzeArticle({
    id: "new_source_fixture_repeated_title",
    title: repeatedTitle,
    signalCategory: "产品",
    industry: "数据中心硬件",
    topic: "",
    companies: ["Vertiv", "NVIDIA"],
    importance: "中",
    sourceId: "vertiv_news",
    sourceUrl: "https://example.com/vertiv/repeated-title",
    publishedAt: collectionAsOfDate,
    summary: "",
    whyItMatters: "",
    tags: [],
    dataSourceType: "固定测试",
    originalLanguage: "en"
  }, `${repeatedTitle} ${repeatedTitleEvidence}`, "Vertiv News & Insights");
  if (!/2\.3 MW coolant distribution unit qualified as NVIDIA DSX Ready/i.test(repeatedTitleArticle.summary) || /This update on/i.test(repeatedTitleArticle.summary)) {
    throw new Error(`Repeated-title summary evidence was not preserved: ${repeatedTitleArticle.summary}`);
  }

  const guideFixture = analyzeArticle({
    id: "new_source_fixture_lifestyle_guide",
    title: "Company releases new guide to help families build healthy digital habits",
    signalCategory: "公司动态",
    industry: "3C 产品",
    topic: "",
    companies: ["Company"],
    importance: "中",
    sourceId: "apple_newsroom",
    sourceUrl: "https://example.com/lifestyle-guide",
    publishedAt: collectionAsOfDate,
    summary: "",
    whyItMatters: "",
    tags: [],
    dataSourceType: "固定测试",
    originalLanguage: "en"
  }, "The guide provides parents with screen-time, sleep, exercise and family media advice.", "Official Newsroom");
  if (applyArticleSafetyPass([guideFixture]).articles.length !== 0) {
    throw new Error("Lifestyle guide fixture was not dropped.");
  }

  const standardGuideFixture = analyzeArticle({
    id: "new_source_fixture_standard_guide",
    title: "Consortium publishes implementation guide for newly ratified PCIe 7.0 standard",
    signalCategory: "技术",
    industry: "核心零部件",
    topic: "",
    companies: ["Consortium"],
    importance: "中",
    sourceId: "eetimes",
    sourceUrl: "https://example.com/new-standard-guide",
    publishedAt: collectionAsOfDate,
    summary: "",
    whyItMatters: "",
    tags: [],
    dataSourceType: "固定测试",
    originalLanguage: "en"
  }, "The PCIe 7.0 standard was formally ratified with a new interconnect architecture and implementation requirements.", "Consortium");
  if (applyArticleSafetyPass([standardGuideFixture]).articles.length !== 1) {
    throw new Error("Guide with a formally ratified new hardware standard was incorrectly dropped.");
  }

  console.log("New source feed parsing passed: Apple Atom, Marvell RSS and Vertiv RSS.");
  for (const row of auditRows) console.log(`New source fixture: ${JSON.stringify(row)}`);
  console.log(`New source missing-detail fallback: ${JSON.stringify({ relevance: missingDetail.relevance, importance: missingDetail.importance, showByDefault: missingDetail.showByDefault, lowValueReason: missingDetail.lowValueReason })}`);
  console.log("Summary and mature-guide regression passed: repeated title evidence retained, lifestyle guide dropped, new-standard guide retained.");
}

async function probeNewsSources() {
  const requested = new Set((process.env.NEWS_SOURCE_IDS || "").split(",").filter(Boolean));
  const configs = editorialRssSources.filter((source) => !requested.size || requested.has(source.sourceId));
  const results = await Promise.allSettled(configs.map(fetchEditorialRssCandidates));
  const bodyLimit = Math.max(0, Math.min(3, Number(process.env.NEWS_SOURCE_PROBE_BODY || 0) || 0));
  for (const [index, result] of results.entries()) {
    const metric = getSourceMetric(configs[index].sourceId);
    let bodyFetched = 0;
    const bodyErrors = [];
    if (bodyLimit && result.status === "fulfilled") {
      const inspected = await Promise.allSettled(result.value.slice(0, bodyLimit).map((item) =>
        item.feedBody?.length ? Promise.resolve({bodyEvidence:item.feedBody}) : fetchArticleText(item.link, configs[index].sourceId)
      ));
      for (const entry of inspected) {
        if (entry.status === "fulfilled" && entry.value.bodyEvidence?.length) bodyFetched += 1;
        if (entry.status === "rejected") bodyErrors.push(sanitizeDiagnosticError(entry.reason));
      }
    }
    console.log(JSON.stringify({
      sourceId: configs[index].sourceId,
      status: result.status === "rejected" ? "error" : metric?.status,
      latestArticleDate: metric?.latestArticleDate || null,
      fetched: metric?.feedFetchSuccess || 0,
      discovered: metric?.rawParsed || 0,
      candidateCount: result.status === "fulfilled" ? result.value.length : 0,
      bodyFetched,
      errors: [...(metric?.fetchError || []), ...bodyErrors, ...(result.status === "rejected" ? [sanitizeDiagnosticError(result.reason)] : [])]
    }));
  }
}

function runSupplyChainSafetyRegressionTest() {
  const positiveFixtures = [
    {
      title: "NVIDIA expands AI rack manufacturing partners",
      description: "NVIDIA announced new and expanded supplier partnerships for AI rack power modules and cooling assemblies."
    },
    {
      title: "Google expands data center power manufacturing program",
      description: "Google signed an expanded supplier agreement to produce rack power modules at a new manufacturing facility."
    }
  ];
  const negativeFixtures = [
    ["Apple retail availability", "The latest devices arrive at stores worldwide."],
    ["Apple app update", "Developers released apps and Creator Studio software updates."],
    ["Vertiv partner award", "Vertiv recognized award winners at its annual event."],
    ["Vertiv executive appointment", "Vertiv appointed a new executive."],
    ["Vertiv consulting guide", "A guide explains established data center practices."],
    ["Marvell quarterly dividend", "Marvell declared a quarterly dividend payment."],
    ["Marvell event showcase", "Marvell will showcase products at an industry event."],
    ["Marvell cloud payment software", "The companies announced a cloud payments security solution."],
    ["NVIDIA open models", "NVIDIA released developer models and software tools."],
    ["Mature technical explainer", "A guide compares established connector design principles without a new product or standard."]
  ];

  for (const fixture of positiveFixtures) {
    const evidence = `${fixture.title} ${fixture.description}`;
    if (!hasSubstantiveSupplyChainManufacturingEvidence(evidence)) {
      throw new Error(`Substantive supply-chain fixture was not recognized: ${fixture.title}`);
    }
  }
  for (const [title, description] of negativeFixtures) {
    if (hasSubstantiveSupplyChainManufacturingEvidence(`${title} ${description}`)) {
      throw new Error(`Low-value fixture incorrectly received the supply-chain safety exception: ${title}`);
    }
  }

  const datacomFixture = analyzeArticle({
    id: "supply_chain_safety_fixture_datacom",
    title: positiveFixtures[0].title,
    signalCategory: "供应链",
    industry: "数据中心硬件",
    topic: "",
    companies: ["NVIDIA"],
    importance: "中",
    sourceId: "nvidia_newsroom",
    sourceUrl: "https://example.com/ai-rack-manufacturing",
    publishedAt: collectionAsOfDate,
    summary: "",
    whyItMatters: "",
    tags: [],
    dataSourceType: "固定测试",
    originalLanguage: "en"
  }, `${positiveFixtures[0].title} ${positiveFixtures[0].description}`, "NVIDIA Newsroom");
  const safetyResult = applyArticleSafetyPass([datacomFixture]);
  const selected = applyBriefingSelection(safetyResult.articles).articles[0];
  if (!selected || selected.lowValueReason === "高相关判断仅依赖泛公司/技术词" || selected.relevance !== "高") {
    throw new Error("AI rack manufacturing fixture remained hidden by the generic-company safety rule.");
  }

  console.log(`Supply-chain safety regression passed: ${positiveFixtures.length} positive and ${negativeFixtures.length} negative evidence fixtures.`);
  console.log(`AI rack manufacturing safety fixture: ${JSON.stringify({ relevance: selected.relevance, importance: selected.importance, showByDefault: selected.showByDefault, lowValueReason: selected.lowValueReason || "" })}`);
}

function runProductionQualityRegressionTest() {
  const fixtures = [
    {
      id: "quality_google_vera_rubin",
      title: "Google Cloud announces Vera Rubin systems will be generally available next month",
      sourceId: "nvidia_newsroom",
      sourceName: "NVIDIA Newsroom",
      description: "Google Cloud announced Vera Rubin systems will become generally available next month, with deployment in Europe planned for the following quarter.",
      expectedIndustry: "数据中心硬件",
      expectedDefault: true
    },
    {
      id: "quality_nvidia_capacity",
      title: "NVIDIA and Supply Chain Partners Expand Capacity to Accelerate AI Infrastructure Buildout",
      sourceId: "nvidia_newsroom",
      sourceName: "NVIDIA Newsroom",
      description: "NVIDIA today announced plans with a group of supply chain partners to expand global manufacturing capacity to meet growing demand for its accelerated computing and full-stack AI factory platform.",
      expectedIndustry: "数据中心硬件",
      expectedDefault: true
    },
    {
      id: "quality_supermicro_rack",
      title: "Supermicro unveils 208kW liquid-cooled 48U Vera CPU rack architecture",
      sourceId: "servethehome",
      sourceName: "ServeTheHome",
      description: "The 48U rack is a 100% liquid-cooled system rated at 208 kW, integrating 256 CPUs, 22,528 cores and 45,056 threads for rack-scale deployment.",
      expectedIndustry: "数据中心硬件",
      expectedDefault: true
    },
    {
      id: "quality_consumer_pc_psu",
      title: "MSI launches PRO SN non-modular PC power supply",
      sourceId: "techpowerup",
      sourceName: "TechPowerUp",
      description: "The consumer ATX power supply is a routine desktop PC product with retail specifications and pricing.",
      expectedIndustry: "3C 产品",
      expectedDefault: false
    }
  ];

  const results = fixtures.map((fixture) => {
    const analyzed = analyzeArticle({
      id: fixture.id,
      title: fixture.title,
      signalCategory: "产品",
      industry: "3C 产品",
      topic: "",
      companies: extractCompanies(`${fixture.title} ${fixture.description}`, [fixture.sourceName]),
      importance: "中",
      sourceId: fixture.sourceId,
      sourceUrl: `https://example.com/${fixture.id}`,
      publishedAt: collectionAsOfDate,
      summary: "",
      whyItMatters: "",
      tags: [],
      dataSourceType: "固定测试",
      originalLanguage: "en"
    }, `${fixture.title} ${fixture.description}`, fixture.sourceName, fixture.description);
    const selected = applyBriefingSelection(applyArticleSafetyPass([analyzed]).articles).articles[0];
    if (!selected) {
      throw new Error(`Production quality fixture was dropped unexpectedly: ${fixture.title}`);
    }
    if (selected.industry !== fixture.expectedIndustry) {
      throw new Error(`Industry mismatch for ${fixture.title}: ${selected.industry}`);
    }
    if (selected.showByDefault !== fixture.expectedDefault) {
      throw new Error(`Default-feed mismatch for ${fixture.title}: ${selected.showByDefault}`);
    }
    if (fixture.expectedDefault && hasFactlessGeneratedSummary(selected)) {
      throw new Error(`Factless summary reached the default feed: ${fixture.title}`);
    }
    return {
      title: fixture.title,
      industry: selected.industry,
      relevance: selected.relevance,
      importance: selected.importance,
      showByDefault: selected.showByDefault,
      summary: selected.summary,
      defaultHideReason: selected.defaultFeedAudit?.defaultHideReason || ""
    };
  });

  const genericCandidate = applyBriefingSelection([{
    id: "quality_generic_fallback",
    title: "AI server rack capacity expansion",
    titleEn: "AI server rack capacity expansion",
    titleZh: "",
    sourceId: "eetimes",
    sourceUrl: "https://example.com/generic-fallback",
    publishedAt: collectionAsOfDate,
    originalLanguage: "en",
    relevance: "中",
    importance: "中",
    industry: "数据中心硬件",
    signalCategory: "供应链",
    briefingValue: ["Supply signal"],
    companies: [],
    tags: ["Server"],
    summary: fallbackSummaryFromTitle("AI server rack capacity expansion"),
    summaryZh: "",
    summaryEn: "",
    _defaultFeedDecision: {
      detectedIncrementType: "产能扩张",
      detectedIncrementEvidence: "capacity expansion",
      eventType: "capacity_expansion",
      eventStage: "confirmed_future",
      evidenceConfidence: "official",
      eventEvidenceText: "capacity expansion",
      defaultHideReason: "",
      showByDefault: true
    }
  }]);
  if (genericCandidate.articles[0].showByDefault || genericCandidate.articles[0].defaultFeedAudit.defaultHideReason !== "缺少可归因的事实摘要") {
    throw new Error("Factless generated summary was not isolated from the default feed.");
  }
  if (genericCandidate.diagnostics.articleWarnings.length !== 1) {
    throw new Error("Factless generated summary did not produce an article-level warning.");
  }

  console.log("Production quality regression passed.");
  for (const result of results) console.log(`Production quality fixture: ${JSON.stringify(result)}`);
  console.log(`Production quality generic fallback: ${JSON.stringify(genericCandidate.articles[0].defaultFeedAudit)}`);
}

async function mapWithConcurrency(items, concurrency, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      try {
        results[index] = { status: "fulfilled", value: await mapper(items[index], index) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length || 1) }, worker));
  return results;
}

async function loadV3QueueSafely(queuePath = v3QueuePath) {
  try {
    return await loadDeferredQueue(queuePath);
  } catch (error) {
    recordFunnelWarning("v3_queue", `queue restore failed; continuing without prior queue — ${sanitizeDiagnosticError(error)}`);
    return { version: 1, updatedAt: null, items: [] };
  }
}

async function saveV3QueueSafely(queue, queuePath = v3QueuePath) {
  try {
    await saveDeferredQueue(queuePath, queue);
  } catch (error) {
    recordFunnelWarning("v3_queue", `queue save failed; daily generation continues — ${sanitizeDiagnosticError(error)}`);
  }
}

function queueItemToCandidate(item) {
  return {
    id: item.id,
    candidateId: item.candidateId,
    sourceId: item.sourceId,
    title: item.title,
    link: item.url,
    url: item.url,
    publishedAt: item.publishedAt,
    description: item.summary || "",
    originalSummary: item.summary || "",
    restoredFromDeferredQueue: true
  };
}

async function collectV3EditorialArticles() {
  const previousQueue = await loadV3QueueSafely();
  const pendingReview = process.env.NEWS_FULL_REVIEW_BODIES
    ? JSON.parse(await fs.readFile(process.env.GEMINI_REVIEW_STORE_PATH || "outputs/gemini-homepage-review/latest.json","utf8")).fullIntake || {}
    : {};
  const bodyPending = new Set(["body_unavailable","body_insufficient","request_failed","extraction_failed","evidence_insufficient","model_requested_evidence"]);
  const collectionTime = new Date().toISOString();
  const retryCooling = id => pendingReview[id]?.nextAttemptAt > collectionTime;
  const needsReviewBody = id => bodyPending.has(pendingReview[id]?.reason) && !retryCooling(id);
  const sourceById = new Map(editorialRssSources.map((source) => [source.sourceId, source]));
  const fetchResults = await Promise.allSettled(editorialRssSources.map((source) => fetchEditorialRssCandidates(source)));
  const fetchedCandidates = [];
  for (const [index, result] of fetchResults.entries()) {
    const source = editorialRssSources[index];
    if (result.status === "fulfilled") {
      fetchedCandidates.push(...result.value);
      continue;
    }
    const metric = getSourceMetric(source.sourceId);
    if (metric) {
      metric.status = "execution_failed";
      metric.fetchError.push(sanitizeDiagnosticError(result.reason));
    }
    recordFunnelWarning(source.sourceId, `candidate collection failed — ${sanitizeDiagnosticError(result.reason)}`);
  }

  const currentIds = new Set(prepareCandidates(fetchedCandidates).map((item) => item.candidateId));
  const restoredCandidates = previousQueue.items
    .filter((item) => ((item.status === "pending" && !pendingReview[item.candidateId]?.nextAttemptAt) || needsReviewBody(item.candidateId))
      && sourceById.has(item.sourceId) && !currentIds.has(item.candidateId))
    .map(queueItemToCandidate);
  const knownIds = new Set([...currentIds, ...restoredCandidates.map(item => item.candidateId)]);
  for (const [candidateId, entry] of Object.entries(pendingReview)) {
    const article = entry.article;
    if (!needsReviewBody(candidateId) || !article?.sourceUrl || !sourceById.has(article.sourceId) || knownIds.has(candidateId)) continue;
    restoredCandidates.push(queueItemToCandidate({...article, candidateId, url: article.sourceUrl}));
  }
  const candidates = prepareCandidates([...fetchedCandidates, ...restoredCandidates].filter((item) => !isConsumerStory({ title: item.title, summary: item.description || item.originalSummary })), {
    sourceConfigs: new Map(editorialRssSources.map((source) => [source.sourceId, source]))
  });
  const eligibleDeferredIds = previousQueue.items.filter((item) => (item.status === "pending" && !pendingReview[item.candidateId]?.nextAttemptAt) || needsReviewBody(item.candidateId)
    || (item.status === "completed" && !reusableArticleSnapshot(item, articleSnapshotVersion)))
    .map((item) => item.candidateId).concat(restoredCandidates.map(item=>item.candidateId));
  const completedArticleById = new Map(previousQueue.items
    .filter((item) => item.status === "completed" && item.articleSnapshot)
    .map((item) => [item.candidateId, item.articleSnapshot]));
  const completedCandidateIds = previousQueue.items
    .filter((item) => !needsReviewBody(item.candidateId) && reusableArticleSnapshot(item, articleSnapshotVersion))
    .map((item) => item.candidateId);
  const plan = planFairProcessing(candidates, {
    deferredCandidateIds: eligibleDeferredIds,
    skipDetailCandidateIds: completedCandidateIds.concat(candidates.filter(item=>retryCooling(item.candidateId)).map(item=>item.candidateId))
  });
  const selectedIds = new Set(plan.selected.map((item) => item.candidateId));
  const transformItems = plan.baseMetadataRetained.map((item) => ({
    item,
    sourceConfig: sourceById.get(item.sourceId),
    fetchDetail: selectedIds.has(item.candidateId),
    cachedArticle: selectedIds.has(item.candidateId) ? null : completedArticleById.get(item.candidateId) || null
  })).filter((entry) => entry.sourceConfig);

  const transformResults = await mapWithConcurrency(
    transformItems,
    plan.budget.maxConcurrentDetailFetches,
    ({ sourceConfig, item, fetchDetail, cachedArticle }) => cachedArticle
      ? { article: cachedArticle, detailOutcome: { status: "cached", detailAttempted: false } }
      : createEditorialArticle(sourceConfig, item, { fetchDetail })
  );
  const articles = [];
  const outcomes = [];
  const attemptedSelectedCandidates = [];
  for (const [index, result] of transformResults.entries()) {
    const { item, sourceConfig, fetchDetail, cachedArticle } = transformItems[index];
    const metric = getSourceMetric(sourceConfig.sourceId);
    if (fetchDetail) attemptedSelectedCandidates.push({ ...item, deferredReason: "detail_processing" });
    if (result.status === "fulfilled") {
      articles.push(result.value.article);
      if (metric) metric.articleTransformSucceeded += 1;
      if (metric && result.value.article.evidenceAvailability === "full_text") {
        if (cachedArticle) metric.bodyCachedFullText += 1;
        else if (item.feedBody?.length) metric.bodyFeedFullText += 1;
        else metric.bodyFetchSuccess += 1;
      }
      if (fetchDetail && result.value.detailOutcome.status === "failed") {
        outcomes.push({ candidateId: item.candidateId, ...result.value.detailOutcome });
      } else if (fetchDetail) {
        outcomes.push({ candidateId: item.candidateId, ...result.value.detailOutcome,
          articleSnapshotVersion, articleSnapshot: result.value.article });
      }
    } else {
      if (metric) metric.articleTransformFailure += 1;
      warnSkippedArticle(sourceConfig.sourceId, item, result.reason);
      if (fetchDetail) {
        outcomes.push({ candidateId: item.candidateId, status: "failed", error: sanitizeDiagnosticError(result.reason) });
      }
    }
  }

  for (const source of editorialRssSources) {
    const metric = getSourceMetric(source.sourceId);
    if (!metric) continue;
    metric.afterLimit = plan.selected.filter((item) => item.sourceId === source.sourceId).length;
    metric.deferredForDetail = plan.deferred.filter((item) => item.sourceId === source.sourceId).length;
  }
  const mergedQueue = mergeDeferredQueue(
    previousQueue,
    [...plan.deferred, ...attemptedSelectedCandidates].filter((item) => item.title && item.sourceId && item.publishedAt)
  );
  const updatedQueue = recordDeferredOutcomes(mergedQueue, outcomes);
  await saveV3QueueSafely(updatedQueue);
  return {
    articles,
    diagnostics: {
      ...plan.diagnostics,
      articleSnapshotVersion,
      staleSnapshotsScheduled: plan.selected.filter((item) => completedArticleById.has(item.candidateId)
        && !completedCandidateIds.includes(item.candidateId)).length,
      staleSnapshotsRetained: transformItems.filter(({ item, cachedArticle }) => cachedArticle
        && !completedCandidateIds.includes(item.candidateId)).length,
      baseMetadataRetained: plan.baseMetadataRetained.length,
      restoredFromPriorRun: restoredCandidates.length,
      previouslyDeferredScheduled: plan.selected.filter((item) => eligibleDeferredIds.includes(item.candidateId)).length,
      queuePending: updatedQueue.items.filter((item) => item.status === "pending").length,
      queueManualReview: updatedQueue.items.filter((item) => item.status === "manual_review").length,
      queueCompleted: updatedQueue.items.filter((item) => item.status === "completed").length
    }
  };
}

function v3LevelToZh(level) {
  return { high: "高", medium: "中", low: "低", unknown: "未知" }[level] || "未知";
}

function legacyAuditStageFromV3(stage) {
  if (stage === "occurred") return "occurred";
  if (stage === "confirmed_future") return "confirmed_future";
  if (stage === "sampling_validation") return "preparation_validation";
  return "unknown";
}

async function classifyWithV3(dedupedArticles, legacyPipeline, options = {}) {
  const evaluateV3 = options.evaluateV3 || evaluateArticleV3;
  const loadProfile = options.loadProfile || loadBusinessProfile;
  const legacyById = new Map(legacyPipeline.articles.map((article) => [article.id, article]));
  let profileData;
  try {
    profileData = await loadProfile(new URL("../config/luxshare-business-profile.json", import.meta.url));
  } catch (error) {
    throw new Error(`V3 profile unavailable: ${sanitizeDiagnosticError(error)}`);
  }

  const articles = [];
  const droppedArticles = [];
  const articleWarnings = [];
  const defaultFeedDecisions = [];
  const comparisons = [];
  for (const sourceArticle of dedupedArticles) {
    try {
      const normalized = normalizeRenderableArticle(sourceArticle);
      if (!normalized.article) {
        droppedArticles.push({ id: sourceArticle?.id || "unknown", title: sourceArticle?.title || "unknown", reason: normalized.warning });
        continue;
      }
      const { article: repairedArticle } = repairSummaryFields(normalized.article);
      const result = evaluateV3({
        ...repairedArticle,
        url: repairedArticle.sourceUrl,
        originalSummary: repairedArticle.summary,
        bodyEvidence: repairedArticle.bodyEvidence || []
      }, profileData);
      const legacyArticle = legacyById.get(repairedArticle.id);
      comparisons.push({
        id: repairedArticle.id,
        title: repairedArticle.title,
        legacy: legacyArticle ? {
          relevance: legacyArticle.relevance,
          priority: legacyArticle.importance,
          defaultVisible: legacyArticle.showByDefault
        } : null,
        v3: {
          retained: result.retained,
          relevance: v3LevelToZh(result.effectiveRelevance),
          priority: v3LevelToZh(result.effectivePriority),
          defaultVisible: result.defaultVisible,
          decisionStatus: result.decisionStatus,
          admissionPath: result.admissionPath
        }
      });
      if (!result.retained) {
        droppedArticles.push({ id: repairedArticle.id, title: repairedArticle.title, reason: result.exclusionReason });
        continue;
      }
      const { _candidateId, _v3DetailDeferred, _v3DetailError, _reviewSourceSummary, _reviewBodyFailure, _reviewFiling, _reviewOriginalUrls, businessDropReason, lowValueReason, safetyReason,
        bodyEvidence: _bodyEvidence, ...publicArticle } = repairedArticle;
      const attributableEvidence = result.unifiedTagging?.mainEvent?.evidence
        || result.unifiedTagging?.engineeringConclusion || "";
      if (repairedArticle.evidenceAvailability === "full_text"
        && /^The source did not provide enough attributable summary evidence/iu.test(publicArticle.summary || "")
        && attributableEvidence.length >= 40) {
        publicArticle.summary = attributableEvidence;
        if (publicArticle.originalLanguage === "zh") publicArticle.summaryZh = attributableEvidence;
        else publicArticle.summaryEn = attributableEvidence;
      }
      const defaultHideReason = result.defaultVisible ? "" : result.reasonCodes.at(-1) || "v3 homepage criteria not met";
      const v3Audit = {
        ruleVersion: result.ruleVersion,
        profileVersion: result.productMatches.profileVersion,
        profileHash: result.productMatches.profileHash,
        candidateId: result.candidateId,
        relevanceStatus: result.relevanceStatus,
        eventStage: result.eventStage,
        eventStagesDetected: result.eventStagesDetected,
        evidenceSufficiency: result.evidenceSufficiency.status,
        evidenceSufficiencyReason: result.evidenceSufficiency.reason,
        admissionPath: result.admissionPath,
        decisionStatus: result.decisionStatus,
        decisionGate: result.decisionGate,
        reasonCodes: result.reasonCodes,
        mainObject: result.unifiedTagging?.mainEvent?.object || "",
        mainObjectLevel: result.unifiedTagging?.mainEvent?.objectLevel || "unknown",
        mainEvidence: result.unifiedTagging?.mainEvent?.evidence || result.unifiedTagging?.engineeringConclusion || "",
        articleSubjects: result.productMatches.articleSubjects.map((item) => ({
          productId: item.productId,
          relationshipLevel: item.relationshipLevel,
          productRole: item.productRole,
          evidenceStatus: item.evidenceStatus,
          impactSupported: item.impactSupported
        })),
        relatedLuxshareProducts: result.productMatches.relatedLuxshareProducts.map((item) => ({
          productId: item.productId,
          relationshipLevel: item.relationshipLevel,
          productRole: item.productRole
        })),
        unresolvedContexts: result.productMatches.unresolvedContexts,
        detailDeferred: Boolean(_v3DetailDeferred),
        inputStatus: result.inputStatus,
        sourceBodyStatus: result.sourceBodyStatus,
        bodyExtractionWarning: result.bodyExtractionWarning,
        detailError: _v3DetailError || "",
        programMainEventId: result.unifiedTagging?.mainEvent?.id || '',
        candidateDecisions: result.auditTrail.find((step) => step.step === "event_candidates")?.candidates || []
      };
      const { facts: _facts, candidateEvents: _candidateEvents, ...unifiedTagging } = result.unifiedTagging;
      articles.push({
        ...publicArticle,
        searchTags: publicArticle.tags || [],
        tags: unifiedTagging.displayTags,
        unifiedTagging,
        relevance: v3LevelToZh(result.effectiveRelevance),
        importance: v3LevelToZh(result.effectivePriority),
        showByDefault: result.defaultVisible,
        defaultFeedAudit: {
          detectedIncrementType: result.admissionPath === "none" ? "" : result.admissionPath,
          detectedIncrementEvidence: result.reasonCodes.join("; "),
          eventType: result.admissionPath === "none" ? "" : unifiedTagging.mainEvent?.eventType || "",
          eventStage: legacyAuditStageFromV3(result.eventStage),
          evidenceConfidence: result.eventStage === "rumor" ? "rumor" : "attributed_report",
          eventEvidenceText: result.admissionPath === "none" ? ""
            : String(unifiedTagging.homepageEvent?.evidence || unifiedTagging.mainEvent?.evidence
              || unifiedTagging.engineeringConclusion || "").slice(0, 600),
          substantiveSupplyChainEvidence: result.admissionPath === "strategic_business_change"
            && result.strategicContexts.includes("customerSupplyChain"),
          defaultHideReason
        },
        v3Audit
      });
      defaultFeedDecisions.push({
        id: repairedArticle.id,
        title: repairedArticle.title,
        showByDefault: result.defaultVisible,
        detectedIncrementType: result.admissionPath === "none" ? "" : result.admissionPath,
        detectedIncrementEvidence: result.reasonCodes.join("; "),
        eventStage: legacyAuditStageFromV3(result.eventStage),
        evidenceConfidence: result.eventStage === "rumor" ? "rumor" : "attributed_report",
        ...v3Audit
      });
    } catch (error) {
      const reason = sanitizeDiagnosticError(error);
      articleWarnings.push({ id: sourceArticle.id, title: sourceArticle.title, reason: `V3 classification needs review: ${reason}` });
      const { bodyEvidence: _bodyEvidence, _candidateId, _v3DetailDeferred, _v3DetailError, _reviewSourceSummary, _reviewBodyFailure, _reviewFiling, _reviewOriginalUrls,
        ...publicArticle } = sourceArticle;
      articles.push({ ...publicArticle, tags: [], searchTags: publicArticle.tags || [],
        relevance: "未知", importance: "未知", showByDefault: false,
        defaultFeedAudit: {
          detectedIncrementType: "", detectedIncrementEvidence: "classification_error",
          eventType: "", eventStage: "unknown", evidenceConfidence: "unknown",
          eventEvidenceText: "", substantiveSupplyChainEvidence: false,
          defaultHideReason: "classification_error"
        },
        v3Audit: {
          profileVersion: profileData.profile.profileVersion, profileHash: profileData.profileHash,
          candidateId: _candidateId || createCandidateId(sourceArticle),
          relevanceStatus: "provisional", eventStage: "unknown", eventStagesDetected: ["unknown"],
          evidenceSufficiency: "insufficient", evidenceSufficiencyReason: "classification_error",
          admissionPath: "none", decisionStatus: "needs_review", reasonCodes: ["classification_error"],
          articleSubjects: [], relatedLuxshareProducts: [], unresolvedContexts: [],
          detailDeferred: Boolean(_v3DetailDeferred), inputStatus: sourceArticle.evidenceAvailability || "unknown",
          detailError: _v3DetailError || "", classificationError: reason
        }
      });
    }
  }
  if (dedupedArticles.length > 0 && articleWarnings.length === dedupedArticles.length) {
    console.warn("V3 classification failed for every article; all retained as needs_review.");
  }
  const displayArticles = options.dedupeAfterReview ? articles : hideDuplicateHomepageEvents(articles);
  const displayById = new Map(displayArticles.map(article => [article.id, article]));
  for (const decision of defaultFeedDecisions) {
    const displayArticle = displayById.get(decision.id);
    if (displayArticle && !displayArticle.showByDefault) decision.showByDefault = false;
  }
  return {
    articles: displayArticles,
    safetyResult: { articles: displayArticles, diagnostics: { droppedArticles, hiddenBySafetyPass: [], articleWarnings } },
    selectionResult: { articles: displayArticles, diagnostics: { defaultFeedDecisions, articleWarnings: [] } },
    comparisons,
    fallback: ""
  };
}

async function writeV3ShadowReport(report) {
  try {
    await fs.mkdir(new URL("./", v3ShadowOutputPath), { recursive: true });
    await fs.writeFile(v3ShadowOutputPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  } catch (error) {
    console.warn(`V3 shadow report could not be written: ${sanitizeDiagnosticError(error)}`);
  }
}

async function runV3IntegrationRegressionTest() {
  const expect = (condition, message) => {
    if (!condition) throw new Error(`V3 integration regression failed: ${message}`);
  };
  const sourceConfig = {
    sourceId: "v3_fixture_source",
    sourceName: "V3 Fixture Source",
    feedUrls: ["https://example.com/feed"],
    fallbackIndustry: "数据中心硬件",
    limit: 1,
    include: /server/i,
    exclude: /opinion/i,
    fetchArticlePage: true
  };
  const fixtureItems = [
    { title: "Server rack deployment", link: "https://example.com/server", publishedAt: collectionAsOfDate, description: "A 100 kW rack deployment entered service." },
    { title: "Normal technology business update", link: "https://example.com/normal", publishedAt: collectionAsOfDate, description: "A normal technology company update for the complete library." },
    { title: "Industry opinion on connectors", link: "https://example.com/opinion", publishedAt: collectionAsOfDate, description: "An opinion article with connector context." }
  ];
  const legacyFiltered = filterEditorialItems(sourceConfig, fixtureItems, null);
  const v3Candidates = collectEditorialCandidates(sourceConfig, fixtureItems, null);
  expect(legacyFiltered.length === 1, "legacy include/exclude/limit behavior changed");
  expect(v3Candidates.length === 3, "V3 source signals removed a normal candidate");
  expect(v3Candidates.find((item) => /opinion/i.test(item.title))?.sourceSignal.excludeMatched, "V3 exclude match was not retained as a diagnostic signal");

  const detailFailure = await createEditorialArticle(sourceConfig, { ...v3Candidates[0], candidateId: "v3_fixture_detail" }, {
    fetchDetail: true,
    detailFetcher: async () => { throw new Error("fixture detail timeout"); }
  });
  expect(detailFailure.article.title === fixtureItems[0].title, "detail failure removed base article metadata");
  expect(detailFailure.detailOutcome.status === "failed", "detail failure was not exposed to the queue outcome");

  const queuedFailure = recordDeferredOutcomes(
    mergeDeferredQueue({ version: 1, updatedAt: null, items: [] }, [{ ...v3Candidates[0], candidateId: "v3_fixture_detail", deferredReason: "detail_fetch_failed" }]),
    [{ candidateId: "v3_fixture_detail", status: "failed", error: "fixture detail timeout" }]
  );
  expect(queuedFailure.items[0]?.attempts === 1 && queuedFailure.items[0]?.status === "pending", "new detail failure was not persisted for retry");

  const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "hardware-radar-v3-integration-"));
  const invalidQueuePath = path.join(tempDirectory, "invalid-queue.json");
  await fs.writeFile(invalidQueuePath, "not json", "utf8");
  const restored = await loadV3QueueSafely(invalidQueuePath);
  expect(restored.items.length === 0, "queue restore failure did not degrade to an empty queue");

  const partialSources = await Promise.allSettled([
    Promise.resolve([detailFailure.article]),
    Promise.reject(new Error("fixture source unavailable"))
  ]);
  expect(partialSources[0].status === "fulfilled" && partialSources[1].status === "rejected", "partial source isolation failed");

  const fallbackArticle = {
    ...detailFailure.article,
    id: "v3_fixture_fallback",
    title: "Fallback article",
    sourceUrl: "https://example.com/fallback",
    relevance: "低",
    importance: "低",
    showByDefault: false,
    briefingValue: []
  };
  const legacyPipeline = {
    articles: [detailFailure.article, fallbackArticle],
    safetyResult: { articles: [detailFailure.article, fallbackArticle], diagnostics: { droppedArticles: [], hiddenBySafetyPass: [], articleWarnings: [] } },
    selectionResult: { articles: [detailFailure.article, fallbackArticle], diagnostics: { defaultFeedDecisions: [], articleWarnings: [] } }
  };
  const classified = await classifyWithV3([detailFailure.article, fallbackArticle], legacyPipeline, {
    evaluateV3: (article, profile) => {
      if (article.id === fallbackArticle.id) throw new Error("fixture classifier failure");
      return evaluateArticleV3(article, profile);
    }
  });
  const failedItem = classified.articles.find((article) => article.id === fallbackArticle.id);
  expect(failedItem?.v3Audit?.decisionStatus === "needs_review" && failedItem.showByDefault === false,
    "single-article classifier failure was not retained safely for review");
  expect(classified.safetyResult.diagnostics.articleWarnings.some((warning) => warning.id === fallbackArticle.id), "single-article failure was not diagnosed");
  const placeholderWithEvidence = {
    ...detailFailure.article, id: "v3_fixture_attributable_summary",
    title: "Dell announces liquid-cooled AI server rack", sourceUrl: "https://example.com/rack",
    summary: "The source did not provide enough attributable summary evidence; open the original article before drawing conclusions.",
    originalLanguage: "en", evidenceAvailability: "full_text",
    bodyEvidence: ["Dell announced a new liquid-cooled AI server rack with integrated power distribution for data centers."]
  };
  const repairedSummary = await classifyWithV3([placeholderWithEvidence], legacyPipeline);
  expect(repairedSummary.articles[0]?.summary.includes("Dell announced a new liquid-cooled AI server rack"),
    "attributable full-text event evidence did not replace the placeholder summary");
  const failedClassification = await classifyWithV3([detailFailure.article, fallbackArticle], legacyPipeline, {
    evaluateV3: () => { throw new Error("fixture classifier unavailable"); }
  });
  expect(failedClassification.articles.every((article) => article.v3Audit?.decisionStatus === "needs_review"),
    "complete classifier failure did not leave articles for review");
  let profileFailure = false;
  try { await classifyWithV3([detailFailure.article], legacyPipeline, {
    loadProfile: async () => { throw new Error("fixture profile unavailable"); }
  }); } catch { profileFailure = true; }
  expect(profileFailure, "profile failure must be visible instead of restoring a legacy decision");
  console.log("V3 integration regression passed: soft source signals, detail failure retention, partial source isolation, and safe per-article review.");
}

async function main() {
  let v3CollectionDiagnostics = null;
  let v3CollectionFallback = "";
  const tasks = newsFilterMode === "v3"
    ? [
        ["NVIDIA Newsroom", fetchNvidiaArticles],
        ["SEC EDGAR", fetchSecArticles],
        ["V3 editorial candidate pipeline", async () => {
          try {
            const result = await collectV3EditorialArticles();
            v3CollectionDiagnostics = result.diagnostics;
            return result.articles;
          } catch (error) {
            v3CollectionFallback = `candidate_pipeline_failed: ${sanitizeDiagnosticError(error)}`;
            throw new Error(v3CollectionFallback);
          }
        }]
      ]
    : [
        ["NVIDIA Newsroom", fetchNvidiaArticles],
        ["SEC EDGAR", fetchSecArticles],
        ...editorialRssSources.map((sourceConfig) => [
          sourceConfig.sourceName,
          () => fetchEditorialRssArticles(sourceConfig)
        ])
      ];
  const batches = await Promise.allSettled(tasks.map(([, task]) => task()));
  for (const [index, batch] of batches.entries()) {
    if (batch.status !== "rejected") continue;
    const sourceId = index === 0 ? "nvidia_newsroom" : index === 1 ? "sec_edgar" : newsFilterMode === "v3" ? "v3_editorial" : editorialRssSources[index - 2]?.sourceId;
    const metric = getSourceMetric(sourceId);
    if (metric) {
      const message = sanitizeDiagnosticError(batch.reason);
      metric.status = "execution_failed";
      metric.fetchError.push(message);
      recordFunnelWarning(sourceId, `source execution failed — ${message}`);
    }
  }
  const observedArticles = batches.flatMap(batch=>batch.status === "fulfilled" ? batch.value : []);
  const dedupedArticles = dedupeArticles(
    observedArticles,
    (article, retained) => {
      const metric = getSourceMetric(article.sourceId);
      if (!metric) return;
      if (retained) metric.globalDeduped += 1;
      else metric.globalDuplicateDropped += 1;
    }
  ).filter((article) => !isConsumerStory(article));
  if (!dedupedArticles.length) {
    await writeSourceFunnelDiagnostics({
      dedupedArticles: [],
      safetyResult: { diagnostics: { droppedArticles: [], hiddenBySafetyPass: [] } },
      articles: [], v3Diagnostics: v3CollectionDiagnostics
    });
    throw new Error("All news sources produced zero usable articles; existing published data was preserved.");
  }
  const legacySafetyResult = applyArticleSafetyPass(dedupedArticles);
  const legacySelectionResult = applyBriefingSelection(legacySafetyResult.articles);
  const legacyPipeline = {
    articles: legacySelectionResult.articles,
    safetyResult: legacySafetyResult,
    selectionResult: legacySelectionResult
  };
  const keepReviewed = newsFilterMode === "v3" && process.env.NEWS_KEEP_REVIEWED === "1";
  const v3Pipeline = v3Enabled ? await classifyWithV3(dedupedArticles, legacyPipeline,
    { dedupeAfterReview:keepReviewed }) : null;
  if (newsFilterMode === "v3" && v3CollectionFallback) throw new Error(v3CollectionFallback);
  const activePipeline = newsFilterMode === "v3" ? v3Pipeline : legacyPipeline;
  const diagnosticDedupedArticles = dedupedArticles;
  const safetyResult = activePipeline.safetyResult;
  const selectionResult = activePipeline.selectionResult;
  let articles = activePipeline.articles;
  if (keepReviewed) {
    const readSnapshot = async file => new vm.Script(await fs.readFile(file,"utf8")
      + "\n({metadata:radarGenerationMetadata,articles:radarGeneratedArticles})").runInNewContext(Object.create(null));
    const storePath = process.env.GEMINI_REVIEW_STORE_PATH || "outputs/gemini-homepage-review/latest.json";
    const store = JSON.parse(await fs.readFile(storePath,"utf8"));
    const snapshots = [{ snapshot:await readSnapshot(outputPath), reviews:store }];
    if (process.env.NEWS_REVIEW_RECOVERY_DIR) {
      const recovery = process.env.NEWS_REVIEW_RECOVERY_DIR;
      snapshots.push({ snapshot:await readSnapshot(path.join(recovery,"real-data.js")),
        reviews:JSON.parse(await fs.readFile(path.join(recovery,"latest.json"),"utf8")) });
    }
    const observed = batches.flatMap(batch => batch.status === "fulfilled" ? batch.value : []);
    const { profileHash } = await loadBusinessProfile(new URL("../config/luxshare-business-profile.json",import.meta.url));
    const now = new Date();
    const retained = retainReviewedArticles({fresh:articles,observed,snapshots,store,profileHash,
      ruleVersion:SCREENING_RULE_VERSION,now});
    articles = retained.articles;
    v3CollectionDiagnostics.retainedPreviouslyReviewed = retained.retained.map(article=>({
      candidateId:article.v3Audit.candidateId, sourceId:article.sourceId
    }));
    if (retained.recoveredRecords.length) {
      const ids = [...store.reviews.map(record=>record.candidateId), ...retained.recoveredRecords.map(record=>record.candidateId)];
      const merged = mergeGeminiReviewStore(store,retained.recoveredRecords,ids,now);
      await fs.writeFile(storePath,JSON.stringify({...store,...merged},null,2)+"\n");
    }
  }
  const articleWarnings = [
    ...safetyResult.diagnostics.articleWarnings,
    ...selectionResult.diagnostics.articleWarnings
  ];
  const failures = batches
    .map((batch, index) => (batch.status === "rejected" ? `${tasks[index][0]}: ${batch.reason.message}` : ""))
    .filter(Boolean);

  if (v3Enabled) {
    const comparisons = v3Pipeline?.comparisons || [];
    await writeV3ShadowReport({
      generatedAt: collectionLastUpdatedAt,
      mode: newsFilterMode,
      activeOutput: activePipeline === v3Pipeline ? "v3" : "legacy",
      fallback: v3CollectionFallback || "",
      collectionDiagnostics: v3CollectionDiagnostics,
      totals: {
        rawDeduped: dedupedArticles.length,
        legacyRetained: legacyPipeline.articles.length,
        v3Retained: v3Pipeline?.articles.length ?? null,
        legacyLow: legacyPipeline.articles.filter((article) => article.relevance === "低").length,
        v3Low: v3Pipeline?.articles.filter((article) => article.relevance === "低").length ?? null,
        legacyHigh: legacyPipeline.articles.filter((article) => article.relevance === "高").length,
        v3High: v3Pipeline?.articles.filter((article) => article.relevance === "高").length ?? null,
        legacyDefaultVisible: legacyPipeline.articles.filter((article) => article.showByDefault).length,
        v3DefaultVisible: v3Pipeline?.articles.filter((article) => article.showByDefault).length ?? null
      },
      comparisons
    });
  }

  const activeFilterMode = activePipeline === v3Pipeline ? "v3" : "legacy";
  const generationMetadata = {
    filterMode: activeFilterMode,
    generatedAt: collectionLastUpdatedAt,
    codeVersion,
    articleCount: articles.length
  };
  const file = `// Generated by scripts/fetch_real_sources.mjs\nconst radarGenerationMetadata = ${JSON.stringify(generationMetadata, null, 2)};\nconst radarGeneratedArticles = ${JSON.stringify(articles, null, 2)};\n`;
  if (process.env.NEWS_FULL_REVIEW_BODIES) {
    const relatedSources = ["light_reading","lightwave_data_center","data_center_dynamics","datacenter_dynamics",
      "electronics_cooling","storagereview","gasgoo","wiring_harness_news","semiconductor_engineering",
      "data_center_frontier","cabling_installation","cfol_news","trendforce_news","supermicro_newsroom",
      "eet_china","ijiwei","technews_tw","inventec_server_news","ase_press","vertiv_news","coolit_news","wiwynn_news","aptiv_news","leoni_news","sec_edgar"];
    const reviewBodies = Object.fromEntries(dedupedArticles.map(article=>[
      article._candidateId || createCandidateId(article), {
        paragraphs:article.evidenceAvailability==="full_text" ? article.bodyEvidence || [] : [],
        summary:article._reviewSourceSummary || "",
        originalDisclosureUrl:article._reviewOriginalUrls || "",
        filing:article._reviewFiling,
        reason:article.sourceId==="sec_edgar" ? "index_only" : article._reviewBodyFailure
      }
    ]));
    const alternatives = observedArticles.filter(article=>article.evidenceAvailability==="full_text"
      && (article.sourceCategory==="official" || relatedSources.includes(article.sourceId) || chineseTrialSources.has(article.sourceId))
      && !isConsumerStory(article)).map(({title,publishedAt,sourceId,sourceUrl,bodyEvidence,sourceCategory,_reviewOriginalUrls,companies})=>({
        title,publishedAt,sourceId,sourceUrl,bodyEvidence,sourceCategory,companies,originalDisclosureUrl:_reviewOriginalUrls
      }));
    await fs.writeFile(process.env.NEWS_FULL_REVIEW_BODIES,JSON.stringify({
      generatedAt:collectionLastUpdatedAt, relatedSources, articles:reviewBodies, alternatives,
      discovery:observedArticles.map(a=>({candidateId:a._candidateId || createCandidateId(a),
        sourceId:a.sourceId,url:a.sourceUrl,publishedAt:a.publishedAt}))
    }),"utf8");
  }
  await fs.writeFile(outputPath, file, "utf8");
  await updateTaxonomyDate(collectionAsOfDate, collectionLastUpdatedAt, getLatestArticleDate(articles));
  await writeSourceFunnelDiagnostics({ dedupedArticles: diagnosticDedupedArticles, safetyResult, articles, v3Diagnostics: v3CollectionDiagnostics });

  console.log(`Generated ${articles.length} real articles at ${outputPath.pathname} using ${activeFilterMode} mode`);
  console.log(`droppedArticles: ${safetyResult.diagnostics.droppedArticles.length}`);
  console.log(`articleWarnings: ${articleWarnings.length}`);
  console.log(`hiddenBySafetyPass: ${safetyResult.diagnostics.hiddenBySafetyPass.length}`);
  for (const item of safetyResult.diagnostics.droppedArticles) {
    console.log(`- dropped ${item.id}: ${item.title} — ${item.reason}`);
  }
  for (const item of articleWarnings) {
    console.log(`- repaired ${item.id}: ${item.title} — ${item.reason}`);
  }
  for (const item of safetyResult.diagnostics.hiddenBySafetyPass) {
    console.log(`- hidden ${item.id}: ${item.title} — ${item.reason}`);
  }
  for (const item of selectionResult.diagnostics.defaultFeedDecisions.filter((decision) => decision.showByDefault)) {
    console.log(`- default ${item.id}: ${item.title} — ${item.detectedIncrementType || "score eligible"} [${item.eventStage}/${item.evidenceConfidence}]: ${item.detectedIncrementEvidence || "high-priority score"}`);
  }
  if (failures.length) {
    console.warn("Fetch failures:");
    failures.forEach((failure) => console.warn(`- ${failure}`));
  }
}

function getLatestArticleDate(articles) {
  return articles.map((article) => article.publishedAt).filter(Boolean).sort().at(-1) || "";
}

function upsertTaxonomyStringField(taxonomy, fieldName, value) {
  const fieldPattern = new RegExp(`${fieldName}: "\\d{4}-\\d{2}-\\d{2}(?:T\\d{2}:\\d{2}:\\d{2}\\+08:00)?"`);
  if (fieldPattern.test(taxonomy)) {
    return taxonomy.replace(fieldPattern, `${fieldName}: "${value}"`);
  }
  return taxonomy.replace(/asOfDate: "\d{4}-\d{2}-\d{2}",/, `asOfDate: "${collectionAsOfDate}",\n  ${fieldName}: "${value}",`);
}

async function updateTaxonomyDate(asOfDate, lastUpdatedAt, latestArticleDate) {
  const taxonomy = await fs.readFile(taxonomyPath, "utf8");
  let updated = taxonomy.replace(/asOfDate: "\d{4}-\d{2}-\d{2}"/, `asOfDate: "${asOfDate}"`);
  updated = upsertTaxonomyStringField(updated, "lastUpdatedAt", lastUpdatedAt);
  updated = upsertTaxonomyStringField(updated, "latestArticleDate", latestArticleDate || asOfDate);
  await fs.writeFile(taxonomyPath, updated, "utf8");
}

const runPromise = process.env.NEWS_FUNNEL_SELF_TEST === "1"
  ? Promise.resolve().then(runFunnelEquivalenceTest)
  : process.env.NEWS_SOURCE_PROBE === "1"
    ? probeNewsSources()
  : process.env.NEWS_NEW_SOURCE_SELF_TEST === "1"
    ? Promise.resolve().then(runNewSourceRegressionTest)
    : process.env.NEWS_SUPPLY_CHAIN_SAFETY_SELF_TEST === "1"
      ? Promise.resolve().then(runSupplyChainSafetyRegressionTest)
      : process.env.NEWS_PRODUCTION_QUALITY_SELF_TEST === "1"
        ? Promise.resolve().then(runProductionQualityRegressionTest)
        : process.env.NEWS_V3_INTEGRATION_SELF_TEST === "1"
          ? Promise.resolve().then(runV3IntegrationRegressionTest)
        : main();

runPromise.catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
