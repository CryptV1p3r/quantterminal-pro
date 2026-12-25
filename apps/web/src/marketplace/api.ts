/**
 * The OMS's creator marketplace, copy-trading router and verified track records.
 *
 * Creators upload compiled WebAssembly modules; the OMS runs them in its sandbox, audits them
 * (six checks for strategies, determinism and repaint checks for indicators) and signs the
 * result as the listing's badge. No route ever returns a module's bytes: subscribers get
 * outputs and backtests, never code. Prices are bookkeeping in the OMS (charges, refunds and
 * disputes); no payment is collected here.
 *
 * Track-record credentials (a read-only Binance key, an IBKR Flex token) are sent once in the
 * request body from React state and never stored, logged or echoed by the OMS.
 */

import type { ModuleManifest, TrackRecord } from '@quantterminal/quant-wasm/social';
import type { BacktestResult } from '@quantterminal/quant-wasm/strategy';
import type { Envelope } from '../oms/attest.ts';
import { omsRequest, type OmsConnection } from '../screener/omsAlerts.ts';

export type PricingModel = 'free' | 'subscription' | 'usage' | 'performance';

export interface Pricing {
  model: PricingModel;
  price?: number | null;
  period_days?: number | null;
  price_per_run?: number | null;
  fee_rate?: number | null;
  currency: string;
}

export type Stage = 'paper' | 'validated' | 'live' | 'suspended';

export interface Provenance {
  symbol: string;
  venue: string;
  timeframe: string;
  bars: number;
  first_ts: number;
  last_ts: number;
  sha256: string;
}

/** The signed payload of a listing's audit badge. */
export interface BadgePayload {
  type: 'quantterminal.marketplace-badge';
  listing_id: string;
  module_hash: string;
  kind: 'indicator' | 'strategy';
  name: string;
  version: string;
  issued_at: number;
  data: Provenance;
  audit: 'six-checks' | 'indicator';
  passed: boolean;
  report_sha256: string;
  failed?: string[];
  checks?: Record<string, boolean>;
  metrics?: { sharpe: number | null; sortino: number | null; max_drawdown: number | null; total_return: number | null; trade_count: number | null };
  deterministic?: boolean;
  repaints?: boolean;
  fuel_per_bar?: number;
}

export interface Listing {
  listing_id: string;
  creator_id: string;
  creator_name: string;
  kind: 'indicator' | 'strategy';
  title: string;
  description: string;
  module_hash: string;
  manifest: ModuleManifest;
  pricing: Pricing;
  leader_account: string | null;
  leader_equity: number | null;
  created_at: number;
  status: 'listed' | 'delisted';
  stage: Stage | null;
  /** The signed badge envelope; verify it before trusting `payload`. */
  badge: Envelope;
  subscribers: number;
}

export interface AuditData {
  symbol: string;
  venue: string;
  timeframe: string;
  start_ms?: number;
  end_ms?: number;
}

export interface ListingIn {
  title: string;
  description: string;
  /** The module, base64. */
  module: string;
  pricing: Pricing;
  audit?: AuditData;
  leader_account?: string;
  leader_equity?: number;
}

export interface Entitlement {
  listing_id: string;
  model: PricingModel;
  active_until: number | null;
  created_at: number;
  active: boolean;
}

export interface RunIn {
  symbol: string;
  venue: string;
  timeframe: string;
  start_ms?: number;
  end_ms?: number;
  params?: Record<string, number>;
}

export type RunResult = ({ outputs: Record<string, (number | null)[]> } | BacktestResult) & { fuel: number; ts_open: number[]; charge_id?: string };

export interface Charge {
  charge_id: string;
  listing_id: string;
  buyer_id: string;
  creator_id: string;
  kind: 'subscription' | 'usage' | 'performance' | 'refund';
  amount: number;
  currency: string;
  ts: number;
  detail: Record<string, unknown>;
  refund_of: string | null;
}

export interface Dispute {
  dispute_id: string;
  charge_id: string;
  listing_id: string;
  buyer_id: string;
  creator_id: string;
  reason: string;
  status: 'open' | 'escalated' | 'refunded' | 'rejected' | 'denied';
  opened_at: number;
  updated_at: number;
  history: { ts: number; by: string; action: string; note: string }[];
}

export interface StageEntry {
  stage: Stage;
  ts: number;
  reason: string;
  evidence: Record<string, unknown>;
}

/** What a strategy signalled on paper; other orders with its hash are only counted (`left_out`). */
export interface PaperRecord {
  trades: number;
  open: number;
  left_out: number;
  net_pnl: number;
  /** Of the trades one after the other, each by its return on the amount traded. */
  total_return: number;
  max_drawdown: number;
  days: number;
  track_record: TrackRecord | null;
}

export interface CopySettings {
  follower_equity: number;
  multiplier: number;
  max_fraction: number;
  max_qty: number | null;
  lot: number;
  max_slippage_bps: number;
  max_drawdown: number;
  on_trip: 'flatten' | 'cancel';
}

export interface CopySubscription {
  sub_id: string;
  listing_id: string;
  follower_id: string;
  account_id: string;
  venue: string;
  settings: CopySettings;
  status: 'active' | 'tripped' | 'stopped';
  peak_equity: number;
  created_at: number;
  updated_at: number;
  trip_reason: string | null;
  equity: number;
  net_pnl: number;
  drawdown: number;
  open_copies: number;
  copies: { leader_order_id: string; copy_order_id: string | null; status: string; reason: string | null; qty: number; ts: number }[];
}

export interface CopyEvent {
  seq: number;
  ts: number;
  kind: string;
  detail: Record<string, unknown>;
}

/** The signed payload of a verified track record. */
export interface TrackRecordPayload {
  type: 'quantterminal.track-record';
  record_id: string;
  user_id: string;
  user_name: string;
  provider: 'hyperliquid' | 'binance' | 'ibkr';
  account: string;
  ownership: string;
  source: string;
  window: string;
  currency: string;
  /** Whether the source tells profit from deposits. Without that there is no P&L and no performance. */
  flows_adjusted: boolean;
  /** Points and period; a record of an older OMS has them in its metrics only. */
  points?: number;
  first_ts?: number;
  last_ts?: number;
  first_equity: number;
  last_equity: number;
  net_pnl: number | null;
  series_sha256: string;
  metrics: TrackRecord | null;
  verified_at: number;
}

export interface TrackRecordView {
  record_id: string;
  user_id: string;
  user_name: string;
  provider: TrackRecordPayload['provider'];
  account: string;
  created_at: number;
  record: TrackRecordPayload;
  envelope: Envelope;
}

export interface Challenge {
  challenge_id: string;
  message: string;
  expires_at: number;
}

const id = encodeURIComponent;

export const listings = (conn: OmsConnection) => omsRequest<Listing[]>(conn, 'GET', '/v1/marketplace/listings');
export const createListing = (conn: OmsConnection, body: ListingIn) => omsRequest<Listing>(conn, 'POST', '/v1/marketplace/listings', body);
export const delist = (conn: OmsConnection, listingId: string) => omsRequest<Listing>(conn, 'POST', `/v1/marketplace/listings/${id(listingId)}/delist`);
export const entitlements = (conn: OmsConnection) => omsRequest<Entitlement[]>(conn, 'GET', '/v1/marketplace/entitlements');
export const subscribe = (conn: OmsConnection, listingId: string) =>
  omsRequest<{ listing_id: string; active_until: number | null; charge_id: string | null }>(conn, 'POST', `/v1/marketplace/listings/${id(listingId)}/subscribe`);
export const unsubscribe = (conn: OmsConnection, listingId: string) => omsRequest<undefined>(conn, 'POST', `/v1/marketplace/listings/${id(listingId)}/unsubscribe`);
export const runListing = (conn: OmsConnection, listingId: string, body: RunIn) => omsRequest<RunResult>(conn, 'POST', `/v1/marketplace/listings/${id(listingId)}/run`, body);
export const settle = (conn: OmsConnection, listingId: string) => omsRequest<Charge[]>(conn, 'POST', `/v1/marketplace/listings/${id(listingId)}/settle`);
export const stages = (conn: OmsConnection, listingId: string) => omsRequest<StageEntry[]>(conn, 'GET', `/v1/marketplace/listings/${id(listingId)}/stages`);
export const paperRecord = (conn: OmsConnection, listingId: string) => omsRequest<PaperRecord>(conn, 'GET', `/v1/marketplace/listings/${id(listingId)}/paper`);
export const promote = (conn: OmsConnection, listingId: string) => omsRequest<Listing>(conn, 'POST', `/v1/marketplace/listings/${id(listingId)}/promote`);
export const suspend = (conn: OmsConnection, listingId: string, note: string) => omsRequest<Listing>(conn, 'POST', `/v1/marketplace/listings/${id(listingId)}/suspend`, { note });
export const charges = (conn: OmsConnection) => omsRequest<Charge[]>(conn, 'GET', '/v1/marketplace/charges');
export const openDispute = (conn: OmsConnection, chargeId: string, reason: string) =>
  omsRequest<Dispute>(conn, 'POST', `/v1/marketplace/charges/${id(chargeId)}/dispute`, { reason });
export const disputes = (conn: OmsConnection) => omsRequest<Dispute[]>(conn, 'GET', '/v1/marketplace/disputes');
export const respond = (conn: OmsConnection, disputeId: string, action: 'refund' | 'reject', note: string) =>
  omsRequest<Dispute>(conn, 'POST', `/v1/marketplace/disputes/${id(disputeId)}/respond`, { action, note });
export const escalate = (conn: OmsConnection, disputeId: string, note: string) => omsRequest<Dispute>(conn, 'POST', `/v1/marketplace/disputes/${id(disputeId)}/escalate`, { note });
export const resolveDispute = (conn: OmsConnection, disputeId: string, outcome: 'refund' | 'deny', note: string) =>
  omsRequest<Dispute>(conn, 'POST', `/v1/marketplace/disputes/${id(disputeId)}/resolve`, { outcome, note });

export const copySubscribe = (conn: OmsConnection, body: CopySettings & { listing_id: string; account_id: string; venue: string }) =>
  omsRequest<CopySubscription>(conn, 'POST', '/v1/copy/subscriptions', { ...body, max_qty: body.max_qty ?? undefined });
export const copySubscriptions = (conn: OmsConnection) => omsRequest<CopySubscription[]>(conn, 'GET', '/v1/copy/subscriptions');
export const copyStop = (conn: OmsConnection, subId: string) => omsRequest<CopySubscription>(conn, 'POST', `/v1/copy/subscriptions/${id(subId)}/stop`);
export const copyResume = (conn: OmsConnection, subId: string) => omsRequest<CopySubscription>(conn, 'POST', `/v1/copy/subscriptions/${id(subId)}/resume`);
export const copyEvents = (conn: OmsConnection, subId: string) => omsRequest<CopyEvent[]>(conn, 'GET', `/v1/copy/subscriptions/${id(subId)}/events`);

export const trackRecords = (conn: OmsConnection, userId?: string) =>
  omsRequest<TrackRecordView[]>(conn, 'GET', `/v1/track-records${userId === undefined ? '' : `?user_id=${id(userId)}`}`);
export const hyperliquidChallenge = (conn: OmsConnection, address: string) => omsRequest<Challenge>(conn, 'POST', '/v1/track-records/hyperliquid/challenge', { address });
export const verifyHyperliquid = (conn: OmsConnection, challengeId: string, signature: string, window: string) =>
  omsRequest<TrackRecordView>(conn, 'POST', '/v1/track-records/hyperliquid', { challenge_id: challengeId, signature, window });
export const verifyBinance = (conn: OmsConnection, apiKey: string, apiSecret: string, snapshot: 'SPOT' | 'FUTURES') =>
  omsRequest<TrackRecordView>(conn, 'POST', '/v1/track-records/binance', { api_key: apiKey, api_secret: apiSecret, snapshot });
export const verifyIbkr = (conn: OmsConnection, token: string, queryId: string) => omsRequest<TrackRecordView>(conn, 'POST', '/v1/track-records/ibkr', { token, query_id: queryId });
export const linkRecord = (conn: OmsConnection, listingId: string, recordId: string) =>
  omsRequest<TrackRecordView[]>(conn, 'POST', `/v1/marketplace/listings/${id(listingId)}/track-records`, { record_id: recordId });
export const listingRecords = (conn: OmsConnection, listingId: string) => omsRequest<TrackRecordView[]>(conn, 'GET', `/v1/marketplace/listings/${id(listingId)}/track-records`);

/** Standard base64 of a file's bytes (the module travels inside the JSON body). */
export function moduleBase64(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}
