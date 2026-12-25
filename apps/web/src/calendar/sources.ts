/**
 * Where the economic calendar's figures come from. The page knows a feed by its id only; the app's
 * own server (`calendarFeeds.ts`) turns the id into requests, because none of these sites lets a page
 * of another one read it. No source needs a key. This file imports nothing: the server and the
 * page both load it.
 */

/** Who publishes a figure. */
export type Office = 'bls' | 'bea' | 'census' | 'fed' | 'eurostat' | 'ecb' | 'ons' | 'statcan';

export const OFFICES: Record<Office, { name: string; site: string }> = {
  bls: { name: 'US Bureau of Labor Statistics', site: 'https://www.bls.gov/' },
  bea: { name: 'US Bureau of Economic Analysis', site: 'https://www.bea.gov/' },
  census: { name: 'US Census Bureau', site: 'https://www.census.gov/economic-indicators/' },
  fed: { name: 'Federal Reserve', site: 'https://www.federalreserve.gov/monetarypolicy.htm' },
  eurostat: { name: 'Eurostat', site: 'https://ec.europa.eu/eurostat/news/euro-indicators' },
  ecb: { name: 'European Central Bank', site: 'https://www.ecb.europa.eu/press/govcdec/mopo/html/index.en.html' },
  ons: { name: 'UK Office for National Statistics', site: 'https://www.ons.gov.uk/releasecalendar' },
  statcan: { name: 'Statistics Canada', site: 'https://www150.statcan.gc.ca/n1/dai-quo/index-eng.htm' },
};

/** BLS series, asked for in one request (the keyless API takes 25 at a time). */
export const BLS_SERIES = [
  'CUSR0000SA0',
  'CUUR0000SA0',
  'CUSR0000SA0L1E',
  'CUUR0000SA0L1E',
  'WPSFD4',
  'WPSFD49104',
  'CES0000000001',
  'LNS14000000',
  'CES0500000003',
  'JTS000000000000000JOL',
  'EIUIR',
  'CIS1010000000000Q',
  'PRS85006092',
  'PRS85006112',
] as const;

/** Lines of BEA's national accounts files, by the file they are in. */
export const BEA_SERIES = {
  M: ['A065RC', 'DPCCRG', 'DPCCRGM', 'DPCERC', 'DPCERG', 'DPCERGM'],
  Q: ['A191RL'],
} as const;

/** Eurostat queries that leave one figure per period. */
export const EUROSTAT_SERIES = {
  hicp: 'prc_hicp_minr?geo=EA&coicop18=TOTAL&unit=RCH_A',
  'hicp-core': 'prc_hicp_minr?geo=EA&coicop18=TOT_X_NRG_FOOD&unit=RCH_A',
  unemployment: 'une_rt_m?geo=EA21&s_adj=SA&age=TOTAL&sex=T&unit=PC_ACT',
  gdp: 'namq_10_gdp?geo=EA21&s_adj=SCA&na_item=B1GQ&unit=CLV_PCH_PRE',
  employment: 'namq_10_pe?geo=EA21&s_adj=SCA&na_item=EMP_DC&unit=PCH_PRE_PER',
  retail: 'sts_trtu_m?geo=EA21&indic_bt=VOL_SLS&nace_r2=G47&s_adj=SCA&unit=PCH_PRE',
  industry: 'sts_inpr_m?geo=EA21&indic_bt=PRD&nace_r2=B-D&s_adj=SCA&unit=PCH_PRE',
  ppi: 'sts_inppd_m?geo=EA21&indic_bt=PRC_PRR_DOM&nace_r2=B-E36&s_adj=NSA&unit=PCH_PRE',
  trade: 'ext_st_easitc?geo=EA21&partner=EXT_EA21&stk_flow=BAL_RT&indic_et=TRD_VAL_SCA&sitc06=TOTAL',
} as const;

/** Time series of the ONS website, by their four-letter id. */
export const ONS_SERIES = {
  d7g7: 'economy/inflationandpriceindices/timeseries/d7g7/mm23',
  dko8: 'economy/inflationandpriceindices/timeseries/dko8/mm23',
  czbh: 'economy/inflationandpriceindices/timeseries/czbh/mm23',
  ecyx: 'economy/grossdomesticproductgdp/timeseries/ecyx/mgdp',
  ihyq: 'economy/grossdomesticproductgdp/timeseries/ihyq/qna',
  mgsx: 'employmentandlabourmarket/peoplenotinwork/unemployment/timeseries/mgsx/lms',
  kac3: 'employmentandlabourmarket/peopleinwork/earningsandworkinghours/timeseries/kac3/lms',
  j5ec: 'businessindustryandtrade/retailindustry/timeseries/j5ec/drsi',
  j5ii: 'economy/governmentpublicsectorandtaxes/publicsectorfinance/timeseries/j5ii/pusf',
  hbop: 'economy/nationalaccounts/balanceofpayments/timeseries/hbop/pnbp',
  boki: 'economy/nationalaccounts/balanceofpayments/timeseries/boki/mret',
} as const;

/** Statistics Canada's vectors, asked for in one request. */
export const STATCAN_VECTORS = [41690973, 2062811, 2062815, 65201210, 1446859483, 800450, 1230995983, 1230998135, 111955442, 87008984] as const;

export type EurostatId = keyof typeof EUROSTAT_SERIES;
export type OnsId = keyof typeof ONS_SERIES;

/** A feed with figures of one office. */
export type ValueFeed = 'bls' | 'bea' | 'census' | 'statcan' | 'fed' | 'ecb' | `eurostat-${EurostatId}` | `ons-${OnsId}`;
/** A feed with the release dates of one office. */
export type DateFeed = `dates-${Office}`;
export type CalendarFeedId = 'week' | ValueFeed | DateFeed;

/** What the app's server says of a feed: `at` is when its source was asked (`null` if it never answered), `error` why it could not be asked again since. */
export interface FeedAnswer {
  at: number | null;
  value: unknown;
  error: string | null;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** How often the server may ask a source. */
export interface Manners {
  /** An answer this young is given again unless a newer one is asked for. */
  keepMs: number;
  /** Two requests are at least this far apart, whatever is asked for. */
  spacingMs: number;
  /** Requests in 24 hours. */
  perDay: number;
}

const VALUES: Manners = { keepMs: 12 * HOUR, spacingMs: 15_000, perDay: 60 };
const DATES: Manners = { keepMs: 24 * HOUR, spacingMs: 30 * MINUTE, perDay: 8 };

/** The week changes by the hour, and its host refuses an address that asks more than twice in five minutes. */
const WEEK: Manners = { keepMs: HOUR, spacingMs: 5 * MINUTE, perDay: 48 };
/** The keyless API answers 25 requests a day. */
const BLS: Manners = { keepMs: 12 * HOUR, spacingMs: 20_000, perDay: 22 };

export function mannersOf(id: CalendarFeedId): Manners {
  if (id === 'week') return WEEK;
  if (id === 'bls') return BLS;
  return id.startsWith('dates-') ? DATES : VALUES;
}

export const VALUE_FEEDS: readonly ValueFeed[] = [
  'bls',
  'bea',
  'census',
  'fed',
  'ecb',
  'statcan',
  ...(Object.keys(EUROSTAT_SERIES) as EurostatId[]).map((id) => `eurostat-${id}` as const),
  ...(Object.keys(ONS_SERIES) as OnsId[]).map((id) => `ons-${id}` as const),
];
export const DATE_FEEDS: readonly DateFeed[] = (Object.keys(OFFICES) as Office[]).map((office) => `dates-${office}` as const);
export const CALENDAR_FEEDS: readonly CalendarFeedId[] = ['week', ...VALUE_FEEDS, ...DATE_FEEDS];

export const officeOf = (feed: ValueFeed | DateFeed): Office => (feed.startsWith('dates-') ? feed.slice(6) : (feed.split('-')[0] ?? feed)) as Office;
