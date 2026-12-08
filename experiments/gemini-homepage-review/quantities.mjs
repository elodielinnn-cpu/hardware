const scales = {万:1e4,億:1e8,亿:1e8,thousand:1e3,million:1e6,billion:1e9,trillion:1e12};
const pattern = /(?<qualifier>超过|超過|不超过|不超過|不低于|不低於|至少|至多|最高|保底|最低|逾|超|约|約|近|at least\s+|at most\s+|minimum (?:guarantee|commitment) of\s+|more than\s+|over\s+|up to\s+|about\s+|approximately\s+)?\s*(?<prefix>US\$|\$|¥|CNY\s*|USD\s*|人民币\s*|人民幣\s*)?\s*(?<number>\d(?:[\d,]*\d)?(?:\.\d+)?|(?<implicit>[一二三四五六七八九十])?(?=[万亿億](?:元|美元|人民币|人民幣|韩元|韓元)))\s*(?<scale>[万亿億]|thousand\b|million\b|billion\b|trillion\b)?\s*(?<unit>个百分点|個百分點|percentage points?\b|percent\b|%|美元|人民币|人民幣|元|韩元|韓元|(?:u\.?s\.?\s+)?dollars?\b|yuan\b|CNY\b|USD\b|KRW\b|[kmg]?w\b|千瓦|兆瓦|吉瓦|瓦特?|months?\b|个月|個月|units?\b|台|套|片|件)?/giu;
const qualifiers = {
  超过:'gt',超過:'gt',逾:'gt',超:'gt','more than':'gt',over:'gt',
  不超过:'le',不超過:'le',至多:'le',最高:'le','at most':'le','up to':'le',
  不低于:'ge',不低於:'ge',至少:'ge',保底:'ge',最低:'ge','at least':'ge','minimum guarantee of':'ge','minimum commitment of':'ge',
  约:'approx',約:'approx',近:'approx',about:'approx',approximately:'approx'
};
const units = {
  'us$':'usd','$':'usd',美元:'usd',dollar:'usd',dollars:'usd',usd:'usd',
  '¥':'yuan',元:'yuan',人民币:'yuan',人民幣:'yuan',cny:'yuan',
  韩元:'krw',韓元:'krw',krw:'krw',percent:'%',个百分点:'pp',個百分點:'pp',
  'percentage point':'pp','percentage points':'pp',month:'month',months:'month',个月:'month',個月:'month',
  units:'unit',unit:'unit',台:'unit',套:'set',片:'piece',件:'item'
};

const powerUnits = {w:1,瓦:1,瓦特:1,kw:1e3,千瓦:1e3,mw:1e6,兆瓦:1e6,gw:1e9,吉瓦:1e9};

export function evidenceQuantities(text) {
  return [...String(text).normalize('NFKC').matchAll(pattern)].flatMap(({groups:g})=>{
    if (!g.prefix && !g.unit && !g.scale) return [];
    const implicit = g.implicit ? '一二三四五六七八九十'.indexOf(g.implicit)+1 : 1;
    const number = g.number && !g.implicit ? Number(g.number.replaceAll(',','')) : implicit;
    const rawUnit = (g.unit || g.prefix || '').trim().toLowerCase().replace(/^u\.?s\.?\s+dollars?$/u,'usd');
    const power = powerUnits[rawUnit];
    const amount = Number((number*(scales[g.scale?.toLowerCase()] || 1)*(power || 1)).toPrecision(14));
    const unit = (power?'w':units[rawUnit]) || rawUnit || 'scaled_count';
    const qualifier = qualifiers[g.qualifier?.trim().toLowerCase()] || '';
    return Number.isFinite(amount)?[{amount,unit,qualifier}]:[];
  });
}

export const isCurrency = quantity => ['usd','yuan','krw'].includes(quantity.unit);

export function supportsQuantities(claim,evidence,select = ()=>true) {
  const amounts = evidence.flatMap(evidenceQuantities);
  return evidenceQuantities(claim).filter(select).every(a=>amounts.some(b=>a.amount===b.amount && a.unit===b.unit && a.qualifier===b.qualifier));
}
