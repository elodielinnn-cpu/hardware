import { normalizeText } from '../news-filter-v3/business-profile.mjs';

export const inWindow = (publishedAt, asOf, days = 30) => {
  const age = (Date.parse(asOf) - Date.parse(publishedAt)) / 86400000;
  return Number.isFinite(age) && age >= 0 && age < days;
};

export function eventKey(fact) {
  if (!fact?.event_date) return '';
  return [fact.subject,fact.object,fact.signal,fact.kind || fact.verbatimFact?.type,fact.status,fact.event_date,fact.counterpart,
    fact.change?.dimension || '',fact.change?.direction || ''].map(normalizeText).join('|');
}
