import { createHash } from 'node:crypto';
import { clean, extractBody } from '../news-screening/extract.mjs';
import { businessLanguage, matchProducts } from '../news-screening/scope.mjs';
import { canonicalUrl } from '../news-event-shadow/replay.mjs';
import { evidenceSentences, hasEntity, entityText } from './evidence-binding.mjs';
import { evidenceQuantities } from './quantities.mjs';
import { decodeReviewText } from './cache.mjs';

const eventTypes = [
  ['cancelled', /\b(?:cancel\w*|scrap\w*|abandons?|dropped)\b|取消|终止|放弃/iu],
  ['shipped', /\b(?:ship(?:s|ped|ments?)|deliver(?:s|ed|ies))\b|出货|交付/iu],
  ['in_production', /\b(?:began production|volume production|starts? production)\b|投产|量产/iu],
  ['facility_opened', /\b(?:open(?:s|ed|ing)?|inaugurat\w*)\b[^.!?]{0,115}\b(?:manufacturing (?:plant|facility|site)|factory|(?:facility|plant|site) to (?:manufacture|produce))\b/iu],
  ['in_use', /\b(?:deployed|deployment|entered service|commissioned|went live)\b|投运|投入使用|部署/iu],
  ['validated', /\b(?:validat\w+|pilot\w*|tested|demonstrat\w+)\b|测试|验证|试点|试验/iu],
  ['acquisition_closed', /\b(?:completed|closed) (?:the |its )?acquisition\b|已完成收购|完成交易交割/iu],
  ['contracted', /\b(?:order(?:s|ed)?|contract(?:s|ed)?|agreement|signed|acquir\w+)\b|订单|签约|签署|收购|定点/iu],
  ['construction', /\b(?:breaks? ground|broke ground|construction (?:begins?|began)|expands?|expansion)\b|开工|扩建|扩产/iu],
  ['collaboration', /\b(?:partners?|collaborat\w*|co-develop\w*|joint venture)\b|合作|联合开发|合资/iu],
  ['investment', /\binvest(?:s|ed|ing)?\b|投资/iu],
  ['modernization', /\b(?:upgrad\w+|moderniz\w+)\b|升级|改造/iu],
  ['announced', /\b(?:introduc\w+|launch\w+|unveil\w+|announc\w+)\b|发布|推出|宣布/iu]
];
const prospective = /\b(?:will|plans?|planned|proposed|intends?|expects?|targets?|scheduled)\b|\bto\s*$|拟|计划|预计|将于|意向/iu;
const speculative = /\b(?:unconfirmed|rumou?rs?|not yet|has not|may|could|in talks|non[- ]binding)\b|传闻|尚未|未签|磋商|谈判|意向书/iu;
const nonNews = /\b(?:sponsored|opinion|white ?paper|webinar)\b|宣传稿|广告|白皮书/iu;
const relevantHardware = /\b(?:servers?|server racks?|data cent(?:er|re)s?|liquid cooling|heat exchang(?:ers?|e)|fiber[- ]optic|optical|interconnect|5g core|power distribution|harness(?:es)?|zonal controllers?|automotive electronics|rear[- ]door|fan walls?)\b|整机服务器|服务器|数据中心|資料中心|液冷|高速互连|光模块|配电|汽车线束|汽车电子|域控|风墙/iu;
const generics = new Set(['AI','CPU','GPU','HPC','NAND','DRAM','CPO','CDU','OEM','MW','GW','USD','EUR','US','UK','EU']);
const cleanLead = value => clean(String(value || '')).replace(/[\u0000-\u001f]/gu,' ').trim();
const split = text => evidenceSentences(text).flatMap(sentence=>sentence.split(/[;；]/u));
const distinct = values => [...new Set(values.filter(Boolean))];
const numeric = text => evidenceQuantities(text.replace(/(\d)\s*(bn|mn)\b/giu,(_,n,s)=>n+(s.toLowerCase()==='bn'?' billion':' million')))
  .filter(value=>value.amount>0 && value.unit!=='scaled_count');
const quantityKey = q=>[q.unit,q.amount,q.qualifier].join(':');
const quoteSearch = text => '"'+text.replace(/["\\]/gu,' ').trim()+'"';

export function evidenceMilestone(text) {
  const matches=eventTypes.map(([id,pattern])=>[id,text.search(pattern)]).filter(([,index])=>index>=0).sort((a,b)=>a[1]-b[1]);
  const [type,index]=matches.find(([id])=>id==='cancelled') || matches.find(([id])=>id!=='announced') || matches[0] || [];
  if (!type || speculative.test(text)) return '';
  const openAcquisition=type==='contracted' && /\bto acquire\b/iu.test(text)
    && !/\b(?:signed|agreed|agreement|contract)\b|签署|签约/iu.test(text);
  if (type!=='cancelled' && prospective.test(text.slice(0,index))) return 'planned:'+type;
  return openAcquisition ? 'pending_acquisition' : type;
}
const milestone = evidenceMilestone;

export function hasRecoveryScope(title,summary,profile) {
  const text=businessLanguage(cleanLead(title)+' '+cleanLead(summary));
  return !nonNews.test(title) && (relevantHardware.test(text) ||
    matchProducts(text,profile,['datacom','automotive']).some(product=>product.relationshipLevel!=='unconfirmed'));
}

function titleEntities(title) {
  return [...title.matchAll(/\b[\p{Lu}][\p{L}\d]+(?:[ -][\p{Lu}][\p{L}\d]+){0,2}/gu)]
    .map(([name])=>name).filter(name=>name.length>=3 && !generics.has(name.toUpperCase()));
}

export function evidenceEvent(article, summary, profile) {
  const title=cleanLead(article.title), lead=cleanLead(summary);
  const text=businessLanguage(title+' '+lead);
  if (!hasRecoveryScope(title,lead,profile)) return null;
  const first=split(title)[0] || title;
  const entities=titleEntities(first);
  const actors=distinct([...(article.companies || []).filter(name=>hasEntity(text,name)),...entities]);
  const actor=actors[0];
  if (!actor) return null;
  const leadSentence=businessLanguage(split(lead)[0] || '');
  const titleStage=milestone(businessLanguage(first));
  const leadStage=hasEntity(leadSentence,actor) && milestone(leadSentence);
  const stage=leadStage && (!titleStage || titleStage==='pending_acquisition' && leadStage==='contracted') ? leadStage : titleStage;
  if (!stage) return null;
  const programObject=(article.unifiedTagging?.mainEvent?.object || article.v3Audit?.mainObject || '').trim();
  const anchors=distinct([...(programObject.length>=4 && programObject.length<=60 && hasEntity(first,programObject)?[programObject]:[]),
    ...[...first.matchAll(/[“"「『]([^”"」』]{3,45})[”"」』]/gu)].map(match=>match[1]),
    ...[...first.matchAll(/\b[A-Za-z][A-Za-z\d-]{2,}\b/gu)].map(match=>match[0]).filter(word=>/\d/u.test(word) && !/^\d|^\d*\p{L}$/u.test(word)),
    ...actors.slice(1)]).filter(value=>!hasEntity(actor,value) && !generics.has(value.toUpperCase()));
  const quantityText=numeric(first).length ? first : split(lead)[0] || '';
  const quantities=numeric(quantityText).slice(0,4);
  const product=matchProducts(text,profile,['datacom','automotive']).find(p=>p.relationshipLevel==='direct');
  const location=stage.endsWith('facility_opened') && entities.slice(1)
    .find(value=>/^[A-Z]{3,}$/u.test(value) && !hasEntity(actor,value));
  const namedProduct=location && first.match(/\b(?:to (?:manufacture|produce)) ([A-Z][\w-]{2,})\b/u)?.[1];
  if (namedProduct && product) {
    const object=namedProduct;
    const key=createHash('sha256').update(JSON.stringify([entityText(actor),entityText(object),product.productId,location,stage])).digest('hex');
    return {actor,object,stage,key,quantities,product,location,query:[actor,location,object].map(quoteSearch).join(' ')};
  }
  if (!anchors.length && !(quantities.length && product)) return null;
  const object=anchors[0] || product.productName;
  const key=createHash('sha256').update(JSON.stringify([entityText(actor),entityText(object),stage,
    quantities.map(quantityKey).sort()])).digest('hex');
  const figures=quantityText.match(/(?:[$€£¥]\s*)?\d[\d,.]*(?:\s*(?:bn|mn|billion|million|万|亿|美元|元|MW|GW|kW|Gbps|Tbps|%)){1,3}/giu) || [];
  const words=distinct([actor,object]).map(quoteSearch);
  return {actor,object,stage,key,quantities,product:product || null,query:[...words,...figures.slice(0,2)].join(' ').slice(0,240)};
}

export function locateEventEvidence(event, paragraphs, profile) {
  for (let index=0; index<paragraphs.length; index++) {
    for (const sentence of split(paragraphs[index])) {
      const text=businessLanguage(sentence);
      const stage=milestone(text);
      const verifiesPendingAcquisition=event.stage==='pending_acquisition' && stage==='contracted'
        && /\b(?:signed|entered into|reached|agreed to)\b[^.!?]{0,115}\b(?:agreement|acquire)\b|已签.{0,18}(?:协议|收购)/iu.test(text)
        && !/\b(?:completed|closed) (?:the |its )?acquisition\b|已完成收购/iu.test(text);
      if (!hasEntity(text,event.actor) || (event.stage==='pending_acquisition' ? !verifiesPendingAcquisition : stage!==event.stage)) continue;
      if (event.location && !hasEntity(text,event.location)) continue;
      const hasObject=hasEntity(text,event.object)
        || (event.object===event.product?.productName && matchProducts(text,profile,['datacom','automotive'])
          .some(product=>product.productId===event.product.productId));
      const values=new Set(numeric(sentence).map(quantityKey));
      if (!event.quantities.every(value=>values.has(quantityKey(value)))) continue;
      if (!hasObject && event.location && stage==='facility_opened') {
        // An opening and a product can be separated by facility details. Require an
        // explicit reference back to this facility before an attached production list.
        const context=[];
        let linked=false;
        for (let i=index+1;i<Math.min(index+5,paragraphs.length);i++) {
          const piece=paragraphs[i];
          if (/\b(?:another|different|existing|previous|planned) (?:manufacturing )?(?:site|facility|factory)\b/iu.test(piece)) break;
          const facilityLink=/\b(?:the|this) (?:new )?(?:(?:mega|manufacturing)[ -])?(?:facility|factory|plant|site)\b/iu.test(piece);
          const productLine=split(piece).find(value=>/^production includes\b/iu.test(value) && hasEntity(value,event.object)
            && matchProducts(businessLanguage(value),profile,['datacom','automotive']).some(p=>p.productId===event.product.productId));
          if (productLine && linked) {
            return {sourceParagraph:index+1,sentence:sentence.trim(),stage,
              linkedEvidence:[...context,{sourceParagraph:i+1,sentence:productLine.trim(),stage:'in_production'}]};
          }
          if (!facilityLink) break;
          linked ||= hasEntity(piece,event.location) || /\b(?:new|inaugurated)\b/iu.test(piece);
          context.push({sourceParagraph:i+1,sentence:piece.trim()});
        }
      }
      if (!hasObject) continue;
      const next=paragraphs[index+1] && split(paragraphs[index+1])[0];
      const continuation=next && relevantHardware.test(businessLanguage(next))
        && ((hasEntity(next,event.actor) && hasEntity(next,event.object))
          || (/^(?:the|this) (?:agreement|acquisition|transaction|project|system|deployment)\b|^(?:本次|此次|该)(?:协议|收购|交易|项目|系统|部署)/iu.test(next)
            && !milestone(next.split(/[,，](?!\d)/u,1)[0])));
      return {sourceParagraph:index+1,sentence:sentence.trim(),stage,
        ...(continuation?{context:{sourceParagraph:index+2,sentence:next.trim()}}:{})};
    }
  }
  return null;
}

export function sameEventAlternative(article,event,alternatives,profile) {
  if (!event) return null;
  const candidates=alternatives.filter(other=>canonicalUrl(other.sourceUrl)!==canonicalUrl(article.sourceUrl)
    && other.bodyEvidence?.length && Math.abs(Date.parse(other.publishedAt)-Date.parse(article.publishedAt))<=3*86400000);
  candidates.sort((a,b)=>Number(b.sourceCategory==='official')-Number(a.sourceCategory==='official'));
  for (const other of candidates) {
    const match=locateEventEvidence(event,other.bodyEvidence,profile);
    if (match) return {other,match};
  }
  return null;
}

export function restrictEventEvidence(article,event,other,match,method) {
  const references=match.linkedEvidence || (match.context?[match.context]:[]);
  return {body:[match.sentence,...references.map(ref=>ref.sentence)],input:{
    kind:other.sourceCategory==='official'?'official_disclosure':'alternate',url:other.sourceUrl,sourceId:other.sourceId,
    publishedAt:other.publishedAt,
    ...(other.originalDisclosureUrl || other.sourceCategory==='official'
      ? {originalDisclosureUrl:other.originalDisclosureUrl || other.sourceUrl} : {}),
    eventEvidence:{method,key:event.key,discoveredUrl:article.sourceUrl,sourceParagraph:match.sourceParagraph,
      paragraphId:'p1',actor:event.actor,object:event.object,stage:match.stage,quantities:event.quantities,
      ...(match.context?{context:{sourceParagraph:match.context.sourceParagraph,paragraphId:'p2'}}:{}),
      ...(match.linkedEvidence?{linkedEvidence:references.map(({sourceParagraph,stage},i)=>
        ({sourceParagraph,paragraphId:'p'+(i+2),...(stage?{stage}:{})}))}:{})}
  }};
}

const searchEndpoint='https://api.search.brave.com/res/v1/web/search';
const hostKey=host=>host.toLowerCase().replace(/^www\./u,'');
const publishedDate = html=>html.match(/(?:article:published_time|datePublished)["']\s*(?::\s*["']|\s+content=["'])(\d{4}-\d{2}-\d{2})/iu)?.[1]
  || html.match(/<time\b[^>]*\bdatetime=["'](\d{4}-\d{2}-\d{2})/iu)?.[1];
const englishDateline = piece=>piece.match(/^(?:[\p{Lu} .,&-]{3,100},\s+)?(\d{1,2}\s+(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+20\d{2})\s*[–—-]/u)?.[1];
const maxBytes=1_500_000;

export function publicEvidencePage(html) {
  const extracted=extractBody(html,{includeMarkup:true});
  if (extracted.bodyStatus==='blocked') return null;
  const lineBlocks=extracted.bodyHtml?.split(/(?:<br\s*\/?\s*>\s*){2,}|<\/(?:p|div)>/iu)
    .map(value=>decodeReviewText(clean(value))).filter(value=>value.length>=25) || [];
  const paragraphs=extracted.bodyStatus==='ok' ? extracted.bodyEvidence : lineBlocks;
  if (paragraphs.join(' ').length<250) return null;
  const dateline=lineBlocks.slice(0,12).map(englishDateline).find(Boolean);
  const timestamp=dateline ? Date.parse(dateline+' UTC') : NaN;
  const date=publishedDate(html) || (Number.isFinite(timestamp)?new Date(timestamp).toISOString().slice(0,10):null);
  return {date,paragraphs};
}

async function boundedText(response,signal) {
  if (!response.body) return '';
  const reader=response.body.getReader(), decoder=new TextDecoder();
  let size=0, text='';
  try {
    while (!signal.aborted) {
      const {done,value}=await reader.read();
      if (done) return text+decoder.decode();
      size+=value.byteLength;
      if (size>maxBytes) return '';
      text+=decoder.decode(value,{stream:true});
    }
    return '';
  } finally { await reader.cancel().catch(()=>{}); }
}

export function createEvidenceSearch({apiKey,limit,allowedHosts,fetchImpl=fetch}) {
  if (!apiKey || !Number.isInteger(limit) || limit<=0) return null;
  const hosts=new Set(allowedHosts.map(hostKey));
  let remaining=Math.min(limit,3), stopped=false;
  const checked = new Map();
  const permitted = value=>{
    try {
      const url=new URL(value);
      return url.protocol==='https:' && !url.port && !url.username && !url.password
        && hosts.has(hostKey(url.hostname)) && url.pathname!=='/' ? url : null;
    } catch { return null; }
  };
  return async (article,event,profile)=>{
    if (checked.has(event.key)) return checked.get(event.key);
    if (!remaining || stopped) return {state:'budget'};
    remaining--;
    const result={state:'no_match',attempted:true,checked:0};
    checked.set(event.key,result);
    const signal=AbortSignal.timeout(12_000);
    try {
      const query=new URL(searchEndpoint);
      query.searchParams.set('q',event.query);
      query.searchParams.set('count','6');
      const response=await fetchImpl(query.href,{redirect:'error',headers:{'X-Subscription-Token':apiKey,Accept:'application/json'},signal});
      if (!response.ok) {
        stopped=[401,403,429].includes(response.status);
        return Object.assign(result,{state:'search_failed',httpStatus:response.status});
      }
      const rows=JSON.parse(await boundedText(response,signal)).web?.results || [];
      const links=new Set();
      for (const row of rows.slice(0,6)) {
        if (result.checked>=3 || signal.aborted) break;
        const url=permitted(row?.url), key=url && canonicalUrl(url.href);
        if (!url || !key || key===canonicalUrl(article.sourceUrl) || links.has(key)) continue;
        links.add(key);
        result.checked++;
        try {
          const page=await fetchImpl(url.href,{redirect:'error',headers:{Accept:'text/html,application/xhtml+xml'},signal});
          if (!page.ok || !/^text\/html|^application\/xhtml\+xml/iu.test(page.headers.get('content-type') || '')) continue;
          const html=await boundedText(page,signal);
          const body=publicEvidencePage(html);
          if (!body || !Number.isFinite(Date.parse(body.date))
            || Math.abs(Date.parse(body.date)-Date.parse(article.publishedAt))>3*86400000) continue;
          const match=locateEventEvidence(event,body.paragraphs,profile);
          if (match) return Object.assign(result,{state:'matched',other:{sourceUrl:url.href,publishedAt:body.date},match});
        } catch { /* A failed public page is simply an unavailable candidate. */ }
      }
      return result;
    } catch { return Object.assign(result,{state:'search_failed'}); }
  };
}
