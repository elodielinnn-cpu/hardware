import { normalizeText } from '../news-filter-v3/business-profile.mjs';

export const entityText = value => normalizeText(String(value || '').replace(/[™®℠]/gu,''));
export const hasEntity = (text,value) => {
  const key = entityText(value);
  if (!key) return false;
  const haystack = entityText(text);
  if (/^[a-z\d]+$/u.test(key)) return haystack.split(/[^a-z\d]+/u).includes(key);
  return haystack.includes(key);
};

const segmenter = new Intl.Segmenter('en',{granularity:'sentence'});
const maskAbbreviations = text=>text
  .replace(/\b(?:co|inc|corp|ltd|plc|mr|mrs|ms|dr)\.(?=\s)/giu,value=>value.slice(0,-1)+'·')
  .replace(/\b(?:N\.V\.|S\.A\.|U\.S\.)(?=\s)/gu,value=>value.replaceAll('.','·'));
export function evidenceSentences(text) {
  return [...segmenter.segment(maskAbbreviations(text))]
    .map(part=>text.slice(part.index,part.index+part.segment.length).trim()).filter(Boolean);
}
export function citationSentence({context,quote}) {
  return evidenceSentences(context).find(sentence=>sentence.includes(quote)) || quote;
}

const bridges = [
  [/合作|\b(?:partnership|collaboration|agreement)\b/iu,/^(?:这份|该项|这一)(?:合作|协议)|^(?:the|this) (?:partnership|collaboration|agreement)\b/iu],
  [/项目|\bproject\b/iu,/^(?:该|这一)项目|^(?:the|this) project\b/iu],
  [/产品|\b(?:product|solution|system)\b/iu,/^(?:该|这一)(?:产品|方案|系统)|^(?:the|this) (?:product|solution|system)\b/iu],
  [/\bregion\b|区域/iu,/^(?:该|这一)区域|^(?:the|this) region\b/iu]
];

export function referencesAction(action,other) {
  const sameParagraph = action.paragraph_id===other.paragraph_id;
  if (sameParagraph && citationSentence(action)===citationSentence(other)) return true;
  const index = id => Number(id.slice(1));
  return (sameParagraph || index(other.paragraph_id)===index(action.paragraph_id)+1)
    && bridges.some(([anchor,continuation])=>anchor.test(citationSentence(action)) && continuation.test(other.quote));
}

export function signedAttribution(action,citation) {
  const personOrIssuer = /\b(?:said|stated|according to|chief executive|chief financial officer)\b|表示|称|首席执行官|首席财务官/iu;
  if (!personOrIssuer.test(citation.quote)) return false;
  if (action.paragraph_id===citation.paragraph_id) return citationSentence(action)===citationSentence(citation);
  return Number(citation.paragraph_id.slice(1))===Number(action.paragraph_id.slice(1))+1
    && /[”"]\s*$/u.test(action.context) && /^[—–-]/u.test(citation.quote);
}

export function issuerAttribution(packet,article,subject) {
  if (!['filing','filing_ir'].includes(packet.evidenceSource.kind)
    || !article.companies?.some(company=>hasEntity(subject,company))) return null;
  return packet.paragraphs.find(p=>hasEntity(p.text,subject)
    && /financial results|results of operations|registrant|quarter ended|\breports?\b/iu.test(p.text)) || null;
}
