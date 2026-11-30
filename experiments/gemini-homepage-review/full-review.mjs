import { createHash } from 'node:crypto';
import { activeProducts, isConsumerStory, matchProducts } from '../news-screening/scope.mjs';
import { normalizeText } from '../news-filter-v3/business-profile.mjs';
import { hideDuplicateHomepageEvents } from '../news-filter-v3/news-filter-v3.mjs';
import { hideDuplicateHomepageBodies } from '../news-filter-v3/body-dedupe.mjs';
import { factStage, isSponsored } from '../news-event-shadow/compact-facts.mjs';
import { prepareBody, canonicalUrl } from '../news-event-shadow/replay.mjs';

export const FULL_REVIEW_VERSION = 'full-article-review-v1';
export const reviewTiers = ['focus','observation','archive','needs_evidence'];
const factKinds = ['product_change','engineering_result','adoption_or_delivery','capacity_change',
  'operating_change','market_shift','policy_or_supply_risk'];
const evidenceFields = ['subject','object','change','business_id','evidence','business_evidence','phase_evidence','event_date','kind'];
export const fullSchema = {type:'object',properties:{
  recommendation:{type:'string',enum:reviewTiers},
  ...Object.fromEntries(evidenceFields.map(key=>[key,{type:'string'}]))
},required:['recommendation', ...evidenceFields]};

const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const normalize = value => String(value || '').normalize('NFKC').replace(/\s+/gu,' ').trim();
const evidenceAt = (packet, value) => normalize(value).length >= 8
  && packet.paragraphs.some(p=>normalize(p.text).includes(normalize(value)));
const stageMap = {announced:'published',shipped:'initial_use',in_use:'initial_use',
  in_production:'initial_use',validated:'validation',planned:'planned',contracted:'published'};
const typeMap = {product_change:'product',engineering_result:'technology',adoption_or_delivery:'order',
  capacity_change:'investment',operating_change:'operations',market_shift:'operations',policy_or_supply_risk:'risk'};
const explicitForecast = /\b(?:forecasts?|project(?:s|ed)|expects?|may|could)\b|预测|预计|预期|可能/iu;
const comparison = /\b(?:measur\w+|benchmark\w*|compared|versus|reduced?|increased?|demonstrated|achieved|outperformed)\b|实测|对比|相比|实证|降低|提升|达到/iu;
const signed = /\b(?:signed|secured|awarded)\b[^.!?]{0,95}\b(?:contracts?|orders?|agreements?)\b|签署采购|签订合同|获得订单|正式定点|中标/iu;
const impact = /\b(?:requires?|changes?|replaces?|reduces?|raises?|constrains?|improves?|increases?|drives?)\b|要求|改用|改变|替代|降低|推高|提升|影响/iu;
const opinion = /\/opinions?\/|\/industry-views\//iu;
const observations = /\b(?:procurement|orders?|purchases?|lead times?|capital expenditure|capex|contract prices?|supply|alternative)\b|采购|订单|交期|资本开支|合同价|供应|供需|替代/iu;
const concrete = /\b(?:doubled?|increased?|reduced?|revised?|launched|announced|expanded|manufactur|production|capacity|order|ship|deplo|test|validat|design|constraint|shortage|cost|price)\w*\b|翻倍|扩产|投产|工厂|产线|产能|订单|交付|出货|部署|验证|实测|发布|推出|设计|供应|成本|价格/iu;
const rumor = /\b(?:unconfirmed|rumou?red|anonymous sources?)\b|传闻|未经证实|匿名消息/iu;
const placeholder = /来源未提供足够|source did not provide enough/i;

export const candidateIdentity = article => article.v3Audit?.candidateId || article.id;
export const articleInWindow = (article, now) => {
  const today = new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(now);
  const age = (Date.parse(today)-Date.parse(article.publishedAt))/86400000;
  return Number.isInteger(age) && age>=0 && age<30;
};

export function hardExcluded(article) {
  return article.v3Audit?.decisionGate==='content_type' || isSponsored(article.title)
    || isConsumerStory(article) || rumor.test(article.title || '');
}

export function makeFullPacket(article, body, profile, relatedSources) {
  const {paragraphs,range} = prepareBody(body,12000);
  if (normalize(paragraphs.map(p=>p.text).join(' ')).length < 90) return {reason:'body_insufficient'};
  const matches = matchProducts([article.title,...paragraphs.map(p=>p.text)].join(' '),profile,['datacom','automotive']);
  if (!matches.length && !relatedSources.has(article.sourceId)) return {reason:'outside_business_scope'};
  const products = (matches.length ? matches : activeProducts(profile)).filter(p=>p.relationshipLevel!=='unconfirmed')
    .map(p=>({id:p.productId,name:p.productName,relation:p.relationshipLevel}));
  const packet = {candidateId:candidateIdentity(article),title:article.title,publishedAt:article.publishedAt,
    url:article.sourceUrl,paragraphs,products};
  return {packet,range,hash:sha(packet)};
}

export function validateFullDecision(article, prepared, output, profile) {
  const reject = reason => ({state:'needs_evidence',reason});
  if (!output || !reviewTiers.includes(output.recommendation)
    || evidenceFields.some(k=>typeof output[k]!=='string' || output[k].length>520)) {
    return {state:'invalid_response',reason:'invalid_fields'};
  }
  if (output.recommendation==='needs_evidence') return reject('model_requested_evidence');
  if (hardExcluded(article)) return {state:'archive',reason:'excluded_content'};
  if (output.recommendation==='archive') return {state:'archive',reason:'model_archive'};
  const {packet,hash} = prepared;
  if (!factKinds.includes(output.kind) || !output.subject.trim() || !output.object.trim() || !output.change.trim()
    || !evidenceAt(packet,output.evidence) || !evidenceAt(packet,output.business_evidence)
    || (output.phase_evidence && !evidenceAt(packet,output.phase_evidence))) return reject('missing_bound_evidence');
  const product = matchProducts(output.business_evidence,profile,['datacom','automotive'])
    .find(p=>p.productId===output.business_id && ['direct','upstream','adjacent'].includes(p.relationshipLevel));
  if (!product || !packet.products.some(p=>p.id===product.productId)) return reject('unsupported_business_id');
  const sameParagraph = packet.paragraphs.some(p=>normalize(p.text).includes(normalize(output.evidence))
    && normalize(p.text).includes(normalize(output.business_evidence)));
  const objectInBinding = normalizeText(output.business_evidence).includes(normalizeText(output.object));
  if (!sameParagraph && !objectInBinding) return reject('business_evidence_not_bound_to_change');
  if (output.phase_evidence && !packet.paragraphs.some(p=>normalize(p.text).includes(normalize(output.evidence))
    && normalize(p.text).includes(normalize(output.phase_evidence)))
    && !normalizeText(output.phase_evidence).includes(normalizeText(output.object))) return reject('unbound_phase');
  if (rumor.test(output.evidence) || rumor.test(output.phase_evidence)) return reject('unconfirmed_event');
  const phaseQuote = output.phase_evidence || output.evidence;
  const inferredPhase = factStage({type:output.kind,quote:phaseQuote});
  const phase = inferredPhase==='unknown' && signed.test(phaseQuote) ? 'contracted'
    : inferredPhase==='not_applicable' && explicitForecast.test(phaseQuote) ? 'planned' : inferredPhase;
  const stage = stageMap[phase] || 'not_applicable';
  const factEvidence = output.evidence;
  if (output.recommendation==='focus') {
    if (opinion.test(article.sourceUrl || '') && !['validated','in_use','shipped','in_production'].includes(phase)) {
      return {state:'archive',reason:'technical_reference_without_new_milestone'};
    }
    if ((product.relationshipLevel!=='direct' && !impact.test(output.business_evidence))
      || !concrete.test(factEvidence)
      || (['capacity_change','adoption_or_delivery','product_change'].includes(output.kind) && !stageMap[phase])
      || (output.kind==='engineering_result' && phase!=='validated' && !comparison.test(factEvidence))) {
      return reject('focus_conditions_not_met');
    }
  } else if (!['market_shift','operating_change','policy_or_supply_risk','engineering_result'].includes(output.kind)
    || !observations.test(factEvidence)
    || (output.kind==='engineering_result' && phase!=='validated')) return reject('observation_conditions_not_met');

  const date = /^\d{4}-\d{2}-\d{2}$/u.test(output.event_date)
    && [output.evidence,output.phase_evidence].some(q=>q.includes(output.event_date)) ? output.event_date : '';
  const event = {eventType:typeMap[output.kind],actor:output.subject,object:output.object,stage,
    evidence:factEvidence,domains:[product.domain],id:'full-text'};
  const key = [output.subject,output.object,output.kind,phase,date].map(normalizeText).join('|');
  const proof = {version:FULL_REVIEW_VERSION,tier:output.recommendation,bodyHash:hash,businessId:output.business_id,
    businessEvidence:output.business_evidence,phaseEvidence:output.phase_evidence,change:output.change,
    key,date,phase,kind:output.kind};
  return {state:'eligible',event,proof};
}

function publicationHash(article,review) {
  return sha([candidateIdentity(article),article.sourceUrl,article.publishedAt,article.title,article.summary,
    article.relevance,article.importance,article.unifiedTagging?.mainEvent,review]);
}

export function approveArticle(article, decision, now) {
  const {event,proof} = decision;
  // Keep a usable source summary. If absent, use the verified quotation without rendering markup.
  const safeText = value => normalize(value).replace(/</gu,'＜').replace(/>/gu,'＞');
  const needsSummary = !article.summary || placeholder.test(article.summary)
    || normalizeText(article.summary)===normalizeText(article.title);
  const checked = needsSummary ? safeText(event.evidence) : article.summary;
  const summary = needsSummary && !/[.!?。！？]$/u.test(checked) ? checked+(article.originalLanguage==='zh'?'。':'.') : checked;
  if (needsSummary && (summary.length < (article.originalLanguage==='zh'?28:60)
    || normalizeText(summary)===normalizeText(article.title))) return null;
  const accepted = {...article,summary,showByDefault:true,
    ...(needsSummary ? {summaryZh:article.originalLanguage==='zh'?summary:'',
      summaryEn:article.originalLanguage==='zh'?'':summary} : {}),
    relevance:article.relevance==='高'?'高':'中',importance:article.importance==='高'?'高':'中',
    defaultFeedAudit:{...article.defaultFeedAudit,defaultHideReason:'',eventType:event.eventType,
      eventEvidenceText:event.evidence,eventStage:event.stage==='planned'?'confirmed_future':
        event.stage==='validation'?'preparation_validation':'occurred',
      evidenceConfidence:article.sourceCategory==='official'?'official':'attributed_report'},
    unifiedTagging:{...article.unifiedTagging,mainEvent:event,homepageEvent:event},
    v3Audit:{...article.v3Audit,eventStage:event.stage,evidenceSufficiency:'sufficient'}};
  const review = {...proof,verdict:'SHOW',reviewedAt:now.toISOString(),articleEvidence:event.evidence};
  accepted.homepageQualityReview = {...review,publicationHash:publicationHash(accepted,review)};
  return accepted;
}

export function validFullApproval(article) {
  const approval = article.homepageQualityReview;
  if (approval?.version!==FULL_REVIEW_VERSION || approval.verdict!=='SHOW'
    || !['focus','observation'].includes(approval.tier) || !approval.businessId
    || !approval.articleEvidence || !approval.bodyHash) return false;
  const {publicationHash:expected,...review} = approval;
  return expected===publicationHash(article,review);
}

export function compareNewAdmission(candidate, existing, queue) {
  const current = candidate.homepageQualityReview;
  const event = candidate.unifiedTagging?.mainEvent;
  const sameObject = previous => normalizeText(event?.actor) && normalizeText(event.actor)===normalizeText(previous?.actor)
    && normalizeText(event?.object) && normalizeText(event.object)===normalizeText(previous?.object);
  for (const old of existing) {
    const prior = old.homepageQualityReview;
    if (canonicalUrl(old.sourceUrl) && canonicalUrl(old.sourceUrl)===canonicalUrl(candidate.sourceUrl)) {
      return {state:'duplicate',duplicateOf:old.sourceUrl};
    }
    if (current?.key && current.key===prior?.key) return {state:'duplicate',duplicateOf:old.sourceUrl};
  }
  // Public stages group distinct milestones such as first shipment and start of production.
  const milestones = new Set(['contracted','validated','shipped','in_use','in_production']);
  const comparable = existing.filter(old=>{
    const prior = old.homepageQualityReview;
    return !(sameObject(old.unifiedTagging?.mainEvent) && milestones.has(current?.phase)
      && milestones.has(prior?.phase) && current.phase!==prior.phase);
  });
  const pair = [...comparable,candidate];
  const protectedIds = new Set(comparable.map(a=>a.id));
  const options = {protectedIds};
  const compared = hideDuplicateHomepageBodies(hideDuplicateHomepageEvents(pair,options),queue,options);
  const hidden = compared.articles.find(a=>a.id===candidate.id);
  if (hidden?.showByDefault===false) return {state:'duplicate',duplicateOf:hidden.v3Audit?.homepageDuplicateOf};
  const suspect = comparable.find(old=>{
    const before = old.unifiedTagging?.mainEvent;
    return sameObject(before)
      && (event.stage===before?.stage || ['unknown','not_applicable'].includes(event.stage)
        || ['unknown','not_applicable',undefined].includes(before?.stage));
  });
  return suspect ? {state:'dedupe_pending',duplicateOf:suspect.sourceUrl} : {state:'approved'};
}
