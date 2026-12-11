import { createHash } from 'node:crypto';
import { activeProducts, businessLanguage, isConsumerStory, matchProducts } from '../news-screening/scope.mjs';
import { normalizeText } from '../news-filter-v3/business-profile.mjs';
import { hideDuplicateHomepageEvents } from '../news-filter-v3/news-filter-v3.mjs';
import { hideDuplicateHomepageBodies } from '../news-filter-v3/body-dedupe.mjs';
import { factStage, isSponsored } from '../news-event-shadow/compact-facts.mjs';
import { citationSentence, entityText, evidenceSentences, followingSentences, hasEntity, issuerAttribution, referencesAction, signedAttribution } from './evidence-binding.mjs';
import { evidenceQuantities, isCurrency, supportsQuantities } from './quantities.mjs';
import { prepareBody, canonicalUrl } from '../news-event-shadow/replay.mjs';

export const FULL_REVIEW_VERSION = 'full-article-review-v4';
export const MODEL_FINAL_REVIEW_VERSION = 'full-article-review-v5';
export const isFullApprovalVersion = version => ['full-article-review-v1','full-article-review-v2','full-article-review-v3',FULL_REVIEW_VERSION,MODEL_FINAL_REVIEW_VERSION].includes(version);
export const reviewTiers = ['focus','observation','archive','needs_evidence'];
const factKinds = ['product_change','engineering_result','adoption_or_delivery','capacity_change','procurement',
  'collaboration','operating_change','market_shift','policy_or_supply_risk','customer_compliance'];
const evidenceRoles = ['action','subject','object','value','status','downstream'];
const strings = ['subject','object','object_type','change','business_id','status','event_date','kind'];
export const editorialFields = {
  relevance:{type:'string',enum:['high','medium','low','unrelated']},
  relationship:{type:'string'},affected_business:{type:'string'},headline:{type:'string'},
  placement:{type:'string',enum:reviewTiers},
  claim_status:{type:'string',enum:['confirmed','attributed_forecast','unconfirmed','conflicting','promotional']},
  amount_kind:{type:'string',enum:['none','forecast','committed_order','transaction','other']}
};
const citationSchema = {type:'object',properties:{
  paragraph_id:{type:'string'},quote:{type:'string'},role:{type:'string',enum:evidenceRoles}
},required:['paragraph_id','quote','role']};
const factSchema = {type:'object',properties:{
  ...Object.fromEntries(strings.map(key=>[key,{type:'string'}])),
  citations:{type:'array',items:citationSchema,maxItems:7}
},required:[...strings,'citations']};
export const fullSchema = {type:'object',properties:{
  recommendation:{type:'string',enum:reviewTiers},facts:{type:'array',items:factSchema,maxItems:3}
},required:['recommendation','facts']};

const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const normalize = value => String(value || '').normalize('NFKC').replace(/\s+/gu,' ').trim();
const includes = hasEntity;
const stageMap = {announced:'published',shipped:'initial_use',in_use:'initial_use',
  in_production:'initial_use',validated:'validation',planned:'planned',contracted:'published',construction_started:'published',
  resources_reallocated:'published',acquisition_closed:'published'};
const typeMap = {product_change:'product',engineering_result:'technology',adoption_or_delivery:'order',
  capacity_change:'investment',procurement:'order',collaboration:'partnership',operating_change:'operations',market_shift:'operations',
  policy_or_supply_risk:'risk',customer_compliance:'risk'};
const explicitForecast = /\b(?:forecasts?|predict(?:s|ed)|project(?:s|ed)|expects?|may|could)\b|预测|预计|预期|可能/iu;
const comparison = /\b(?:measur\w+|benchmark\w*|compared|versus|reduced?|increased?|demonstrated|achieved|outperformed)\b|实测|对比|相比|实证|降低|提升|达到/iu;
const signed = /\b(?:signed|secured|awarded)\b(?:[^.!?]|\.(?=\d)){0,95}\b(?:contracts?|orders?|agreements?)\b|签署采购|签订合同|签(?:下|署|订)[^；。]{0,20}(?:供货|采购|供应)(?:协议|合同|长约)|获得订单|正式定点|中标/iu;
const signedFramework = /\b(?:signed|entered into)\b[^.!?]{0,60}\b(?:strategic cooperation|framework) agreement\b|签(?:署|订|下)[^。；]{0,18}(?:战略合作|框架)协议/iu;
const demandScope = /\b(?:data communications?|datacom|optical interconnects?)\b|数据通信|光连接|光互连/iu;
const orderCommitment = /\b(?:secured|received|booked|landed|won|accumulated)\b[^.!?]{0,105}\b(?:customer )?orders?\b|(?:已|累计)(?:总计)?(?:获得|获取|拿到|斩获|累[积積]|累计)[^。！？；;]{0,40}订单/iu;
const impact = /\b(?:requires?|changes?|replaces?|reduces?|raises?|constrains?|improves?|increases?|drives?)\b|要求|改用|改变|替代|降低|推高|提升|影响/iu;
const opinion = /\/opinions?\/|\/industry-views\//iu;
const observations = /\b(?:procurement|orders?|purchases?|lead times?|capital expenditure|capex|backlog|revenue|guidance|contract prices?|supply|alternative)\b|采购|订单|交期|资本开支|合同价|供应|供需|替代/iu;
const marketDirection = /\b(?:shortages?|shortfalls?|deficits?|surplus|tighten\w*|grow\w*|declin\w*|rise|rises|rising|rose|fall\w*|increas\w*|reduc\w*|drop\w*|expand\w*|longer|shorter)\b|缺口|不足|短缺|紧张|過剩|过剩|上调|下调|延长|拉长|缩短|上涨|下跌|增长|下降|增加|减少|削减/iu;
const marketTime = /\b(?:20\d{2}|FY\d{2,4}|Q[1-4]|year over year|year-on-year|(?:this|next|last|current|first|second|third|fourth) (?:year|quarter|month|half))\b|\d+\s*(?:年|月|季度)|今年|去年|明年|本季|下季|同比|环比/iu;
const futureMilestone = /\b(?:takes? effect on|going into effect on|will (?:take effect|become effective))\b|(?:将|拟|自|从)[^。！？;；]{0,42}(?:生效|实施|施行|投产|出货|部署)/iu;
const completedProof = /\b(?:completed (?:a |the )?proof of concept|passed (?:the )?proof of concept)\b|完成概念验证|完成概念驗證/iu;
const capacity = /\b(?:capacity|production lines?|factory|manufacturing plant|output|production)\b|产能|产量|产线|工厂|扩产|量产|投产/iu;
const cooperation = /\b(?:collaborat\w+|partner\w*|jointly develop|co-develop)\b|合作|共同开发|联合开发/iu;
const availability = /\b(?:available (?:now|today)|now (?:available|orderable)|orderable today)\b|现已上市|现已可订购|已可购买/iu;
const productMilestone = /\b(?:announc\w+|introduc\w+|launch\w+|unveil\w+|generally available|available for order)\b|发布|推出|宣布|可订购/iu;
const productDevelopmentPlan = /\b(?:plans? to|planned to|will) (?:develop|design|build)\b|计划(?:开发|设计|研制)|拟(?:开发|研发)/iu;
const groundbreaking = /\b(?:bro(?:ke|ken) ground|groundbreaking|began construction|started construction)\b|已开工|正式开工|动工|動工/iu;
const coolingDesign = /\b(?:liquid[- ]cool(?:ed|ing)|direct[- ]to[- ]chip cooling)\b|液冷|冷板/iu;
const segmentChange = /\b(?:revenue|sales|orders?|backlog)\b|营收|營收|收入|订单|銷售额/iu;
const changeComparison = /\b(?:year over year|year-on-year|quarter over quarter|grew|fell|declined|increased|decreased)\b|同比|环比|年增|年减/iu;
const issuerReport = /\b(?:quarterly results|financial results|earnings report|reported results)\b|财报|財報|业绩报告/iu;
const acquisitionAgreed = /\b(?:signed|entered into|reached)\b[^.!?]{0,60}\bagreement to acquire\b|(?:已)?签(?:署|订)[^。；]{0,18}协议[^。；]{0,12}收购/iu;
const acquisitionClosed = /\b(?:completed|closed) (?:the |its )?acquisition of\b|(?:已)?完成.{0,18}收购/iu;
const acquisitionPending = /^(?:the (?:completion|closing) of the (?:transaction|acquisition)|the (?:transaction|deal))\b[^.!?]{0,110}\b(?:subject to|expected to|pending)\b|^(?:该|本次|此次)?(?:交易|收购)(?:完成)?[^。]{0,28}(?:交割条件|待交割|预计完成)/iu;
const nonBinding = /\b(?:non[- ]binding|letter of intent|memorandum of understanding)\b|不具约束力|无约束力|意向书|谅解备忘录/iu;
const reallocating = /\b(?:redeployed|reassigned|reallocated|transferred|moved|shifted)\b|调整|调配|转移|重新分配|转向/iu;
const resources = /\b(?:engineering teams?|engineers?|r&d (?:team|resources|budget)|development (?:team|resources|budget))\b|工程团队|研发(?:团队|资源|人员|预算)|开发人员/iu;
const pendingChange = /\b(?:will|plans? to|considers?|may|could|proposed|expects? to|intends? to|has not|not yet|no binding agreement)\b|拟|考虑|尚未|未经确认|有意|计划|可能|预计|将(?:要|会)?/iu;
const networkArchitecture = /\bscale[- ]up\b[^。.!?]{0,25}\b(?:network\w*|switch\w*|interconnect\w*|fabric)\b|scale[- ]up[^。]{0,15}(?:网络|交换|互连)/iu;
const scopeAction = /\b(?:expand\w*|enable\w*|strengthen\w*|accelerate\w*|shift\w*|transition\w*|redeploy\w*)\b|扩[大展]|增强|转向|切换|转移|加速|调整/iu;
const completeServer = /\b(?:servers?|compute systems?)\b|服务器整机|服务器系统/iu;
const serverType = /^(?:(?:new|enterprise|ai|rackmount|complete|compute|fault-tolerant)\s+)*servers?(?: (?:systems?|platforms?))?$|^(?:ai\s*)?服务器(?:整机|系统|平台)?$|^整机服务器$/iu;
const componentType = /\b(?:chips?|processors?|controllers?|accelerators?|adapters?|storage enclosures?|ssd bays?|software|services?)\b|芯片|处理器|控制器|加速卡|存储机箱|软件|服务(?!器)/iu;
const ratedTransceiver = /\b\d+(?:\.\d+)?\s*[gt](?:bps)?\s+(?:optical\s+)?transceivers?\b/iu;
const physicalServerDesign = /\b(?:enterprise servers?|rackmount servers?|air-cooled enterprise (?:system|platform)|fault-tolerant systems?[^.]{0,100}powered by|server chassis)\b|服务器整机|整机服务器/iu;
const designValidation = /\b(?:validated|qualified) (?:[\w-]+ ){0,8}(?:design|architecture)\b|(?:设计|架构)(?:已|通过)验证|经验证的[^，。]{0,20}(?:设计|架构)/iu;
const facility = /\b(?:data[ -]?centers?|colocation)\b|数据中心|智算中心|机房[托託]管/iu;
const signedLease = /\b(?:signed (?:a |the )?(?:[\w-]+ ){0,4}lease|contracted to lease)\b|(?:已)?[签簽](?:约|約|订)(?:[^，。；;]{0,12})?(?:承租|租赁|租賃)/iu;
const capacityPlan = /\b(?:plans? to|planned to|will) (?:build|add|expand|develop)\b|[规規]划建[设設置]|计划(?:建设|新增|扩建)|拟建/iu;
const unconfirmedMilestone = /\b(?:not yet|has not|have not|not signed|not available|unavailable|will sign|plans? to sign|expects? to sign|may sign)\b|尚未|并未|未曾|未[签簽]|暂不可|(?:计划|拟|将)[^，。；]{0,8}[签簽]/iu;
const milestoneTail = (text,marker) => text.slice(text.search(marker)).split(/[，；;。]|,(?!\d)/u,1)[0];
const hasPowerCapacity = text => evidenceQuantities(text).some(q=>q.unit==='w' && q.amount>0);
const application = /\b(?:data[ -]?centers?|AI[ -](?:optimized[ -])?servers?|server racks?|hyperscalers?|cloud (?:service providers?|customers?)|optical modules?|automotive|vehicles?|telecom|network switches?)\b|数据中心|服务器|机柜|车载|汽车|光模块|光通信|通信网络|云厂商/iu;
const concrete = /\b(?:doubled?|increased?|reduced?|revised?|reported|book(?:ed|ing)|backlog|revenue|guidance|launched|introduced|announced|expanded|manufactur|production|capacity|order|ship|deplo|test|validat|design|constraint|shortage|cost|price)\w*\b|翻倍|扩产|投产|工厂|产线|产能|订单|交付|出货|部署|验证|实测|发布|推出|宣布|设计|供应|成本|价格/iu;
const rumor = /\b(?:unconfirmed|rumou?red|anonymous sources?)\b|传闻|未经证实|匿名消息/iu;
const placeholder = /来源未提供足够|source did not provide enough/i;
const customerScope = /\b(?:customers?|clients?|buyers?|operators?|providers?|purchasers?|licensees?|distributors?|oems?|subscribers?|users?)\b|客户|客戶|用户|用戶|买方|買方|采购方|採購方|运营商|營運商|服务商|服務商|经销商|經銷商/iu;
const mandatory = /\b(?:requir(?:e|es|ed|ing)|must|mandatory|obligat(?:e|es|ed|ion)|condition of (?:purchase|access|use))\b|必须|必須|强制|強制|须|須|要求|前置条件|先決條件/iu;
const bareCondition = /^(?:must|required|requirement|mandatory|obligation|要求|必须|必須|强制|強制)$/iu;
const officialEvidenceKinds = ['filing','filing_ir','official_disclosure'];
const internalOrOptional = /\b(?:not required|no longer requires?|optional|voluntary|may require|could require|considering requiring)\b|无需|無需|不再要求|自愿|自願|可选|可選|考虑要求|可能要求/iu;
const negotiating = /\b(?:still (?:in|under) negotiation|under negotiation|being negotiated|draft (?:rule|proposal))\b|(?:仍在|尚在|正在|仍处于)(?:谈判|磋商)|征求意见稿/iu;
const customerStage = text => futureMilestone.test(text) || /\b(?:will require|will be required|will need to|must [^.!?]{0,100}(?:starting|from)\b)\b|(?:将|將|拟|擬)(?:要求|强制|強制)/iu.test(text) ? 'planned'
  : /\b(?:now requires?|now required|now mandatory|already in effect|has been implemented|is in effect|currently requires?)\b|现须|現須|现已生效|現已生效|已实施|已實施|已开始执行/iu.test(text) ? 'in_use'
  : /\b(?:announc\w+|introduc\w+|new (?:rule|policy|requirement|condition))\b|宣布|公布|发布|發布|新增|新规|新規/iu.test(text) ? 'announced' : 'unknown';

export const candidateIdentity = article => article.v3Audit?.candidateId || article.id;
export const articleInWindow = (article, now) => {
  const today = new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(now);
  const age = (Date.parse(today)-Date.parse(article.publishedAt))/86400000;
  return Number.isInteger(age) && age>=0 && age<30;
};

export function hardExcluded(article,allowRumor=false) {
  return article.v3Audit?.decisionGate==='content_type' || isSponsored(article.title)
    || isConsumerStory(article) || (!allowRumor && rumor.test(article.title || ''));
}

export function makeFullPacket(article, body, profile, relatedSources, evidenceSource = {kind:'body',url:article.sourceUrl}) {
  const {paragraphs,range} = prepareBody(body,12000);
  if (!paragraphs.length) return {reason:'evidence_insufficient'};
  const matches = matchProducts([article.title,...paragraphs.map(p=>p.text)].join(' '),profile,['datacom','automotive']);
  if (!matches.length && !relatedSources.has(article.sourceId)) {
    return {reason:evidenceSource.kind==='summary'?'evidence_insufficient':'outside_business_scope'};
  }
  const products = (matches.length ? matches : activeProducts(profile)).filter(p=>p.relationshipLevel!=='unconfirmed')
    .map(p=>({id:p.productId,name:p.productName,relation:p.relationshipLevel}));
  const packet = {candidateId:candidateIdentity(article),title:article.title,publishedAt:article.publishedAt,
    url:article.sourceUrl,evidenceSource,paragraphs,products};
  return {packet,range,hash:sha(packet)};
}

function locateEvidence(packet,fact) {
  const paragraphs = new Map(packet.paragraphs.map(p=>[p.paragraph_id,p.text]));
  return fact.citations.flatMap(citation=>{
    if (!citation || !evidenceRoles.includes(citation.role) || typeof citation.quote!=='string') return [];
    const context = paragraphs.get(citation.paragraph_id);
    const quote = normalize(citation.quote);
    return context && quote && normalize(context).includes(quote) ? [{...citation,context}] : [];
  });
}

const primaryObjectTerms = value => businessLanguage(value)
  .split(/\b(?:for|designed for|compatible with|connects? to|works? with|integrates? (?:with|into)|used (?:in|with)|serves?)\b|适用(?:于)?|用于|面向|接入|服务于|兼容|配套/u,1)[0];
const splitObjectTerms = object => object.split(/\s+(?:and|&)\s+|、|以及|和|与/u).map(part=>part.trim()).filter(Boolean);
const coversObject = (quote,object,parts) => includes(quote,object) || (parts.length>1
  && evidenceSentences(businessLanguage(quote)).some(sentence=>parts.every(part=>includes(sentence,part))));

function matchEvidencedObject(fact, declaredType, parts, citations, profile) {
  const object = primaryObjectTerms(fact.object);
  const shared = parts.length>1 ? citations.filter(c=>coversObject(c.quote,fact.object,parts)) : [];
  const terms = shared.length ? parts : [object];
  const matches = terms.map(term=>{
    const type = terms.length===1 ? primaryObjectTerms(declaredType) : '';
    const products = matchProducts([term,type].join(' '),profile,['datacom','automotive']);
    if (!componentType.test(term) && !componentType.test(type) && citations.some(c=>{
      if (!includes(c.quote,term)) return false;
      const sentence = businessLanguage(citationSentence(c));
      const afterName = entityText(sentence).split(entityText(term)).slice(1);
      const namedServer = afterName.some(part=>/^[\s,:，：-]*(?:(?:ai|enterprise|rackmount)\s+)?(?:servers?\b|服务器)(?!\s*(?:chips?|processors?|modules?|components?|cooling|芯片|处理器|模块|配件|散热))/iu.test(part));
      return (serverType.test(businessLanguage(fact.object_type)) && namedServer)
        || (completeServer.test(term+' '+type) && physicalServerDesign.test(businessLanguage(c.context)));
    })) {
      const server = activeProducts(profile).find(p=>p.productId==='server_complete_assembly');
      if (server) return {object:term,products:[server]};
    }
    if (ratedTransceiver.test(term) && citations.some(c=>includes(c.quote,term)
      && (/\boptical\b/iu.test(c.quote) || /\b(?:hyperscalers?|data[ -]?centers?)\b/iu.test(c.quote)
        && /\blaser diodes?\b/iu.test(c.quote)))) {
      return {object:term,products:matchProducts('optical transceiver',profile,['datacom'])};
    }
    return {object:term,products};
  });
  return {matches,shared};
}

function procurementItems(matches, citations) {
  return matches.map(({object,products})=>{
    const amounts = citations.flatMap(c=>{
      const sentences=evidenceSentences(c.context);
      const anchor=sentences.indexOf(citationSentence(c));
      const clauses=sentences.slice(anchor,anchor+2).filter((sentence,index)=>
        (!index || /^(?:(?:the|this) (?:unnamed |existing )?(?:customer|buyer|agreement)|该(?:客户|买方|协议)|此协议)/iu.test(sentence))
        && /\b(?:minimum purchases?|purchase commitments?|committed to (?:buy|purchase))\b|承诺采购|最低采购/iu.test(sentence));
      return clauses.flatMap(sentence=>sentence
        .split(/\s+and\s+(?=(?:about|approximately|at least|more than|over|up to)\b|(?:US)?\$\d)|[；;]|[，,](?=\s*(?:约|约合|至少|超过|超過|\$))/iu)
        .filter(clause=>includes(clause,object) && matches.filter(item=>includes(clause,item.object)).length===1)
        .flatMap(clause=>{
          const values=evidenceQuantities(clause).filter(isCurrency);
          return values.length===1 ? [{...values[0],paragraph_id:c.paragraph_id,quote:clause.trim(),sentence}] : [];
        }));
    });
    return {object,businessIds:products.map(p=>p.productId),amounts:[...new Map(amounts.map(a=>[JSON.stringify(a),a])).values()]};
  });
}

function operationalEvidence(packet, article, fact, located, profile) {
  if (fact.kind!=='operating_change') return null;
  const official=officialEvidenceKinds.includes(packet.evidenceSource.kind)
    || (article.sourceCategory==='official' && packet.evidenceSource.kind!=='alternate');
  const attributed=located.filter(c=>c.role==='subject' && includes(c.quote,fact.subject)
    && (issuerReport.test(businessLanguage(c.quote)) || /\bearnings call\b|业绩会/u.test(businessLanguage(c.quote))));
  for (const citation of located) {
    for (const quote of evidenceSentences(citation.quote)) {
      const text=businessLanguage(quote);
      if (!includes(quote,fact.subject) || !includes(quote,fact.object) || rumor.test(quote)) continue;
      const acquisition=acquisitionClosed.test(text) ? 'acquisition_closed' : acquisitionAgreed.test(text) ? 'contracted' : '';
      const reallocation=reallocating.test(text) && resources.test(text);
      const marker=acquisition==='acquisition_closed'?acquisitionClosed:acquisition?acquisitionAgreed:reallocating;
      if ((!acquisition && !reallocation) || pendingChange.test(text.slice(0,text.search(marker)))
        || (acquisition && (nonBinding.test(text) || (!official && !/\b(?:announced|disclosed)\b|宣布|公告/iu.test(text))))) continue;
      if (reallocation && !acquisition && !official && !attributed.length) continue;
      const action={...citation,quote};
      const nearby=acquisition ? followingSentences(action,packet.paragraphs).filter(c=>referencesAction(action,c)) : [];
      const scope=[action,...located.filter(c=>c.role==='downstream' || attributed.includes(c)),...nearby].find(c=>{
        const text=businessLanguage(c.quote);
        const sameChange=c===action || (acquisition
          ? referencesAction(action,c) || includes(c.quote,fact.object) && scopeAction.test(text)
            || official && /^(?:the|this) acquisition\b|^(?:本次|此次|该项)收购/iu.test(text)
              && Number(c.paragraph_id.slice(1))-Number(action.paragraph_id.slice(1))<=2
              && Number(c.paragraph_id.slice(1))>Number(action.paragraph_id.slice(1))
          : includes(c.quote,fact.subject) && attributed.includes(c)
            && Math.abs(Number(c.paragraph_id.slice(1))-Number(action.paragraph_id.slice(1)))<=1);
        return sameChange && scopeAction.test(text) && (networkArchitecture.test(text)
          || application.test(text) && matchProducts(text,profile,['datacom','automotive']).length);
      });
      const closing=acquisition==='contracted' && located.find(c=>c.role==='status' && acquisitionPending.test(c.quote)
        && Number(c.paragraph_id.slice(1))-Number(action.paragraph_id.slice(1))<=1
        && Number(c.paragraph_id.slice(1))>=Number(action.paragraph_id.slice(1)));
      return {action,scope,closing,phase:acquisition || 'resources_reallocated'};
    }
  }
  return null;
}

function validateFact(packet,hash,fact,tier,article,profile,located) {
  const reject = reason => ({state:'needs_evidence',reason});
  if (!fact || !factKinds.includes(fact.kind) || !Array.isArray(fact.citations)
    || strings.some(k=>typeof fact[k]!=='string' || fact[k].length>520)) return reject('invalid_fact');
  if (!fact.subject.trim() || !fact.object.trim() || !fact.change.trim()) return reject('missing_fact_fields');
  const market = fact.kind==='market_shift';
  const compliance = fact.kind==='customer_compliance';
  const parts = fact.kind==='procurement' ? splitObjectTerms(primaryObjectTerms(fact.object)) : [];
  const provesObject = quote => coversObject(quote,fact.object,parts);
  const describedChange = businessLanguage(fact.change);
  if (signedLease.test(describedChange) && capacityPlan.test(describedChange)) return reject('mixed_milestones');
  // Strong, object-bound facts can carry an action even when the model marks the sentence as status.
  const readyDesign = ['product_change','engineering_result','adoption_or_delivery'].includes(fact.kind) && located.find(c=>{
    const clauses=c.quote.split(/[;；]|[,，]\s*(?=while\b|whereas\b|but\b|但|而)/iu);
    return ['action','status','object'].includes(c.role) && clauses.some(clause=>{
      const text=businessLanguage(clause);
      return includes(clause,fact.object) && availability.test(text) && designValidation.test(text)
        && !unconfirmedMilestone.test(text) && !explicitForecast.test(text);
    });
  });
  const lease = fact.kind==='procurement' && located.find(c=>{
    const text=businessLanguage(c.quote);
    return includes(c.quote,fact.subject) && includes(c.quote,fact.object)
      && facility.test(text) && signedLease.test(text) && !unconfirmedMilestone.test(text) && !explicitForecast.test(text)
      && hasPowerCapacity(milestoneTail(text,signedLease));
  });
  const facilityBuild = fact.kind==='capacity_change' && located.find(c=>{
    const text=businessLanguage(c.quote);
    return includes(c.quote,fact.object) && (facility.test(text) || /\b(?:facility|colocation campus)\b/iu.test(text)) && groundbreaking.test(text)
      && coolingDesign.test(text) && hasPowerCapacity(text)
      && !unconfirmedMilestone.test(text) && !explicitForecast.test(text);
  });
  const sourceFiling = fact.kind==='operating_change' && located.find(c=>c.role==='subject'
    && includes(c.quote,fact.subject) && issuerReport.test(businessLanguage(c.context)));
  const segment = (sourceFiling || officialEvidenceKinds.includes(packet.evidenceSource.kind)) && fact.kind==='operating_change'
    && located.find(c=>{
      const text=businessLanguage(c.quote);
      return ['action','value'].includes(c.role) && includes(c.quote,fact.object) && application.test(text)
        && segmentChange.test(text) && changeComparison.test(text) && /\d/u.test(text)
        && (officialEvidenceKinds.includes(packet.evidenceSource.kind) || includes(c.context,fact.subject))
        && (marketTime.test(text) || marketTime.test(businessLanguage(sourceFiling?.context)));
    });
  if (compliance && !(article.sourceCategory==='official' && packet.evidenceSource.kind!=='alternate'
    || officialEvidenceKinds.includes(packet.evidenceSource.kind))) return reject('customer_condition_official_evidence_missing');
  if (compliance && !customerScope.test(fact.object)) return reject('customer_scope_unverified');
  const operational=operationalEvidence(packet,article,fact,located,profile);
  const typedAction=readyDesign || lease || facilityBuild || segment || operational?.action;
  const actions = typedAction ? [{...typedAction,role:'action'}] : located.filter(c=>{
    const text = businessLanguage(c.quote);
    if (market) return ['action','value'].includes(c.role) && marketDirection.test(text)
      && (observations.test(text) || includes(c.quote,fact.object));
    if (compliance) return c.role==='action' && mandatory.test(text) && !internalOrOptional.test(citationSentence(c))
      && !negotiating.test(businessLanguage(citationSentence(c)))
      && includes(citationSentence(c),fact.object);
    return c.role==='action' && (includes(c.quote,fact.subject) || provesObject(c.quote)
      || (/\d/u.test(c.quote) && citationSentence(c)!==c.quote.trim()) || (/\d/u.test(c.quote) && /\bwe\b/iu.test(c.quote)))
      && (concrete.test(text) || cooperation.test(text) || signed.test(text)
        || (fact.kind==='product_change' && productMilestone.test(text) && includes(c.quote,fact.object)));
  });
  if (!actions.some(c=>provesObject(c.quote))) {
    const recovered=located.flatMap(c=>evidenceSentences(c.quote).map(quote=>({...c,quote}))).find(c=>{
      const text=businessLanguage(c.quote);
      if (!provesObject(c.quote) || rumor.test(text) || unconfirmedMilestone.test(text)) return false;
      const actor=includes(c.quote,fact.subject);
      if (market) return marketDirection.test(text) && marketTime.test(text) && observations.test(text)
        && (actor || issuerAttribution(packet,article,fact.subject));
      if (!actor) return false;
      if (compliance) return mandatory.test(text) && !internalOrOptional.test(text) && !negotiating.test(text);
      if (fact.kind==='product_change') return (productMilestone.test(describedChange) || productDevelopmentPlan.test(describedChange))
        && (productMilestone.test(text) || productDevelopmentPlan.test(text));
      if (fact.kind==='procurement') return (signed.test(describedChange) || orderCommitment.test(describedChange))
        && (signed.test(text) || orderCommitment.test(text));
      if (fact.kind==='collaboration') return cooperation.test(describedChange) && signedFramework.test(text) && cooperation.test(text);
      if (fact.kind==='engineering_result') return (comparison.test(describedChange) || completedProof.test(describedChange) || designValidation.test(describedChange))
        && (comparison.test(text) || completedProof.test(text) || designValidation.test(text));
      if (fact.kind==='adoption_or_delivery') return ['shipped','in_use','in_production'].includes(factStage({type:fact.kind,quote:text}));
      return false;
    });
    if (recovered) actions.push({...recovered,role:'action'});
  }
  const actionText = businessLanguage(actions.map(c=>c.quote).join(' '));
  if (!actions.length) return reject(market?'missing_market_conclusion_evidence':'missing_action_evidence');
  if (compliance && (bareCondition.test(fact.change.trim()) || [fact.subject,fact.object].some(value=>entityText(value)===entityText(fact.change))
    || !actions.some(c=>normalize(c.quote).toLowerCase().includes(normalize(fact.change).toLowerCase())))) {
    return reject('customer_condition_obligation_unverified');
  }
  if (market && !marketTime.test(actionText)) return reject('missing_market_time_scope');
  if (actions.some(c=>rumor.test(c.quote))) return reject('unconfirmed_event');
  const actionContext = actions.map(citationSentence).join(' ');
  const inAction = value => includes(actionContext,value);
  const linked = c=>actions.some(action=>referencesAction(action,c)
    || (provesObject(actionContext) && provesObject(c.quote)));
  const attribution = issuerAttribution(packet,article,fact.subject);
  const subject = located.find(c=>includes(c.quote,fact.subject)
    && (c===sourceFiling && segment || actions.some(action=>referencesAction(action,c) || signedAttribution(action,c))));
  if (!inAction(fact.subject) && !subject && !attribution) return reject('missing_subject_evidence');

  const explicitObjects = [...actions,...located].filter(c=>linked(c)
    && (provesObject(c.quote) || includes(c.quote,fact.object_type)));
  const bridges = packet.paragraphs.flatMap(p=>{
    const reference = {role:'object',paragraph_id:p.paragraph_id,quote:p.text,context:p.text};
    return !actions.some(c=>c.paragraph_id===p.paragraph_id) && linked(reference) ? [reference] : [];
  });
  if (!provesObject(actionContext) && !explicitObjects.some(c=>provesObject(c.quote))) return reject('missing_object_evidence');

  // Only a named product, its type in an apposition, or a clearly linked continuation supplies a business ID.
  const named = entityText(fact.object);
  const type = entityText(fact.object_type);
  const declaredType = type && (named.includes(type) || [actionContext,...explicitObjects.map(c=>c.quote)].some(value=>{
    const tail = entityText(value).split(named).slice(1);
    return tail.some(part=>{
      const boundary = part.indexOf(type);
      return boundary>=0 && boundary<=36
        && !/\b(?:for|on|in|used|with|connects?|feeds?|requires?)\b|用于|搭载|应用于|接入/u.test(part.slice(0,boundary));
    });
  })) ? fact.object_type : '';
  const objectEvidence=matchEvidencedObject(fact,declaredType,parts,explicitObjects,profile);
  const directMatches=[...new Map(objectEvidence.matches.flatMap(item=>item.products).map(p=>[p.productId,p])).values()];
  const collaborationScope = /(?:合作|协议).{0,16}(?:聚焦|共同开发|联合开发|旨在|围绕)|^(?:the|this) (?:partnership|collaboration|agreement).{0,55}(?:to develop|focus(?:es|ed)? on|will develop)/iu;
  const collaborationEvidence = fact.kind==='collaboration' ? bridges.filter(c=>collaborationScope.test(businessLanguage(c.quote))
    && actions.some(action=>referencesAction(action,c))) : [];
  const linkedMatches = collaborationEvidence.flatMap(c=>matchProducts(primaryObjectTerms(c.quote.split(/[.!?。！？]/u)[0]),profile,['datacom','automotive'])
    .filter(p=>p.productId===fact.business_id));
  // Earlier title/body matches narrow the model prompt. A product named in a
  // verified action can supply its own mapping even when absent from that list.
  const objectNamedInAction = actions.some(c=>includes(c.quote,fact.subject) && includes(c.quote,primaryObjectTerms(fact.object)));
  const products = (directMatches.length?directMatches:linkedMatches).filter(p=>['direct','upstream','adjacent'].includes(p.relationshipLevel)
    && (p.productId==='server_complete_assembly' || packet.products.some(option=>option.id===p.productId)
      || (objectNamedInAction && directMatches.includes(p))));
  const product = products.find(p=>p.productId===fact.business_id) || (products.length===1 ? products[0]
    : fact.kind==='procurement' && objectEvidence.shared.length ? products.find(p=>p.relationshipLevel==='direct') : null);
  const reportedIndustry = attribution && ['market_shift','operating_change'].includes(fact.kind)
    && application.test(businessLanguage(fact.object)) && actions.find(c=>application.test(businessLanguage(c.quote)) && /\d/u.test(c.quote)
      && /\b(?:revenue|orders?|backlog|guidance|capex)\b/iu.test(c.quote));
  const downstream = located.find(c=>c.role==='downstream' && application.test(businessLanguage(c.quote))
    && (linked(c) || (compliance && includes(c.quote,fact.change) && actions.some(a=>a.paragraph_id===c.paragraph_id))))
    || (compliance ? actions.map(c=>({...c,role:'downstream'})).find(c=>application.test(businessLanguage(c.quote))) : null)
    || (reportedIndustry ? {...reportedIndustry,role:'downstream'} : null);
  const status = located.filter(c=>c.role==='status' && actions.some(action=>referencesAction(action,c)) && !rumor.test(c.quote));
  const numeric = located.filter(c=>c.role==='value' && linked(c) && /\d/u.test(c.quote));
  const core = [...new Set([...actions,...explicitObjects,...(product && !directMatches.length?collaborationEvidence:[]),...numeric])];
  if (subject) core.push(subject);
  else if (attribution && !inAction(fact.subject)) core.push({role:'subject',paragraph_id:attribution.paragraph_id,quote:attribution.text});
  let kind = readyDesign ? 'engineering_result' : fact.kind;
  if (kind==='capacity_change' && !facilityBuild && !capacity.test(actionText)) {
    if (!capacityPlan.test(actionText) || !facility.test(actionText)) {
      if (!signed.test(actionText)) return reject('capacity_change_not_supported');
      kind='procurement';
    }
  }
  if (kind==='collaboration' && !cooperation.test(actionText)) return reject('collaboration_not_supported');
  const framework = kind==='procurement' && actions.find(c=>signedFramework.test(businessLanguage(c.quote))
    && includes(c.quote,fact.subject) && !pendingChange.test(businessLanguage(c.quote).slice(0,businessLanguage(c.quote).search(signedFramework))));
  const forecastSource = framework && explicitObjects.find(c=>referencesAction(framework,c) && provesObject(c.quote)
    && explicitForecast.test(businessLanguage(c.quote)) && observations.test(businessLanguage(c.quote))
    && marketTime.test(businessLanguage(c.quote))
    && evidenceQuantities(c.quote).some(q=>isCurrency(q) || ['unit','set','piece','item'].includes(q.unit))
    && [framework.quote,c.quote].some(quote=>application.test(businessLanguage(quote)) || demandScope.test(businessLanguage(quote))));
  if (kind==='procurement' && !lease && !forecastSource && !signed.test(actionText) && !observations.test(actionText)) return reject('procurement_not_supported');
  const monetaryClaims=forecastSource ? describedChange.split(/[。；;]|[,，](?!\d)/u)
    .filter(clause=>evidenceQuantities(clause).some(isCurrency)) : [];
  if (monetaryClaims.some(clause=>!explicitForecast.test(clause) || !supportsQuantities(clause,[forecastSource.quote],isCurrency))) {
    return reject('forecast_amount_overstated');
  }
  if (operational && !operational.scope) return reject('operating_change_business_impact_unverified');
  if (operational?.phase==='resources_reallocated' && /\b(?:discontinued|abandoned|terminated|shut down)\b|终止|放弃|取消/iu.test(describedChange)
    && !/\b(?:discontinued|abandoned|terminated|shut down)\b|终止|放弃|取消/iu.test(actionText)) return reject('operating_change_overstated');
  const plannedCapacity = kind==='capacity_change' && capacityPlan.test(actionText);
  // A lease and a build plan can share a sentence. Use only the amount belonging to the selected action.
  const numberEvidence = lease ? [milestoneTail(actionText,signedLease)]
    : plannedCapacity && signedLease.test(actionText) ? actions.map(c=>businessLanguage(c.quote)).filter(t=>capacityPlan.test(t))
      .map(t=>milestoneTail(t,capacityPlan))
      : [...core,...status].map(c=>c.quote);
  const items=kind==='procurement' && objectEvidence.shared.length ? procurementItems(objectEvidence.matches.map(item=>({...item,
    products:item.products.filter(p=>products.includes(p))})),objectEvidence.shared) : [];
  const orderSentences=kind==='procurement' ? actions.flatMap(c=>evidenceSentences(c.quote)
    .flatMap(sentence=>sentence.split(/[；;]/u))
    .filter(sentence=>provesObject(sentence) && includes(sentence,fact.subject)
      && (signed.test(businessLanguage(sentence)) || orderCommitment.test(businessLanguage(sentence))))) : [];
  if (!readyDesign && !supportsQuantities(fact.change,numberEvidence,quantity=>!orderSentences.length || lease || !isCurrency(quantity))) {
    return reject('unverified_fact_quantity');
  }
  const mentionedItems=items.filter(item=>includes(fact.change,item.object));
  const singleItem=mentionedItems.length===1 ? mentionedItems[0] : null;
  const orderMoney=singleItem ? singleItem.amounts.map(amount=>amount.quote) : orderSentences;
  if (!lease && orderSentences.length && !supportsQuantities(fact.change,orderMoney,isCurrency)) return reject('unverified_fact_quantity');

  const phaseFor = (source) => {
    const text = businessLanguage(source);
    if (compliance) return customerStage(text);
    if (kind==='product_change' && productDevelopmentPlan.test(text)) return 'planned';
    if (kind==='capacity_change' && capacityPlan.test(text)) return 'planned';
    if (futureMilestone.test(text) || (market && explicitForecast.test(text))) return 'planned';
    if (kind==='engineering_result' && completedProof.test(text)) return 'validated';
    if (/\b(?:not yet|has not|have not|no longer|never)\b|尚未|并未|未曾/iu.test(text)) return 'unknown';
    const stage = factStage({type:kind,quote:text});
    if (signed.test(text) && !['planned','shipped','in_use','in_production'].includes(stage)) return 'contracted';
    if (availability.test(text) && ['unknown','announced'].includes(stage)) return 'announced';
    if (kind==='product_change' && stage==='unknown' && productMilestone.test(text)) return 'announced';
    if (kind==='collaboration' && cooperation.test(text) && /宣布|公布|\b(?:announced|entered into)\b/iu.test(text)) return 'announced';
    return ['unknown','not_applicable'].includes(stage) && explicitForecast.test(text) ? 'planned' : stage;
  };
  const mainStages = actions.map(c=>phaseFor(compliance?citationSentence(c):c.quote));
  const committedOrder = kind==='procurement' && actions.some(c=>evidenceSentences(c.quote).some(sentence=>{
    const text=businessLanguage(sentence);
    const commitment=text.search(signed);
    return provesObject(sentence)
      && !unconfirmedMilestone.test(text)
      && (orderCommitment.test(text) || commitment>=0 && !/\b(?:will|may|could|plans? to|expects? to)\s*$/iu.test(text.slice(0,commitment)));
  }));
  // Stage evidence stays on its cited sentence and cannot inherit an adjacent product's milestone.
  const statusPhases = c=>[phaseFor(c.quote)];
  const statusStages = status.flatMap(statusPhases)
    .filter(stage=>compliance || stage!=='announced' || availability.test(status.map(c=>c.quote).join(' ')) || mainStages.includes('announced'));
  const phase = readyDesign ? 'validated' : lease || committedOrder || forecastSource ? 'contracted' : facilityBuild ? 'construction_started' : operational ? operational.phase
    : stageMap[fact.status] && [...mainStages,...statusStages].includes(fact.status) ? fact.status
      : mainStages.find(stage=>stageMap[stage]) || 'unknown';
  const verified = {subject:fact.subject,object:fact.object,kind,phase,businessId:product?.productId || ''};
  if (kind==='adoption_or_delivery' && ['shipped','in_use','in_production'].includes(fact.status)
    && phase!==fact.status) return {...reject('delivery_stage_unverified'),verified};
  if (product?.productId==='server_complete_assembly' || objectEvidence.shared.length) {
    if (kind==='procurement' && !committedOrder && !forecastSource) return {...reject('procurement_not_supported'),verified};
    if (kind==='adoption_or_delivery' && ![...actions,...status].some(c=>evidenceSentences(c.quote).some(sentence=>
      provesObject(sentence) && ['shipped','in_use','in_production'].includes(phaseFor(sentence)) && phaseFor(sentence)===phase))) {
      return {...reject('delivery_stage_unverified'),verified};
    }
  }
  const indirectAction=lease || facilityBuild || segment || operational?.scope || forecastSource;
  if (market || compliance || indirectAction) tier='observation';
  if (compliance && (phase==='unknown' || (!product && !downstream))) {
    return {...reject(phase==='unknown'?'customer_condition_stage_unverified':'customer_condition_business_impact_unverified'),verified};
  }
  if (tier==='focus') {
    if (opinion.test(article.sourceUrl || '') && !['validated','in_use','shipped','in_production'].includes(phase)) {
      return {state:'archive',reason:'technical_reference_without_new_milestone'};
    }
    if (!product) return {...reject('object_business_unmapped'),verified};
    if (product.relationshipLevel!=='direct' && !impact.test(businessLanguage(downstream?.quote))) {
      return {...reject('business_impact_unverified'),verified};
    }
    if (['capacity_change','adoption_or_delivery','product_change','collaboration','procurement'].includes(kind) && !stageMap[phase]) {
      return {...reject('event_stage_unverified'),verified};
    }
    if (kind==='engineering_result' && phase!=='validated' && !comparison.test(actionText)) {
      return {...reject('engineering_change_unverified'),verified};
    }
  } else if (!compliance && !indirectAction && ((!product && !downstream) || !['market_shift','operating_change','policy_or_supply_risk','engineering_result','procurement'].includes(kind)
    || (!market && !observations.test(actionText)) || (kind==='engineering_result' && phase!=='validated'))) {
    return {...reject('observation_conditions_not_met'),verified};
  }

  const date = /^\d{4}-\d{2}-\d{2}$/u.test(fact.event_date)
    && [...actions,...status].some(c=>c.quote.includes(fact.event_date)) ? fact.event_date : '';
  const scope = indirectAction ? {...indirectAction,role:'downstream'} : downstream;
  const domains = product ? [product.domain] : /automotive|vehicles?|汽车|车载/iu.test(scope.quote) ? ['automotive'] : ['datacom'];
  const stage = stageMap[phase] || 'not_applicable';
  const productValues=new Map(items.flatMap(item=>item.amounts.map(amount=>[amount.sentence,
    {quote:amount.sentence,paragraph_id:amount.paragraph_id,role:'value'}])));
  const event = {eventType:typeMap[kind],actor:fact.subject,object:fact.object,stage,
    evidence:[...new Set([...actions.map(c=>c.quote),...productValues.keys(),...(operational?.closing?[operational.closing.quote]:[]),
      ...(forecastSource?[forecastSource.quote]:[])])].join(' '),domains,id:'full-text'};
  const keyObject = items.length ? items.map(item=>normalizeText(item.object)).sort().join(' + ') : normalizeText(fact.object);
  const key = [fact.subject,keyObject,kind,phase,date].map(normalizeText).join('|');
  const used = [...new Set([...core,...productValues.values(),...status.filter(c=>phase!=='unknown' && statusPhases(c).includes(phase)),
    ...(scope?[scope]:[]),...(operational?.closing?[operational.closing]:[])])].map(({context,...citation})=>citation);
  const proof = {version:FULL_REVIEW_VERSION,tier,bodyHash:hash,businessId:product?.productId || '',
    relationship:product?.relationshipLevel || (scope?'documented_indirect':'unmatched'),
    evidenceSource:packet.evidenceSource,citations:used,change:event.evidence,key,date,phase,kind};
  if (operational) proof.operationalMilestone=operational.phase;
  if (forecastSource) proof.demandForecast={paragraph_id:forecastSource.paragraph_id,quote:forecastSource.quote,
    amounts:evidenceQuantities(forecastSource.quote).filter(isCurrency)};
  if (committedOrder && items.length) proof.procurementItems=items.map(item=>({...item,amounts:item.amounts.map(({sentence,...amount})=>amount)}));
  return {state:'eligible',event,proof,verified};
}

export const canSupplement = reason => ['mixed_milestones','missing_action_evidence','missing_subject_evidence','missing_object_evidence',
  'missing_market_conclusion_evidence','missing_market_time_scope','unverified_fact_quantity','delivery_stage_unverified',
  'customer_scope_unverified','customer_condition_stage_unverified','customer_condition_obligation_unverified','customer_condition_business_impact_unverified',
  'object_business_unmapped','observation_conditions_not_met','operating_change_business_impact_unverified','operating_change_overstated',
  'forecast_amount_overstated'].includes(reason);

function factRecord(packet,hash,proposal,located,result) {
  const citations = result.proof?.citations || located.map(({context,...citation})=>citation);
  const missingAction = ['missing_action_evidence','missing_market_conclusion_evidence'].includes(result.reason);
  const evidenceIssue = !proposal?.citations?.length ? 'no_citations'
    : !located.length ? 'citations_unlocatable'
      : missingAction ? 'located_citations_do_not_support_fact'
        : result.state==='eligible' ? null : result.reason;
  return {inputHash:hash,source:packet.evidenceSource,subject:proposal?.subject,object:proposal?.object,
    proposedKind:proposal?.kind,proposedPhase:proposal?.status,proposedChange:proposal?.change,
    verified:result.verified,citations,evidenceIssue,admission:result.state,reason:result.reason,tier:result.proof?.tier,
    inputCitationCount:proposal?.citations?.length ?? 0,locatedCitationCount:located.length,
    locatedActionCount:located.filter(c=>c.role==='action').length,
    nextStep:result.state==='eligible'?'display_checks':canSupplement(result.reason)?'targeted_extraction':'retain_decision',
    ...(result.proof?{eventKey:result.proof.key,relationship:result.proof.relationship,change:result.proof.change,
      downstream:result.proof.citations.filter(c=>c.role==='downstream')}: {})};
}

export function validateFullDecision(article,prepared,output,profile) {
  if (!output || !reviewTiers.includes(output.recommendation) || !Array.isArray(output.facts) || output.facts.length>3) {
    return {state:'invalid_response',reason:'invalid_fields'};
  }
  if (output.recommendation==='needs_evidence') return {state:'needs_evidence',reason:'model_requested_evidence'};
  if (hardExcluded(article)) return {state:'archive',reason:'excluded_content'};
  if (output.recommendation==='archive') return {state:'archive',reason:'model_archive'};
  const {packet,hash} = prepared;
  const decisions = output.facts.map(fact=>{
    const located=Array.isArray(fact?.citations) ? locateEvidence(packet,fact) : [];
    const result=validateFact(packet,hash,fact,output.recommendation,article,profile,located);
    return {...result,record:factRecord(packet,hash,fact,located,result)};
  });
  const selected = decisions.find(result=>result.proof?.tier==='focus') || decisions.find(result=>result.state==='eligible')
    || decisions.find(result=>canSupplement(result.reason)) || decisions[0];
  return selected ? {...selected,factChecks:decisions.map(({state,reason,verified,proof,record})=>({state,reason,verified,tier:proof?.tier,record}))}
    : {state:'needs_evidence',reason:'no_supported_fact'};
}

function publicationHash(article,review) {
  return sha([candidateIdentity(article),article.sourceUrl,article.publishedAt,article.title,article.summary,
    article.relevance,article.importance,article.unifiedTagging?.mainEvent,review]);
}

export function approveArticle(article, decision, now) {
  const {event,proof} = decision;
  // Keep a usable source summary. If absent, use the verified quotation without rendering markup.
  const safeText = value => normalize(value).replace(/</gu,'＜').replace(/>/gu,'＞');
  const evidence = proof.citations.map(citation=>citation.quote);
  const modelFinal = proof.version===MODEL_FINAL_REVIEW_VERSION;
  const needsSummary = modelFinal || !article.summary || placeholder.test(article.summary) || proof.operationalMilestone
    || (proof.kind==='procurement' && !/[.!?。！？]$/u.test(article.summary.trim()))
    || normalizeText(article.summary)===normalizeText(article.title)
    || [article.summary,article.summaryZh,article.summaryEn].some(summary=>summary && !supportsQuantities(summary,evidence));
  const checked = modelFinal ? safeText(proof.change) : needsSummary ? safeText(event.evidence) : article.summary;
  const summary = needsSummary && !/[.!?。！？]$/u.test(checked) ? checked+(article.originalLanguage==='zh'?'。':'.') : checked;
  const headline=proof.headline ? safeText(proof.headline) : article.title;
  const minLength=proof.headline ? (/[\p{Script=Han}]/u.test(summary)?20:50) : article.originalLanguage==='zh'?28:60;
  if (needsSummary && (summary.length < minLength || normalizeText(summary)===normalizeText(headline))) return null;
  const accepted = {...article,summary,showByDefault:true,
    ...(proof.headline?{title:headline,titleZh:article.originalLanguage==='zh'?headline:'',
      titleEn:article.originalLanguage==='zh'?'':headline}:{}),
    ...(needsSummary ? {summaryZh:article.originalLanguage==='zh'?summary:'',
      summaryEn:article.originalLanguage==='zh'?'':summary} : {}),
    relevance:modelFinal && proof.relevance ? {high:'高',medium:'中',low:'低'}[proof.relevance]
      : article.relevance==='高'?'高':'中',importance:article.importance==='高'?'高':'中',
    defaultFeedAudit:{...article.defaultFeedAudit,defaultHideReason:'',eventType:event.eventType,
      eventEvidenceText:event.evidence,eventStage:event.stage==='planned'?(proof.kind==='market_shift' && explicitForecast.test(event.evidence)?'forecast':'confirmed_future'):
        event.stage==='validation'?'preparation_validation':'occurred',
      evidenceConfidence:(article.sourceCategory==='official' || officialEvidenceKinds.includes(proof.evidenceSource?.kind))?'official':'attributed_report'},
    unifiedTagging:{...article.unifiedTagging,mainEvent:event,homepageEvent:event},
    v3Audit:{...article.v3Audit,eventStage:event.stage,evidenceSufficiency:'sufficient'}};
  const review = {...proof,verdict:'SHOW',reviewedAt:now.toISOString(),articleEvidence:event.evidence};
  accepted.homepageQualityReview = {...review,publicationHash:publicationHash(accepted,review)};
  return accepted;
}

export function validFullApproval(article) {
  const approval = article.homepageQualityReview;
  if (!isFullApprovalVersion(approval?.version) || approval.verdict!=='SHOW'
    || !['focus','observation'].includes(approval.tier)
    || (approval.version===MODEL_FINAL_REVIEW_VERSION ? !approval.citations?.length
      : !approval.businessId && (approval.version==='full-article-review-v1' || approval.tier!=='observation'
        || !approval.citations?.some(c=>c.role==='downstream')))
    || !approval.articleEvidence || !approval.bodyHash) return false;
  const {publicationHash:expected,...review} = approval;
  return expected===publicationHash(article,review);
}

export function compareNewAdmission(candidate, existing, queue) {
  const current = candidate.homepageQualityReview;
  const event = candidate.unifiedTagging?.mainEvent;
  const sameObject = previous => normalizeText(event?.actor) && normalizeText(event.actor)===normalizeText(previous?.actor)
    && normalizeText(event?.object) && normalizeText(event.object)===normalizeText(previous?.object);
  const disclosure = canonicalUrl(current?.evidenceSource?.originalDisclosureUrl);
  const resourceUrls = [candidate.sourceUrl,current?.evidenceSource?.url].map(canonicalUrl).filter(Boolean);
  const origins = new Set();
  const milestones = new Set(['planned','displayed','announced','contracted','pilot','validated','shipped','in_use','in_production',
    'construction_started','acquisition_closed']);
  const comparable = [];
  for (const old of existing) {
    const prior = old.homepageQualityReview;
    const previous = old.unifiedTagging?.mainEvent;
    const priorResources = [old.sourceUrl,prior?.evidenceSource?.url].map(canonicalUrl).filter(Boolean);
    const sameRescuedEvent=current?.evidenceSource?.eventEvidence?.key;
    if (sameRescuedEvent && sameRescuedEvent===prior?.evidenceSource?.eventEvidence?.key
      && Math.abs(Date.parse(candidate.publishedAt)-Date.parse(old.publishedAt))<=3*86400000) {
      return {state:'duplicate',duplicateOf:old.sourceUrl};
    }
    if (priorResources.some(url=>resourceUrls.includes(url))) return {state:'duplicate',duplicateOf:old.sourceUrl};
    if (current?.key && current.key===prior?.key) return {state:'duplicate',duplicateOf:old.sourceUrl};
    if (sameObject(previous) && milestones.has(current?.phase) && milestones.has(prior?.phase)
      && current.phase!==prior.phase) continue;
    const priorDisclosure = canonicalUrl(prior?.evidenceSource?.originalDisclosureUrl);
    if ((disclosure && [...priorResources,priorDisclosure].includes(disclosure))
      || (priorDisclosure && resourceUrls.includes(priorDisclosure))) {
      if (sameObject(previous) && event.eventType===previous?.eventType && event.stage===previous?.stage) {
        return {state:'duplicate',duplicateOf:old.sourceUrl};
      }
      // One source document can disclose several developments; ambiguous translations need review.
      origins.add(old.id);
    }
    comparable.push(old);
  }
  const pair = [...comparable,candidate];
  const protectedIds = new Set(comparable.map(a=>a.id));
  const options = {protectedIds};
  const compared = hideDuplicateHomepageBodies(hideDuplicateHomepageEvents(pair,options),queue,options);
  const hidden = compared.articles.find(a=>a.id===candidate.id);
  if (hidden?.showByDefault===false) return {state:'duplicate',duplicateOf:hidden.v3Audit?.homepageDuplicateOf};
  const suspect = comparable.find(old=>{
    const before = old.unifiedTagging?.mainEvent;
    return origins.has(old.id) || sameObject(before)
      && (event.stage===before?.stage || ['unknown','not_applicable'].includes(event.stage)
        || ['unknown','not_applicable',undefined].includes(before?.stage));
  });
  return suspect ? {state:'dedupe_pending',duplicateOf:suspect.sourceUrl} : {state:'approved'};
}
