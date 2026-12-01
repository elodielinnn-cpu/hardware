import { fullSchema } from './full-review.mjs';
import { evidenceSentences } from './evidence-binding.mjs';

const fact = fullSchema.properties.facts.items;
const originalCitation = fact.properties.citations.items;
const citation = {type:'object',additionalProperties:false,properties:{
  paragraph_id:originalCitation.properties.paragraph_id,role:originalCitation.properties.role,sentence:{type:'integer'}
},required:['paragraph_id','role','sentence']};

export const compactReviewSchema = {...fullSchema,additionalProperties:false,properties:{
  ...fullSchema.properties,facts:{type:'array',maxItems:2,items:{
    ...fact,additionalProperties:false,properties:{...fact.properties,citations:{type:'array',maxItems:5,items:citation}}
  }}
}};

export function compactPacket(packet,supplement) {
  return {...packet,paragraphs:packet.paragraphs.map(p=>({
    paragraph_id:p.paragraph_id,sentences:evidenceSentences(p.text)
  })),...(supplement?{supplement:{reason:supplement.reason,output:supplement.compactOutput}}:{})};
}

export function hydrateReview(data,packet) {
  if (!data || !compactReviewSchema.properties.recommendation.enum.includes(data.recommendation)
    || !Array.isArray(data.facts) || data.facts.length>2) return null;
  const indexed = new Map(packet.paragraphs.map(p=>[p.paragraph_id,p.sentences]));
  const roles = new Set(citation.properties.role.enum);
  if (data.facts.some(f=>!f || fact.required.some(k=>k!=='citations' && typeof f[k]!=='string')
    || !Array.isArray(f.citations) || f.citations.length>5
    || f.citations.some(c=>!c || typeof c.paragraph_id!=='string' || !roles.has(c.role) || !Number.isInteger(c.sentence)))) return null;
  return {recommendation:data.recommendation,facts:data.facts.map(f=>({...f,citations:f.citations.flatMap(c=>{
    const quote=indexed.get(c.paragraph_id)?.[c.sentence-1];
    return quote ? [{paragraph_id:c.paragraph_id,role:c.role,quote}] : [];
  })}))};
}
