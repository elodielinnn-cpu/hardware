import assert from 'node:assert/strict';
import { checkJudgment, dedupeShadow } from './model-final.mjs';

const now=new Date('2026-12-10T04:12:00Z');
const article={id:'new',publishedAt:'2026-12-09',sourceUrl:'https://wire.example/new',title:'New cable line'};
const text='Acme signed a framework agreement to develop NPO connectors. Demand remains an estimate.';
const prepared={hash:'fixture',packet:{paragraphs:[{paragraph_id:'p1',text}],evidenceSource:{url:article.sourceUrl}}};
const event={subject:'Acme',object:'NPO connectors',kind:'collaboration',change:'Signed a framework agreement',
  status:'contracted',citations:[{paragraph_id:'p1',quote:text}]};
const check=(judgment,options={})=>checkJudgment({article,prepared,judgment,now,...options});
const ready=check({tier:'focus',event});
assert.equal(ready.state,'ready_for_dedupe');
assert.equal(check({tier:'focus',event:{...event,citations:[{paragraph_id:'p2',quote:text}]}}).reason,'citation_unlocatable');
assert.equal(check({tier:'focus',event},{prepared:null}).reason,'original_input_unavailable');
assert.equal(check({tier:'focus',event:{...event,event_date:'2026-02-30'}}).reason,'invalid_event_date');
assert.equal(check({tier:'focus',event},{article:{...article,publishedAt:'2026-11-10'}}).reason,'publication_date_outside_window');
assert.equal(check({tier:'archive',reason:'stated volume is a forecast'}).state,'archive');
const historical={...ready.candidate,id:'old',sourceUrl:'https://wire.example/old'};
const saved=structuredClone(historical);
assert.equal(dedupeShadow([ready],[historical],{items:[]})[0].dedupe.state,'duplicate');
assert.deepEqual(historical,saved);
assert.deepEqual(dedupeShadow([ready,ready],[],{items:[]}).map(x=>x.dedupe.state),['approved','duplicate']);
