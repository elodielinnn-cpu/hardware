import assert from 'node:assert/strict';
import { loadBusinessProfile } from '../news-filter-v3/business-profile.mjs';
import { approveArticle, compareNewAdmission, makeFullPacket, validateFullDecision, validFullApproval } from './full-review.mjs';
import { observationDisplayLimit, runFullReview } from './full-run.mjs';
import { supportsQuantities } from './quantities.mjs';

const profile = await loadBusinessProfile(new URL('../../config/luxshare-business-profile.json', import.meta.url));
const now = new Date('2026-11-30T03:00:00Z');
const fixture = (id, title, overrides = {}) => ({
  id, title, sourceId: 'specialist', sourceUrl: `https://example.com/${id}`,
  publishedAt: '2026-11-28', originalLanguage: 'en', showByDefault: false,
  summary: 'The report describes the product and its use in a data center cooling system.',
  v3Audit: {candidateId: id, decisionGate: 'no_event'},
  ...overrides
});
const launch = 'Acme officially announced the Delta coolant distribution unit for liquid-cooled data center racks, with a new 850-kW design.';
const ship = 'Acme began shipping the Delta coolant distribution unit to its first data center customers this week, reaching the project’s first delivery milestone.';
const planned = 'Acme will begin production of the Delta coolant distribution unit for its data center customers after final site inspections.';
const guidance = 'Rated testing for coolant distribution units differs from data center operating conditions. The author recommends checking interfaces where a leak would cause the most damage.';
const forecast = 'Analysts at Supply Monitor forecast contract prices for server DRAM may decline next quarter as new supply reaches cloud customers.';
const citation = (role,quote,paragraph_id='p1') => ({role,quote,paragraph_id});
const outputFor = (quote, overrides = {}) => {
  const {recommendation='focus',...fact} = overrides;
  return {recommendation,facts:[{
    subject:'Acme',object:'Delta',object_type:'coolant distribution unit',kind:'product_change',
    change:quote,business_id:'coolant_distribution_unit',status:'',event_date:'',
    citations:[citation('action',quote)],...fact
  }]};
};
const a = fixture('a', 'Acme unveils Delta cooling system for high-density data centers');
const b = fixture('b', 'Media recap of first Acme Delta release');
const c = fixture('c', 'First units of Acme Delta reach data center customers');
const missing = fixture('missing', 'Coolant distribution unit details unavailable');
const ad = fixture('ad', 'Original sponsored guide for a coolant distribution unit', {v3Audit:{candidateId:'ad',decisionGate:'content_type'}});
const review = (extra = {}) => ({
  fresh: [], previous: [], store: {}, queue: {items: []}, bodies: {}, profile,
  relatedSources: new Set(['specialist']), now,
  request: async packet => ({finishReason:'STOP',rawContent:JSON.stringify(outputFor(packet.paragraphs[0].text))}),
  ...extra
});

const prepared = makeFullPacket(a, [launch], profile, new Set());
assert.equal(validateFullDecision(a, prepared, outputFor(launch), profile).state, 'eligible');
assert.equal(validateFullDecision(a, prepared, outputFor(launch, {citations:[citation('action','A fabricated quote about shipping')]}), profile).reason, 'missing_action_evidence');
assert.equal(validateFullDecision(a,prepared,outputFor(launch,{citations:[]}),profile).record.evidenceIssue,'no_citations');
assert.equal(validateFullDecision(a,prepared,outputFor(launch,{citations:[citation('action','fabricated')]}),profile).record.evidenceIssue,'citations_unlocatable');
const cable = 'Acme announced its Nova active electrical cable (AEC) product line for high-density copper interconnects.';
const cablePacket = makeFullPacket(a,[cable],profile,new Set());
// The model options can miss a verified object. The action's concrete object
// can be matched against the knowledge base independently of those options.
cablePacket.packet.products = [];
const cableFact = outputFor(cable,{object:'Nova active electrical cable product line',object_type:'active electrical cable',
  status:'announced',citations:[citation('subject',cable)]});
const cableDecision = validateFullDecision(a,cablePacket,cableFact,profile);
assert.equal(cableDecision.record.verified.businessId,'active_electrical_cable');
assert.equal(cableDecision.record.citations[0].role,'action');
assert.equal(cableDecision.record.relationship,'direct');
const badStage = validateFullDecision(a,cablePacket,{...cableFact,facts:[
  {...cableFact.facts[0],kind:'adoption_or_delivery',status:'shipped',citations:[citation('action',cable)]},
  cableFact.facts[0]
]},profile);
assert.equal(badStage.factChecks[0].reason,'delivery_stage_unverified');
assert.equal(badStage.record.verified.phase,'announced');
assert.deepEqual(observationDisplayLimit('observation',Array.from({length:3},()=>({homepageQualityReview:{tier:'observation'}}))),
  {tier:'observation',limit:3,occupied:3});
assert.equal(observationDisplayLimit('focus',[]),null);

// Production has one editorial judgment. A practical engineering result may
// lack a commercial phase or a business ID and is still mechanically valid.
const engineering='Acme measured that the revised cold plate kept inlet pressure below the existing limit across three server layouts.';
const modeled=outputFor(engineering,{object:'revised cold plate',object_type:'cold plate',kind:'engineering_result',
  business_id:'',status:'',citations:[citation('object',engineering)]});
const modelFinalOptions=review({fresh:[a],bodies:{a:[engineering]},modelFinal:true,allowSupplements:false,
  request:async()=>({finishReason:'STOP',modelOutput:modeled})});
const modelLed=await runFullReview(modelFinalOptions);
assert.equal(modelLed.summary.approved,1);
assert.equal(modelLed.articles[0].homepageQualityReview.phase,'unknown');
assert.equal(modelLed.articles[0].homepageQualityReview.businessId,'');
assert.equal(modelLed.articles[0].summary,engineering);
assert.ok(validFullApproval(modelLed.articles[0]));
const preserved=await runFullReview(review({previous:modelLed.articles,store:modelLed.store,modelFinal:true,
  request:async()=>assert.fail('An approved historical card must not be submitted again')}));
assert.deepEqual(preserved.articles,modelLed.articles);
const brokenCitation=await runFullReview({...modelFinalOptions,
  request:async()=>({finishReason:'STOP',modelOutput:modeled,compactOutput:{facts:[{citations:[{},{}]}]}})});
assert.equal(brokenCitation.summary.approved,0);
assert.equal(brokenCitation.results[0].decision,'citation_unlocatable');
const confirmedButOutOfScope=await runFullReview({...modelFinalOptions,
  request:async()=>({finishReason:'STOP',modelOutput:{recommendation:'archive',facts:[{...modeled.facts[0],status:'in_production'}]}})});
assert.equal(confirmedButOutOfScope.summary.approved,0);
assert.equal(confirmedButOutOfScope.results[0].disposition.state,'archive');

const observationFacts = ['Orion','Lyra','Hydra','Pegasus'].map(object=>{
  const change=`Acme forecasts future enterprise storage demand for the ${object} market, with potential implications for server storage design.`;
  return {subject:'Acme',object,object_type:'enterprise storage',change,business_id:'',kind:'market_shift',status:'planned',
    event_date:'2027',headline:`${object} enterprise storage demand outlook`,relevance:'low',
    relationship:'The enterprise storage forecast informs server storage design.',affected_business:'Server storage',
    placement:'observation',claim_status:'attributed_forecast',amount_kind:'forecast',citations:[citation('value',change)]};
});
const observationArticles=observationFacts.map((fact,i)=>fixture('obs-'+i,fact.headline));
const observationRun=await runFullReview(review({
  modelFinal:true,editorial:true,fresh:observationArticles,
  bodies:Object.fromEntries(observationArticles.map((a,i)=>[a.id,[observationFacts[i].change]])),
  request:async packet=>{
    const fact=observationFacts[Number(packet.candidateId.at(-1))];
    return {finishReason:'STOP',modelOutput:{recommendation:'observation',facts:[
      {...fact,amount_kind:'committed_order'},fact
    ]}};
  }
}));
assert.equal(observationRun.summary.contentAdmission.lowObservation,4);
assert.equal(observationRun.summary.newDisplay.lowObservation,3);
assert.equal(observationRun.summary.qualifiedNotShown,1);
assert.ok(observationRun.articles.every(a=>validFullApproval(a) && a.relevance==='低'
  && a.homepageQualityReview.amountKind==='forecast' && a.homepageQualityReview.date===''));
assert.ok(observationRun.results.every(r=>r.factChecks[0].reason==='conflicting_amount_status'));
assert.equal(observationRun.articles.filter(a=>a.showByDefault).length,3);
const nextObservationRun=await runFullReview(review({modelFinal:true,editorial:true,
  previous:observationRun.articles,store:observationRun.store,request:async()=>assert.fail('Historical observations are retained')}));
assert.deepEqual(nextObservationRun.articles,observationRun.articles);

function roundItems(ids,relevance,publishedAt) {
  return ids.map(id=>{
    const article=fixture(id,`${id} supply update`,{publishedAt});
    const change=`Independent market research estimates an increase in ${id} demand next quarter, with implications for enterprise procurement.`;
    const fact={...observationFacts[0],object:id,change,headline:`${id} procurement outlook`,relevance,
      placement:relevance==='low'?'observation':'focus',citations:[citation('value',change)]};
    return {article,fact};
  });
}
function runRound(roundId,items,before,request) {
  return runFullReview(review({roundId,modelFinal:true,editorial:true,
    fresh:items.map(x=>x.article),previous:before?.articles || [],store:before?.store || {},
    bodies:Object.fromEntries(items.map(x=>[x.article.id,[x.fact.change]])),
    request:request || (async packet=>({finishReason:'STOP',modelOutput:{
      recommendation:items.find(x=>x.article.id===packet.candidateId).fact.placement,
      facts:[items.find(x=>x.article.id===packet.candidateId).fact]
    }}))}));
}
const morning=await runRound('morning',roundItems(['copper','fiber','harness'],'low','2026-11-28'));
const noon=await runRound('noon',roundItems(['cooling','busbar','relays','backplanes'],'low','2026-11-29'),morning);
const afternoonItems=roundItems(['servers','networking','chassis','power'],'medium','2026-11-30');
const afternoon=await runRound('afternoon',afternoonItems,noon);
const retryAfternoon=await runRound('afternoon',afternoonItems,afternoon,async()=>assert.fail('Retry must use the saved round'));
const laterRound=await runRound('later',[],retryAfternoon);
assert.equal(morning.summary.newDisplay.lowObservation,3);
assert.equal(noon.summary.newDisplay.lowObservation,3);
assert.equal(noon.summary.observationOverflow,1);
assert.equal(afternoon.summary.homepageRound.highMedium,4);
assert.equal(afternoon.summary.newDisplay.focus,4);
assert.equal(afternoon.summary.newDisplay.lowObservation,0);
assert.equal(afternoon.articles.filter(a=>a.showByDefault).length,10);
assert.equal(retryAfternoon.summary.homepageRound.reused,true);
assert.deepEqual(retryAfternoon.summary.homepageRound.admittedIds,afternoon.summary.homepageRound.admittedIds);
assert.deepEqual(retryAfternoon.articles.filter(a=>a.showByDefault).sort((a,b)=>a.id.localeCompare(b.id)),
  afternoon.articles.filter(a=>a.showByDefault).sort((a,b)=>a.id.localeCompare(b.id)));
assert.equal(laterRound.summary.newDisplay.lowObservation,1);
assert.equal(laterRound.articles.filter(a=>a.showByDefault).length,11);
for (const first of morning.articles.filter(a=>a.showByDefault)) {
  assert.deepEqual(afternoon.articles.find(a=>a.id===first.id),first);
  assert.equal(afternoon.store.fullIntake[first.id].homepageAdmissionRound,'morning');
}
const mixed=await runRound('mixed',[
  ...roundItems(['switches'],'medium','2026-11-30'),
  ...roundItems(['controllers','interconnects','coldplates'],'low','2026-11-30')
],afternoon);
assert.equal(mixed.summary.homepageRound.highMedium,1);
assert.equal(mixed.summary.newDisplay.lowObservation,2);
assert.equal(mixed.articles.filter(a=>a.showByDefault).length,13);
const expired=await runFullReview(review({modelFinal:true,editorial:true,roundId:'after-window',
  previous:mixed.articles,store:mixed.store,now:new Date('2026-12-31T03:00:00Z'),
  request:async()=>assert.fail('Expired cards must not be reviewed')}));
assert.equal(expired.articles.filter(a=>a.showByDefault).length,0);
const plannedCard=observationRun.articles.find(a=>a.id==='obs-0');
const followup=fixture('observation-followup','Orion storage market now shows a manufacturing increase');
const progress='Acme reports the Orion enterprise storage production line has started, after previously publishing a demand forecast.';
const released=await runFullReview(review({modelFinal:true,editorial:true,fresh:[followup],previous:[plannedCard],
  bodies:{[followup.id]:[progress]},request:async()=>({finishReason:'STOP',modelOutput:{recommendation:'observation',facts:[
    {...observationFacts[0],headline:followup.title,status:'in_production',claim_status:'confirmed',amount_kind:'none',
      change:progress,citations:[citation('status',progress)]}
  ]}})}));
assert.equal(released.summary.approved,1);
assert.deepEqual(released.articles.find(a=>a.id===plannedCard.id),plannedCard);
const sponsored=fixture('sponsored','Sponsored: New enterprise storage component');
const promotionalRun=await runFullReview(review({modelFinal:true,editorial:true,fresh:[sponsored],
  bodies:{sponsored:[progress]},request:async()=>assert.fail('Sponsored articles must not be sent')}));
assert.equal(promotionalRun.diagnostics[0].reason,'excluded_content');
assert.equal(validateFullDecision(a, prepared, outputFor(launch, {business_id:'made_up'}), profile).proof.businessId, 'coolant_distribution_unit');
const independent = validateFullDecision(a,prepared,outputFor(launch,{status:'shipped',
  citations:[citation('action',launch),citation('status','shipping','p2')]}),profile);
assert.equal(independent.event.stage,'published');
assert.equal(independent.proof.citations.length,1);
const design='The validated Orion AI Rack design by Acme featuring the new switching tray is available today.';
const otherShipment='Acme began shipping the Nova server this week.';
const readyRack=outputFor(design,{object:'Orion AI Rack',object_type:'AI rack',kind:'adoption_or_delivery',
  status:'shipped',change:'Orion AI Rack has shipped.',business_id:'ai_rack_scale_integration',
  citations:[citation('status',design),citation('status',otherShipment)]});
const rackDecision=validateFullDecision(a,makeFullPacket(a,[design+' '+otherShipment],profile,new Set()),readyRack,profile);
assert.equal(rackDecision.proof?.phase,'validated',JSON.stringify(rackDecision));
assert.equal(rackDecision.event.evidence,design);
const unavailableDesign=design.replace('is available','is not available');
assert.notEqual(validateFullDecision(a,makeFullPacket(a,[unavailableDesign],profile,new Set()),
  {...readyRack,facts:[{...readyRack.facts[0],citations:[citation('status',unavailableDesign)]}]},profile).state,'eligible');

const colocation='岚海規劃建置 6 MW 資料中心容量，星垣已簽約承租 2,500 kW 機房託管容量。';
const colocationPacket=makeFullPacket(a,[colocation],profile,new Set(['specialist']));
const leased=outputFor(colocation,{recommendation:'observation',subject:'星垣',object:'機房託管容量',
  kind:'procurement',change:'已簽約承租 2,500 kW 機房託管容量',status:'planned'});
const leaseDecision=validateFullDecision(a,colocationPacket,leased,profile);
assert.equal(leaseDecision.proof?.phase,'contracted',JSON.stringify(leaseDecision));
assert.equal(leaseDecision.proof?.tier,'observation');
const changeLease=changes=>({...leased,facts:[{...leased.facts[0],...changes}]});
assert.equal(validateFullDecision(a,colocationPacket,changeLease({change:'承租 6 MW'}),profile).reason,'unverified_fact_quantity');
assert.ok(supportsQuantities('2.5 MW',['2,500 kW']));
assert.equal(validateFullDecision(a,colocationPacket,changeLease({change:colocation}),profile).reason,'mixed_milestones');
const proposedLease=colocation.replace('已簽約承租','計劃簽約承租');
assert.notEqual(validateFullDecision(a,makeFullPacket(a,[proposedLease],profile,new Set(['specialist'])),
  changeLease({change:'計劃簽約承租 2,500 kW 機房託管容量',citations:[citation('action',proposedLease)]}),profile).state,'eligible');
assert.equal(validateFullDecision(a,prepared,outputFor(launch,{citations:[citation('action','announced')]}),profile).reason,'missing_action_evidence');
const systemLaunch='Northline announced a new enterprise server. Northline Atlas Server introduces a removable compute tray and a new airflow path.';
const [systemAction,systemObject]=systemLaunch.split(/(?<=\.) /);
const systemFact={subject:'Northline',object:'Northline Atlas Server',object_type:'enterprise server',
  change:'Introduced a new enterprise server.',citations:[citation('action',systemAction),citation('object',systemObject)]};
const systemDecision=validateFullDecision(a,makeFullPacket(a,[systemLaunch],profile,new Set(['specialist'])),
  outputFor(systemLaunch,systemFact),profile);
assert.equal(systemDecision.proof?.businessId,'server_complete_assembly');
assert.equal(systemDecision.proof?.phase,'announced');
const platformPlan='Orchid announced plans to develop the Orchid R12 Server. The planned system combines sockets and storage in an air-cooled enterprise platform.';
assert.equal(validateFullDecision(a,makeFullPacket(a,[platformPlan],profile,new Set(['specialist'])),outputFor(platformPlan,{
  subject:'Orchid',object:'Orchid R12 Server',object_type:'server platform',status:'planned',
  change:'Announced plans to develop the Orchid R12 Server.'
}),profile).proof?.phase,'planned');
const chip='Northline announced the Atlas processor for enterprise servers with a new core design.';
assert.notEqual(validateFullDecision(a,makeFullPacket(a,[chip],profile,new Set(['specialist'])),outputFor(chip,{
  subject:'Northline',object:'Atlas processor',object_type:'enterprise server'
}),profile).state,'eligible');

const serverOrder='北岭宣布旗下 Orion AI 伺服器已累積超過 6 億美元的客戶訂單。';
const evaluate=(article,text,fact,quote=text)=>validateFullDecision(article,
  makeFullPacket(article,[text],profile,new Set(['specialist'])),outputFor(quote,fact),profile);
const serverFields={subject:'北岭',object:'Orion',object_type:'AI server',kind:'procurement',status:'shipped',
  change:'客戶訂單超過 6 億美元',business_id:''};
const orderDecision=evaluate(a,serverOrder,serverFields);
assert.equal(orderDecision.proof?.businessId,'server_complete_assembly');
assert.equal(orderDecision.proof?.phase,'contracted');
const serverShipment='Northline began shipping its Orion AI server to customers this week.';
assert.equal(evaluate(a,serverShipment,{...serverFields,subject:'Northline',kind:'adoption_or_delivery',
  change:'Began shipping the Orion server.'}).proof?.phase,'shipped');
const possibleOrder='Northline announced its Orion AI server and expects to receive customer orders.';
assert.equal(evaluate(a,possibleOrder,{...serverFields,subject:'Northline',change:'Received orders.'}).reason,'procurement_not_supported');
assert.equal(evaluate(a,possibleOrder+' Northline began shipping the Nova AI server.',
  {...serverFields,subject:'Northline',kind:'adoption_or_delivery',change:'Began shipping the Orion server.'}).reason,'delivery_stage_unverified');
const componentOrder='Northline secured customer orders for its Orion AI server processor.';
assert.notEqual(evaluate(a,componentOrder,{...serverFields,subject:'Northline',change:'Secured customer orders.'}).state,'eligible');

const agreement='Photon IO signed a four-year agreement with a hyperscaler to supply 800G transceivers and laser diodes.';
const splitAmounts='The customer committed to minimum purchases of about $1.5 billion in 800G transceivers and about $700 million in laser diodes.';
const bundledOrder={subject:'Photon IO',object:'800G transceivers and laser diodes',object_type:'optical module',
  kind:'procurement',change:'Signed a supply agreement.',status:'contracted',business_id:''};
const combined=evaluate(a,agreement+' '+splitAmounts+' An unrelated contract was worth $3 billion.',bundledOrder,agreement);
assert.equal(combined.proof?.businessId,'optical_module');
assert.deepEqual(combined.proof.procurementItems.map(item=>[item.object,item.businessIds,item.amounts.map(m=>m.amount)]),[
  ['800G transceivers',['optical_module'],[1500000000]],['laser diodes',[],[700000000]]
]);
assert.equal(evaluate(a,agreement+' '+splitAmounts,{...bundledOrder,change:'Signed a $3 billion agreement.'},agreement).reason,'unverified_fact_quantity');
const sharedTotal=evaluate(a,agreement+' The customer committed to minimum purchases of $2.2 billion in 800G transceivers and laser diodes.',bundledOrder,agreement);
assert.deepEqual(sharedTotal.proof?.procurementItems.map(item=>item.amounts),[[],[]]);
const otherBuyer=evaluate(a,agreement+' A different buyer committed to minimum purchases of $900 million in 800G transceivers.',bundledOrder,agreement);
assert.deepEqual(otherBuyer.proof?.procurementItems.map(item=>item.amounts),[[],[]]);
const switched=evaluate(b,agreement, {...bundledOrder,object:'laser diodes and 800G transceivers'});
const approvedAgreement=approveArticle(a,combined,now);
const alternateAgreement=approveArticle(b,switched,now);
const snapshot=structuredClone(approvedAgreement);
assert.deepEqual(compareNewAdmission(alternateAgreement,[approvedAgreement],{items:[]}),{state:'duplicate',duplicateOf:a.sourceUrl});
assert.deepEqual(approvedAgreement,snapshot);
const draft='The regulator announced a draft rule still under negotiation which operators must meet to qualify for automotive connector subsidies.';
assert.notEqual(evaluate({...a,sourceCategory:'official'},draft,{subject:'The regulator',object:'operators',kind:'customer_compliance',
  recommendation:'observation',change:'operators must meet to qualify for automotive connector subsidies',status:'in_use'}).state,'eligible');

const facilityStart='Cedar broke ground on its Pacific One data center, a 12 MW facility designed for direct-to-chip cooling.';
const facilityFact={subject:'Cedar',object:'Pacific One',object_type:'data center facility',kind:'capacity_change',
  recommendation:'focus',status:'in_use',change:facilityStart};
assert.deepEqual(Object.fromEntries(Object.entries(validateFullDecision(a,
  makeFullPacket(a,[facilityStart],profile,new Set(['specialist'])),outputFor(facilityStart,facilityFact),profile).proof)
  .filter(([k])=>['tier','phase','businessId'].includes(k))),{tier:'observation',phase:'construction_started',businessId:''});
for (const weaker of [facilityStart.replace('broke ground','plans to break ground'),facilityStart.replace('designed for direct-to-chip cooling','beside a highway')]) {
  assert.notEqual(validateFullDecision(a,makeFullPacket(a,[weaker],profile,new Set(['specialist'])),
    outputFor(weaker,{...facilityFact,change:weaker}),profile).state,'eligible');
}

const earningsIntro='Ridge Automotive published its quarterly results for Q3 2026.';
const automotiveSegment='Ridge Automotive reported that automotive connector revenue increased 18% year over year in Q3 2026.';
const sectorFact={subject:'Ridge Automotive',object:'automotive connector',object_type:'automotive connector',
  kind:'operating_change',recommendation:'observation',change:'Automotive connector revenue increased 18% year over year.'};
const evaluateFinancial=(signal,intro=earningsIntro)=>validateFullDecision(a,
  makeFullPacket(a,[intro,signal],profile,new Set(['specialist'])),
  outputFor(signal,{...sectorFact,citations:[citation('subject',intro),citation('action',signal,'p2')]}),profile);
assert.equal(evaluateFinancial(automotiveSegment).proof?.tier,'observation');
assert.notEqual(evaluateFinancial(automotiveSegment.replace('Ridge Automotive','Other Corp')).state,'eligible');
assert.notEqual(evaluateFinancial(automotiveSegment.replace('automotive connector','total')).state,'eligible');
assert.notEqual(evaluateFinancial('Ridge Automotive featured its automotive connector in a marketing brochure.').state,'eligible');
assert.equal(validateFullDecision(a, makeFullPacket(a,[planned],profile,new Set()), outputFor(planned,{kind:'capacity_change'}), profile).event.stage, 'planned');
const opinion = {...a,sourceUrl:'https://example.com/opinions/connections'};
assert.equal(validateFullDecision(opinion, makeFullPacket(opinion,[guidance],profile,new Set()), outputFor(guidance,{subject:'The author',object:'coolant distribution units',kind:'engineering_result'}), profile).reason, 'technical_reference_without_new_milestone');
const forecastPacket = makeFullPacket(a,[forecast],profile,new Set());
const observed = validateFullDecision(a, forecastPacket, outputFor(forecast,{recommendation:'observation',
  subject:'Supply Monitor',object:'server DRAM',kind:'market_shift',business_id:'dram_memory'}), profile);
assert.equal(observed.state, 'eligible', JSON.stringify(observed));
assert.equal(observed.event.stage, 'planned');
assert.ok(supportsQuantities('More than 100 million yuan and about 20%', ['超亿元，约20％']));
assert.ok(supportsQuantities('250 million yuan', ['2.5亿元']));
assert.ok(!supportsQuantities('2.5 billion yuan', ['2.5亿元']));
assert.ok(!supportsQuantities('100 million yuan', ['超亿元']));
assert.ok(!supportsQuantities('20%', ['约20%']));
assert.ok(!supportsQuantities('20 months', ['20%']));
assert.ok(supportsQuantities('2.2 billion US dollars',['22 亿美元']));
assert.ok(supportsQuantities('a minimum guarantee of 2.2 billion U.S. dollars',['保底22亿美元']));
assert.ok(supportsQuantities('up to 2.2 billion US dollars',['最高22亿美元']));
assert.ok(!supportsQuantities('about 2.2 billion US dollars',['保底22亿美元']));
assert.ok(!supportsQuantities('at least 2.2 billion US dollars',['最高22亿美元']));
assert.ok(!supportsQuantities('2.2 billion US dollars',['22亿元人民币']));

const danubeDeal='丹河签下四年长期供货协议，合计保底22亿美元订单，供应800G光模块与激光二极管；客户远期需求预计超过100亿美元。';
const danubeFact={subject:'丹河',object:'800G光模块与激光二极管',kind:'procurement',object_type:'',business_id:'',
  change:'Signed a supply agreement with a minimum guarantee of 2.2 billion US dollars.',status:'contracted'};
assert.equal(evaluate(a,danubeDeal,danubeFact).proof?.phase,'contracted');
assert.equal(evaluate(a,danubeDeal,{...danubeFact,change:'An agreement worth more than 10 billion US dollars.'}).reason,'unverified_fact_quantity');
assert.equal(evaluate(a,danubeDeal,{...danubeFact,change:'800G光模块订单保底22亿美元。'}).reason,'unverified_fact_quantity');
assert.equal(evaluate(a,agreement+' '+splitAmounts,{...bundledOrder,change:'about $700 million in 800G transceivers.'},agreement).reason,'unverified_fact_quantity');
assert.equal(evaluate(a,agreement+' '+splitAmounts,{...bundledOrder,change:'about $1.5 billion in 800G transceivers.'},agreement).state,'eligible');

const companyDisclosure={...a,sourceCategory:'official'};
const signedPurchase='Ridge Automotive N.V. has entered into an agreement to acquire North Cable.';
const purchaseClosing='The completion of the transaction remains subject to customary closing conditions.';
const purchaseImpact='The acquisition expands design and validation of automotive wire harnesses for electric vehicles.';
const acquisition={kind:'operating_change',recommendation:'focus',subject:'Ridge Automotive',object:'North Cable',object_type:'',
  change:'Signed an agreement to acquire North Cable.',status:'in_use',business_id:'',
  citations:[citation('action',signedPurchase),citation('status',purchaseClosing,'p2'),citation('downstream',purchaseImpact,'p3')]};
const acquisitionDecision=validateFullDecision(companyDisclosure,makeFullPacket(companyDisclosure,[signedPurchase,purchaseClosing,purchaseImpact],profile,new Set(['specialist'])),
  outputFor(signedPurchase,acquisition),profile);
assert.equal(acquisitionDecision.proof?.tier,'observation');
assert.equal(acquisitionDecision.proof?.phase,'contracted');
assert.ok(acquisitionDecision.event.evidence.includes(purchaseClosing));
const localImpact='Ridge Automotive said the acquisition improves wire harness design.';
const quotedAgreement='岚河科技（Ridge）宣布已签署协议收购 North Cable。该交易尚待交割。';
const sourceAttribution='Ridge表示，此次收购扩展了电动汽车线束设计和验证能力。';
const mediaAcquisition={...acquisition,subject:'岚河科技',change:'已签署协议收购 North Cable。',citations:[citation('action',quotedAgreement.split('。')[0]+'。')]};
const assessAcquisition=paragraphs=>validateFullDecision(a,makeFullPacket(a,paragraphs,profile,new Set(['specialist'])),
  outputFor(quotedAgreement,mediaAcquisition),profile);
assert.equal(assessAcquisition([quotedAgreement,sourceAttribution]).proof?.citations.find(c=>c.role==='downstream')?.paragraph_id,'p2');
assert.notEqual(assessAcquisition([quotedAgreement,sourceAttribution.replace('Ridge','Other')]).state,'eligible');
assert.notEqual(assessAcquisition([quotedAgreement,localImpact,sourceAttribution]).state,'eligible');
assert.equal(evaluate(companyDisclosure,signedPurchase,{...acquisition,citations:[citation('action',signedPurchase)]}).reason,'operating_change_business_impact_unverified');
const proposed='Ridge Automotive plans to enter into an agreement to acquire North Cable.';
assert.notEqual(evaluate(companyDisclosure,proposed,{...acquisition,citations:[citation('action',proposed)]}).state,'eligible');
const nonBindingDeal='Ridge Automotive signed a non-binding agreement to acquire North Cable and expand development of automotive wire harnesses for electric vehicles.';
assert.notEqual(evaluate(companyDisclosure,nonBindingDeal,{...acquisition,citations:[citation('action',nonBindingDeal)]}).state,'eligible');

const frameworkAction='远岭与北美数据通信客户签订《战略合作协议》。';
const productForecast='协议约定，2027年度客户预计采购高速连接器相关产品，需求预测金额为5亿美元。';
const demandFact={subject:'远岭',object:'高速连接器相关产品',object_type:'高速连接器',kind:'procurement',status:'contracted',business_id:'',
  change:'已签协议，2027年度预计需求金额5亿美元。',citations:[citation('action',frameworkAction),citation('object',productForecast)]};
const demandPacket=makeFullPacket(a,[frameworkAction+productForecast],profile,new Set(['specialist']));
const confirmedDemand=validateFullDecision(a,demandPacket,outputFor(frameworkAction,demandFact),profile);
assert.equal(confirmedDemand.proof?.tier,'observation');
assert.equal(confirmedDemand.proof?.phase,'contracted');
assert.equal(confirmedDemand.proof?.demandForecast.amounts[0].amount,500000000);
assert.equal(validateFullDecision(a,demandPacket,outputFor(frameworkAction,{...demandFact,
  change:'签下5亿美元订单，预计明年开始交付。'}),profile).reason,'forecast_amount_overstated');
const secondAgreement=makeFullPacket(a,[frameworkAction+'另一家公司另行签署新的协议。'+productForecast],profile,new Set(['specialist']));
assert.equal(validateFullDecision(a,secondAgreement,outputFor(frameworkAction,demandFact),profile).reason,'missing_object_evidence');
const vagueEstimate='协议约定，2027年度客户预计采购高速连接器相关产品，具体规模未披露。';
const vaguePacket=makeFullPacket(a,[frameworkAction+vagueEstimate],profile,new Set(['specialist']));
assert.notEqual(validateFullDecision(a,vaguePacket,outputFor(frameworkAction,{...demandFact,change:'预计客户采购。',
  citations:[citation('action',frameworkAction),citation('object',vagueEstimate)]}),profile).state,'eligible');

const actualPivot='Ridge Automotive reassigned the Nova engineering team to expand automotive wire harness validation for electric vehicles.';
const pivot={...acquisition,object:'Nova',change:'Reassigned the Nova engineering team.',status:'shipped',citations:[citation('action',actualPivot)]};
assert.equal(evaluate(companyDisclosure,actualPivot,pivot).proof?.phase,'resources_reallocated');
assert.equal(evaluate(companyDisclosure,actualPivot,{...pivot,change:'Discontinued Nova.'}).reason,'operating_change_overstated');
for (const intention of [
  'Ridge Automotive plans to shift the Nova engineering team to expand automotive wire harness validation for electric vehicles.',
  'Ridge Automotive announced a renewed focus on Nova and its electric vehicle strategy.'
]) {
  assert.notEqual(evaluate(companyDisclosure,intention,{...pivot,citations:[citation('action',intention)]}).state,'eligible');
}
const study = 'Supply Monitor predicts that the server DRAM supply shortfall will reach approximately 20% in 2027.';
const finding = outputFor(study,{recommendation:'focus',subject:'Supply Monitor',object:'server DRAM',object_type:'memory',
  kind:'market_shift',business_id:'dram_memory',citations:[citation('value',study)]});
const studyPacket = makeFullPacket(a,[study],profile,new Set());
const checked = validateFullDecision(a,studyPacket,finding,profile);
assert.equal(checked.proof.tier,'observation');
const conditions = [
  ['Cirrus','cloud providers','retain data center server audit records',
    'Cirrus will require cloud providers to retain data center server audit records starting next quarter.', 'planned'],
  ['远川','汽车客户','提交车载控制器的可追溯记录',
    '远川现已生效的新规定要求汽车客户提交车载控制器的可追溯记录。', 'in_use'],
  ['Meridian','telecom operators','submit network switch audit records',
    'Meridian announced a new policy: telecom operators must submit network switch audit records.', 'announced'],
  ['Port Systems','data center customers','appoint a compliance officer',
    'Port Systems announced it will appoint a compliance officer to support data center customers.', null],
  ['Ridge','cloud providers','share data center server audit records',
    'Ridge announced cloud providers may voluntarily share data center server audit records.', null]
];
for (const [subject,object,change,quote,phase] of conditions) {
  const article = {...a,sourceCategory:'official'};
  const packet = makeFullPacket(article,[quote],profile,new Set(['specialist']));
  const result = validateFullDecision(article,packet,outputFor(quote,{
    subject,object,change,kind:'customer_compliance',business_id:'',object_type:'',status:'in_use'
  }),profile);
  if (phase) {
    assert.equal(result.proof?.tier,'observation',JSON.stringify(result));
    assert.equal(result.verified.phase,phase);
  } else assert.notEqual(result.state,'eligible');
}
const pressTitle='Cirrus introduces new compliance requirements for its cloud business';
const media=fixture('reported-compliance',pressTitle+' — industry reaction',{sourceCategory:'editorial'});
const official=fixture('original-disclosure',pressTitle,{
  sourceId:'issuer-release',sourceCategory:'official',bodyEvidence:[conditions[0][3]]
});
const corroborated=await runFullReview(review({
  fresh:[media],alternatives:[official],bodies:{[media.id]:['The cloud business announcement also discusses compliance hiring.']},
  request:async packet=>{
    assert.equal(packet.evidenceSource.url,official.sourceUrl);
    return {finishReason:'STOP',rawContent:JSON.stringify(outputFor(conditions[0][3],{
      subject:conditions[0][0],object:conditions[0][1],change:conditions[0][2],kind:'customer_compliance'
    }))};
  }
}));
assert.equal(corroborated.summary.approved,1);
assert.equal(corroborated.articles[0].homepageQualityReview.tier,'observation');
assert.equal(checked.proof.change,study);
const checkedSummary = approveArticle({...a,summary:'Supply Monitor estimates a 200% shortfall.',summaryEn:'Supply Monitor estimates a 200% shortfall.'},checked,now);
assert.equal(checkedSummary.summary,study);
assert.equal(checkedSummary.summaryEn,study);
const noPeriod = study.replace(' in 2027','');
assert.equal(validateFullDecision(a,makeFullPacket(a,[noPeriod],profile,new Set()),outputFor(noPeriod,{...finding.facts[0],
  change:noPeriod,citations:[citation('value',noPeriod)]}),profile).reason,'missing_market_time_scope');
const mixedFacts = validateFullDecision(a,prepared,{recommendation:'focus',facts:[
  {...outputFor(launch).facts[0],change:'Acme introduced the Delta on an investment of 2.5 billion yuan.'},
  ...outputFor(launch).facts
]},profile);
assert.equal(mixedFacts.state,'eligible');
assert.deepEqual(mixedFacts.factChecks.map(x=>x.reason),['unverified_fact_quantity',undefined]);
const unknownText = 'A newly commissioned plant will deliver the specified generation next quarter. The report identifies the opening, location and production schedule.';
assert.ok(makeFullPacket(a,[unknownText],profile,new Set(['specialist'])).packet);
assert.equal(makeFullPacket({...a,title:'Plant goes live'},[unknownText],profile,new Set()).reason, 'outside_business_scope');

const first = await runFullReview(review({fresh:[a,missing,ad],bodies:{a:[launch],ad:[launch]}}));
const published = first.articles.find(item=>item.id==='a');
assert.equal(published.showByDefault,true);
assert.equal(validFullApproval(published),true);
assert.equal(validFullApproval({...published,summary:'Changed'}),false);
assert.equal(first.store.fullIntake.missing.reason,'evidence_insufficient');
assert.equal(first.store.fullIntake.ad.state,'archive');
const second = await runFullReview(review({
  fresh:[b,c,ad],previous:first.articles,store:first.store,bodies:{b:[launch],c:[ship],ad:[launch]},
  request: async packet => ({finishReason:'STOP',rawContent:JSON.stringify(outputFor(packet.paragraphs[0].text,
    packet.candidateId==='c'?{kind:'adoption_or_delivery'}:{}))})
}));
assert.deepEqual(second.articles.find(item=>item.id==='a'),published);
assert.equal(second.store.fullIntake.b.state,'duplicate');
assert.equal(second.store.fullIntake.b.duplicateOf,a.sourceUrl);
assert.equal(second.store.fullIntake.c.state,'approved');
assert.equal(second.articles.find(item=>item.id==='c').homepageQualityReview.phase,'shipped');
assert.deepEqual(second.selected.map(x=>x.candidateId),['b','c']);
const retry = await runFullReview(review({fresh:[a,b],bodies:{a:[launch],b:[launch]},limit:1,
  request:async()=>({finishReason:'STOP',rawContent:'bad JSON'})
}));
assert.equal(retry.store.fullIntake.a.state,'retry');
assert.equal(retry.store.fullIntake.b.state,'budget');
assert.equal(retry.summary.completed,0);
const resumed = await runFullReview(review({store:retry.store,bodies:{a:[launch]},
  request:async()=>({finishReason:'STOP',rawContent:JSON.stringify(outputFor(launch))})
}));
assert.equal(resumed.articles.find(item=>item.id==='a').showByDefault,true);
const summaryRun = await runFullReview(review({fresh:[a],bodies:{a:{summary:launch,reason:'request_failed'}}}));
assert.equal(summaryRun.store.fullIntake.a.state,'approved');
assert.equal(summaryRun.sourceStats.specialist.sufficientSummary,1);
assert.equal(summaryRun.sourceStats.specialist.request_failed,1);
assert.equal(summaryRun.articles[0].homepageQualityReview.evidenceSource.kind,'summary');

const alternateRun = await runFullReview(review({fresh:[a],bodies:{a:{reason:'request_failed'}},
  alternatives:[{...a,sourceId:'official',sourceUrl:'https://official.example.com/release',bodyEvidence:[launch]}]}));
assert.equal(alternateRun.articles[0].homepageQualityReview.evidenceSource.url,'https://official.example.com/release');
assert.equal(alternateRun.sourceStats.specialist.alternateSource,1);
assert.equal(alternateRun.sourceStats.specialist.newApproved,1);

const filing = {...fixture('filing','Acme filed 8-K'),sourceId:'sec_edgar',topic:'8-K'};
const filingRun = await runFullReview(review({fresh:[filing],bodies:{filing:{reason:'index_only'}},
  resolveFiling:async()=>({kind:'filing',url:'https://www.sec.gov/release.htm',paragraphs:[launch]})}));
assert.equal(filingRun.sourceStats.sec_edgar.filingIndexesSeen,1);
assert.equal(filingRun.sourceStats.sec_edgar.index_only,0);
assert.equal(filingRun.articles[0].homepageQualityReview.evidenceSource.kind,'filing');

const coolingRun = await runFullReview(review({fresh:[filing],bodies:{filing:{reason:'index_only'}},
  resolveFiling:async()=>({reason:'request_failed',httpStatus:429,nextAttemptAt:'2026-11-30T09:00:00Z'})}));
assert.equal(coolingRun.store.fullIntake.filing.httpStatus,429);
assert.equal(coolingRun.sourceStats.sec_edgar.request_failed,1);
await runFullReview(review({fresh:[filing],store:coolingRun.store,resolveFiling:()=>assert.fail('Unexpected early retry')}));
const marked = launch.replace('Delta','Delta™');
assert.equal(validateFullDecision(a,makeFullPacket(a,[marked],profile,new Set()),outputFor(marked),profile).state,'eligible');
const cross = 'The maintenance team said routine checks continued.';
const wrongLink = validateFullDecision(a,makeFullPacket(a,[cross,launch],profile,new Set()),outputFor(cross,{
  citations:[citation('action',cross),citation('object',launch,'p2')]
}),profile);
assert.notEqual(wrongLink.state,'eligible');

const newRun = await runFullReview(review({fresh:[a,c],previous:[c],store:{fullIntake:{
  c:{state:'retry',url:'example.com/c',firstSeen:'2026-11-29T10:00:00Z',publishedAt:c.publishedAt,article:c}
}},limit:2,bodies:{a:{paragraphs:[launch],reason:'extraction_failed'},c:[ship]},
request:async(packet,_budget,_attempt,supplement)=>{
  assert.equal(packet.candidateId,'a');
  const response = supplement ? outputFor(launch) : outputFor(launch,{citations:[citation('action','not in the article')]});
  return {finishReason:'STOP',rawContent:JSON.stringify(response)};
}}));
assert.deepEqual(newRun.selected.map(x=>x.attemptKind),['initial','supplement']);
assert.equal(newRun.sourceStats.specialist.extraction_failed,0);
assert.equal(newRun.sourceStats.specialist.firstDiscovered,1);
assert.equal(newRun.sourceStats.specialist.newAdmitted,1);
assert.equal(newRun.sourceStats.specialist.firstDiscoveredApproved,1);
assert.equal(newRun.sourceStats.specialist.reviewDeferred,1);
assert.equal(newRun.summary.supplements,1);
assert.equal(newRun.usage.requests,2);

const issuer = {...a,companies:['Acme'],sourceId:'sec_edgar'};
const disclosure = ['Acme reports financial results for the quarter ended September 30.',
  'AI server revenue increased 29% year over year, with confirmed orders reaching $1 billion.'];
const disclosed = outputFor(disclosure[1],{recommendation:'observation',subject:'Acme',
  object:'AI server revenue',object_type:'server revenue',kind:'market_shift',business_id:'',
  citations:[citation('action',disclosure[1],'p2')]});
assert.equal(validateFullDecision(issuer,makeFullPacket(issuer,disclosure,profile,new Set(['sec_edgar']),
  {kind:'filing',url:'https://www.sec.gov/Archives/test'}),disclosed,profile).state,'eligible');
assert.equal(validateFullDecision(issuer,makeFullPacket(issuer,disclosure,profile,new Set(['sec_edgar'])),
  disclosed,profile).reason,'missing_subject_evidence');
const panel = 'Acme announced the Alpha remote power panel for rack-scale systems used in large data centers.';
const panelContext = 'The Alpha remote power panel is compatible with the rack-scale system, and can be installed upstream.';
const panelFact = outputFor(panel,{object:'Alpha remote power panel for rack-scale systems',
  object_type:'remote power panel',kind:'product_change',business_id:'ai_rack_scale_integration',
  citations:[citation('action',panel),citation('downstream',panelContext,'p2')]});
assert.equal(validateFullDecision(a,makeFullPacket(a,[panel,panelContext],profile,new Set(['specialist'])),
  panelFact,profile).reason,'object_business_unmapped');

const alternativeBody = {...a,sourceId:'reporting',sourceUrl:'https://example.org/translated',
  originalDisclosureUrl:a.sourceUrl,bodyEvidence:[launch]};
const referenced = await runFullReview(review({fresh:[a],alternatives:[alternativeBody],
  bodies:{a:{reason:'request_failed'}}}));
assert.equal(referenced.sourceStats.reporting.providedEventEvidence,1);
assert.equal(referenced.articles.find(item=>item.id==='a').homepageQualityReview.evidenceSource.url,alternativeBody.sourceUrl);
const secondAttribution = await runFullReview(review({fresh:[b],previous:referenced.articles,store:referenced.store,
  bodies:{b:{paragraphs:[launch],originalDisclosureUrl:a.sourceUrl}}}));
assert.equal(secondAttribution.sourceStats.specialist.newHistoricalDuplicates,1);
assert.equal(secondAttribution.store.fullIntake.b.state,'duplicate');
assert.deepEqual(secondAttribution.articles.find(item=>item.id==='a'),referenced.articles.find(item=>item.id==='a'));

const traditional = '甲公司今日宣布新款液冷冷板，面向高密度資料中心的機櫃。';
const traditionalArticle = {...a,title:'甲公司發布資料中心液冷冷板',originalLanguage:'zh'};
const traditionalReply = outputFor(traditional,{subject:'甲公司',object:'液冷冷板',object_type:'冷板',business_id:'cold_plate'});
assert.equal(validateFullDecision(traditionalArticle,makeFullPacket(traditionalArticle,[traditional],profile,new Set()),
  traditionalReply,profile).state,'eligible');
console.log('Full-text review regression checks passed.');
