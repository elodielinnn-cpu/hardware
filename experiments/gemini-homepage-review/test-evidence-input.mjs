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
