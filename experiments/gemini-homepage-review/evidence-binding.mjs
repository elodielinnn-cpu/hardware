import { normalizeText } from '../news-filter-v3/business-profile.mjs';

export const entityText = value => normalizeText(String(value || '').replace(/[™®℠]/gu,''));
function withoutExpandedAcronyms(text) {
  return String(text || '').replace(/([\p{L}\d -]+)\s*\(([A-Z]{2,8})\)/gu,(match,phrase,abbr)=>{
    const words=phrase.trim().split(/[ -]+/u).slice(-abbr.length);
    return words.map(word=>word[0]).join('').toUpperCase()===abbr ? phrase.trimEnd() : match;
  });
}
export const hasEntity = (text,value) => {
  const key = entityText(value);
  if (!key) return false;
  const haystack = entityText(text);
  if (/^[a-z\d]+$/u.test(key)) return haystack.split(/[^a-z\d]+/u).includes(key);
  return haystack.includes(key) || entityText(withoutExpandedAcronyms(text)).includes(key);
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
  [/合作|协议|\b(?:partnership|collaboration|agreement)\b/iu,/^(?:(?:这份|该项?|这一)(?:合作|协议)|协议(?:约定|规定))|^(?:the|this) (?:partnership|collaboration|agreement)\b/iu],
  [/收购|\bacquir\w+|\bacquisition\b/iu,/^(?:[\p{L}\d .-]{1,26}(?:表示|称)[，,]\s*)?(?:本次|此次|该项)收购|^(?:the|this) acquisition\b/iu],
  [/项目|\bproject\b/iu,/^(?:该|这一)项目|^(?:the|this) project\b/iu],
  [/产品|\b(?:product|solution|system)\b/iu,/^(?:该|这一)(?:产品|方案|系统)|^(?:the|this) (?:product|solution|system)\b/iu],
  [/\bregion\b|区域/iu,/^(?:该|这一)区域|^(?:the|this) region\b/iu]
];

export function followingSentences(action,paragraphs) {
  const number=Number(action.paragraph_id.slice(1));
  const sentences=evidenceSentences(action.context);
  const next=paragraphs.find(p=>p.paragraph_id==='p'+(number+1));
  const index=sentences.indexOf(citationSentence(action));
  const result=index>=0 && sentences[index+1] ? [{...action,quote:sentences[index+1]}] : [];
  if (next) result.push({paragraph_id:next.paragraph_id,context:next.text,quote:evidenceSentences(next.text)[0] || ''});
  return result;
}

export function referencesAction(action,other) {
  const sameParagraph = action.paragraph_id===other.paragraph_id;
  const previous=citationSentence(action), following=citationSentence(other);
  if (sameParagraph && previous===following) return true;
  const index = id => Number(id.slice(1));
  const sentences=evidenceSentences(action.context);
  const priorIndex=sentences.indexOf(previous);
  const direct=sameParagraph ? priorIndex>=0 && sentences[priorIndex+1]===following
    : index(other.paragraph_id)===index(action.paragraph_id)+1 && evidenceSentences(other.context)[0]===following;
  const speaker=following.match(/^([\p{L}\d .-]{1,26})(?:表示|称)[，,]\s*(?:本次|此次|该项)收购/u)?.[1];
  if (speaker && !hasEntity(previous,speaker)) return false;
  if (!sameParagraph && sentences.slice(priorIndex+1).some(sentence=>/\banother (?:deal|agreement|acquisition)\b|(?:另一份|另一项)(?:协议|收购)|另行签署/iu.test(sentence))) return false;
  return direct && bridges.some(([anchor,continuation])=>anchor.test(previous) && continuation.test(following));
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
