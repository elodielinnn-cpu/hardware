import { editorialFields, fullSchema } from './full-review.mjs';
import { evidenceSentences } from './evidence-binding.mjs';
import { createHash } from 'node:crypto';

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

export const maxBatchArticles=10;
export const batchReviewSchema={type:'object',additionalProperties:false,properties:{
  results:{type:'array',maxItems:maxBatchArticles,items:{
    ...compactReviewSchema,properties:{...compactReviewSchema.properties,article_id:{type:'string'}},
    required:[...compactReviewSchema.required,'article_id']
  }}
},required:['results']};

export function reviewResponseSchema(batch,editorial) {
  const schema=batch?batchReviewSchema:compactReviewSchema;
  if (!editorial) return schema;
  const review=batch?schema.properties.results.items:schema;
  const facts=review.properties.facts;
  const items={...facts.items,properties:{...facts.items.properties,...editorialFields},
    required:[...facts.items.required,...Object.keys(editorialFields)]};
  const updated={...review,properties:{...review.properties,facts:{...facts,items}}};
  return batch ? {...schema,properties:{results:{...schema.properties.results,items:updated}}} : updated;
}

export function compactBatch(packets) {
  const products=new Map();
  const articles=packets.map(packet=>{
    const {candidateId,products:options,paragraphs,...details}=compactPacket(packet);
    for (const product of options) products.set(product.id,product);
    return {...details,article_id:candidateId,product_ids:options.map(product=>product.id),
      paragraphs:paragraphs.map(p=>({...p,paragraph_id:`${candidateId}:${p.paragraph_id}`}))};
  });
  return {products:[...products.values()],articles};
}

export function parseBatchReview(raw,input,knownBusinessIds) {
  const valid=new Map();
  const invalid=new Map();
  const index=new Map(input.articles.map(a=>[a.article_id,a]));
  const seen=new Set();
  let unknown=0;
  const exactKeys=(row,allowed)=>row && typeof row==='object' && !Array.isArray(row)
    && Object.keys(row).length===allowed.length && allowed.every(key=>Object.hasOwn(row,key));
  let data;
  const shape={sha256:createHash('sha256').update(raw || '').digest('hex'),type:'invalid_json'};
  try { data=JSON.parse(raw); }
  catch { return {valid,invalid,unknown,shape,replyIssue:'invalid_json'}; }
  const type=value=>value===null?'null':Array.isArray(value)?'array':typeof value;
  shape.type=type(data);
  shape.resultsType=type(data?.results);
  const keys=shape.type==='object'?Object.keys(data):[];
  const knownKeys=['results','articles','items','reviews','data','article_id','facts','recommendation'];
  shape.keys=keys.filter(key=>knownKeys.includes(key));
  shape.otherKeys=keys.length-shape.keys.length;
  let rows=data?.results;
  if (!Array.isArray(rows)) {
    // Accept only an unambiguous alternate envelope with identifiers from this request.
    const identified=list=>Array.isArray(list) && list.length>0 && list.every(row=>index.has(row?.article_id));
    const wrappers=keys.filter(key=>identified(data[key]));
    if (identified(data)) { rows=data; shape.recovered='top_level_array'; }
    else if (wrappers.length===1) {
      rows=data[wrappers[0]];
      shape.recovered=shape.keys.includes(wrappers[0])?wrappers[0]:'other_array';
    } else if (index.has(data?.article_id)) { rows=[data]; shape.recovered='single_article_object'; }
    else return {valid,invalid,unknown,shape,replyIssue:'missing_results_array'};
  }
  for (const row of rows) {
    const id=row?.article_id;
    const packet=index.get(id);
    if (!packet) { unknown++; continue; }
    if (seen.has(id)) {
      valid.delete(id);
      invalid.set(id,'duplicate_article_id');
      continue;
    }
    seen.add(id);
    const output=hydrateReview(row,packet);
    if (!output || !exactKeys(row,batchReviewSchema.properties.results.items.required)
      || !row.facts.every(f=>exactKeys(f,[...fact.required,...Object.keys(editorialFields).filter(k=>Object.hasOwn(f,k))])
        && f.citations.every(c=>exactKeys(c,citation.required)))) {
      invalid.set(id,'invalid_structured_output');
      continue;
    }
    if (!output.facts.every((fact,i)=>fact.citations.length===row.facts[i].citations.length)) {
      const foreign=row.facts.some(f=>f.citations.some(c=>[...index.keys()]
        .some(other=>other!==id && c.paragraph_id.startsWith(other+':'))));
      invalid.set(id,foreign?'cross_article_citation':'invalid_article_citation');
      continue;
    }
    if (knownBusinessIds && output.facts.some(fact=>knownBusinessIds.has(fact.object.normalize('NFKC').trim().toLowerCase()))) {
      invalid.set(id,'business_id_in_object');
      continue;
    }
    for (const fact of output.facts) {
      for (const citation of fact.citations) citation.paragraph_id=citation.paragraph_id.slice(id.length+1);
    }
    const compactOutput={recommendation:row.recommendation,facts:row.facts.map(fact=>({...fact,
      citations:fact.citations.map(c=>({...c,paragraph_id:c.paragraph_id.slice(id.length+1)}))
    }))};
    valid.set(id,{output,compactOutput});
  }
  const replyIssue=!rows.length?'empty_results':!seen.size?'unmatched_article_ids':null;
  return {valid,invalid,unknown,shape,replyIssue};
}
