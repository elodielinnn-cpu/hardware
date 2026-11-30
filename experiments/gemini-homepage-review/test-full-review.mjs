import assert from 'node:assert/strict';
import { loadBusinessProfile } from '../news-filter-v3/business-profile.mjs';
import { makeFullPacket, validateFullDecision, validFullApproval } from './full-review.mjs';
import { runFullReview } from './full-run.mjs';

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
const forecast = 'Analysts at Supply Monitor forecast contract prices for server DRAM may decline as new supply reaches cloud customers.';
const outputFor = (quote, overrides = {}) => ({
  recommendation: 'focus', subject: 'Acme', object: 'Delta', kind: 'product_change',
  change: quote, business_id: 'coolant_distribution_unit', evidence: quote,
  business_evidence: quote, phase_evidence: quote, event_date: '', ...overrides
});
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
assert.equal(validateFullDecision(a, prepared, outputFor(launch, {evidence:'A fabricated quote about shipping'}), profile).reason, 'missing_bound_evidence');
assert.equal(validateFullDecision(a, prepared, outputFor(launch, {business_id:'made_up'}), profile).reason, 'unsupported_business_id');
assert.equal(validateFullDecision(a, prepared, outputFor(launch, {phase_evidence:ship}), profile).reason, 'missing_bound_evidence');
assert.equal(validateFullDecision(a, makeFullPacket(a,[planned],profile,new Set()), outputFor(planned,{kind:'capacity_change'}), profile).event.stage, 'planned');
const opinion = {...a,sourceUrl:'https://example.com/opinions/connections'};
assert.equal(validateFullDecision(opinion, makeFullPacket(opinion,[guidance],profile,new Set()), outputFor(guidance,{kind:'engineering_result'}), profile).reason, 'technical_reference_without_new_milestone');
const forecastPacket = makeFullPacket(a,[forecast],profile,new Set());
const observed = validateFullDecision(a, forecastPacket, outputFor(forecast,{recommendation:'observation',
  subject:'Supply Monitor',object:'server DRAM',kind:'market_shift',business_id:'dram_memory'}), profile);
assert.equal(observed.state, 'eligible', JSON.stringify(observed));
assert.equal(observed.event.stage, 'planned');
const unknownText = 'A newly commissioned plant will deliver the specified generation next quarter. The report identifies the opening, location and production schedule.';
assert.ok(makeFullPacket(a,[unknownText],profile,new Set(['specialist'])).packet);
assert.equal(makeFullPacket({...a,title:'Plant goes live'},[unknownText],profile,new Set()).reason, 'outside_business_scope');

const first = await runFullReview(review({fresh:[a,missing,ad],bodies:{a:[launch],ad:[launch]}}));
const published = first.articles.find(item=>item.id==='a');
assert.equal(published.showByDefault,true);
assert.equal(validFullApproval(published),true);
assert.equal(validFullApproval({...published,summary:'Changed'}),false);
assert.equal(first.store.fullIntake.missing.reason,'body_unavailable');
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
console.log('Full-text review regression checks passed.');
