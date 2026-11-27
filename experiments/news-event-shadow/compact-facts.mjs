import { classifyStage } from '../unified-tagging.mjs';
import { containsAlias, matchBusinessProfile } from '../news-filter-v3/business-profile.mjs';

const eventTypes = {
  product_change:'product', engineering_result:'technology', adoption_or_delivery:'order',
  capacity_change:'investment', operating_change:'operations', market_shift:'operations',
  policy_or_supply_risk:'risk'
};
export const factTypes = Object.keys(eventTypes);
// A shallow array of strings keeps the provider's constrained decoding grammar small.
export const responseSchema = {type:'object',properties:{
  facts:{type:'array',maxItems:4,items:{type:'object',properties:Object.fromEntries(
    ['subject','object','type','quote','paragraph_id','date','value','comparator'].map(key=>[key,{type:'string'}])),
  required:['subject','object','type','quote','paragraph_id']}}
},required:['facts']};

const clean = text => text.normalize('NFKC').replace(/\s+/gu,' ').trim();
const knownKeys = new Set(['subject','object','type','quote','paragraph_id','date','value','comparator']);
export function validateFacts(input, response, {truncated = false, attempted = true} = {}) {
  const result = (state,facts=[],rejected=[]) => ({state,facts,rejected});
  if (!input.paragraphs.length) return result('insufficient_input');
  if (!attempted) return result(null);
  if (!response || Object.keys(response).length !== 1 || !Array.isArray(response.facts)
    || response.facts.length > 4) return result('invalid_response');
  const paragraphs = new Map(input.paragraphs.map(p=>[p.paragraph_id,p.text]));
  const facts = [];
  const rejected = [];
  for (const fact of response.facts) {
    if (!fact || typeof fact !== 'object' || Array.isArray(fact)
      || ['subject','object','type','quote','paragraph_id'].some(k=>typeof fact[k] !== 'string')
      || Object.entries(fact).some(([k,v])=>!knownKeys.has(k) || typeof v!=='string' || v.length>520)
      || !fact.object.trim() || !factTypes.includes(fact.type) || fact.quote.trim().length<6) {
      rejected.push({reason:'invalid_fact_fields'});
      continue;
    }
    const paragraph = paragraphs.get(fact.paragraph_id);
    if (!paragraph || !clean(paragraph).includes(clean(fact.quote))) {
      rejected.push({reason:'quote_not_in_paragraph',paragraph_id:fact.paragraph_id});
      continue;
    }
    const checked = {...fact};
    for (const key of ['date','value','comparator']) {
      if (checked[key] && !clean(fact.quote).includes(clean(checked[key]))) delete checked[key];
    }
    facts.push(checked);
  }
  return result(facts.length ? 'ok' : rejected.length ? 'invalid_response'
    : truncated ? 'insufficient_input' : 'no_event',facts,rejected);
}

const future = /\b(?:will|plans? to|expects? to|expected to|scheduled to|due (?:in|by|to))\b|计划|预计|将于|将要|拟于|拟在|将在/iu;
const shipment = /\b(?:(?:began|begun|started|now) (?:shipping|delivering)|(?:has |have )?(?:shipped|delivered) (?:its |the |a |first|\d)|first (?:shipments?|deliveries) (?:started|began|completed))\b|已(?:开始)?(?:出货|交付)|开始(?:出货|交付)|首批.{0,12}(?:已交付|已出货)/iu;
const adoption = /\b(?:deployed at|entered service|in use at|put into service|began using)\b|已部署|投入使用|投入运行|已采用/iu;
const production = /\b(?:entered (?:volume )?production|began production|started production|is now in production|went into production)\b|已投产|正式.{0,6}投产|已量产|投入生产/iu;
const completedTest = /\b(?:completed (?:its |the )?(?:test|validation|trial)|successfully validated)\b|完成验证|验证完成|实测.{0,15}(?:结果|表明|达到)/iu;
const unsupported = /\b(?:unconfirmed|rumou?red|anonymous sources?|has not|not yet)\b|未经证实|传闻|尚未|并未|未曾/iu;
const capacity = /\b(?:production|manufacturing capacity|production line|assembly line|factory output)\b|产能|产线|投产|量产/iu;
const capacityChange = /\b(?:doubl(?:e|es|ed|ing)|tripl(?:e|es|ed|ing)|increas(?:ed|es|ing)|reduc(?:ed|es|ing)|expand(?:ed|s|ing)|add(?:ed|s|ing))\b|扩大|扩建|新增|增加|减少|削减|翻倍|扩产/iu;
const published = /\b(?:announced|introduced|launched|unveiled|released|expanded)\b|发布|推出|宣布|扩展/iu;
const strongAnalysis = /\b(?:measured|compared|versus|reduced|increased|requires|supports|less|below|more|shortage)\b|实测|相比|降低|增加|不足|缺口|低于/iu;

export function factStage(fact) {
  const text = fact.quote;
  if (unsupported.test(text)) return 'unknown';
  // Mixed milestones in one quote are ambiguous. Ask for separate facts instead
  // of interpreting a shipment or production claim across clause boundaries.
  const futureStart = text.search(future);
  if (futureStart >= 0) {
    return fact.type === 'product_change' && published.test(text.slice(0,futureStart))
      ? 'announced' : 'planned';
  }
  if (shipment.test(text)) return 'shipped';
  if (adoption.test(text)) return 'in_use';
  if (production.test(text)) return 'in_production';
  if (completedTest.test(text)) return 'validated';
  if (fact.type==='engineering_result' && strongAnalysis.test(text)) return 'not_applicable';
  const stage = classifyStage(text,eventTypes[fact.type]);
  if (stage === 'published' || published.test(text)) return 'announced';
  return fact.type === 'market_shift' ? 'not_applicable' : 'unknown';
}

export function toProgramEvent(fact, index, profile) {
  const status = factStage(fact);
  const object = fact.type==='capacity_change'
    ? fact.object.replace(/\bserver (?:assembly |production )?lines?\b/giu,'server manufacturing')
      .replace(/服务器.{0,5}产线/gu,'服务器制造')
    : fact.object;
  const business = matchBusinessProfile({title:object,bodyEvidence:[fact.quote]},profile);
  const all = [...business.articleSubjects,...business.relatedLuxshareProducts];
  const mapped = all.find(item => {
    const p = profile.productsById.get(item.productId);
    return [p.productName,...(p.aliasesEn || []),...(p.aliasesZh || [])].some(alias=>containsAlias(object,alias));
  });
  const domains = [...new Set(all.filter(item=>['direct','adjacent','upstream'].includes(item.relationshipLevel))
    .map(item=>item.domainId==='automotive_electronics' ? 'automotive' : 'datacom'))];
  if (unsupported.test(fact.quote) || !domains.length
    || (fact.type==='capacity_change' && (!capacity.test(fact.quote) || !mapped
      || (status !== 'in_production' && !capacityChange.test(fact.quote) && status !== 'planned')))
    || (fact.type==='adoption_or_delivery' && status==='unknown')) return null;
  const stage = {announced:'published',shipped:'initial_use',in_production:'initial_use',
    validated:'validation',in_use:'initial_use',planned:'planned',not_applicable:'not_applicable'}[status] || 'unknown';
  return {id:'supplement-'+index,eventType:eventTypes[fact.type],actor:fact.subject,object,
    objectLevel:'unknown',stage,domains,evidence:fact.quote,supplemental:true,status,
    subject:fact.subject,signal:fact.type,businessId:mapped?.productId || '',relation:mapped?.relationshipLevel || '',
    event_date:/^\d{4}-\d{2}-\d{2}$/u.test(fact.date || '') ? fact.date : '',
    verbatimFact:fact};
}

const observationSignals = {
  market_shift:/\b(?:cut|reduced?|increas(?:ed|es)|revis(?:ed|es)|shift(?:ed|s))\b.{0,80}\b(?:purchases?|orders?|procurement|demand|supply)\b|削减.{0,20}(?:采购|订单)|调整.{0,20}(?:采购|订单)|供给.{0,15}(?:不足|短缺)/iu,
  operating_change:/\b(?:cut|raised|revis(?:ed|es)|lowered|increas(?:ed|es))\b.{0,80}\b(?:capex|capital expenditure)\b|(?:上调|下调|修订).{0,25}资本开支/iu
};
export function isObservation(event) {
  const {verbatimFact:fact,relation,status} = event;
  if (!fact?.subject.trim() || !['adjacent','upstream'].includes(relation)) return false;
  return Boolean(observationSignals[fact.type]?.test(fact.quote)
    || (fact.type==='engineering_result' && status==='validated'
      && /\b(?:replac(?:e|es|ement)|alternative|substitut)\w*\b|替代|替换/iu.test(fact.quote)));
}

export const isSponsored = title => /^(?:\s*\[\s*)?(?:sponsored(?: content)?|advertorial|赞助(?:内容)?|广告)[\s\]：:]/iu.test(title);
