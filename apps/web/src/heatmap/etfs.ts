/**
 * What an ETF holds, read from its name: funds say it there, and no free source lists it. The first
 * rule that fits wins, so "2X Long SNDK" is leveraged before it is anything else.
 */

const RULES: readonly (readonly [string, RegExp])[] = [
  ['Leveraged and inverse', /\b\d(?:\.\d+)?x\b|\bultra(?!-?\s?short (?:term|duration|income))|\bbull\b|\bbear\b|\binverse\b|\bproshares short\b|t-rex|\bdaily target\b/i],
  ['Volatility', /\bvix\b|volatility/i],
  ['Crypto', /bitcoin(?! drip| mining)|ether(?:eum)?\b|solana|\bcrypto(?! industry)|hashdex/i],
  ['Commodities', /\bgold (?:trust|shares|etf)|\bgold etf|sourced gold|silver (?:trust|etf)|physical|\boil fund|natural gas fund|copper index|commodit|\bcmd\b|wheat|corn fund|tanker/i],
  ['Real estate', /real estate|\breit\b/i],
  ['Bonds', /bond|treasury|t-bill|\btips\b|\bclo\b|floating rate|fixed income|high yield (?!equity|dividend)|flexible income|securitized|sukuk|ultra short income|\bbox etf|total return/i],
  ['Mixed assets', /all weather|\balternatives?\b|multi-asset/i],
  ['Option income', /covered call|option income|premium income|enhanced options|defined protection|dividend income|equity focus/i],
  ['International stocks', /msci|emerging|international|\beafe\b|china|japan|korea|taiwan|brazil|india|germany|chile|argentina|ex-us|total world|country|star market/i],
  ['Sector and theme', /technolog|semiconductor|semi\b|biotech|energy|utilities|health|financial|sector|miners|uranium|innovation|robotics|artificial|a\.i\.|\bai\b|quantum|cyber|software|solar|clean|space|defen[cs]e|aerospace|lithium|battery|rare earth|steel|\bwater\b|infrastructure|industry|industrials|internet|blockchain|digital transformation|memory|photonics|data center|oil services|timber|magnificent|mining/i],
];

export const US_STOCKS = 'US stocks';

export function assetClassOf(name: string): string {
  return RULES.find(([, pattern]) => pattern.test(name))?.[0] ?? US_STOCKS;
}

const ISSUERS: readonly (readonly [string, RegExp])[] = [
  ['iShares', /ishares|iboxx/i],
  ['Vanguard', /vanguard/i],
  ['State Street', /spdr|state street/i],
  ['Invesco', /invesco/i],
  ['Direxion', /direxion/i],
  ['ProShares', /proshares/i],
  ['Global X', /global x/i],
  ['Franklin', /franklin/i],
  ['GraniteShares', /graniteshares/i],
  ['Innovator', /innovator/i],
  ['VanEck', /vaneck/i],
  ['ARK', /\bark\b/i],
  ['abrdn', /abrdn/i],
  ['Fidelity', /fidelity/i],
  ['Roundhill', /roundhill/i],
];

export function issuerOf(name: string): string {
  return ISSUERS.find(([, pattern]) => pattern.test(name))?.[0] ?? 'Others';
}
