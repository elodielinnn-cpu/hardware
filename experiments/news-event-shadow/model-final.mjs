import { articleInWindow, compareNewAdmission } from '../gemini-homepage-review/full-review.mjs';
import { normalizeText } from '../news-filter-v3/business-profile.mjs';

const stages = new Map(Object.entries({announced:'published',planned:'planned',validated:'validation',contracted:'published',
  construction_started:'published',in_progress:'published',shipped:'initial_use',in_use:'initial_use',
  in_production:'initial_use',acquisition_closed:'published',resources_reallocated:'published',
  displayed:'published',pilot:'validation',unknown:'unknown',not_applicable:'not_applicable'}));
const types = {product_change:'product',engineering_result:'technology',adoption_or_delivery:'order',
  procurement:'order',capacity_change:'investment',collaboration:'partnership',operating_change:'operations',
  market_shift:'operations',policy_or_supply_risk:'risk',customer_compliance:'risk'};
const clean = value=>String(value ?? '').normalize('NFKC').replace(/\s+/gu,' ').trim();
const present = value=>typeof value==='string' && Boolean(value.trim());
const asDate = value=>{
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const t=Date.parse(value);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0,10)===value;
};

// The reviewer supplies the editorial judgment. This checks mechanics.
export function checkJudgment({article,prepared,judgment,now}) {
  const {tier, event} = judgment || {};
  if (!['focus','observation','archive','needs_evidence'].includes(tier)) return {state:'invalid_judgment'};
  if (tier==='archive' || tier==='needs_evidence') return {state:tier,reason:judgment.reason};
  if (!prepared?.packet) return {state:'needs_evidence',reason:'original_input_unavailable'};
  if (!article || !asDate(article.publishedAt) || !articleInWindow(article,now)) {
    return {state:'needs_evidence',reason:'publication_date_outside_window'};
  }
  const phase=event?.status || 'unknown';
  if (!event || !Object.hasOwn(types,event.kind) || !stages.has(phase)
    || ![event.subject,event.object,event.change].every(present) || !Array.isArray(event.citations)) {
    return {state:'invalid_judgment',reason:'invalid_event_fields'};
  }
  const date=event.event_date || '';
  if (date && !asDate(date) && !/^\d{4}-Q[1-4]$/u.test(date)) return {state:'invalid_judgment',reason:'invalid_event_date'};
  const paragraphs=new Map(prepared.packet.paragraphs.map(p=>[p.paragraph_id,clean(p.text)]));
  if (!event.citations.length || event.citations.some(c=>!c || !present(c.quote)
    || !paragraphs.get(c.paragraph_id)?.includes(clean(c.quote)))) {
    return {state:'needs_evidence',reason:'citation_unlocatable'};
  }
  const citations=[...new Set(event.citations.map(c=>c.quote))].join(' ');
  const mainEvent={actor:event.subject,object:event.object,eventType:types[event.kind],stage:stages.get(phase),evidence:citations,
    domains:judgment.domains || [],id:'model-final-shadow'};
  const proof={tier,phase,kind:event.kind,evidenceSource:prepared.packet.evidenceSource,
    key:[event.subject,event.object,event.kind,phase,date].map(normalizeText).join('|'),date,bodyHash:prepared.hash};
  return {state:'ready_for_dedupe',candidate:{...article,showByDefault:true,summary:event.change,
    unifiedTagging:{...article.unifiedTagging,mainEvent,homepageEvent:mainEvent},homepageQualityReview:proof}};
}

export function dedupeShadow(checked,history,queue) {
  const accepted=[];
  return checked.map(result=>{
    if (result.state!=='ready_for_dedupe') return result;
    const candidate=result.candidate;
    const state=compareNewAdmission(candidate,[...history,...accepted],queue);
    if (state.state==='approved') accepted.push(candidate);
    return {...result,dedupe:state};
  });
}
