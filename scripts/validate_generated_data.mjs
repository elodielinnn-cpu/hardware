import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isFullApprovalVersion, validFullApproval } from "../experiments/gemini-homepage-review/full-review.mjs";
import { validAppliedPromotion } from "../experiments/gemini-homepage-review/decision.mjs";

function configuredFileUrl(environmentName, fallback) {
  const configuredPath = process.env[environmentName];
  return configuredPath ? pathToFileURL(path.resolve(configuredPath)) : fallback;
}

const dataPath = configuredFileUrl("VALIDATE_DATA_PATH", new URL("../real-data.js", import.meta.url));
const taxonomyPath = configuredFileUrl("VALIDATE_TAXONOMY_PATH", new URL("../taxonomy.js", import.meta.url));
const indexPath = configuredFileUrl("VALIDATE_INDEX_PATH", new URL("../index.html", import.meta.url));
const siteDataPath = configuredFileUrl("VALIDATE_SITE_DATA_PATH", new URL("../site/real-data.js", import.meta.url));
const siteTaxonomyPath = configuredFileUrl("VALIDATE_SITE_TAXONOMY_PATH", new URL("../site/taxonomy.js", import.meta.url));
const siteIndexPath = configuredFileUrl("VALIDATE_SITE_INDEX_PATH", new URL("../site/index.html", import.meta.url));

function getShanghaiDateString() {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  });
  return formatter.format(new Date());
}

const dataFile = await fs.readFile(dataPath, "utf8");
const taxonomy = await fs.readFile(taxonomyPath, "utf8");
const indexFile = await fs.readFile(indexPath, "utf8");
const siteDataFile = await fs.readFile(siteDataPath, "utf8");
const siteTaxonomy = await fs.readFile(siteTaxonomyPath, "utf8");
const siteIndexFile = await fs.readFile(siteIndexPath, "utf8");
const json = dataFile.match(/const radarGeneratedArticles = ([\s\S]*?);\n/)?.[1];
const metadataJson = dataFile.match(/const radarGenerationMetadata = ([\s\S]*?);\nconst radarGeneratedArticles/)?.[1];

if (!dataFile.trim() || !taxonomy.trim() || !indexFile.trim() || !siteDataFile.trim() || !siteTaxonomy.trim() || !siteIndexFile.trim()) {
  throw new Error("Generated output file is empty.");
}
if (!json) {
  throw new Error("real-data.js does not contain radarGeneratedArticles.");
}

const articles = JSON.parse(json);
const generationMetadata = metadataJson ? JSON.parse(metadataJson) : null;
if (articles.length === 0) {
  throw new Error("No articles generated. Refusing to publish empty data.");
}
if (generationMetadata) {
  if (!["legacy", "v3"].includes(generationMetadata.filterMode)) {
    throw new Error(`Generated data has invalid filterMode: ${generationMetadata.filterMode}`);
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/.test(generationMetadata.generatedAt || "")) {
    throw new Error("Generated data has invalid generatedAt metadata.");
  }
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(generationMetadata.codeVersion || "")) {
    throw new Error("Generated data has invalid or unsafe codeVersion metadata.");
  }
  if (generationMetadata.articleCount !== articles.length) {
    throw new Error(`Generated metadata articleCount ${generationMetadata.articleCount} does not match ${articles.length} articles.`);
  }
  if (generationMetadata.filterMode === "v3" && !articles.some((article) => article.v3Audit)) {
    throw new Error("V3 metadata is present but no article contains V3 audit evidence.");
  }
}

const today = getShanghaiDateString();
if (!taxonomy.includes(`asOfDate: "${today}"`)) {
  throw new Error(`taxonomy.js asOfDate is not ${today}.`);
}
if (!/lastUpdatedAt: "\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\+08:00"/.test(taxonomy)) {
  throw new Error("taxonomy.js is missing lastUpdatedAt.");
}
if (!/latestArticleDate: "\d{4}-\d{2}-\d{2}"/.test(taxonomy)) {
  throw new Error("taxonomy.js is missing latestArticleDate.");
}
if (dataFile !== siteDataFile) {
  throw new Error("real-data.js and site/real-data.js are not synchronized.");
}
if (taxonomy !== siteTaxonomy) {
  throw new Error("taxonomy.js and site/taxonomy.js are not synchronized.");
}
const assetVersionPattern = /(?:real-data|taxonomy)\.js\?v=\d{8}-\d+/g;
const rootAssetVersions = indexFile.match(assetVersionPattern) || [];
const siteAssetVersions = siteIndexFile.match(assetVersionPattern) || [];
if (rootAssetVersions.length < 2 || siteAssetVersions.length < 2) {
  throw new Error("index.html is missing cache-busted real-data.js or taxonomy.js asset versions.");
}
const defaultFeedCount = articles.filter((article) => article.showByDefault === true).length;
const invalidFullApproval = articles.find(article => article.showByDefault === true
  && isFullApprovalVersion(article.homepageQualityReview?.version) && !validFullApproval(article));
if (invalidFullApproval) throw new Error(`Invalid full-text approval for ${invalidFullApproval.id}`);
if (defaultFeedCount === 0 && generationMetadata?.homepageReviewMode !== 'required') {
  throw new Error("No default-feed articles generated. Refusing to publish empty default feed.");
}
const quarantinedArticleCount = articles.filter((article) => article.lowValueReason || article.safetyReason).length;
if (quarantinedArticleCount > articles.length * 0.6) {
  console.warn(`Many articles were quarantined by safety rules: ${quarantinedArticleCount}/${articles.length}.`);
}

const badText = /IT之家 supply-chain signal|This Chinese-source item is retained|customer orders, regional capacity allocation/;
if (badText.test(dataFile)) {
  console.warn("Generated data contains old Chinese-source placeholder text.");
}

const placeholderText = /pending source verification|Needs official-source verification before promotion into the executive feed|Industrial SSD and flash storage supply signal/i;
const placeholderArticle = articles.find((article) => placeholderText.test(`${article.titleEn || ""} ${article.summaryEn || ""}`));
if (placeholderArticle) {
  reportArticleError("Generated data contains placeholder English text", placeholderArticle);
}

const incompleteEndingPattern = /(?:包括|其中|以及|而|与|和|在|向|投|非|Br|iPhone)[。.!?；]*$/u;
const incompleteNumberEndingPattern = /(?:^|[\s，,为])\d+[。；]*$/u;
const brokenEnglishTokenPattern = /\b[A-Z][a-z]?。$/u;
const genericFallbackSummary = /文章核心需要继续结合原文判断|来源未提供足够的可归因摘要证据|The source did not provide enough attributable summary evidence|^(?:This update(?: on )?.*?(?:points to|signals|highlights|reflects|is relevant as|requires source review)|围绕“.*”，这条信息(?:反映|已命中)|这条信息(?:反映|已命中))/i;
const genericSummaryStart = /^(数据中心硬件升级正在|云厂商和服务器 CPU 平台继续|半导体制造和封装信号要看|存储供需变化正在被 AI 数据中心重新定价|文章核心是)/;
const brokenChineseSummaryStart = /^(?:\d+\s*(?:万亿元人民币|亿元人民币|亿美元|港元|韩元)[）)]|[）)]|数据显示[，,]?\s*其中|报告称[，,]?\s*其中|，?其中|并且?|以及|同时|此外|另外|该|其|这也|这意味着|\d+\s+和\s+USB-C)/u;
const coreIndustrySignal = /立讯|luxshare|apple\s*供应链|苹果.*供应链|iphone.*供应链|供应链|supply chain|供应商|supplier|零部件|component|富士康|foxconn|鸿海|代工|ems|jdm|odm|产能|扩产|量产|订单|服务器|数据中心|ai\s*服务器|ai服务器|ai infrastructure|national ai infrastructure|半导体|芯片|晶圆|封装|soc|hbm|dram|nand|oled|pcb|连接器|线束|光模块|电源|液冷|散热|机柜|玻璃基板|mlcc|server|data center|datacenter|semiconductor|chip|wafer|packaging|connector|optical module|power supply|liquid cooling|rack|busbar|pdu|blackwell|gb300|gb200|nvl72|nvl4|gpu rack|ai accelerator|nm node|mass production|zonal architecture|48v|vehicle electrical architecture|氧化镓|gallium oxide|ga2o3|外延|epitaxy|epitaxial|同质外延|homoepitaxy|化合物半导体|compound semiconductor|宽禁带|wide bandgap|超宽禁带|ultra-wide bandgap|衬底|substrate|声学|acoustic|speaker|microphone|audio module|camera module|lens|sensor module|vcsel|tof|sip|module packaging|fatp|final assembly|组装|整机组装|wiring harness|automotive harness|wire harness|汽车线束|高压线束|低压线束|automotive connector|automotive electronics|\bemi\b|\bemc\b|electromagnetic shielding|shielding|电磁屏蔽|电磁兼容/i;
const liquidCoolingHardwareSignal = /coolant distribution unit|direct-to-chip cooling|(?:\bcdu\b.{0,80}(?:cooling|liquid|thermal|mw|ai factory|data center)|(?:cooling|liquid|thermal|mw|ai factory|data center).{0,80}\bcdu\b)/i;
const weakFactorySignal = /(?:工厂|factory)/i;
const factoryContextSignal = /代工|产能|扩产|量产|供应链|apple|苹果|iphone|服务器|数据中心|半导体|封装|组件|零部件/i;
const irrelevantConsumerOrSocialNoise = /偷窃|饼干|员工被控|解雇|劳动纠纷|机模曝光|驱动|模拟器|车型|大众汽车|就业岗位|裁员/i;
const defaultFeedNegativeSignal = /cuda emulator|emulator|zluda|drivers?|software tools?|software stack|token cost|open-source tools?|legacy gpu|returns to retail|retail graphics card|gaming gpu|world cup streams?|illegal streams?|domains seized|lunar orbit|aerospace|science program|research program|hollow-core fiber trial|lawsuit|patent dispute|consumer retail|retro hardware|vintage computer|apple ii(?: plus)?|6502 cpu|ev battery|blade battery|power battery|electric vehicle battery|automotive battery|car battery|lithium carbonate|lithium mine|catl|game|streaming|file transfer tool|productivity app|lifetime deal|sponsored deal|paid promo|marketplace promo|app subscription deal|software subscription deal|cloud storage promo|for life with|just \$\d+|slopfix|ai-generated code|code bloat|software team|messy repositories|consumer router|home router|tenda router|hidden backdoor|router backdoor|consumer networking security|home network security|dog tracker|pet tracker|fi ultra|consumer iot tracker|wearable pet device|satellite pet tracker|rgb macropad|macropad|macro pad|developer peripheral|novelty hardware|demo hardware|keyboard accessory|programmable keyboard|software feature accessory|codex micro feature|模拟器|驱动|软件工具|软件栈|token cost|开源工具|消费显卡|零售|返场|航天|月球轨道|科研项目|试验|非法直播|域名查封|专利诉讼|复古硬件|老电脑|复刻电脑|爱好者产品|新能源汽车电池|锂矿|碳酸锂|宁德时代|动力电池|刀片电池|车企电池|电动车电池|汽车电池|锂矿|碳酸锂|宁德时代|西咸基地|整车产能|车企产能|游戏|直播|软件促销|软件订阅|软件优惠|终身订阅|家用路由器|消费路由器|路由器后门|家庭网络安全|宠物追踪器|狗狗追踪器|消费\s*iot|宠物设备|卫星宠物追踪/i;
const explicitDefaultFeedBans = /cuda emulator|zluda|rtx 3060.*returns to retail|world cup streams?|lunar orbit|hollow-core fiber trial|apple ii(?: plus)?|6502 cpu|blade battery|power battery|transfr pro|send unlimited files|lifetime deal|file transfer tool|software subscription deal|for life with|just \$\d+|slopfix|ai-generated code|code bloat|software team|messy repositories|tenda routers?|hidden backdoor|dog tracker|pet tracker|fi ultra|rgb macropad|macropad|macro pad|developer peripheral|novelty hardware|keyboard accessory|codex micro feature|刀片电池|动力电池|新能源汽车电池|锂矿|碳酸锂|宁德时代|车企产能|复古硬件|复刻电脑|软件促销|终身订阅|路由器后门|宠物追踪器|狗狗追踪器/i;
const genericCompanyOnlyPattern = /^(?:nvidia|amd|google|apple|microsoft|amazon|meta|openai|英伟达|苹果|谷歌|微软|亚马逊)(?:\\s|$)/i;
const compoundSemiconductorHardSignal = /(?:氧化镓|gallium oxide|ga2o3|外延|epitaxy|epitaxial|同质外延|homoepitaxy|化合物半导体|compound semiconductor|宽禁带|wide bandgap|超宽禁带|ultra-wide bandgap|衬底|substrate|晶圆|wafer).*(?:量产线|production line|mass production line|6\s*英寸|8\s*英寸|6-inch|8-inch|半导体|semiconductor|晶圆|wafer|外延|epitaxy|epitaxial|氧化镓|gallium oxide|ga2o3)|(?:量产线|production line|mass production line|6\s*英寸|8\s*英寸|6-inch|8-inch).*(?:氧化镓|gallium oxide|ga2o3|外延|epitaxy|epitaxial|同质外延|homoepitaxy|化合物半导体|compound semiconductor|宽禁带|wide bandgap|超宽禁带|ultra-wide bandgap|衬底|substrate|晶圆|wafer|半导体|semiconductor)/i;
const ithomeHardSignal = /立讯|luxshare|歌尔|goertek|富士康|foxconn|和硕|pegatron|纬创|wistron|比亚迪电子|byd electronics|apple supplier|供应商|订单|量产|扩产|产能|产能爬坡|爬坡|良率|成本|涨价|降价|bom|供应链迁移|印度生产|越南生产|中国工厂转移|fatp|final assembly|camera module|optical module|acoustic module|connector|连接器|线束|光学模组|声学|封装|hbm|advanced packaging|液冷|机柜|电源|氧化镓|gallium oxide|ga2o3|外延|epitaxy|epitaxial|同质外延|homoepitaxy|化合物半导体|compound semiconductor|宽禁带|wide bandgap|超宽禁带|ultra-wide bandgap|衬底|substrate/i;
const ithomeLowValueSignal = /探秘|走进工厂|亲手组装|科普|体验|评测|拆解|维修|参数爆料|渲染图|机模|售价|促销|消费新品|趣闻|社会新闻|专利|patent|发售|预售|宣传物料曝光|参数曝光|国补价|售\s*\d|元起|欧元|移动电源|充电宝|平板|智能手表/i;
const strongCoreIndustrySignal = /data center rack|ai server|ai\s*服务器|ai factory|gpu factory|physical ai|liquid cooling|power supply|connector|optical module|hbm|advanced packaging|foundry capacity|apple supplier|ems|odm|jdm|luxshare|立讯|服务器|数据中心|液冷|电源|连接器|光模块|封装|代工|富士康|foxconn|鸿海|机柜|busbar|pdu|gb300|gb200|nvl72|blackwell|rubin|vera rubin|gpu|ai accelerator|声学|acoustic|speaker|microphone|audio module|camera module|lens|sensor module|vcsel|tof|sip|module packaging|fatp|final assembly|组装|整机组装|wiring harness|automotive harness|wire harness|汽车线束|高压线束|低压线束|automotive connector|automotive electronics|\bemi\b|\bemc\b|electromagnetic shielding|shielding|电磁屏蔽|电磁兼容/i;
const luxshareBusinessFitSignal = /声学|acoustic|speaker|microphone|audio module|光学模组|optical module|camera module|lens|sensor module|vcsel|tof|封装|advanced packaging|sip|module packaging|fatp|final assembly|final assembly test and pack|组装|整机组装|rack|rack-scale|server rack|ai rack|机柜|整机柜|liquid cooling|cold plate|cdu|rear-door heat exchanger|散热|液冷|电源|power supply|power module|800v dc|busbar|connector|high-speed connector|copper interconnect|copper cable|dac|aec|optical interconnect|aoc|cpo|osfp|qsfp|连接器|铜连接|光连接|光模块|线缆|wiring harness|automotive harness|wire harness|线束|汽车线束|高压线束|低压线束|automotive connector|automotive electronics|\bemi\b|\bemc\b|electromagnetic shielding|shielding|电磁屏蔽|电磁兼容/i;
const weakDefaultFeedSignal = /\b(?:linux kernel patch|kernel patch|patch|weekly roundup|news roundup|roundup|gptfuzz|jailbreak|fuzzing|llm safety|llm security|ai safety|ai security testing|prompt injection|software-defined vehicle|sdv|vehicle trust|automotive cybersecurity|ota security|vehicle software security|rx 7900|rx 7900 xtx|radeon rx|geforce rtx consumer|engineering sample|gpu engineering sample|graphics card engineering sample|leaked gpu|gpu leak|graphics card leak|benchmark leak|overclocking|oc sku|desktop gpu|consumer gpu|gaming gpu|retail gpu|ifixit|teardown|repair team|repair video|factory tour|hands-on|hands on|assemble a battery|battery assembly video|file transfer tool|productivity app|lifetime deal|sponsored deal|paid promo|marketplace promo|app subscription deal|software subscription deal|slopfix|ai-generated code|code bloat|software team|messy repositories|consumer router|home router|tenda router|hidden backdoor|router backdoor|consumer networking security|home network security|dog tracker|pet tracker|fi ultra|consumer iot tracker|wearable pet device|satellite pet tracker|rgb macropad|macropad|macro pad|developer peripheral|novelty hardware|demo hardware|keyboard accessory|programmable keyboard|software feature accessory|codex micro feature)\b|week in review|edge ai acquisition|edge ai is for real|cloud storage promo|for life with|just \$\d+|openai(?:'s)? first hardware device|显卡工程样品|工程样品|显卡泄露|跑分泄露|消费显卡|游戏显卡|拆解|维修团队|维修视频|工厂探访|探秘|走进工厂|亲手组装|科普视频|生产线探秘|软件促销|软件订阅|软件优惠|终身订阅|家用路由器|消费路由器|路由器后门|家庭网络安全|宠物追踪器|狗狗追踪器|消费\s*iot|宠物设备|卫星宠物追踪/i;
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
const automotiveSignal = /\b(?:automotive|vehicle|vehicles|electric vehicle|ev|car|cars|cockpit|adas|autonomous driving|zonal architecture|48v|wire harness|wiring harness|vehicle electrical architecture|e\/e architecture)\b|汽车|整车|车企|新能源汽车|电动车|智驾|智能驾驶|自动驾驶|座舱|鸿蒙座舱|经销商|量产车|车载|车载电子|车载模组/i;
const aiDataCenterNonAutomotiveSignal = /\b(?:ai factor(?:y|ies)|gigascale ai factories|data center|datacenter|ai infrastructure|vera rubin|spectrum-6|gpu|networking|switch|ethernet|infiniband|blackwell|rubin|gb300|gb200|nvl|ai server)\b/i;
const memoryStorageNonAutomotiveSignal = /\b(?:ddr\d?|ddr5|dram|hbm|nand|lpddr|memory|ssd|storage|semiconductor pricing|price surge|prices surge|memory prices?)\b/i;
const explicitAutomotiveHardwareSignal = /\b(?:zonal architecture|48v|vehicle electrical architecture|e\/e architecture|wire harness|wiring harness|automotive harness|automotive connector|automotive electronics|adas hardware|sensor hardware|power distribution|high-voltage harness|charging (?:hardware|connector|module|inlet|system|architecture)|vehicle thermal|battery thermal)\b|线束|汽车线束|高压线束|低压线束|汽车连接器|车载电子|车载模组|电气架构|电源分配|电磁屏蔽|电磁兼容/i;
const automotiveLuxshareFitSignal = /zonal architecture|48v|vehicle electrical architecture|e\/e architecture|wiring harness|automotive harness|wire harness|power distribution|high-voltage harness|charging (?:hardware|connector|module|inlet|system|architecture)|vehicle thermal|battery thermal|adas hardware|sensor hardware|线束|汽车线束|高压线束|低压线束|汽车连接器|电气架构|电源分配|automotive connector|automotive electronics|\bemi\b|\bemc\b|electromagnetic shielding|shielding|电磁屏蔽|电磁兼容/i;
const semiconductorAutomotiveHardSignal = /\b(?:foundry|fab|semiconductor|chip|soc|ai chip|ai accelerator|node|wafer|tsmc|samsung foundry|intel foundry|mass produce|mass production|production|tape-out|tape out|advanced process|advanced node)\b|(?:\b[2345]\s*nm\b)/i;
const softwareOnlySignal = /software stack|inference software|token cost|软件栈/i;
const rssFooterSignal = /\b(?:The post|appeared first on|Read more|Continue reading)\b/i;
const matureTechnicalExplainerTitleSignal = /^(?:how\b|what is\b|why\b)|\b(?:explainer|primer|guide to|introduction to|fundamentals of|basics of|overview of|choosing the right|selecting the right|design considerations?|selection criteria|violations?|trade-?offs?|versus|vs\.)\b|\bscaling\b.{0,100}\bwithout\b|^(?:如何|什么是|为何|为什么)|(?:原理|基础科普|入门|技术综述|选型指南|设计指南|实施指南|常见问题|违规项|方法比较)/i;
const technicalIncrementSignal = /\b(?:new (?:technology|architecture|standard|product|material|process)|next-generation architecture|standard (?:published|released|ratified|approved)|officially (?:published|released|ratified|approved|announced)|mass production|volume production|customer adoption|customer qualification|commercial deployment|production deployment|supplier change|supply chain shift|supply chain disruption|component shortage|capacity constraint|manufacturing change|price increase|performance breakthrough|efficiency breakthrough|yield breakthrough)\b|(?:performance|efficiency|power|cost|yield).{0,40}(?:\d+(?:\.\d+)?\s*%|\d+(?:\.\d+)?x|record|breakthrough)|新技术|新架构|新标准(?:发布|获批)|正式发布|正式批准|新产品|新材料|新工艺|量产|客户采用|客户认证|商业部署|供应商切换|供应链调整|供应链中断|关键部件短缺|产能受限|制造变化|价格上涨|性能突破|效率突破|功耗突破|成本突破|良率突破/i;
const consumerProductSignal = /\b(?:consumer monitor|monitor|display|television|smartphone|mobile phone|tablet|laptop|desktop pc|consumer pc|headphones?|earbuds?|smart speaker|home audio device|keyboard|mouse|accessor(?:y|ies))\b|消费显示器|显示器|电视|手机|平板|笔记本|台式机|消费电脑|耳机|智能音箱|家庭音频设备|键盘|鼠标|配件/i;
const routineConsumerProductUpdateSignal = /\b(?:announc(?:es|ed)?|launch(?:es|ed)?|introduc(?:es|ed)?|unveil(?:s|ed)?|price|priced at|specification|specs?|resolution|refresh rate|usb|hdmi|type-c|power supply|connector|connection|panel|module)\b|宣布|推出|发布|售价|价格|参数|规格|外观|分辨率|刷新率|内置电源|接口|连接|面板|模组/i;
const consumerProductBusinessIncrementSignal = /\b(?:new architecture|new material|new process|new manufacturing process|structural redesign|supplier change|supply chain shift|customer qualification|major order|production ramp|capacity expansion|manufacturing transfer|odm|ems|fatp|mass production)\b|新架构|新材料|新工艺|新制造工艺|结构革新|供应商切换|供应链调整|客户认证|重大订单|产能爬坡|扩产|产能迁移|代工|整机组装|量产/i;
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
const adjacentDataCenterComponentSignal = /\b(?:smartnic|dpu|network interface card|network adapter|nic|gpu|ai accelerator|accelerator card|cpu|server processor|server memory|ddr\d?|dram|mrdimm|rdimm|enterprise ssd|enterprise storage|storage array|storage appliance|add-in card|board-level specification|board specification)\b|智能网卡|数据处理器|网卡|AI\s*加速卡|加速卡|服务器处理器|服务器内存|企业级\s*SSD|企业存储|存储阵列|板卡参数/i;
const adjacentComponentBusinessLandingSignal = /\b(?:luxshare|customer demand|customer order|manufacturing order|contract manufacturing|odm opportunity|ems opportunity|bom change|bom impact|supply shortage impact|procurement impact|supplier change|volume production order)\b|立讯|客户需求|客户订单|制造订单|代工机会|BOM\s*(?:变化|影响)|短缺影响|采购影响|供应商切换|量产订单/i;
const systemLevelDataCenterArchitectureSignal = /(?:\b(?:gpu[- ]to[- ]rack|rack-scale architecture|system-level architecture|system-level design|integrated rack architecture|full-rack architecture)\b|整机柜架构|系统级架构|系统级设计).{0,180}(?:\b(?:power delivery|power architecture|interconnect|connector|cable|liquid cooling|thermal management)\b|供电|电源架构|互连|连接器|线缆|液冷|热管理)|(?:\b(?:power delivery|power architecture|interconnect|connector|cable|liquid cooling|thermal management)\b|供电|电源架构|互连|连接器|线缆|液冷|热管理).{0,180}(?:\b(?:gpu[- ]to[- ]rack|rack-scale architecture|system-level architecture|system-level design|integrated rack architecture|full-rack architecture)\b|整机柜架构|系统级架构|系统级设计)/i;
const summaryCounts = new Map();
const validationErrors = [];
const defaultFeedAuditCounts = new Map();
const validEventStages = new Set(["occurred", "confirmed_future", "preparation_validation", "unknown"]);
const validEvidenceConfidences = new Set(["official", "attributed_report", "rumor", "unknown"]);

function escapeAnnotation(value = "") {
  return String(value)
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A")
    .replace(/:/g, "%3A")
    .replace(/,/g, "%2C");
}

function formatArticleContext(article = {}, extra = "") {
  const fields = [
    ["id", article.id],
    ["title", article.title],
    ["sourceId", article.sourceId],
    ["sourceUrl", article.sourceUrl],
    ["publishedAt", article.publishedAt],
    ["relevance", article.relevance],
    ["showByDefault", article.showByDefault],
    ["briefingValue", Array.isArray(article.briefingValue) ? article.briefingValue.join(" | ") : article.briefingValue],
    ["lowValueReason", article.lowValueReason],
    ["titleZh", article.titleZh],
    ["titleEn", article.titleEn],
    ["summary", article.summary],
    ["summaryZh", article.summaryZh],
    ["summaryEn", article.summaryEn],
    ["extra", extra]
  ];
  return fields
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([key, value]) => `${key}: ${String(value).replace(/\s+/g, " ").trim()}`)
    .join("\n");
}

function reportArticleError(reason, article = {}, extra = "") {
  validationErrors.push({ reason, article, extra });
}

function validateV3Audit(article) {
  const audit = article.v3Audit;
  if (!audit || typeof audit !== "object" || Array.isArray(audit)) return;
  if (!audit.profileVersion || !audit.profileHash || !audit.candidateId) {
    reportArticleError("V3 article lacks profile or candidate identity diagnostics", article);
  }
  if (!Array.isArray(audit.reasonCodes) || !Array.isArray(audit.articleSubjects) || !Array.isArray(audit.relatedLuxshareProducts)) {
    reportArticleError("V3 article has malformed decision diagnostics", article);
    return;
  }
  if (!Array.isArray(audit.eventStagesDetected) || audit.eventStagesDetected.length === 0) {
    reportArticleError("V3 article lacks claim-stage diagnostics", article);
  }
  if (audit.articleSubjects.some((item) => item.productRole !== "article_subject")) {
    reportArticleError("V3 article subject is not distinguished from related Luxshare products", article);
  }
  if (audit.relatedLuxshareProducts.some((item) => item.productRole !== "related_luxshare_product")) {
    reportArticleError("V3 related product has an invalid product role", article);
  }
  if (article.showByDefault === true) {
    const programAccepted = audit.decisionStatus === "accepted" && audit.admissionPath && audit.admissionPath !== "none";
    if (!programAccepted && !validAppliedPromotion(article) && !validFullApproval(article)) {
      reportArticleError("V3 default-feed article lacks an accepted evidence path", article);
    }
    if (audit.evidenceSufficiency !== "sufficient") {
      reportArticleError("V3 default-feed article lacks sufficient source evidence", article, audit.evidenceSufficiency);
    }
    if (audit.eventStage === "rumor") {
      reportArticleError("V3 rumor entered the default feed", article);
    }
  }
}

function getDefaultFeedAuditCategory(article = {}) {
  if (article.showByDefault === true) {
    return "default visible";
  }
  const audit = article.defaultFeedAudit || {};
  const reason = audit.defaultHideReason || "";
  if (/safety hidden|lowValueReason/i.test(reason) || article.lowValueReason || article.safetyReason) {
    return "safety hidden";
  }
  if (/relevance\/Priority/i.test(reason)) {
    return "relevance/Priority 不符合准入";
  }
  if (reason === "无实质增量") {
    return "无实质增量";
  }
  if (audit.detectedIncrementType) {
    return "存在增量但被其他规则拦截";
  }
  return "其他默认隐藏原因";
}

function printArticleValidationErrors(errors = validationErrors, { level = "warning" } = {}) {
  const sample = errors.slice(0, 10);
  const label = level === "error" ? "Validation failed" : "Article-level validation warning";
  console.error(`${label} with ${errors.length} article-level item(s). Showing ${sample.length}.`);
  for (const [index, error] of sample.entries()) {
    const title = error.article?.title || error.article?.id || "Unknown article";
    const body = `${error.reason} | ${error.article?.id || "unknown"} | ${title}`;
    console.error(`::${level} title=${escapeAnnotation(label)}::${escapeAnnotation(body)}`);
    console.error(`--- Article validation ${level} ${index + 1}/${errors.length} ---`);
    console.error(`reason: ${error.reason}`);
    console.error(formatArticleContext(error.article, error.extra));
  }
  if (errors.length > sample.length) {
    console.error(`... ${errors.length - sample.length} additional article error(s) omitted.`);
  }
}

function cleanSummaryText(value = "") {
  return String(value)
    .replace(/<[^>]+>/g, " ")
    .replace(/\bThe post\b[\s\S]*?\bappeared first on\b[\s\S]*?\.?$/i, "")
    .replace(/\b(Read more|Continue reading)\b[\s\S]*$/i, "")
    .replace(/\[[^\]]+\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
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
    return true;
  }
  let common = 0;
  const max = Math.min(cleanTitle.length, cleanSummary.length);
  while (common < max && cleanTitle[common] === cleanSummary[common]) {
    common += 1;
  }
  return common >= cleanTitle.length * 0.8 && cleanSummary.slice(common).trim().length < 48;
}

function isShortDefaultSummary(article, summary = "") {
  if (article.sourceId === "sec_edgar") {
    return false;
  }
  const text = cleanSummaryText(summary);
  if (/[\u4e00-\u9fa5]/.test(text)) {
    return text.length < 20;
  }
  return text.length < 50;
}

function hasBrokenEnglishSummaryStart(value = "") {
  const text = cleanSummaryText(value);
  return (/(?:^\d+\s*nm\b|^\d+\s*(?:gb\/s|tb\/s|mb\/s)\b|^nm node\b|^according to\b|^reports from\b|^recent reports from\b)/i.test(text) || /^[a-z][a-z]+(?:\s+[a-z][a-z]+){0,3}\b/.test(text)) &&
    !/^(?:this|the|a|an|at|inside|intel|amd|nvidia|samsung|apple|sk hynix|asrock|jetcool|bytedance|goertek|infineon|ase|microsoft)\b/i.test(text) &&
    !/^[A-Z][\p{L}\p{N}&.'’\-]*(?:\s+[A-Z][\p{L}\p{N}&.'’\-]*){0,4}\s+(?:announced|introduced|launched|expanded|qualified|deployed|is|are|has|have|will|plans?|expects?|targets?|supplies|manufactures|produces|ships|samples)\b/u.test(text);
}

function hasCoreIndustrySignal(value = "") {
  return coreIndustrySignal.test(value) || liquidCoolingHardwareSignal.test(value) || (weakFactorySignal.test(value) && factoryContextSignal.test(value));
}

function hasStrongCoreIndustrySignal(value = "") {
  return strongCoreIndustrySignal.test(value);
}

function hasSecFilingHardSignal(value = "") {
  const text = String(value).replace(genericSecFilingAlert, "");
  return secFilingHardSignal.test(text) || (secBusinessRelevantItemSignal.test(text) && secBusinessContextSignal.test(text));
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

function hasActionableWeakDefaultFeedException(article = {}, value = "") {
  if (!weakDefaultFeedSignal.test(value)) {
    return true;
  }
  if (/vbios/i.test(value) && /rx 7900|radeon rx|engineering sample|gpu leak|graphics card leak|consumer gpu|gaming gpu/i.test(value)) {
    return false;
  }
  const title = article.title || "";
  if (weakRoundupSignal.test(title)) {
    return strongBusinessLandingSignal.test(title);
  }
  return strongBusinessLandingSignal.test(value);
}

function hasTechnicalExplainerWithoutNewsEvent(value = "") {
  return technicalExplainerSignal.test(value) && !newsEventSignal.test(value);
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

for (const article of articles) {
  try {
  if (!article.id || !article.title || !article.sourceId || !article.sourceUrl || !article.publishedAt) {
    throw new Error(`Article is missing required structural fields: ${article.id || article.title || "unknown"}`);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(article.publishedAt)) {
    throw new Error(`Article publishedAt is invalid: ${article.id}`);
  }
  if (article.showByDefault === true) {
    for (const field of ["summary", "summaryZh", "summaryEn"]) {
      const value = article[field];
      if (!value) {
        continue;
      }
      if (value.includes("。。")) {
        throw new Error(`Generated data contains duplicate Chinese punctuation in ${field} for article ${article.id}.`);
      }
      if (genericFallbackSummary.test(value)) {
        throw new Error(`Generated data contains generic fallback summary in ${field} for article ${article.id}.`);
      }
      if (genericSummaryStart.test(value.trim())) {
        throw new Error(`Generated data contains over-generic summary in ${field} for article ${article.id}: ${value}`);
      }
      if (brokenChineseSummaryStart.test(value.trim())) {
        throw new Error(`Generated data contains broken Chinese summary start in ${field} for article ${article.id}: ${value}`);
      }
      const trimmed = value.trim();
      const hasChineseText = /[\u4e00-\u9fa5]/.test(trimmed);
      if (incompleteEndingPattern.test(trimmed) || (hasChineseText && incompleteNumberEndingPattern.test(trimmed)) || brokenEnglishTokenPattern.test(trimmed)) {
        throw new Error(`Generated data contains incomplete summary ending in ${field} for article ${article.id}: ${value}`);
      }
    }
  }
  if (
    article.showByDefault !== true &&
    [article.summary, article.summaryZh, article.summaryEn]
      .filter(Boolean)
      .some((value) => genericFallbackSummary.test(value.trim()))
  ) {
    reportArticleError("Article lacks attributable summary evidence and remains outside the default feed", article);
  }
  const articleText = [
    article.title,
    article.titleZh,
    article.titleEn,
    article.summary,
    article.summaryZh,
    article.summaryEn,
    ...(article.tags || []),
    ...(article.companies || [])
  ].filter(Boolean).join(" ");
  const briefingValue = article.briefingValue || [];
  if (!Array.isArray(briefingValue)) {
    throw new Error(`Article briefingValue must be an array: ${article.id}`);
  }
  const defaultFeedAudit = article.defaultFeedAudit;
  if (!defaultFeedAudit || typeof defaultFeedAudit !== "object" || Array.isArray(defaultFeedAudit)) {
    reportArticleError("Article lacks default-feed audit diagnostics", article);
  } else {
    const auditCategory = getDefaultFeedAuditCategory(article);
    defaultFeedAuditCounts.set(auditCategory, (defaultFeedAuditCounts.get(auditCategory) || 0) + 1);
    if (!validEventStages.has(defaultFeedAudit.eventStage)) {
      reportArticleError("Article has invalid or missing default-feed eventStage", article, defaultFeedAudit.eventStage);
    }
    if (!validEvidenceConfidences.has(defaultFeedAudit.evidenceConfidence)) {
      reportArticleError("Article has invalid or missing default-feed evidenceConfidence", article, defaultFeedAudit.evidenceConfidence);
    }
    if (!article.v3Audit && defaultFeedAudit.detectedIncrementType && !defaultFeedAudit.eventType) {
      reportArticleError("Article has increment evidence without normalized eventType", article);
    }
    if (defaultFeedAudit.eventType && !defaultFeedAudit.eventEvidenceText) {
      reportArticleError("Article has eventType without contextual event evidence", article, defaultFeedAudit.eventType);
    }
    if (
      !article.v3Audit &&
      article.showByDefault === true &&
      article.relevance === "中" &&
      article.importance === "中" &&
      (!defaultFeedAudit.eventType || !["occurred", "confirmed_future"].includes(defaultFeedAudit.eventStage))
    ) {
      reportArticleError("Medium/medium default-feed article lacks eligible staged increment evidence", article);
    }
    if (
      article.showByDefault === true &&
      article.relevance === "中" &&
      article.importance === "中" &&
      defaultFeedAudit.evidenceConfidence === "rumor"
    ) {
      reportArticleError("Unconfirmed increment entered medium/medium default feed", article, defaultFeedAudit.eventEvidenceText);
    }
    if (article.showByDefault === true && defaultFeedAudit.defaultHideReason) {
      reportArticleError("Default-feed article retains a hide reason", article, defaultFeedAudit.defaultHideReason);
    }
  }
  if (!article.v3Audit && article.showByDefault === true && briefingValue.length === 0) {
    reportArticleError("Default-feed article lacks briefingValue despite sufficient eligibility evidence", article);
  }
  if (article.showByDefault === true) {
    const title = article.titleZh || article.title || article.titleEn || "";
    const summary = article.summary || article.summaryZh || article.summaryEn || "";
    if (!summary) {
      throw new Error(`Default-feed article lacks summary: ${article.id}`);
    }
    if (normalizeForReplay(title) === normalizeForReplay(summary)) {
      throw new Error(`Default-feed summary equals title: ${article.id}`);
    }
    if (article.originalLanguage === "en" && isTitleReplay(title, summary)) {
      throw new Error(`Default-feed English summary repeats title without enough new facts: ${article.id}`);
    }
    if (article.originalLanguage === "en" && hasBrokenEnglishSummaryStart(summary)) {
      throw new Error(`Default-feed English summary has broken start: ${article.id}: ${summary}`);
    }
    if (rssFooterSignal.test(summary)) {
      throw new Error(`Default-feed summary contains RSS footer text: ${article.id}`);
    }
    if (isShortDefaultSummary(article, summary)) {
      throw new Error(`Default-feed summary is too short: ${article.id}`);
    }
  }
  if (!article.v3Audit && article.relevance === "高" && briefingValue.length === 0) {
    reportArticleError("High relevance article lacks briefingValue", article);
  }
  if (article.relevance === "低" && article.importance === "高") {
    throw new Error(`Low-relevance article must not be high priority: ${article.id}`);
  }
  if (article.showByDefault === true && (article.importance === "低"
    || (article.relevance === "低" && article.homepageQualityReview?.tier !== "observation"))) {
    throw new Error(`Low-relevance or low-priority article entered default feed: ${article.id}`);
  }
  if (article.v3Audit) {
    validateV3Audit(article);
    if (article.showByDefault === true && article.summary) {
      summaryCounts.set(article.summary, (summaryCounts.get(article.summary) || 0) + 1);
    }
    continue;
  }
  const articleTitle = article.title || article.titleEn || article.titleZh || "";
  if (
    article.showByDefault === true &&
    consumerProductSignal.test(articleTitle) &&
    routineConsumerProductUpdateSignal.test(articleText) &&
    !consumerProductBusinessIncrementSignal.test(articleText)
  ) {
    throw new Error(`Routine consumer product update entered default feed without business increment: ${article.id}`);
  }
  if (article.showByDefault === true && isOrdinaryConsumerHardwareWithoutIncrement(articleText)) {
    throw new Error(`Routine consumer hardware update entered default feed without industry increment: ${article.id}`);
  }
  if (article.showByDefault === true && isPureSoftwarePromotionWithoutHardwareLanding(articleText)) {
    throw new Error(`Pure software promotion entered default feed without hardware landing: ${article.id}`);
  }
  if (
    article.importance === "高" &&
    unconfirmedInformationSignal.test(articleTitle) &&
    !(formalConfirmationSignal.test(articleText) && industrialValidationSignal.test(articleText))
  ) {
    throw new Error(`Unconfirmed article exceeded medium priority without formal industrial validation: ${article.id}`);
  }
  if (
    storageMarketOutlookSignal.test(articleTitle) &&
    !storageDownstreamImpactSignal.test(articleText) &&
    (article.relevance === "高" || article.importance === "高")
  ) {
    throw new Error(`Storage market outlook exceeded medium without explicit downstream impact: ${article.id}`);
  }
  if (
    upstreamManufacturingMaterialSignal.test(articleTitle) &&
    upstreamMaterialMarketChangeSignal.test(articleTitle) &&
    !explicitMaterialTransmissionSignal.test(articleText) &&
    !materialProductImpactSignal.test(articleText) &&
    (article.relevance === "高" || article.importance === "高")
  ) {
    throw new Error(`Upstream material market change exceeded medium without explicit downstream transmission: ${article.id}`);
  }
  if (
    article.relevance === "高" &&
    adjacentDataCenterComponentSignal.test(articleTitle) &&
    !/\bhbm\b/i.test(articleTitle) &&
    !adjacentComponentBusinessLandingSignal.test(articleText) &&
    !systemLevelDataCenterArchitectureSignal.test(articleText)
  ) {
    throw new Error(`Adjacent data-center component exceeded medium relevance without direct Luxshare landing: ${article.id}`);
  }
  if (
    companyProjectSupportSignal.test(articleText) &&
    !explicitDataCenterDemandImpactSignal.test(articleText) &&
    (article.relevance !== "低" || article.importance !== "低" || article.showByDefault === true)
  ) {
    throw new Error(`Company-specific project support event lacks equipment demand or supply-chain impact: ${article.id}`);
  }
  if (matureTechnicalExplainerTitleSignal.test(article.title || "") && !technicalIncrementSignal.test(articleText)) {
    throw new Error(`Mature technical explainer remained in generated data: ${article.id}`);
  }
  if (article.showByDefault === true && hasAutomotiveValidationSignal(articleText) && !automotiveLuxshareFitSignal.test(articleText) && !semiconductorAutomotiveHardSignal.test(articleText)) {
    throw new Error(`Automotive article entered default feed without Luxshare-fit automotive signal: ${article.id}`);
  }
  if (article.showByDefault === true && softwareOnlySignal.test(articleText) && !hasLuxshareBusinessFit(articleText)) {
    throw new Error(`Software-stack article entered default feed without Luxshare-fit signal: ${article.id}`);
  }
  if (article.showByDefault === true && !hasActionableWeakDefaultFeedException(article, articleText)) {
    throw new Error(`Weak-signal article entered default feed without strong business landing: ${article.id}`);
  }
  if (article.relevance === "高" && !hasActionableWeakDefaultFeedException(article, articleText)) {
    throw new Error(`Weak-signal article marked high relevance without strong business landing: ${article.id}`);
  }
  if (article.showByDefault === true && hasWeakTopicWithoutLandingSignal(articleText)) {
    throw new Error(`Weak topic article entered default feed without required landing signal: ${article.id}`);
  }
  if (article.relevance === "高" && hasWeakTopicWithoutLandingSignal(articleText)) {
    throw new Error(`Weak topic article marked high relevance without required landing signal: ${article.id}`);
  }
  if ((article.showByDefault === true || article.relevance === "高") && hasLuxshareBusinessFit(articleText) && !briefingValue.includes("Luxshare business fit")) {
    throw new Error(`Luxshare-fit article lacks Luxshare business fit briefingValue: ${article.id}`);
  }
  if (
    article.relevance === "高" &&
    !hasCoreIndustrySignal(articleText) &&
    !article.defaultFeedAudit?.substantiveSupplyChainEvidence
  ) {
    throw new Error(`High relevance article lacks core industry signal: ${article.id}`);
  }
  if (article.sourceId === "ithome" && article.showByDefault === true && !hasCoreIndustrySignal(articleText)) {
    throw new Error(`IT之家 default-feed article lacks core industry signal: ${article.id}`);
  }
  if (
    article.sourceId === "ithome" &&
    article.showByDefault === true &&
    !ithomeHardSignal.test(articleText) &&
    !compoundSemiconductorHardSignal.test(articleText)
  ) {
    throw new Error(`IT之家 default-feed article lacks hard supply-chain signal: ${article.id}`);
  }
  if (article.sourceId === "ithome" && article.showByDefault === true && ithomeLowValueSignal.test(articleText)) {
    throw new Error(`Low-value IT之家 article entered default feed: ${article.id}`);
  }
  if (
    article.sourceId === "ithome" &&
    article.relevance === "高" &&
    !ithomeHardSignal.test(articleText) &&
    !compoundSemiconductorHardSignal.test(articleText)
  ) {
    throw new Error(`IT之家 article marked high relevance without hard supply-chain signal: ${article.id}`);
  }
  if (article.sourceId === "ithome" && article.relevance === "高" && ithomeLowValueSignal.test(articleText)) {
    throw new Error(`Low-value IT之家 article marked high relevance: ${article.id}`);
  }
  if (irrelevantConsumerOrSocialNoise.test(articleText) && (article.relevance === "高" || article.showByDefault === true)) {
    throw new Error(`Irrelevant/noise article promoted into feed: ${article.id}`);
  }
  if (article.showByDefault === true && defaultFeedNegativeSignal.test(articleText) && !hasStrongCoreIndustrySignal(articleText)) {
    throw new Error(`Default-feed article contains negative signal without strong core industry signal: ${article.id}`);
  }
  if (article.showByDefault === true && explicitDefaultFeedBans.test(articleText)) {
    throw new Error(`Explicitly banned title entered default feed: ${article.id}`);
  }
  if (article.sourceId === "sec_edgar" && article.showByDefault === true && !hasSecFilingHardSignal(articleText)) {
    throw new Error(`SEC filing entered default feed without concrete filing signal: ${article.id}`);
  }
  if (article.sourceId === "sec_edgar" && article.showByDefault === true && genericSecFilingAlert.test(article.summary || "")) {
    throw new Error(`SEC filing with generic alert summary entered default feed: ${article.id}`);
  }
  if (article.sourceId === "sec_edgar" && article.relevance === "高" && !hasSecFilingHardSignal(articleText)) {
    throw new Error(`SEC filing marked high relevance without concrete filing signal: ${article.id}`);
  }
  if (
    article.relevance === "高" &&
    genericCompanyOnlyPattern.test(articleText) &&
    !hasStrongCoreIndustrySignal(articleText) &&
    !article.defaultFeedAudit?.substantiveSupplyChainEvidence
  ) {
    throw new Error(`High relevance article appears to rely on generic company/technology signal only: ${article.id}`);
  }
  if (article.showByDefault === true && article.summary) {
    summaryCounts.set(article.summary, (summaryCounts.get(article.summary) || 0) + 1);
  }
  } catch (error) {
    const message = error.message || String(error);
    const extra = error.stack?.split("\n")?.[1]?.trim() || "";
    reportArticleError(message, article, extra);
  }
}

const repeatedSummary = Array.from(summaryCounts.entries()).find(([, count]) => count > 2);
if (repeatedSummary) {
  const [summary, count] = repeatedSummary;
  const article = articles.find((item) => item.summary === summary) || {};
  reportArticleError("Generated data contains repeated summary", article, `count: ${count}; summary: ${summary}`);
}

if (validationErrors.length) {
  printArticleValidationErrors(validationErrors, { level: "warning" });
}

for (const [category, count] of defaultFeedAuditCounts) {
  console.log(`Default-feed audit: ${category}: ${count}`);
}

console.log(`Validated ${articles.length} generated articles for ${today}. Article-level warnings: ${validationErrors.length}.`);
