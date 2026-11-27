import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { requestProvider } from '../cloud-homepage-review-ab/providers.mjs';
import { loadBusinessProfile, matchBusinessProfile } from '../news-filter-v3/business-profile.mjs';
import { evaluateArticleV3 } from '../news-filter-v3/news-filter-v3.mjs';
import { hideDuplicateHomepageBodies } from '../news-filter-v3/body-dedupe.mjs';
import { isConsumerStory } from '../news-screening/scope.mjs';
import { prepareBody, canonicalUrl, incumbentFact, compareEvent } from './replay.mjs';
import { inWindow } from './rules.mjs';
import { validateFacts, toProgramEvent, isObservation, isSponsored, responseSchema } from './compact-facts.mjs';

const VERSION = 'news-event-compact-v3';

const [dataPath, queuePath, outputPath, priorPath] = process.argv.slice(2);
if (!outputPath) throw new Error('Usage: node run.mjs SNAPSHOT.js QUEUE.json REPORT.json [PRIOR_REPORT.json]');
const read = file => fs.readFile(file,'utf8');
const [data, queue, profile, promptText, providers, prior] = await Promise.all([
  read(dataPath), read(queuePath).then(JSON.parse),
  loadBusinessProfile(new URL('../../config/luxshare-business-profile.json',import.meta.url)),
  read(new URL('./prompt.txt',import.meta.url)),
  read(new URL('../cloud-homepage-review-ab/providers.json',import.meta.url)).then(JSON.parse),
  priorPath ? read(priorPath).then(JSON.parse) : null
]);
const { articles, metadata } = new vm.Script(data + '\n({articles:radarGeneratedArticles,metadata:radarGenerationMetadata})')
  .runInNewContext(Object.create(null));
if (metadata.filterMode !== 'v3' || metadata.homepageReviewMode !== 'required'
  || articles.length !== metadata.articleCount || !Array.isArray(queue.items)) {
  throw new Error('Expected a published V3 snapshot with reviewed decisions and its collection queue');
}
if (process.env.NEWS_SHADOW_REVIEW_REPORT) {
  const review = JSON.parse(await read(process.env.NEWS_SHADOW_REVIEW_REPORT));
  if (review.sourceGeneration?.generatedAt !== metadata.generatedAt
    || review.sourceGeneration?.codeVersion !== metadata.codeVersion) {
    throw new Error('The selected published snapshot and Actions artifact came from different runs');
  }
}
const asOf = metadata.generatedAt.slice(0,10);
const mode = process.env.NEWS_SHADOW_MODE || 'queue';
if (!['fixed','queue'].includes(mode)) throw new Error('Expected fixed or queue replay mode');
const fixtureCases = JSON.parse(await read(new URL('./fixed-cases.json',import.meta.url)));
const fixedCases = new Map(fixtureCases.map(entry=>[entry.id,entry]));
const frozenTime = '2026-11-27T10:27:00+08:00';
if (mode === 'fixed' && metadata.generatedAt !== frozenTime) throw new Error('Fixed mode requires the archived November 27 input');
if (mode === 'queue' && process.env.GITHUB_ACTIONS && asOf <= frozenTime.slice(0,10)) {
  throw new Error('Queue mode requires a later snapshot for the holdout');
}
const prompt = promptText;
const queueIndex = new Map(queue.items.map(item => [item.candidateId,item]));
const sources = new Map();
const oldIds = new Set(articles.map(a=>a.id));
for (const a of articles) sources.set(a.v3Audit?.candidateId || a.id,a);
for (const item of queue.items) {
  if (!sources.has(item.candidateId) && (item.articleSnapshot || (mode === 'fixed' && fixedCases.has(item.candidateId)))) {
    sources.set(item.candidateId,item.articleSnapshot || {...item, sourceUrl:item.url});
  }
}
const sameRules = prior?.version === VERSION && prior?.profileHash === profile.profileHash;
const incumbents = new Map((sameRules ? prior.rows : [])
  .filter(r => ['focus','observation'].includes(r.withObservation)).map(r => [r.id,r]));
const candidates = [];
const cache = new Map((prior?.factsCache || []).map(entry => [entry.hash,entry.facts]));
const factsCache = new Map(cache);
for (const [id,a] of sources) {
  if (!inWindow(a.publishedAt,asOf) || (!oldIds.has(a.id) && isConsumerStory(a))) continue;
  const snapshot = queueIndex.get(id)?.articleSnapshot;
  const existing = a.bodyEvidence || (snapshot?.id === a.id && snapshot.sourceUrl === a.sourceUrl ? snapshot.bodyEvidence : []);
  const {paragraphs,range} = prepareBody(existing);
  const input = {title:a.title,paragraphs};
  const frozenArticle = {id:a.id,title:a.title,sourceId:a.sourceId,url:a.sourceUrl,
    publishedAt:a.publishedAt,bodyEvidence:paragraphs.map(p=>p.text)};
  const inTrial = mode==='fixed' ? fixedCases.has(id) : a.publishedAt?.slice(0,10)>frozenTime.slice(0,10)
    && !fixedCases.has(id);
  const legacy = inTrial && paragraphs.length && !isSponsored(a.title) ? evaluateArticleV3(frozenArticle,profile) : null;
  const matches = matchBusinessProfile({title:a.title,bodyEvidence:frozenArticle.bodyEvidence},profile);
  const mapped = [...matches.articleSubjects,...matches.relatedLuxshareProducts];
  const relevant = mapped.some(m=>['direct','upstream','adjacent'].includes(m.relationshipLevel));
  const oldEvent = legacy?.unifiedTagging?.mainEvent;
  const existingFact = oldEvent?.evidence && toProgramEvent({
    subject:oldEvent.actor || '',object:oldEvent.object || '',quote:oldEvent.evidence,
    type:({investment:'capacity_change',product:'product_change',order:'adoption_or_delivery',
      operations:'operating_change',risk:'policy_or_supply_risk'})[oldEvent.eventType] || 'engineering_result'
  },0,profile);
  const gate = legacy?.decisionGate;
  const conflict = relevant && existingFact && (
    (gate==='business_relevance' && existingFact.relation==='direct')
    || (gate==='management_priority' && existingFact.businessId
      && ['validated','in_use','shipped','in_production','planned'].includes(existingFact.status))
    || gate==='event_extraction' || (gate==='event_stage' && existingFact.status!=='unknown')
  );
  const group = isSponsored(a.title) || legacy?.retained === false ? 'excluded_content'
    : legacy?.defaultVisible ? 'program_admitted'
      : relevant && !oldEvent?.evidence ? 'missing_fact' : conflict ? 'evidence_conflict' : 'other';
  const hash = createHash('sha256').update(JSON.stringify({id,version:VERSION,prompt,model:providers.gemini.modelId,
    profile:profile.profileHash,input:{title:input.title,paragraphs}})).digest('hex');
  candidates.push({id,a,input,group,hash,legacy,frozenArticle,inTrial,facts:paragraphs.length ? cache.get(hash) : undefined,
    range, bodyTruncated:range.truncated, attempts:0});
}
candidates.sort((a,b)=>String(b.a.publishedAt).localeCompare(String(a.a.publishedAt)) || a.id.localeCompare(b.id));
const normalEligible = candidates.filter(c=>c.inTrial && !c.facts && c.input.paragraphs.length
  && ['missing_fact','evidence_conflict'].includes(c.group));
const selected = mode === 'fixed'
  ? fixtureCases.map(fixture=>candidates.find(c=>c.id===fixture.id))
    .filter(c=>c?.input.paragraphs.length && !c.facts && !isSponsored(c.a.title))
  : ['missing_fact','evidence_conflict'].flatMap(group=>normalEligible.filter(c=>c.group===group).slice(0,5));
if (mode === 'queue') selected.push(...normalEligible.filter(c=>!selected.includes(c)).slice(0,10-selected.length));
const selectedIds = new Set(selected.map(c=>c.id));
const apiKey = process.env.GEMINI_API_KEY;
if (process.env.GITHUB_ACTIONS && !apiKey) throw new Error('The shadow workflow requires its existing GEMINI_API_KEY secret');
const budget = {requests:12,inputTokens:mode==='fixed' ? 70000 : 50000,outputTokens:mode==='fixed' ? 12000 : 3000};
let requests = 0, inputTokens = 0, outputTokens = 0, completedRequests = 0;
const repairPrompt = prompt + '\nYour previous response failed JSON, required-field or source-quote validation. Re-read the numbered paragraphs and correct the JSON once. Use only quotes present in the stated paragraph.';
const failures = [];
const sentInputs = [];
let stopReason = null;
async function attempt(c, repair) {
  const systemPrompt = repair ? repairPrompt : prompt;
  const estimated = JSON.stringify(c.input).length + systemPrompt.length;
  if (!apiKey || stopReason || requests >= budget.requests || inputTokens + estimated > budget.inputTokens
    || budget.outputTokens - outputTokens < 300) return false;
  if (requests) await new Promise(resolve=>setTimeout(resolve,6100));
  requests += 1;
  c.attempts += 1;
  c.formatRetryDeferred = false;
  sentInputs.push({id:c.id, attempt:c.attempts, repair, systemPrompt:repair ? 'repair' : 'initial',
    range:c.range,input:c.input});
  const response = await requestProvider({provider:'gemini',providerConfig:providers.gemini,
    systemPrompt,schema:responseSchema,candidate:c.input,apiKey,fetchImpl:fetch,timeoutMs:45000,maxRetries:0,
    maxOutputTokens:Math.min(mode==='fixed' ? 950 : 850,budget.outputTokens-outputTokens)});
  inputTokens += response.usage?.inputTokens || 0;
  outputTokens += response.usage?.outputTokens || 0;
  if (response.error) {
    failures.push({id:c.id,attempt:c.attempts,reason:response.error.type,httpStatus:response.error.status ?? null,
      message:response.error.message?.replaceAll(apiKey,'[redacted]').slice(0,300)});
    if ([400,401,403,404,429].includes(response.error.status)) stopReason = 'provider_rejected_request';
    return false;
  }
  let facts;
  if (response.finishReason === 'STOP') {
    try { facts = JSON.parse(response.rawContent); } catch {}
  }
  const extraction = validateFacts(c.input,facts,{truncated:c.bodyTruncated});
  c.extraction = extraction;
  if (extraction.state !== 'invalid_response') {
    c.facts = facts;
    completedRequests += 1;
    return false;
  }
  failures.push({id:c.id,attempt:c.attempts,reason:response.finishReason !== 'STOP' ? response.finishReason
    : facts ? 'invalid_fields_or_quotes' : 'invalid_json',rejected:extraction.rejected.map(item=>item.reason)});
  c.formatRetryDeferred = !repair;
  return !repair;
}
const retry = [];
for (const c of selected) if (await attempt(c,false)) retry.push(c);
for (const c of retry) await attempt(c,true);
const rows = candidates.map(c => {
  const extraction = c.extraction || validateFacts(c.input,c.facts,
    {truncated:c.bodyTruncated,attempted:Boolean(c.facts)});
  const legacy = c.legacy;
  const supplements = extraction.facts.map((fact,i)=>toProgramEvent(fact,i,profile)).filter(Boolean);
  const enhanced = supplements.length && legacy && legacy.retained !== false
    ? evaluateArticleV3(c.frozenArticle,profile,{supplementalEvents:supplements}) : legacy;
  const supplementalMain = enhanced?.unifiedTagging?.mainEvent;
  const observation = !enhanced?.defaultVisible && !isSponsored(c.a.title)
    ? supplements.find(isObservation) : null;
  const old = oldIds.has(c.a.id) && c.a.showByDefault === true;
  const oldFact = old ? incumbentFact(c.a) : null;
  const assessed = extraction.state==='ok' || extraction.state==='no_event';
  if (c.facts && assessed) factsCache.set(c.hash,c.facts);
  const legacyMain = legacy?.unifiedTagging?.mainEvent;
  const programFact = legacyMain ? {subject:legacyMain.actor,object:legacyMain.object,
    status:({published:'announced',validation:'validated',initial_use:'in_use'})[legacyMain.stage] || legacyMain.stage,
    action:legacyMain.eventType,evidence:{change:{quote:legacyMain.evidence}}} : null;
  const selectedFact = supplementalMain?.supplemental ? {...supplementalMain,
    evidence:{change:{quote:supplementalMain.evidence,paragraph_id:supplementalMain.verbatimFact.paragraph_id}}}
    : programFact;
  const tier = isSponsored(c.a.title) ? 'archive' : enhanced?.defaultVisible ? 'focus'
    : observation ? 'observation' : extraction.state==='invalid_response' ? 'needs_extraction'
      : extraction.state==='insufficient_input' ? 'needs_evidence' : 'archive';
  const rule = isSponsored(c.a.title) ? 'sponsored' : tier==='observation' ? 'mapped_industry_signal'
    : enhanced?.decisionGate || enhanced?.exclusionReason || extraction.state || 'not_sent';
  const decision = {tier,rule,selected:observation ? {...observation,
    evidence:{change:{quote:observation.evidence,paragraph_id:observation.verbatimFact.paragraph_id}}} : selectedFact,
    facts:extraction.facts,supplements,
    eventDecisions:enhanced?.auditTrail?.find(step=>step.step==='event_candidates')?.candidates || []};
  const row = { id:c.id, title:c.a.title, url:c.a.sourceUrl, publishedAt:c.a.publishedAt,
    sourceId:c.a.sourceId, sourceCategory:c.a.sourceCategory, group:c.group, bodyTruncated:c.bodyTruncated,
    old, oldFact, programFact, inTrial:c.inTrial, programVisible:Boolean(legacy?.defaultVisible), oldReplayVisible:legacy?.defaultVisible ?? null,
    oldReplayGate:legacy?.decisionGate || legacy?.exclusionReason || '',
    oldReplayEvidence:legacy?.unifiedTagging?.mainEvent?.evidence || '',
    oldDuplicateOf:c.a.v3Audit?.homepageDuplicateOf || '', baselineKnown:oldIds.has(c.a.id),
    assessed, extractionState:extraction.state, rejectedFacts:extraction.rejected,
    formatRetryDeferred:Boolean(c.formatRetryDeferred),
    selectedForReview:selectedIds.has(c.id), sent:c.attempts>0, attempts:c.attempts, inputRange:c.range,
    sendReason:c.attempts ? (mode==='fixed' ? 'fixed_case' : 'queue_'+c.group)
      : c.facts ? 'cached_facts' : !c.input.paragraphs.length ? 'no_body'
        : selectedIds.has(c.id) ? (!apiKey ? 'missing_local_key' : stopReason || 'budget')
          : mode==='fixed' ? 'outside_fixed_group' : c.a.publishedAt?.slice(0,10) <= frozenTime.slice(0,10) ? 'outside_holdout' : c.group==='other' ? 'no_candidate_signal' : 'quota',
    fixture:mode==='fixed' ? fixedCases.get(c.id) : undefined, ...decision };
  if (oldFact && !['sponsored','rumor'].includes(decision.rule) && row.tier !== 'focus') {
    row.retained = true;
    row.baselineRetention = extraction.state === 'no_event' ? 'model_missed_old_event_pending_review' : 'old_event_retained';
    row.selected = oldFact;
    row.tier = 'focus';
  }
  const saved = incumbents.get(c.id);
  if (saved && !assessed && saved.hash === c.hash && inWindow(saved.publishedAt,asOf)) {
    return {...saved,old,retained:true};
  }
  return {...row,hash:c.hash};
});
for (const [id,row] of incumbents) {
  if (!sources.has(id) && inWindow(row.publishedAt,asOf)) rows.push({...row, old:false, baselineKnown:false, retained:true});
}
const evidenceCount = fact => new Set(Object.values(fact?.evidence || {}).filter(q=>q.quote)
  .map(q=>q.paragraph_id || 'prior_verified')).size;
const observationEnabled = process.env.NEWS_SHADOW_OBSERVATION === '1';
function dedupeRows(input) {
  const ranked = input
    .map(r=>({ ...r, selected: r.selected || r.oldFact || {} }))
    .sort((a,b)=>Number(b.tier==='focus')-Number(a.tier==='focus')
      || Number(Boolean(a.oldDuplicateOf))-Number(Boolean(b.oldDuplicateOf))
      || evidenceCount(b.selected)-evidenceCount(a.selected)
      || Number(b.sourceCategory==='official')-Number(a.sourceCategory==='official')
      || b.publishedAt.localeCompare(a.publishedAt) || a.id.localeCompare(b.id));
  const deduped = new Map();
  const keepers = [];
  for (const row of ranked) {
    for (const keeper of keepers) {
      const match = compareEvent(row,keeper);
      if (match === 'possible_duplicate') {
        (row.suspectedDuplicates ||= []).push(keeper.url);
      } else if (match) {
        deduped.set(row.id,keeper.url);
        row.dedupeMethod = match;
        break;
      }
    }
    if (!deduped.has(row.id)) keepers.push(row);
  }
  const checked = hideDuplicateHomepageBodies(keepers.map(r=>{
    const a = sources.get(r.id);
    const f = r.selected;
    const eventType = f.signal || {product:'product_change',technology:'engineering_result',
      order:'adoption_or_delivery',investment:'capacity_change'}[f.action] || f.action;
    return { id:a?.id || r.id,title:r.title,sourceUrl:r.url,sourceId:r.sourceId,
      sourceCategory:r.sourceCategory,publishedAt:r.publishedAt,showByDefault:true,
      unifiedTagging:{mainEvent:{actor:f.subject,eventType,stage:f.status}},
      v3Audit:{candidateId:r.id} };
  }),queue);
  for (const a of checked.articles) {
    if (a.showByDefault) continue;
    const row = keepers.find(r=>r.id===a.v3Audit.candidateId);
    (row.suspectedDuplicates ||= []).push(a.v3Audit.homepageDuplicateOf);
  }
  return {ranked,deduped,keepers};
}
const programCards = rows.filter(r=>r.rule!=='sponsored' && (r.programVisible || r.oldFact))
  .map(r=>({...r,tier:'focus',selected:r.programVisible ? r.programFact || r.oldFact : r.oldFact}));
const modelCards = rows.filter(r=>r.rule!=='sponsored' && (r.tier==='focus' || r.oldFact));
const observationCards = observationEnabled ? rows.filter(r=>r.tier==='observation') : [];
const programDedup = dedupeRows(programCards);
const enhancedDedup = dedupeRows(modelCards);
const {ranked,deduped,keepers} = observationCards.length
  ? dedupeRows([...modelCards,...observationCards]) : enhancedDedup;
function canShow(id, result, isOld) {
  const card = result.keepers.find(r=>r.id===id);
  return Boolean(card && (isOld || !card.suspectedDuplicates?.length));
}
const observationLimit = 3;
const observations = new Set(ranked.filter(r=>r.tier==='observation' && canShow(r.id,{keepers},r.old)).slice(0,observationLimit).map(r=>r.id));
for (const row of rows) {
  row.programOnly = canShow(row.id,programDedup,row.old) ? 'focus' : 'archive';
}
for (const row of rows) {
  row.duplicateOf = deduped.get(row.id) || '';
  const checkedRow = keepers.find(item=>item.id===row.id);
  row.suspectedDuplicates = [...new Set(checkedRow?.suspectedDuplicates || [])];
  row.dedupeMethod = ranked.find(item=>item.id===row.id)?.dedupeMethod || '';
  const pendingDuplicate = !row.old && !row.duplicateOf && row.suspectedDuplicates.length;
  row.repaired = canShow(row.id,enhancedDedup,row.old) ? 'focus' : 'archive';
  row.programPlusModel = row.repaired;
  row.withObservation = observations.has(row.id) ? 'observation' : row.repaired;
  const compare = tier => (!row.assessed || ['needs_evidence','needs_extraction'].includes(row.tier)) && !row.retained ? 'incomplete'
    : !row.baselineKnown && tier === 'archive' ? 'outside_old_retained_set'
      : row.programOnly==='focus' && tier === 'archive' ? 'removed' : row.programOnly==='archive' && tier !== 'archive' ? 'added' : 'unchanged';
  const replacedOld = rows.some(old=>(old.old || old.programOnly==='focus') && deduped.get(old.id)
    && canonicalUrl(deduped.get(old.id)) === canonicalUrl(row.url));
  row.coverageChange = pendingDuplicate ? 'suspected_duplicate'
    : row.duplicateOf ? 'duplicate'
      : replacedOld && row.withObservation !== 'archive' ? 'source_replacement'
        : !row.old && row.programOnly==='archive' && ['focus','observation'].includes(row.withObservation) ? 'candidate_recovery_pending_human'
          : row.old && row.withObservation === 'archive' && row.assessed ? 'removed_pending_human' : 'none';
  row.repairedComparison = compare(row.repaired);
  row.comparison = compare(row.withObservation);

}
await fs.mkdir(path.dirname(outputPath),{recursive:true});
const observationRows = rows.filter(r=>r.sent && (r.fixture?.expected.startsWith('observation')
  || r.facts?.some(f=>['market_shift','operating_change','engineering_result'].includes(f.type))));
const stateCounts = Object.fromEntries(['ok','no_event','insufficient_input','invalid_response'].map(state=>
  [state,rows.filter(r=>(mode==='queue' || r.fixture) && r.extractionState===state).length]));
const trial = rows.filter(r=>r.inTrial);
const disagreement = trial.filter(r=>r.programOnly!==r.programPlusModel);
const observationDifferences = trial.filter(r=>r.withObservation==='observation' && r.programPlusModel==='archive');
const byStableHash = (a,b)=>a.hash.localeCompare(b.hash);
const bothRejected = trial.filter(r=>r.programOnly==='archive' && r.programPlusModel==='archive')
  .filter(r=>!observationDifferences.includes(r));
const rejectedSample = bothRejected.filter(r=>r.assessed).sort(byStableHash).slice(0,5);
rejectedSample.push(...bothRejected.filter(r=>!rejectedSample.includes(r)).sort(byStableHash).slice(0,10-rejectedSample.length));
const incompleteCandidates = normalEligible.filter(c=>!c.extraction || c.extraction.state==='invalid_response');
const unfinished = trial.filter(r=>r.extractionState==='invalid_response' || r.sendReason==='budget' || r.formatRetryDeferred);
const uncompleted = {
  totalFormatOrBudget:unfinished.length,
  format:trial.filter(r=>r.extractionState==='invalid_response').length,
  budget:trial.filter(r=>r.sendReason==='budget' || r.formatRetryDeferred).length,
  queueNotSelected:incompleteCandidates.filter(c=>!selectedIds.has(c.id)).length
};
const runnerCommit = process.env.GITHUB_SHA || null;
const report = {mode,runnerCommit,budget,stateCounts, observationEnabled, uncompleted,
  humanReview:{independentRecoveries:null,falseAdmissions:null,
    disagreements:disagreement.map(r=>r.id),observationDifferences:observationDifferences.map(r=>r.id),
    bothRejected:bothRejected.length,rejectedSample:rejectedSample.map(r=>r.id)}, missingFixedCases: mode==='fixed' ? fixtureCases.filter(f=>!rows.some(r=>r.id===f.id)) : [],
  observationFunnel: {sent:observationRows.length,
    facts:observationRows.filter(r=>r.extractionState==='ok').length,
    rejected:observationRows.filter(r=>r.extractionState==='ok' && r.tier==='archive').length,
    rejectedReasons:observationRows.filter(r=>r.extractionState==='ok' && r.tier==='archive').map(r=>({id:r.id,rule:r.rule}))},
  version:VERSION,profileHash:profile.profileHash,metadata,asOf, observationLimit, selected:selected.map(({id,group})=>({id,group})),
  usage:{requests,completedRequests,inputTokens,outputTokens}, stopReason, failures, availableApiKey:Boolean(apiKey),
  counts:{input:rows.length,assessed:rows.filter(r=>r.assessed).length,old:rows.filter(r=>r.old).length,
    focus:rows.filter(r=>r.repaired==='focus').length,observation:observations.size,
    incomplete:rows.filter(r=>r.comparison==='incomplete').length},
  rows,factsCache:[...factsCache].slice(-500).map(([hash,facts])=>({hash,facts}))};
await fs.writeFile(outputPath,JSON.stringify(report,null,2)+'\n');
const audit = {mode,runnerCommit,metadata, snapshotHash:createHash('sha256').update(data).digest('hex'),
  queueHash:createHash('sha256').update(JSON.stringify(queue)).digest('hex'),
  initialPrompt:prompt, repairPrompt, responseSchema, inputs:sentInputs};
await fs.writeFile(path.join(path.dirname(outputPath),'model-inputs.json'),JSON.stringify(audit,null,2)+'\n');
const columns = ['id','title','url','publishedAt','old','baselineKnown','oldReplayVisible','oldReplayGate','oldReplayEvidence','programOnly','programPlusModel','repaired','withObservation',
  'repairedComparison','comparison','tier','rule','duplicateOf','dedupeMethod','coverageChange','group','sent','sendReason','attempts','formatRetryDeferred','extractionState','baselineRetention','assessed','bodyTruncated'];
const csvCell = field => {
  const value = String(field ?? '');
  const escaped = /^[=+@-]/u.test(value) ? "'" + value : value;
  return '"' + escaped.replaceAll('"','""') + '"';
};
const fields = r => [...columns.map(key=>r[key]),r.selected?.evidence?.change?.quote,'','',''];
const csvRows = rows.map(fields);
await fs.writeFile(path.join(path.dirname(outputPath),'comparison.csv'),
  '\ufeff' + [[...columns,'changeEvidence','humanCoverageVerdict','humanEventId','humanReviewNotes'], ...csvRows].map(r=>r.map(csvCell).join(',')).join('\n')+'\n');
const reviewGroups = [
  ['different_decision',disagreement],
  ['observation_only',observationDifferences.filter(r=>!disagreement.includes(r))],
  ['both_rejected_sample',rejectedSample]
];
await fs.writeFile(path.join(path.dirname(outputPath),'manual-review.csv'),
  '\ufeff' + [['reviewGroup',...columns,'changeEvidence','humanCoverageVerdict','humanEventId','humanReviewNotes'],
    ...reviewGroups.flatMap(([group,items])=>items.map(r=>[group,...fields(r)]))]
    .map(r=>r.map(csvCell).join(',')).join('\n')+'\n');
console.log(JSON.stringify({counts:report.counts,usage:report.usage,failures}));

if (process.env.GITHUB_ACTIONS && selected.length && !completedRequests) {
  console.error('No selected article produced valid structured facts. See comparison.json for request diagnostics.');
  process.exitCode = 1;
}
