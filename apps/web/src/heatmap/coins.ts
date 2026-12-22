/** What a coin is for, by CoinGecko id. Coins not listed here go under "Other coins". */

const CATEGORIES: Record<string, string> = {
  Money: 'bitcoin litecoin bitcoin-cash bitcoin-cash-sv ripple stellar monero zcash dash decred kaspa nexo pi-network beldex mimblewimblecoin gomining',
  'Smart contracts':
    'ethereum solana tron cardano avalanche-2 sui the-open-network hedera-hashgraph near algorand polkadot internet-computer ethereum-classic aptos cosmos canton-network vechain tezos sei-network monad celestia mantle arbitrum optimism polygon-ecosystem-token starknet blockstack kaia flare-networks conflux-token neo vaulta sonic-3 iota xdce-crowd-sale midnight-3 injective-protocol plasma bnb binancecoin gnosis terra-luna theta-token',
  DeFi: 'hyperliquid uniswap aave ethena ondo-finance morpho sky jupiter-exchange-solana raydium pendle lido-dao ether-fi curve-dao-token just sun-token pancakeswap-token aster-2 thorchain compound-governance-token olympus kamino debridge fluid instadapp lighter derive aero meteora world-liberty-financial falcon-finance-ff',
  'Exchange tokens': 'leo-token whitebit crypto-com-chain okb bitget-token gatechain-token kucoin-shares htx-dao btse-token mx-token swissborg backpack trust-wallet-token bittorrent',
  Memes: 'dogecoin shiba-inu pepe bonk floki official-trump pudgy-penguins spx6900 dogwifcoin memecore pump-fun apenft useless-3 bianrensheng yzy ape-and-pepe',
  'AI and data': 'bittensor render-token fetch-ai worldcoin-wld virtual-protocol akash-network the-graph filecoin arweave grass sentient kite-2 venice-token geodnet origintrail vision-3 sosovalue celium',
  Infrastructure: 'chainlink quant-network layerzero pyth-network ethereum-name-service basic-attention-token jasmycoin zebec-network quantum-resistant-ledger impossible-cloud-network-token',
  'Gold and silver': 'tether-gold pax-gold kinesis-gold kinesis-silver',
};

const BY_ID = new Map(Object.entries(CATEGORIES).flatMap(([name, ids]) => ids.split(' ').map((id) => [id, name] as const)));

export const OTHER_COINS = 'Other coins';
export const categoryOf = (id: string): string => BY_ID.get(id) ?? OTHER_COINS;

/** Shares sold as tokens and private credit in units: listed with the coins, but not coins. */
const NOT_A_COIN = /^figure-heloc$|xstock$|bstocks?$|bstocks-tokenized-stock$|^tradable-|tokenized-stock/;
export const isCoin = (id: string): boolean => !NOT_A_COIN.test(id);

/**
 * Whether a coin is made to hold a value (dollars, euros, treasury bills): priced near one unit of
 * money, or named after what it holds, and hardly moving over any window. Without a figure for a
 * month there is too little to tell.
 */
export function isPegged(q: { name: string; symbol: string; price: number | null; change: Record<'24h' | '7d' | '30d', number | null> }): boolean {
  const { '24h': day, '7d': week, '30d': month } = q.change;
  if (q.price === null || day === null || Math.abs(day) > 0.008 || Math.abs(week ?? 0) > 0.012 || Math.abs(month ?? 0) > 0.035) return false;
  return (q.price > 0.9 && q.price < 1.35) || /usd|eur|dollar|treasur|t-?bill|fund|yield/i.test(`${q.name} ${q.symbol}`);
}
