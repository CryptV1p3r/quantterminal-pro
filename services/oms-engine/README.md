# services/oms-engine: execution daemon (Phase 2)

Reserved for the server-side OCO/OTO bracket OMS: Python (FastAPI, asyncio) plus a TypeScript
daemon over a SQLite WAL state machine, with CCXT Pro, Tradovate, IBKR and Hyperliquid
(EIP-712 session-key) adapters and the paper engine. It consumes the canonical `BracketOrder`
and `PortfolioPosition` primitives from `packages/sdk-python` / `packages/sdk-ts`, whose
state/leg-status rules are already enforced by the shared conformance suite.

Built in Phase 2. Not yet a workspace member.
