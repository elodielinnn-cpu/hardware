import { buildGeminiCandidates, GEMINI_REVIEW_RULE_VERSION, GEMINI_REVIEW_CACHE_MAX_AGE_MS } from './cache.mjs';
import { validateDecision } from './decision.mjs';
import { isConsumerStory } from '../news-screening/scope.mjs';

function sourceIdentity(value) {
  try {
    const url = new URL(value);
    for (const key of [...url.searchParams.keys()]) {
      if (/^(?:utm_.*|fbclid|gclid)$/iu.test(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    return url.host + url.pathname.replace(/\/+$/u,'') + url.search;
  } catch { return ''; }
}

const identities = article => [article.id && 'id:'+article.id,
  article.v3Audit?.candidateId && 'candidate:'+article.v3Audit.candidateId,
  sourceIdentity(article.sourceUrl) && 'url:'+sourceIdentity(article.sourceUrl)].filter(Boolean);

export function retainReviewedArticles({ fresh, observed, snapshots, store, profileHash, ruleVersion, now }) {
  const present = new Set([...fresh,...observed].flatMap(identities));
  const latestReview = new Map();
  for (const record of store?.reviews || []) {
    if (record.ruleVersion !== GEMINI_REVIEW_RULE_VERSION || record.status !== 'completed') continue;
    const previous = latestReview.get(record.candidateId);
    if (!previous || Date.parse(record.reviewedAt) >= Date.parse(previous.reviewedAt)) {
      latestReview.set(record.candidateId,record);
    }
  }
  const retained = [];
  const recoveredRecords = [];
  for (const { snapshot, reviews } of snapshots) {
    if (snapshot?.metadata?.homepageReviewMode !== 'required' || snapshot.metadata.filterMode !== 'v3'
      || snapshot.metadata.articleCount !== snapshot.articles?.length
      || reviews?.ruleVersion !== GEMINI_REVIEW_RULE_VERSION || !Array.isArray(reviews.reviews)) continue;
    const records = new Map(reviews.reviews.filter(r=>r.status==='completed' && r.modelOutput?.verdict==='SHOW'
      && r.ruleVersion===GEMINI_REVIEW_RULE_VERSION).map(r=>[r.candidateId+':'+r.contentHash,r]));
    for (const article of snapshot.articles) {
      const keys = identities(article);
      const approval = article.homepageQualityReview;
      const audit = article.v3Audit;
      if (!article.showByDefault || approval?.verdict !== 'SHOW'
        || approval.ruleVersion !== GEMINI_REVIEW_RULE_VERSION || !audit?.candidateId
        || audit.profileHash !== profileHash || audit.ruleVersion !== ruleVersion
        || keys.some(key=>present.has(key)) || isConsumerStory(article)) continue;
      const record = records.get(audit.candidateId+':'+approval.contentHash);
      if (!record || record.reviewedAt !== approval.reviewedAt) continue;
      const reviewedAt = Date.parse(record.reviewedAt);
      if (!Number.isFinite(reviewedAt) || reviewedAt > +now || +now-reviewedAt > GEMINI_REVIEW_CACHE_MAX_AGE_MS) continue;
      const newest = latestReview.get(audit.candidateId);
      if (newest && Date.parse(newest.reviewedAt) >= reviewedAt
        && (newest.modelOutput?.verdict !== 'SHOW' || newest.contentHash !== record.contentHash)) continue;

      // Older published snapshots may have reordered the main event at review time.
      // Recover the original ordering only if it reproduces the recorded input hash.
      const primaryIds = audit.programMainEventId !== undefined ? [audit.programMainEventId] : [
        article.unifiedTagging?.mainEvent?.id || '', ...(audit.candidateDecisions || []).map(e=>e.id || ''), ''
      ];
      for (const id of new Set(primaryIds)) {
        const carried = { ...article, v3Audit:{...audit, programMainEventId:id, retainedReviewedSnapshot:true} };
        const candidate = buildGeminiCandidates([carried],now)[0];
        if (!candidate || candidate.contentHash !== record.contentHash
          || !validateDecision(candidate,record.modelOutput).valid) continue;
        retained.push(carried);
        if (!newest || newest.contentHash !== record.contentHash
          || Date.parse(newest.reviewedAt) < reviewedAt) recoveredRecords.push(record);
        keys.forEach(key=>present.add(key));
        break;
      }
    }
  }
  return { articles:[...fresh,...retained], retained, recoveredRecords };
}
