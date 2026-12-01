import { clean } from '../news-screening/extract.mjs';
import { canonicalNewsTitle } from '../news-filter-v3/news-filter-v3.mjs';
import { normalizeText } from '../news-filter-v3/business-profile.mjs';

export function publicSummary(title,text) {
  const summary = clean(text || '');
  const lead = normalizeText(summary);
  const headline = normalizeText(title);
  if (!lead || lead===headline || headline.includes(lead)
    || /read more|continue reading|阅读全文|来源未提供足够|source did not provide enough/iu.test(summary)
    || /(?:\.{3}|…)$/u.test(summary)) return '';
  return summary;
}

export function inputFailure(error,attempted) {
  if (/^(?:403|429|514)\b/u.test(error || '')) return 'request_failed';
  if (error) return 'request_failed';
  return attempted ? 'extraction_failed' : 'evidence_insufficient';
}

function filingLink(value) {
  try {
    const url = new URL(value);
    return url.origin==='https://www.sec.gov'
      && /^\/Archives\/edgar\/data\/\d+\/\d{18}\/[\w.-]+\.html?$/iu.test(url.pathname)
      && !url.search && !url.hash ? url : null;
  } catch { return null; }
}

function filingTableRows(html) {
  return [...html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/giu)].flatMap(([,table])=>{
    const cells = [...table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/giu)].map(([,row])=>
      [...row.matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/giu)].map(([,cell])=>clean(cell)).filter(Boolean));
    const headerIndex = cells.findIndex(row=>row.some(cell=>/quarter|year ended|months ended|guidance|fiscal/iu.test(cell)));
    if (headerIndex<0) return [];
    const header = cells[headerIndex].join(' | ');
    return cells.slice(headerIndex+1).filter(row=>row.some(cell=>/\d/u.test(cell))
      && /server|data center|infrastructure|backlog|capital expenditure|order|guidance/iu.test(row[0] || ''))
      .map(row=>header+' || '+row.join(' | ')).slice(0,12);
  });
}

function filingParagraphs(html) {
  const prose = html.replace(/<(?:script|style|ix:header|table)\b[^>]*>[\s\S]*?<\/(?:script|style|ix:header|table)>/giu,' ');
  const paragraphs = prose.split(/<\/(?:div|p|li)>/iu).map(clean).filter(p=>p.length>=65)
    .filter(p=>!/^\s*(?:check the appropriate box|securities registered pursuant|indicate by check mark)\b/iu.test(p));
  const tables = filingTableRows(html);
  return [...new Set([...paragraphs.slice(0,5),...tables,...paragraphs.slice(5)])];
}

export async function fetchFilingEvidence(article,fetchImpl,now) {
  const primary = filingLink(article.sourceUrl);
  if (!primary || !['8-K','10-Q','10-K'].includes(article.topic)) return {reason:'index_only'};
  const read = async url => {
    if (!filingLink(url)) return '';
    const response = await fetchImpl(url,{headers:{'User-Agent':'HardwareRadar news reader contact elodie@example.com',
      Accept:'text/html'},redirect:'error',signal:AbortSignal.timeout(12000)});
    if (!response.ok) throw new Error(String(response.status));
    return response.text();
  };
  const failed = error => ({reason:'request_failed',httpStatus:Number(error.message)||null,
    nextAttemptAt:new Date(now.getTime()+([401,403].includes(Number(error.message))?24:6)*3600000).toISOString()});
  let html;
  try { html = await read(primary.href); } catch (error) { return failed(error); }
  const paragraphs = filingParagraphs(html);
  if (article.topic==='8-K' && /results of operations|\bitem\s*2\.02\b/iu.test(clean(html))) {
    const accession = primary.pathname.split('/').at(-2).replace(/^(\d{10})(\d{2})(\d{6})$/u,'$1-$2-$3');
    try {
      const index = await read(new URL(accession+'-index.html',primary).href);
      const row = [...index.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/giu)].find(m=>/\bEX-99(?:\.1\b|\s*<)/iu.test(m[1]));
      const href = row?.[1].match(/href="([^"]+\.html?)"/iu)?.[1];
      const exhibit = href ? new URL(href,primary) : null;
      if (exhibit && exhibit.pathname.startsWith(primary.pathname.slice(0,primary.pathname.lastIndexOf('/')+1))) {
        const body = filingParagraphs(await read(exhibit.href));
        if (body.join(' ').length>=250) return {kind:'filing',url:exhibit.href,paragraphs:body};
      }
    } catch (error) {
      return failed(error);
    }
  }
  if (paragraphs.join(' ').length<250) return {reason:'extraction_failed'};
  // Preserve SEC wording and favor the sections where management discusses business changes.
  const meaningful = paragraphs.filter(p=>/results of operations|capital expenditures?|guidance|net sales|orders?|supply|data centers?|servers?|manufactur|operating results/iu.test(p));
  return {kind:'filing',url:primary.href,paragraphs:meaningful.length?meaningful:paragraphs};
}

export function matchingAlternative(article,available) {
  const title = normalizeText(canonicalNewsTitle(article.title));
  if (title.length<30) return null;
  return (available.get(title)||[]).find(other=>other.sourceId!==article.sourceId
    && Math.abs(Date.parse(other.publishedAt)-Date.parse(article.publishedAt))<=2*86400000) || null;
}

export function addAlternative(index,article) {
  const title = normalizeText(canonicalNewsTitle(article.title));
  const entries = index.get(title)||[];
  entries.push(article);
  index.set(title,entries);
}
