import assert from 'node:assert/strict';
import { loadBusinessProfile } from '../news-filter-v3/business-profile.mjs';
import { evaluateArticleV3 } from '../news-filter-v3/news-filter-v3.mjs';
import { factStage, isObservation, isSponsored, toProgramEvent, validateFacts } from './compact-facts.mjs';
import { prepareBody, canonicalUrl, compareEvent } from './replay.mjs';

const profile = await loadBusinessProfile(new URL('../../config/luxshare-business-profile.json',import.meta.url));
const production = '高性能服务器产线现已建成并正式宣布投产，设计产能每年 20 万台。';
const future = '计划于 2027 年底建成下一条服务器产线并投产。';
const fact = {subject:'某制造商',object:'服务器产线',type:'capacity_change',quote:production,paragraph_id:'p1'};
const input = {paragraphs:[{paragraph_id:'p1',text:production}]};
const valid = validateFacts(input,{facts:[{...fact,value:'20 万台',date:'2030'}]});
assert.equal(valid.state,'ok');
assert.equal(valid.facts[0].value,'20 万台');
assert.equal(valid.facts[0].date,undefined);
assert.equal(validateFacts(input,{facts:[]}).state,'no_event');
assert.equal(validateFacts(input,{facts:[]},{truncated:true}).state,'insufficient_input');
assert.equal(validateFacts(input,{facts:[{...fact,paragraph_id:'p2'}]}).state,'invalid_response');
assert.equal(validateFacts(input,{}).state,'invalid_response');
assert.equal(validateFacts({paragraphs:[]},{}).state,'insufficient_input');

const event = toProgramEvent(fact,0,profile);
assert.equal(event.status,'in_production');
assert.equal(event.businessId,'server_complete_assembly');
assert.equal(toProgramEvent({...fact,quote:future},0,profile).status,'planned');
assert.equal(toProgramEvent({...fact,object:'消费级存储设备'},0,profile),null);
assert.equal(factStage({...fact,type:'product_change',quote:'The company launched its rack power system.'}),'announced');
assert.equal(factStage({...fact,type:'product_change',quote:'The company began shipping its first rack power system.'}),'shipped');
assert.equal(factStage({...fact,type:'engineering_result',quote:'The company will test the rack next year.'}),'planned');
assert.equal(factStage({...fact,type:'engineering_result',quote:'Tests showed that liquid cooling reduced power consumption.'}),'not_applicable');
assert.equal(isSponsored('Sponsored: Cooling analysis'),true);

const article = {sourceId:'fixture',title:'Manufacturing site update',publishedAt:'2026-11-26',bodyEvidence:[production,future]};
const control = evaluateArticleV3(article,profile);
const enhanced = evaluateArticleV3(article,profile,{supplementalEvents:[event]});
assert.ok(enhanced.auditTrail.find(s=>s.step==='event_candidates').candidates
  .some(c=>c.id===event.id && c.evidence===production));
assert.ok(!control.auditTrail.find(s=>s.step==='event_candidates').candidates.some(c=>c.id===event.id));


const cut = prepareBody(['17:20 by Tester menu ( 12 )',production,'More text'],production.length+3);
assert.deepEqual(cut.range.removed,[1]);
assert.equal(cut.paragraphs[1].text,'Mor');
assert.equal(canonicalUrl('https://www.example.com/a/?utm_source=feed&edition=2#x'),'example.com/a?edition=2');
const card = {url:'https://example.com/a',selected:event};
assert.equal(compareEvent({...card,url:'https://example.com/b',oldDuplicateOf:card.url},card),'prior_duplicate_record');
assert.equal(compareEvent({...card,selected:{...event,status:'shipped'}},card),'');
const forecast = {verbatimFact:{subject:'Named operator',type:'operating_change',quote:'The operator lowered its capital expenditure guidance.'},relation:'adjacent'};
assert.equal(isObservation(forecast),true);
assert.equal(isObservation({...forecast,relation:'direct'}),false);
console.log('Compact fact, evidence, stage, admission and deduplication checks passed');
