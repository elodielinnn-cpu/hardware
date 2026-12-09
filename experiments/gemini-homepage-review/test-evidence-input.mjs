import assert from 'node:assert/strict';
import { publicSummary, fetchFilingEvidence, addAlternative, matchingAlternative, matchingFilingRelease, originalDisclosureUrl } from './evidence-input.mjs';

const url = 'https://www.sec.gov/Archives/edgar/data/123/000000012326000001/report.htm';
const filing = {sourceUrl:url,topic:'8-K'};
const exhibit = new URL('release.htm',url).href;
const now = new Date('2026-11-30T12:00:00Z');
const disclosures = [
  'The company announced that its cloud computing capital expenditures increased in the third fiscal quarter because of data center demand.',
  'The company forecast further server deployments as part of its infrastructure plan, with equipment deliveries scheduled for the next fiscal year.',
  'Revenue from server equipment doubled in the fiscal quarter while contract backlog increased due to confirmed customer orders.'
];
const html = disclosures.map(p=>`<div>${p}</div>`).join('');
const urls = [];
const fixtureFetch = async resource=>{
  urls.push(resource);
  if (resource===url) return new Response('<div>Item 2.02. Results of Operations and Financial Condition.</div>');
  if (resource.endsWith('-index.html')) return new Response('<tr><td><a href="release.htm">Results</a></td><td>EX-99.1</td></tr>');
  if (resource===exhibit) return new Response(html);
  throw new Error('unexpected fixture URL');
};
assert.deepEqual(await fetchFilingEvidence(filing,fixtureFetch,now),{kind:'filing',url:exhibit,paragraphs:disclosures});
assert.equal(urls.length,3);
assert.equal((await fetchFilingEvidence({...filing,topic:'10-Q'},async()=>new Response(html),now)).url,url);
assert.equal((await fetchFilingEvidence({...filing,sourceUrl:'https://example.org/file.htm'},fixtureFetch,now)).reason,'index_only');
assert.deepEqual(await fetchFilingEvidence(filing,async()=>new Response('',{status:429}),now),
  {reason:'request_failed',httpStatus:429,nextAttemptAt:'2026-11-30T18:00:00.000Z'});
assert.equal((await fetchFilingEvidence(filing,async()=>new Response('<div>Contents</div>'),now)).reason,'extraction_failed');
assert.equal(publicSummary('Filing','<p>Filing</p>'),'');
assert.equal(publicSummary('Filing','Released an annual update…'),'');
assert.equal(publicSummary('Filing','<p>Acme placed a 20,000-unit order for its AI server connectors.</p>'),
  'Acme placed a 20,000-unit order for its AI server connectors.');

const alternate = {sourceId:'official',publishedAt:'2026-11-30',title:'Acme officially announces new data center power product'};
const available = new Map();
addAlternative(available,alternate);
assert.equal(matchingAlternative({...alternate,sourceId:'news'},available),alternate);
assert.equal(matchingAlternative({...alternate,sourceId:'news',publishedAt:'2026-11-20'},available),null);
const reportUrl='https://www.example.com/reports/server-purchase-update';
const reported = {sourceId:'reporting',publishedAt:'2026-11-30',title:'本文转述服务器采购变化',originalDisclosureUrl:reportUrl};
assert.equal(originalDisclosureUrl(`<p>原始報告：<a href="${reportUrl}">研究机构</a></p>`,'https://news.example.org/a'),reportUrl);
assert.equal(originalDisclosureUrl(`<p>相关阅读：<a href="${reportUrl}">另一篇新闻</a></p>`,'https://news.example.org/a'),'');
addAlternative(available,reported);
assert.equal(matchingAlternative({sourceId:'primary',sourceUrl:reportUrl,publishedAt:'2026-11-30',title:'Server procurement rises'},available),reported);
const earnings = {...alternate,sourceCategory:'official',title:'Acme delivers quarterly financial results',
  bodyEvidence:['The company reported its fiscal year 2027 results for the quarter ended October 31, 2026.']};
addAlternative(available,earnings);
const index = {...filing,companies:['Acme'],publishedAt:'2026-11-30'};
const indexMeta = {accessionNumber:'0000000123-26-000001',reportDate:'2026-11-30',items:'2.02,9.01'};
assert.equal(matchingFilingRelease(index,indexMeta,available),earnings);
assert.equal(matchingFilingRelease(index,{...indexMeta,items:'5.02'},available),null);
assert.equal(matchingFilingRelease({...index,companies:['Other']},indexMeta,available),null);
console.log('Public evidence input, filing attachment, retry and alternate matching tests passed.');

const { evidenceEvent, locateEventEvidence, sameEventAlternative, createEvidenceSearch } = await import('./event-evidence.mjs');
const { runFullReview } = await import('./full-run.mjs');
const { loadBusinessProfile } = await import('../news-filter-v3/business-profile.mjs');
const profile=await loadBusinessProfile(new URL('../../config/luxshare-business-profile.json',import.meta.url));
const discovered={id:'blocked-server',sourceId:'news',sourceUrl:'https://news.example/block',
  publishedAt:'2026-11-30',title:'Acme signs a $1.5 billion agreement for the "Orion" AI server',companies:['Acme'],
  summary:'Acme disclosed a $1.5 billion supply agreement.',originalLanguage:'en'};
const factText='Acme signed a $1.5 billion supply agreement for the Orion AI server, including rack installation and data center assembly.';
const wrongNumber=factText.replace('$1.5 billion','$1.8 billion');
const wrongMilestone=factText.replace('signed','plans to sign');
const wrongActor=factText.replace('Acme','Northstar');
const wrongObject=factText.replace('Orion','Nova');
const event=evidenceEvent(discovered,'',profile);
assert.equal(event.stage,'contracted');
assert.match(event.query,/Acme.*Orion.*1\.5 billion/u);
for (const body of [wrongNumber,wrongMilestone,wrongActor,wrongObject,wrongObject+' '+wrongNumber]) {
  assert.equal(locateEventEvidence(event,[body],profile),null);
}
assert.equal(evidenceEvent({...discovered,title:'Sponsored: '+discovered.title},'',profile),null);
const publicUrl='https://wire.example/release/orion';
const companyRelease={sourceId:'wire',sourceCategory:'official',publishedAt:'2026-11-30',sourceUrl:publicUrl,
  title:'Orion manufacturing and contract details',bodyEvidence:['Definitions and background.',factText]};
assert.equal(sameEventAlternative(discovered,event,[{...companyRelease,publishedAt:'2026-10-25'},companyRelease],profile)?.match.sourceParagraph,2);

const calls=[];
const wrongUrl='https://wire.example/release/other';
const search=createEvidenceSearch({apiKey:'fixture-token',limit:3,allowedHosts:['wire.example'],fetchImpl:async (target,options)=>{
  calls.push({target,headers:options.headers});
  if (target.startsWith('https://api.search.brave.com/')) {
    return Response.json({web:{results:[
      {url:'https://unknown.example/wrong',description:factText},
      {url:wrongUrl,description:factText},
      {url:publicUrl,description:'This description is unrelated and must be ignored'}
    ]}});
  }
  const paragraph=target===publicUrl?factText:wrongNumber;
  return new Response('<meta property="article:published_time" content="2026-11-30T14:00:00Z"><article><p>'+paragraph+
    '</p><p>The company separately describes its facilities, manufacturing background and implementation, including what teams do before each production cycle and how serial products are typically assembled.</p></article>',
    {headers:{'content-type':'text/html'}});
}});
assert.equal(await createEvidenceSearch({apiKey:'fixture-token',limit:0,allowedHosts:[]}),null);
const first=await search(discovered,event,profile);
assert.equal(first.state,'matched');
assert.equal(first.other.sourceUrl,publicUrl);
assert.equal(first.checked,2);
assert.equal(first.match.sentence,factText);
assert.equal((await search(discovered,event,profile)).match.sentence,factText);
assert.equal(calls.length,3);
assert.equal(calls[0].headers['X-Subscription-Token'],'fixture-token');
assert.ok(calls.slice(1).every(call=>!call.headers['X-Subscription-Token']));
assert.ok(!calls.some(call=>call.target.includes('unknown.example')));

const input={fresh:[discovered],previous:[],store:{fullIntake:{}},queue:{items:[]},bodies:{[discovered.id]:{reason:'request_failed'}},
  alternatives:[companyRelease],profile,relatedSources:new Set(['news']),now,allowSupplements:false,
  searchEvidence:async()=>assert.fail('An already collected release should avoid public search'),
  request:async packet=>{
    assert.deepEqual(packet.paragraphs,[{paragraph_id:'p1',text:factText}]);
    return {finishReason:'STOP',modelOutput:{recommendation:'focus',facts:[{
      subject:'Acme',object:'Orion',object_type:'AI server',change:'Signed a $1.5 billion supply agreement.',
      kind:'procurement',status:'contracted',business_id:'',event_date:'',
      citations:[{paragraph_id:'p1',role:'action',quote:factText}]
    }]}};
  }};
const reviewed=await runFullReview(input);
assert.equal(reviewed.summary.approved,1,JSON.stringify([reviewed.diagnostics,reviewed.evidenceRecoveries,reviewed.results]));
assert.deepEqual(reviewed.evidenceRecoveries.map(row=>[row.result,row.method,row.discoveredUrl,row.alternateUrl,row.sourceParagraph,row.paragraphId]),
  [['matched','collected',discovered.sourceUrl,publicUrl,2,'p1']]);
const pinned=structuredClone(reviewed.articles[0]);
const reprint={...discovered,id:'another-print',sourceUrl:'https://news.example/reprint'};
const repeated=await runFullReview({...input,previous:reviewed.articles,fresh:[reprint],store:reviewed.store,
  bodies:{[reprint.id]:{reason:'request_failed'}}});
assert.equal(repeated.summary.approved,0);
assert.equal(repeated.sourceStats.news.duplicateHistorical,1);
assert.deepEqual(repeated.articles.find(article=>article.id===pinned.id),pinned);

// A body failure that never reached the classified snapshot still enters
// evidence recovery. An old final decision and URL variants do not re-enter.
const queueItem={candidateId:discovered.id,title:discovered.title,sourceId:discovered.sourceId,
  url:discovered.sourceUrl,publishedAt:discovered.publishedAt,summary:'<p>Industry update</p>',
  status:'manual_review',lastError:'403 Forbidden'};
const other={...queueItem,candidateId:'other',title:'Local cafe reopens after renovations',url:'https://news.example/cafe'};
const archived={...queueItem,candidateId:'archived',url:'https://news.example/archive'};
const queueInput={...input,fresh:[],bodies:{},prepareOnly:true,
  queue:{items:[queueItem,{...queueItem,candidateId:'tracking',url:queueItem.url+'?utm_source=feed'},other,archived]},
  store:{fullIntake:{archived:{state:'archive',reason:'model_archive',publishedAt:archived.publishedAt}}},
  request:async()=>assert.fail('Input-only replay cannot call a model')};
const recovered=await runFullReview(queueInput);
assert.deepEqual(recovered.packets.map(x=>x.candidateId),[discovered.id]);
assert.equal(recovered.packets[0].packet.evidenceSource.url,publicUrl);
assert.deepEqual(recovered.diagnostics.map(d=>d.reason),['evidence_recovery_outside_scope']);
const passed = await runFullReview({...queueInput,prepareOnly:false,request:input.request});
assert.equal(passed.summary.approved,1);
assert.equal(passed.articles[0].summary,factText);
assert.equal(passed.articles[0].v3Audit.profileHash,profile.profileHash);
assert.equal(passed.store.fullIntake.archived.state,'archive');
const budget=await runFullReview({...queueInput,alternatives:[],searchEvidence:async()=>({state:'budget'})});
assert.equal(budget.packets.length,0);
assert.equal(budget.diagnostics.find(d=>d.candidateId===discovered.id).evidenceRecoveryReason,'budget');

const facility={...discovered,title:'Acme opens UAE facility to manufacture Orion busbar systems'};
const opening='Acme announced the opening of its second manufacturing facility in Dubai, UAE.';
const link='The new facility in Dubai, UAE, supports regional power distribution manufacturing.';
const production='Production includes Orion busbar systems.';
const facilityEvent=evidenceEvent(facility,'',profile);
assert.equal(facilityEvent.stage,'facility_opened');
const factoryMatch=locateEventEvidence(facilityEvent,[opening,link,production],profile);
assert.equal(factoryMatch.linkedEvidence.at(-1).stage,'in_production');
assert.equal(locateEventEvidence(facilityEvent,[opening,production],profile),null);
assert.equal(locateEventEvidence(facilityEvent,[opening,link,'Another factory opened in Poland.',production],profile),null);
assert.equal(locateEventEvidence(facilityEvent,[opening.replace('announced the opening of','plans to open'),link,production],profile),null);
assert.equal(locateEventEvidence(facilityEvent,[opening,link,'Production will include Orion busbar systems.'],profile),null);
console.log('Same-event evidence, bounded search, and historical retention checks passed.');
