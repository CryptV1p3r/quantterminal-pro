/**
 * The indicators the calendar knows: what each is called in the week's export and in its
 * office's release calendar, and how the office's published series becomes the figure that
 * traders compare with the forecast. An event that is not listed here is still shown, with the
 * export's forecast and previous figure.
 */

import { periodBefore, type Point, type Published, type Release } from './parse.ts';
import { officeOf, type Office, type ValueFeed } from './sources.ts';

export const CATEGORIES = {
  rates: 'Central banks',
  prices: 'Prices',
  jobs: 'Jobs',
  growth: 'Growth',
  consumer: 'Consumers',
  business: 'Business',
  housing: 'Housing',
  trade: 'Trade',
  government: 'Government',
  energy: 'Energy',
  bonds: 'Bonds',
  other: 'Other',
  holiday: 'Holidays',
} as const;
export type Category = keyof typeof CATEGORIES;

/** What is done to a published series to get the figure. */
type Reading =
  /** The series itself. */
  | 'level'
  /** Its change from the period before. */
  | 'change'
  /** The same in percent. */
  | 'percent'
  /** Percent from a year before. */
  | 'yearly';

export interface Indicator {
  id: string;
  country: string;
  name: string;
  category: Category;
  importance: 1 | 2 | 3;
  /** `%`, `K`, `M`, `B` or none. */
  unit: string | null;
  decimals: number;
  /** One line on what it measures. */
  about: string;
  /** Its title in the week's export; a group in it says which estimate is meant. */
  title?: RegExp;
  /** The entry of an office's release calendar that brings it. */
  release?: { office: Office; title: RegExp };
  /** Listed next to this indicator when the export has only that one. */
  with?: string;
  /** Where the figure is published. */
  series?: { feed: ValueFeed; id: string; read: Reading; scale?: number };
  /** Months between the period and its release (`flash`: the month that is just ending), or a quarter; a decision has the day's date. */
  lag: number | 'flash' | 'quarter' | 'day';
  /** Each period is published more than once: an estimate, then a revision. */
  estimates?: true;
  /** The office's calendar names the month of the release instead of the figure's. */
  ownLag?: boolean;
}

const PERCENT = { unit: '%', decimals: 1 } as const;
const bls = (id: string, read: Reading = 'level', scale?: number) => ({ feed: 'bls' as const, id, read, ...(scale === undefined ? {} : { scale }) });
const bea = (id: string, read: Reading = 'level') => ({ feed: 'bea' as const, id, read });
const census = (id: string, scale?: number) => ({ feed: 'census' as const, id, read: 'level' as const, ...(scale === undefined ? {} : { scale }) });
const statcan = (vector: number, read: Reading = 'level', scale?: number) => ({ feed: 'statcan' as const, id: String(vector), read, ...(scale === undefined ? {} : { scale }) });
const from = (office: Office, title: RegExp) => ({ office, title });

const CPI = from('bls', /^Consumer Price Index$/);
const JOBS = from('bls', /^Employment Situation$/);
const PCE = from('bea', /^Personal Income and Outlays$/);
const HICP_FLASH = from('eurostat', /^Flash estimate inflation/);
const HICP = from('eurostat', /^Inflation \(HICP\)$/);
const ONS_PRICES = from('ons', /^Consumer price inflation, UK/);
const ONS_JOBS = from('ons', /^UK Labour Market\b/);
const LFS = from('statcan', /^Labour Force Survey$/);
const CA_CPI = from('statcan', /^Consumer Price Index$/);
const CA_PRODUCER = from('statcan', /^Industrial product and raw materials/);

export const INDICATORS: readonly Indicator[] = [
  // United States
  { id: 'us-cpi-mom', country: 'US', name: 'CPI m/m', category: 'prices', importance: 3, ...PERCENT, title: /^CPI m\/m$/, release: CPI, series: bls('CUSR0000SA0', 'percent'), lag: 1, about: 'Consumer prices against the month before, seasonally adjusted.' },
  { id: 'us-cpi-yoy', country: 'US', name: 'CPI y/y', category: 'prices', importance: 3, ...PERCENT, title: /^CPI y\/y$/, release: CPI, series: bls('CUUR0000SA0', 'yearly'), lag: 1, about: 'Consumer prices against a year before: the headline inflation rate.' },
  { id: 'us-core-cpi-mom', country: 'US', name: 'Core CPI m/m', category: 'prices', importance: 3, ...PERCENT, title: /^Core CPI m\/m$/, release: CPI, series: bls('CUSR0000SA0L1E', 'percent'), lag: 1, about: 'Consumer prices without food and energy against the month before.' },
  { id: 'us-core-cpi-yoy', country: 'US', name: 'Core CPI y/y', category: 'prices', importance: 3, ...PERCENT, title: /^Core CPI y\/y$/, release: CPI, with: 'us-cpi-yoy', series: bls('CUUR0000SA0L1E', 'yearly'), lag: 1, about: 'Consumer prices without food and energy against a year before.' },
  { id: 'us-ppi-mom', country: 'US', name: 'PPI m/m', category: 'prices', importance: 3, ...PERCENT, title: /^PPI m\/m$/, release: from('bls', /^Producer Price Index$/), series: bls('WPSFD4', 'percent'), lag: 1, about: 'What producers are paid for goods and services, against the month before.' },
  { id: 'us-core-ppi-mom', country: 'US', name: 'Core PPI m/m', category: 'prices', importance: 3, ...PERCENT, title: /^Core PPI m\/m$/, release: from('bls', /^Producer Price Index$/), series: bls('WPSFD49104', 'percent'), lag: 1, about: 'Producer prices without food and energy against the month before.' },
  { id: 'us-core-pce-mom', country: 'US', name: 'Core PCE price index m/m', category: 'prices', importance: 3, ...PERCENT, title: /^Core PCE Price Index m\/m$/, release: PCE, series: bea('DPCCRGM'), lag: 1, about: 'The inflation measure the Fed steers by, without food and energy, against the month before.' },
  { id: 'us-core-pce-yoy', country: 'US', name: 'Core PCE price index y/y', category: 'prices', importance: 3, ...PERCENT, title: /^Core PCE Price Index y\/y$/, release: PCE, with: 'us-core-pce-mom', series: bea('DPCCRG', 'yearly'), lag: 1, about: 'The inflation measure the Fed steers by, without food and energy, against a year before.' },
  { id: 'us-pce-mom', country: 'US', name: 'PCE price index m/m', category: 'prices', importance: 2, ...PERCENT, title: /^PCE Price Index m\/m$/, release: PCE, with: 'us-core-pce-mom', series: bea('DPCERGM'), lag: 1, about: 'Prices of what households buy against the month before.' },
  { id: 'us-pce-yoy', country: 'US', name: 'PCE price index y/y', category: 'prices', importance: 2, ...PERCENT, title: /^PCE Price Index y\/y$/, release: PCE, with: 'us-core-pce-mom', series: bea('DPCERG', 'yearly'), lag: 1, about: 'Prices of what households buy against a year before. The Fed aims at 2%.' },
  { id: 'us-import-prices', country: 'US', name: 'Import prices m/m', category: 'prices', importance: 1, ...PERCENT, title: /^Import Prices m\/m$/, release: from('bls', /Import and Export Price/), series: bls('EIUIR', 'percent'), lag: 1, about: 'Prices of imported goods against the month before.' },
  { id: 'us-payrolls', country: 'US', name: 'Nonfarm payrolls', category: 'jobs', importance: 3, unit: 'K', decimals: 0, title: /^Non-Farm Employment Change$/, release: JOBS, series: bls('CES0000000001', 'change'), lag: 1, about: 'Jobs gained or lost in the month outside farming.' },
  { id: 'us-unemployment', country: 'US', name: 'Unemployment rate', category: 'jobs', importance: 3, ...PERCENT, title: /^Unemployment Rate$/, release: JOBS, series: bls('LNS14000000'), lag: 1, about: 'Share of the labor force that is looking for work.' },
  { id: 'us-earnings', country: 'US', name: 'Average hourly earnings m/m', category: 'jobs', importance: 3, ...PERCENT, title: /^Average Hourly Earnings m\/m$/, release: JOBS, series: bls('CES0500000003', 'percent'), lag: 1, about: 'Hourly pay in private companies against the month before.' },
  { id: 'us-jolts', country: 'US', name: 'JOLTS job openings', category: 'jobs', importance: 2, unit: 'M', decimals: 2, title: /^JOLTS Job Openings$/, release: from('bls', /^Job Openings and Labor Turnover/), series: bls('JTS000000000000000JOL', 'level', 1e-3), lag: 2, about: 'Jobs that companies are trying to fill.' },
  { id: 'us-labor-cost', country: 'US', name: 'Employment cost index q/q', category: 'jobs', importance: 2, ...PERCENT, title: /^Employment Cost Index q\/q$/, release: from('bls', /^Employment Cost Index$/), series: bls('CIS1010000000000Q'), lag: 'quarter', about: 'Wages and benefits per hour against the quarter before.' },
  { id: 'us-productivity', country: 'US', name: 'Nonfarm productivity q/q', category: 'growth', importance: 1, ...PERCENT, title: /^(Prelim) Nonfarm Productivity q\/q$/, release: from('bls', /^Productivity and Costs \(P\)$/), series: bls('PRS85006092'), lag: 'quarter', about: 'Output per hour worked, as an annual rate.' },
  { id: 'us-unit-labor-costs', country: 'US', name: 'Unit labor costs q/q', category: 'jobs', importance: 1, ...PERCENT, title: /^(Prelim) Unit Labor Costs q\/q$/, release: from('bls', /^Productivity and Costs \(P\)$/), series: bls('PRS85006112'), lag: 'quarter', about: 'Labor cost of a unit of output, as an annual rate.' },
  { id: 'us-gdp', country: 'US', name: 'GDP q/q', category: 'growth', importance: 3, ...PERCENT, title: /^(Advance|Prelim|Final) GDP q\/q$/, release: from('bea', /^Gross Domestic Product$/), series: bea('A191RL'), lag: 'quarter', estimates: true, about: 'Growth of the economy after inflation, as an annual rate. Each quarter is estimated three times.' },
  { id: 'us-income', country: 'US', name: 'Personal income m/m', category: 'growth', importance: 1, ...PERCENT, title: /^Personal Income m\/m$/, release: PCE, series: bea('A065RC', 'percent'), lag: 1, about: 'What households earn from all sources against the month before.' },
  { id: 'us-spending', country: 'US', name: 'Personal spending m/m', category: 'consumer', importance: 1, ...PERCENT, title: /^Personal Spending m\/m$/, release: PCE, series: bea('DPCERC', 'percent'), lag: 1, about: 'What households spend against the month before.' },
  { id: 'us-retail', country: 'US', name: 'Retail sales m/m', category: 'consumer', importance: 3, ...PERCENT, title: /^Retail Sales m\/m$/, release: from('census', /^Advance Monthly Sales for Retail/), series: census('retail_sales'), lag: 1, about: 'Sales of shops, online shops and restaurants against the month before.' },
  { id: 'us-durables', country: 'US', name: 'Durable goods orders m/m', category: 'business', importance: 2, ...PERCENT, title: /^Durable Goods Orders m\/m$/, release: from('census', /^Advance Report on Durable Goods/), series: census('durable_goods'), lag: 1, about: 'New orders for goods made to last three years or more. Aircraft make it jump.' },
  { id: 'us-factory', country: 'US', name: 'Factory orders m/m', category: 'business', importance: 1, ...PERCENT, title: /^Factory Orders m\/m$/, release: from('census', /^Full Report - Manufacturers/), series: census('mfg_orders'), lag: 2, about: 'New orders of all manufacturers against the month before.' },
  { id: 'us-business-inventories', country: 'US', name: 'Business inventories m/m', category: 'business', importance: 1, ...PERCENT, title: /^Business Inventories m\/m$/, release: from('census', /^Manufacturing and Trade: Inventories/), series: census('business_sales'), lag: 2, about: 'Goods held by manufacturers, wholesalers and shops against the month before.' },
  { id: 'us-wholesale-inventories', country: 'US', name: 'Wholesale inventories m/m', category: 'business', importance: 1, ...PERCENT, title: /^(Final) Wholesale Inventories m\/m$/, release: from('census', /^Monthly Wholesale Trade/), series: census('wholesale'), lag: 2, estimates: true, about: 'Goods held by wholesalers against the month before.' },
  { id: 'us-wholesale-inventories-early', country: 'US', name: 'Wholesale inventories m/m', category: 'business', importance: 1, ...PERCENT, title: /^(Prelim) Wholesale Inventories m\/m$/, release: from('census', /^Advance Economic Indicators Report/), series: census('adv_mwts'), lag: 1, about: 'The first estimate of the goods held by wholesalers.' },
  { id: 'us-construction', country: 'US', name: 'Construction spending m/m', category: 'housing', importance: 1, ...PERCENT, title: /^Construction Spending m\/m$/, release: from('census', /^Construction Spending/), series: census('construction_value'), lag: 2, about: 'Money spent on building against the month before.' },
  { id: 'us-housing-starts', country: 'US', name: 'Housing starts', category: 'housing', importance: 1, unit: 'M', decimals: 2, title: /^Housing Starts$/, release: from('census', /^New Residential Construction/), series: census('housing_starts:level', 1e-6), lag: 1, about: 'Homes on which building began, as an annual rate.' },
  { id: 'us-new-homes', country: 'US', name: 'New home sales', category: 'housing', importance: 1, unit: 'K', decimals: 0, title: /^New Home Sales$/, release: from('census', /^New Residential Sales$/), series: census('home_sales:level', 1e-3), lag: 1, about: 'New single-family homes sold, as an annual rate.' },
  { id: 'us-trade', country: 'US', name: 'Trade balance', category: 'trade', importance: 1, unit: 'B', decimals: 1, title: /^Trade Balance$/, release: from('census', /^U\.S\. International Trade in Goods and Services$/), series: census('intl_trade:level'), lag: 2, about: 'Exports minus imports of goods and services, in US dollars.' },
  { id: 'us-goods-trade', country: 'US', name: 'Goods trade balance', category: 'trade', importance: 1, unit: 'B', decimals: 1, title: /^Goods Trade Balance$/, release: from('census', /^Advance Economic Indicators Report/), series: census('adv_intl_trade:level'), lag: 1, about: 'The first estimate of exports minus imports of goods, in US dollars.' },
  { id: 'us-fed-rate', country: 'US', name: 'Fed interest rate decision', category: 'rates', importance: 3, unit: '%', decimals: 2, title: /^Federal Funds Rate$/, release: from('fed', /^FOMC Meeting$/), series: { feed: 'fed', id: 'fed-funds', read: 'level' }, lag: 'day', about: 'The upper end of the range the Fed sets for overnight loans between banks.' },
  { id: 'us-fomc-press', country: 'US', name: 'FOMC press conference', category: 'rates', importance: 3, unit: null, decimals: 0, title: /^FOMC Press Conference$/, release: from('fed', /^FOMC Press Conference$/), lag: 'day', about: 'The Fed chair explains the decision and takes questions.' },
  { id: 'us-fomc-minutes', country: 'US', name: 'FOMC meeting minutes', category: 'rates', importance: 3, unit: null, decimals: 0, title: /^FOMC Meeting Minutes$/, release: from('fed', /^FOMC Minutes$/), lag: 'day', about: 'What was said at the last rate meeting, three weeks later.' },
  { id: 'us-beige-book', country: 'US', name: 'Beige Book', category: 'rates', importance: 1, unit: null, decimals: 0, title: /^Beige Book$/, release: from('fed', /^Beige Book$/), lag: 'day', about: 'How the economy is doing in each of the Fed’s twelve districts, in words.' },

  // Euro area
  { id: 'eu-cpi-flash', country: 'EU', name: 'CPI y/y, flash estimate', category: 'prices', importance: 3, ...PERCENT, title: /^CPI Flash Estimate y\/y$/, release: HICP_FLASH, series: { feed: 'eurostat-hicp', id: 'hicp', read: 'level' }, lag: 'flash', about: 'The first estimate of euro area inflation. The ECB aims at 2%.' },
  { id: 'eu-core-cpi-flash', country: 'EU', name: 'Core CPI y/y, flash estimate', category: 'prices', importance: 3, ...PERCENT, title: /^Core CPI Flash Estimate y\/y$/, release: HICP_FLASH, series: { feed: 'eurostat-hicp-core', id: 'hicp-core', read: 'level' }, lag: 'flash', about: 'The first estimate of euro area inflation without energy, food, alcohol and tobacco.' },
  { id: 'eu-cpi-final', country: 'EU', name: 'CPI y/y, final', category: 'prices', importance: 1, ...PERCENT, title: /^Final CPI y\/y$/, release: HICP, series: { feed: 'eurostat-hicp', id: 'hicp', read: 'level' }, lag: 1, estimates: true, about: 'Euro area inflation once every member has reported.' },
  { id: 'eu-core-cpi-final', country: 'EU', name: 'Core CPI y/y, final', category: 'prices', importance: 1, ...PERCENT, title: /^Final Core CPI y\/y$/, release: HICP, series: { feed: 'eurostat-hicp-core', id: 'hicp-core', read: 'level' }, lag: 1, estimates: true, about: 'Euro area inflation without energy, food, alcohol and tobacco, once every member has reported.' },
  { id: 'eu-ppi', country: 'EU', name: 'PPI m/m', category: 'prices', importance: 1, ...PERCENT, title: /^PPI m\/m$/, release: from('eurostat', /^Industrial producer prices/), series: { feed: 'eurostat-ppi', id: 'ppi', read: 'level' }, lag: 2, about: 'What manufacturers in the euro area are paid at home, against the month before.' },
  { id: 'eu-unemployment', country: 'EU', name: 'Unemployment rate', category: 'jobs', importance: 1, ...PERCENT, title: /^Unemployment Rate$/, release: from('eurostat', /^Unemployment$/), series: { feed: 'eurostat-unemployment', id: 'unemployment', read: 'level' }, lag: 2, about: 'Share of the euro area’s labor force that is looking for work.' },
  { id: 'eu-gdp', country: 'EU', name: 'GDP q/q', category: 'growth', importance: 2, ...PERCENT, title: /^(Prelim Flash|Flash|Prelim|Revised|Final) GDP q\/q$/, release: from('eurostat', /^(Preliminary flash estimate GDP|Flash estimate GDP|GDP main aggregates and employment$)/), series: { feed: 'eurostat-gdp', id: 'gdp', read: 'level' }, lag: 'quarter', estimates: true, about: 'Growth of the euro area’s economy after inflation, against the quarter before.' },
  { id: 'eu-employment', country: 'EU', name: 'Employment change q/q', category: 'jobs', importance: 1, ...PERCENT, title: /^(Flash|Final) Employment Change q\/q$/, release: from('eurostat', /^(Flash estimate GDP and employment|GDP main aggregates and employment$)/), series: { feed: 'eurostat-employment', id: 'employment', read: 'level' }, lag: 'quarter', estimates: true, about: 'People in work in the euro area against the quarter before.' },
  { id: 'eu-retail', country: 'EU', name: 'Retail sales m/m', category: 'consumer', importance: 1, ...PERCENT, title: /^Retail Sales m\/m$/, release: from('eurostat', /^Retail trade$/), series: { feed: 'eurostat-retail', id: 'retail', read: 'level' }, lag: 2, about: 'Volume sold by the euro area’s shops against the month before.' },
  { id: 'eu-industry', country: 'EU', name: 'Industrial production m/m', category: 'business', importance: 1, ...PERCENT, title: /^Industrial Production m\/m$/, release: from('eurostat', /^Industrial production$/), series: { feed: 'eurostat-industry', id: 'industry', read: 'level' }, lag: 2, about: 'Output of factories, mines and power plants in the euro area.' },
  { id: 'eu-trade', country: 'EU', name: 'Trade balance', category: 'trade', importance: 1, unit: 'B', decimals: 1, title: /^Trade Balance$/, release: from('eurostat', /^International trade in goods$/), series: { feed: 'eurostat-trade', id: 'trade', read: 'level', scale: 1e-3 }, lag: 2, about: 'The euro area’s exports minus imports of goods, seasonally adjusted, in euros.' },
  { id: 'eu-deposit-rate', country: 'EU', name: 'ECB deposit rate decision', category: 'rates', importance: 3, unit: '%', decimals: 2, title: /^Deposit Facility Rate$/, release: from('ecb', /^Monetary policy decision$/), with: 'eu-refinancing-rate', series: { feed: 'ecb', id: 'ecb-deposit', read: 'level' }, lag: 'day', about: 'What banks earn on money left at the ECB: the rate that steers the market.' },
  { id: 'eu-refinancing-rate', country: 'EU', name: 'ECB main refinancing rate', category: 'rates', importance: 3, unit: '%', decimals: 2, title: /^Main Refinancing Rate$/, release: from('ecb', /^Monetary policy decision$/), series: { feed: 'ecb', id: 'ecb-refinancing', read: 'level' }, lag: 'day', about: 'What banks pay to borrow from the ECB for a week.' },

  // United Kingdom
  { id: 'uk-cpi', country: 'UK', name: 'CPI y/y', category: 'prices', importance: 3, ...PERCENT, title: /^CPI y\/y$/, release: ONS_PRICES, series: { feed: 'ons-d7g7', id: 'd7g7', read: 'level' }, lag: 1, about: 'Consumer prices against a year before. The Bank of England aims at 2%.' },
  { id: 'uk-core-cpi', country: 'UK', name: 'Core CPI y/y', category: 'prices', importance: 2, ...PERCENT, title: /^Core CPI y\/y$/, release: ONS_PRICES, series: { feed: 'ons-dko8', id: 'dko8', read: 'level' }, lag: 1, about: 'Consumer prices without energy, food, alcohol and tobacco against a year before.' },
  { id: 'uk-rpi', country: 'UK', name: 'RPI y/y', category: 'prices', importance: 1, ...PERCENT, title: /^RPI y\/y$/, release: ONS_PRICES, series: { feed: 'ons-czbh', id: 'czbh', read: 'level' }, lag: 1, about: 'The older price index, still used for index-linked bonds and rail fares.' },
  { id: 'uk-gdp-monthly', country: 'UK', name: 'GDP m/m', category: 'growth', importance: 3, ...PERCENT, title: /^GDP m\/m$/, release: from('ons', /^GDP monthly estimate, UK/), series: { feed: 'ons-ecyx', id: 'ecyx', read: 'level' }, lag: 2, about: 'Growth of the economy after inflation against the month before.' },
  { id: 'uk-gdp', country: 'UK', name: 'GDP q/q', category: 'growth', importance: 3, ...PERCENT, title: /^(Prelim|Revised|Final) GDP q\/q$/, release: from('ons', /^GDP (first quarterly estimate|quarterly national accounts), UK/), series: { feed: 'ons-ihyq', id: 'ihyq', read: 'level' }, lag: 'quarter', estimates: true, about: 'Growth of the economy after inflation against the quarter before.' },
  { id: 'uk-unemployment', country: 'UK', name: 'Unemployment rate', category: 'jobs', importance: 2, ...PERCENT, title: /^Unemployment Rate$/, release: ONS_JOBS, series: { feed: 'ons-mgsx', id: 'mgsx', read: 'level' }, lag: 3, ownLag: true, about: 'Share of the labor force looking for work, averaged over three months.' },
  { id: 'uk-earnings', country: 'UK', name: 'Average earnings 3m/y', category: 'jobs', importance: 3, ...PERCENT, title: /^Average Earnings Index 3m\/y$/, release: ONS_JOBS, series: { feed: 'ons-kac3', id: 'kac3', read: 'level' }, lag: 2, ownLag: true, about: 'Pay including bonuses over three months against the same months a year before.' },
  { id: 'uk-retail', country: 'UK', name: 'Retail sales m/m', category: 'consumer', importance: 2, ...PERCENT, title: /^Retail Sales m\/m$/, release: from('ons', /^Retail Sales[;,] Great Britain/i), series: { feed: 'ons-j5ec', id: 'j5ec', read: 'level' }, lag: 1, about: 'Volume sold by shops, fuel included, against the month before.' },
  { id: 'uk-borrowing', country: 'UK', name: 'Public sector net borrowing', category: 'government', importance: 1, unit: 'B', decimals: 1, title: /^Public Sector Net Borrowing$/, release: from('ons', /^Public sector finances, UK/), series: { feed: 'ons-j5ii', id: 'j5ii', read: 'level', scale: -1e-3 }, lag: 1, about: 'What the state spent beyond its income in the month, in pounds.' },
  { id: 'uk-current-account', country: 'UK', name: 'Current account', category: 'trade', importance: 1, unit: 'B', decimals: 1, title: /^Current Account$/, release: from('ons', /^Balance of payments, UK/), series: { feed: 'ons-hbop', id: 'hbop', read: 'level', scale: 1e-3 }, lag: 'quarter', about: 'Trade, income and transfers with the rest of the world, in pounds.' },
  { id: 'uk-goods-trade', country: 'UK', name: 'Goods trade balance', category: 'trade', importance: 1, unit: 'B', decimals: 1, title: /^Goods Trade Balance$/, release: from('ons', /^UK trade: [A-Z][a-z]+ \d{4}$/i), series: { feed: 'ons-boki', id: 'boki', read: 'level', scale: 1e-3 }, lag: 2, about: 'Exports minus imports of goods, in pounds.' },

  // Canada
  { id: 'ca-cpi-mom', country: 'CA', name: 'CPI m/m', category: 'prices', importance: 3, ...PERCENT, title: /^CPI m\/m$/, release: CA_CPI, series: statcan(41690973, 'percent'), lag: 1, about: 'Consumer prices against the month before.' },
  { id: 'ca-cpi-yoy', country: 'CA', name: 'CPI y/y', category: 'prices', importance: 3, ...PERCENT, title: /^CPI y\/y$/, release: CA_CPI, with: 'ca-cpi-mom', series: statcan(41690973, 'yearly'), lag: 1, about: 'Consumer prices against a year before. The Bank of Canada aims at 2%.' },
  { id: 'ca-employment', country: 'CA', name: 'Employment change', category: 'jobs', importance: 3, unit: 'K', decimals: 1, title: /^Employment Change$/, release: LFS, series: statcan(2062811, 'change'), lag: 1, about: 'People in work against the month before.' },
  { id: 'ca-unemployment', country: 'CA', name: 'Unemployment rate', category: 'jobs', importance: 3, ...PERCENT, title: /^Unemployment Rate$/, release: LFS, series: statcan(2062815), lag: 1, about: 'Share of the labor force that is looking for work.' },
  { id: 'ca-gdp', country: 'CA', name: 'GDP m/m', category: 'growth', importance: 3, ...PERCENT, title: /^GDP m\/m$/, release: from('statcan', /^Gross domestic product by industry$/), series: statcan(65201210, 'percent'), lag: 2, about: 'Growth of the economy after inflation against the month before.' },
  { id: 'ca-retail', country: 'CA', name: 'Retail sales m/m', category: 'consumer', importance: 2, ...PERCENT, title: /^Retail Sales m\/m$/, release: from('statcan', /^Retail trade$/), series: statcan(1446859483, 'percent'), lag: 2, about: 'Sales of shops against the month before.' },
  { id: 'ca-manufacturing', country: 'CA', name: 'Manufacturing sales m/m', category: 'business', importance: 1, ...PERCENT, title: /^Manufacturing Sales m\/m$/, release: from('statcan', /^Monthly Survey of Manufacturing$/), series: statcan(800450, 'percent'), lag: 2, about: 'Sales of manufacturers against the month before.' },
  { id: 'ca-product-prices', country: 'CA', name: 'Industrial product prices m/m', category: 'prices', importance: 1, ...PERCENT, title: /^IPPI m\/m$/, release: CA_PRODUCER, series: statcan(1230995983, 'percent'), lag: 1, about: 'What manufacturers are paid at the factory gate, against the month before.' },
  { id: 'ca-material-prices', country: 'CA', name: 'Raw material prices m/m', category: 'prices', importance: 1, ...PERCENT, title: /^RMPI m\/m$/, release: CA_PRODUCER, series: statcan(1230998135, 'percent'), lag: 1, about: 'What manufacturers pay for raw materials, against the month before.' },
  { id: 'ca-house-prices', country: 'CA', name: 'New house prices m/m', category: 'housing', importance: 1, ...PERCENT, title: /^NHPI m\/m$/, series: statcan(111955442, 'percent'), lag: 1, about: 'Prices of new homes against the month before.' },
  { id: 'ca-trade', country: 'CA', name: 'Trade balance', category: 'trade', importance: 1, unit: 'B', decimals: 1, title: /^Trade Balance$/, release: from('statcan', /^Canadian international merchandise trade$/), series: statcan(87008984, 'level', 1e-3), lag: 2, about: 'Exports minus imports of goods, in Canadian dollars.' },
];

const BY_ID = new Map(INDICATORS.map((i) => [i.id, i]));
export const indicatorById = (id: string): Indicator | null => BY_ID.get(id) ?? null;

/** The indicator a title of the week's export names, and which estimate of it. */
export function indicatorOf(country: string, title: string): { indicator: Indicator; estimate: string | null } | null {
  for (const indicator of INDICATORS) {
    const m = indicator.country === country ? indicator.title?.exec(title) : null;
    if (m != null) return { indicator, estimate: m[1]?.toLowerCase() ?? null };
  }
  return null;
}

// -- figures ---------------------------------------------------------------------------------------

/** `value` with `digits` decimals, without a minus sign in front of zero. */
export function rounded(value: number, digits: number): number {
  const r = Number(value.toFixed(digits));
  return r === 0 ? 0 : r;
}

/** The indicator's figure for `period`, from what its office has published. */
export function figure(indicator: Indicator, published: Published, period: string): number | null {
  const { series } = indicator;
  if (series === undefined) return null;
  const at = (p: string | null) => published.points.find((x) => x.period === p)?.value;
  const value = at(period);
  if (value === undefined) return null;
  if (series.read === 'level') return rounded(value * (series.scale ?? 1), indicator.decimals);
  const before = at(periodBefore(period, series.read === 'yearly' ? (period.includes('Q') ? 4 : 12) : 1));
  if (before === undefined || (series.read !== 'change' && before === 0)) return null;
  return rounded(series.read === 'change' ? (value - before) * (series.scale ?? 1) : (value / before - 1) * 100, indicator.decimals);
}

/** Every figure of the indicator that the published series gives, oldest first. */
export function history(indicator: Indicator, published: Published): Point[] {
  return published.points.flatMap(({ period }) => {
    const value = figure(indicator, published, period);
    return value === null ? [] : [{ period, value }];
  });
}

const HALF_DAY = 12 * 3_600_000;

/** The period whose figure comes out at `ts`: as the office's calendar says, otherwise by the indicator's usual lag. */
export function periodAt(indicator: Indicator, ts: number, releases: readonly Release[]): string | null {
  const quarterly = indicator.lag === 'quarter';
  if (indicator.lag === 'day') return new Date(ts).toISOString().slice(0, 10);
  const { release } = indicator;
  if (release !== undefined && indicator.ownLag !== true) {
    const entry = releases.find((r) => r.office === release.office && Math.abs(r.ts - ts) < HALF_DAY && r.period !== null && r.period.includes('Q') === quarterly && release.title.test(r.title));
    if (entry !== undefined) return entry.period;
  }
  const date = new Date(ts);
  const month = date.toISOString().slice(0, 7);
  if (indicator.lag === 'quarter') return periodBefore(`${date.getUTCFullYear()}-Q${Math.floor(date.getUTCMonth() / 3) + 1}`, 1);
  return periodBefore(month, indicator.lag === 'flash' ? (date.getUTCDate() <= 10 ? 1 : 0) : indicator.lag);
}

/** Sources whose last change is a date without a time. */
const DAY_ONLY: ReadonlySet<Office> = new Set(['ons']);

/** Whether `published` already holds what came out at `ts`. A quarter's second estimate has a figure before it: the one it replaces. */
export function isOut(indicator: Indicator, published: Published, ts: number): boolean {
  if (published.at === null || indicator.series === undefined) return true;
  return published.at >= ts - (DAY_ONLY.has(officeOf(indicator.series.feed)) ? HALF_DAY : 60_000);
}

// -- events without an entry ------------------------------------------------------------------------

const WORDS: readonly (readonly [Category, RegExp])[] = [
  ['holiday', /\bholiday\b/i],
  ['energy', /crude|natural gas|gas storage|\bOPEC|petroleum|API weekly/i],
  ['rates', /\bFOMC|\bFed\b|monetary|speaks|testif|press conference|\bMPC\b|\bBO[EJC]\b|\bECB\b|\bRB(A|NZ)\b|\bSNB\b|\bPBOC\b|prime rate|cash rate|bank rate|overnight rate|refinancing|policy rate|beige book|deliberations|\bbuba\b|interest rate/i],
  ['housing', /home|housing|house|\bHPI\b|building|mortgage|construction|dwelling/i],
  ['prices', /\bCPI\b|\bPPI\b|\bSPPI\b|\bWPI\b|\bRPI\b|inflation|price/i],
  ['jobs', /employ|jobless|unemploy|payroll|claims|earnings|wage|\bjob|claimant|labou?r/i],
  ['bonds', /auction|\bbond|\bTIC\b|\bbill\b/i],
  ['trade', /trade balance|current account|\bimports?\b|\bexports?\b|foreign direct/i],
  ['government', /budget|public sector|borrow|fiscal|president|election|treasury/i],
  ['growth', /\bGDP\b|leading index|economic activity|productivity|personal income/i],
  ['consumer', /retail|consumer|spending|realized sales|credit card|household/i],
  ['business', /\bPMI\b|\bISM\b|manufactur|orders|inventor|business|\bZEW\b|\bifo\b|tankan|confidence|capacity|industr|production|sentiment|expectations|credit|services/i],
];

export const categoryOf = (title: string): Category => WORDS.find(([, words]) => words.test(title))?.[0] ?? 'other';

/** Ordinary words in the export's titles. Names of people, places and surveys are not among them, so they keep their capitals. */
const PLAIN = new Set(
  (
    'account activity adjusted advance agricultural approvals area auction average balance bank bond bonds borrowing budget building business capacity capital cash change claimant claims commodity conditions ' +
    'conference confidence construction consumer consumption controlled core cost costs count credit crude current decision deliberations delinquencies demand development direct domestic durable earnings economic ' +
    'employment energy estimate expectations expenditure exports factory final financial flash food foreign forecasts funds gas gauge goods hearings holiday home hourly house household housing import imports income ' +
    'index indicator indicators industrial inflation inventories inventory investment investor job jobless jobs labor labour leading lending letter level loans machine machinery manufacturing market meeting mergers ' +
    'median minutes monetary money monthly mortgage natural new official oil openings operating opinion orders output outlook participation pending per permits personal policy preliminary prelim press price prices ' +
    'private production productivity profits projections public quarterly rate real report requests reserves retail revised sales sector securities sentiment services speaks spending starts statement storage summary ' +
    'supply survey testifies tool total trade trimmed unemployment unit utilization vehicle votes wage wages wholesale work ' +
    'advertisements arrivals barometer bulletin card climate company corporate currency cuts existing individuals industry loan meetings monitor motor net officer optimism prime purchases realized small statistical visitor weekly'
  ).split(' '),
);

/** `Unemployment Claims` as `Unemployment claims`, the way the calendar writes its own names. */
export const plainTitle = (title: string): string => title.replace(/(?<= )[A-Z][a-z]+(?![\w'’])/g, (word) => (PLAIN.has(word.toLowerCase()) ? word.toLowerCase() : word));
