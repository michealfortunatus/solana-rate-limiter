# ⚡ Solana Rate Limiter

> A traditional backend rate limiter rebuilt as a Solana program.
>
> Pattern: **Token-Bucket algorithm** — fully on-chain in Rust (Anchor), with a TypeScript CLI, a React web app, and a 10-test suite.

---

## 🔗 Devnet

| | |
|---|---|
| **Program ID** | `RLim1111111111111111111111111111111111111111` |
| **Explorer** | [View program](https://explorer.solana.com/address/RLim1111111111111111111111111111111111111111?cluster=devnet) |
| **Deploy tx** | _(update after `anchor deploy`)_ |
| **Example consume (allowed)** | _(update after first run)_ |
| **Example consume (rejected)** | _(update after first run)_ |

---

## 📁 Project Structure

```
solana-rate-limiter/
├── programs/
│   └── solana-rate-limiter/
│       ├── Cargo.toml
│       └── src/
│           └── lib.rs          ← Full Anchor program (token bucket)
├── tests/
│   └── rate-limiter.ts         ← 10-test Anchor/Mocha suite
├── client/
│   └── cli.ts                  ← TypeScript CLI (ANSI-colored output)
├── app/                        ← React + Vite frontend
│   ├── src/
│   │   ├── App.tsx             ← Main UI: simulator, architecture, code
│   │   ├── utils/pda.ts        ← PDA derivation helpers
│   │   └── utils/program.ts    ← Anchor program factory
│   ├── index.html
│   ├── vite.config.ts
│   └── package.json
├── migrations/
│   └── deploy.ts               ← Post-deploy setup script
├── Anchor.toml
├── Cargo.toml                  ← Workspace root
├── package.json
└── tsconfig.json
```

---

## 🏗 Architecture: Web2 → Solana

### How it works in Web2

A Redis-backed token-bucket middleware sits in front of every API endpoint:

```
HTTP Request
    │
    ▼
┌─────────────────┐      ┌──────────────────────────────────────┐
│  API Server     │─────▶│  Rate Limiter Middleware             │
│  (Express /     │      │                                      │
│   FastAPI)      │      │  1. HGET rate:{user}:{ep} tokens     │
└─────────────────┘      │  2. Compute refill since last_ts     │
                         │  3. tokens >= cost → Allow / Deny    │
                         │  4. HSET back to Redis               │
                         └──────────────────────────────────────┘
                                         │
                                   ┌─────┴──────┐
                                   │   Redis    │
                                   │  (mutable, │
                                   │  trusted)  │
                                   └────────────┘
```

**Web2 characteristics:**
- State: Redis hash `rate:{user_id}:{endpoint}` with `tokens` + `last_refill_ts`
- Logic: Trusted middleware function on a centralized server
- Auth: API keys in headers — server decides if they're valid
- Audit: Application logs — operator-controlled, potentially mutable
- Failure: Redis outage = rate limiter broken or bypassed

### How it works on Solana

State lives in PDA accounts. Logic is a deployed, immutable program. Every operation is an atomic transaction verified by the validator network:

```
Signed Transaction
       │
       ▼
┌──────────────────────────────────────────────────────────────┐
│                   Solana Validator Network                    │
│                                                              │
│  ┌─────────────────────┐    ┌──────────────────────────────┐ │
│  │  RateLimiterConfig  │    │       BucketState            │ │
│  │  PDA Account        │    │       PDA Account            │ │
│  │  ───────────────    │    │  ──────────────────────      │ │
│  │  authority: Pubkey  │    │  user: Pubkey                │ │
│  │  resource_id:[u8;32]│    │  tokens: u64                 │ │
│  │  capacity: u64      │    │  last_refill_timestamp: u64  │ │
│  │  refill_rate: u64   │    │  total_consumed: u64         │ │
│  │  cost_per_request   │    │  total_rejected: u64         │ │
│  └─────────────────────┘    └──────────────────────────────┘ │
│               ▲                           ▲                   │
│               └────────────┬──────────────┘                   │
│                            │                                  │
│               ┌────────────┴────────────┐                    │
│               │  solana_rate_limiter    │                    │
│               │  Program (Rust/Anchor)  │                    │
│               │  • Refill tokens        │                    │
│               │  • Allow or Reject      │                    │
│               │  • Emit events          │                    │
│               └─────────────────────────┘                    │
└──────────────────────────────────────────────────────────────┘
```

### Concept Mapping

| Web2 Concept | Solana Equivalent |
|---|---|
| `HGET rate:{user}:{ep}` | Fetch `BucketState` PDA |
| Rate limit config (env var / DB row) | `RateLimiterConfig` PDA |
| `limiter.consume(user, resource)` | `consume` instruction |
| `POST /admin/users/:id/reset` | `refill_bucket` instruction (authority) |
| Application logs | Emitted events in transaction logs |
| Redis WATCH / MULTI (atomicity) | Single transaction (inherently atomic) |

---

## 📦 Account Design

### `RateLimiterConfig` — The Policy

```
Seeds: ["config", authority_pubkey, resource_id]
Size:  8 (discriminator) + 32 + 32 + 8 + 8 + 8 + 8 + 8 + 8 + 1 = 121 bytes
Rent:  ~0.0016 SOL
```

One per `(authority, resource)` pair. Stores the rate-limit policy. Analogous to a row in a `rate_limit_configs` database table — but deterministically addressable by anyone who knows the authority pubkey and resource ID.

### `BucketState` — The Per-User Token Bucket

```
Seeds: ["bucket", config_pda, user_pubkey]
Size:  8 + 32 + 32 + 32 + 8 + 8 + 8 + 8 + 1 = 137 bytes
Rent:  ~0.002 SOL (paid by user on first request)
```

One per `(config, user)` pair. This IS the rate-limit state for that user. Analogous to a Redis hash key — but tamper-proof and publicly readable by anyone.

---

## 🔄 Token-Bucket Algorithm

```rust
// On every consume() call:

let elapsed   = now - bucket.last_refill_timestamp;
let intervals = floor(elapsed / config.refill_interval_seconds);

if intervals > 0 {
    bucket.tokens = min(
        bucket.tokens + intervals * config.refill_rate,
        config.capacity
    );
    // Advance by intervals only — NOT to `now`
    // This preserves fractional interval time so users don't get free tokens
    bucket.last_refill_timestamp += intervals * config.refill_interval_seconds;
}

if bucket.tokens >= config.cost_per_request {
    bucket.tokens -= config.cost_per_request;
    // ✅ Allow — emit RequestAllowed event
} else {
    // 🚫 Reject — emit RequestRejected, return RateLimited error
}
```

**Why fractional preservation matters:** If the interval is 10s and the user calls at t=15s, they've completed 1 interval (+N tokens). We advance `last_refill_timestamp` by 10s (to t=10s), not to t=15s. The remaining 5s carries over to the next call. Without this, users would lose time between calls.

---

## ⚖️ Tradeoffs & Constraints

### ✅ Solana Advantages

| Property | Web2 | Solana |
|---|---|---|
| **Auditability** | Mutable server logs | Immutable on-chain events |
| **Transparency** | Opaque server logic | Open-source program, public state |
| **Trust** | Centralized operator | Cryptographic guarantees |
| **Composability** | Proprietary REST API | Any program can CPI into this |
| **Atomicity** | Redis WATCH/MULTI | Single transaction (inherently atomic) |
| **Uptime** | Your infra | Solana validator network |

### ⚠️ Solana Constraints

| Constraint | Detail |
|---|---|
| **Latency** | Each `consume()` ≈ 400ms confirmation vs 1ms Redis |
| **Transaction cost** | ≈ 0.000005 SOL per `consume()` call |
| **Account rent** | `BucketState` costs ≈ 0.002 SOL to open (refundable) |
| **Clock precision** | `Clock::unix_timestamp` can drift ±2s (fine for most limits) |
| **No background jobs** | Refill is lazy — happens on next `consume()`, not on a timer |
| **Throughput ceiling** | Single-account write contention limits ~1 tx/slot per bucket |

### 🤔 When to Use This Pattern

**Good fit:**
- Cross-program rate limiting (other Solana programs call via CPI)
- Trustless API quota enforcement (users can verify their own limit)
- Decentralized protocol governance with per-account caps
- On-chain subscription / metered access control

**Not a good fit:**
- High-frequency APIs (>10 req/sec per user) — block time is the bottleneck
- Pure Web2 applications with no blockchain requirement
- Systems where per-user account creation cost is prohibitive at scale

---

## 🚀 Quick Start

### Prerequisites

```bash
# Solana CLI
sh -c "$(curl -sSfL https://release.solana.com/v1.18.0/install)"

# Anchor (via avm)
cargo install --git https://github.com/coral-xyz/anchor avm --locked
avm install 0.30.1 && avm use 0.30.1

# Node deps
yarn install
```

### Build & Test

```bash
anchor build

# Run against local validator
anchor test

# Run against devnet (faster, needs funded wallet)
solana config set --url devnet
solana airdrop 2
anchor test --skip-local-validator
```

### Deploy to Devnet

```bash
solana config set --url devnet
anchor deploy

# Update program ID in Anchor.toml and program/src/lib.rs declare_id!()
# Then rebuild: anchor build && anchor deploy
```

### CLI Usage

```bash
# Initialize a rate-limit config:
# 10 token capacity, +5 refill every 5s, 1 token per request
yarn cli init-config "api/search" 10 5 5 1

# Open your token bucket (starts full)
yarn cli init-bucket "api/search"

# Make requests
yarn cli consume "api/search"   # ✅ ALLOWED
yarn cli consume "api/search"   # ✅ ALLOWED
# ... exhaust tokens ...
yarn cli consume "api/search"   # 🚫 RATE LIMITED

# Inspect on-chain state
yarn cli status "api/search"

# Admin operations
yarn cli refill "api/search"                         # reset to full
yarn cli drain  "api/search"                         # drain to zero
yarn cli refill "api/search" 7xKXabcd...             # target another user
```

### Frontend App

```bash
cd app
cp .env.example .env.local
# Edit VITE_PROGRAM_ID after deploy
npm install
npm run dev
# → http://localhost:5173
```

---

## 🔌 CPI Integration

Use this rate limiter as a composable primitive inside your own Solana program:

```rust
use solana_rate_limiter::cpi;

pub fn your_instruction(ctx: Context<YourCtx>) -> Result<()> {
    // Gate behind rate limiter — one CPI call
    cpi::consume(
        CpiContext::new(
            ctx.accounts.rate_limiter_program.to_account_info(),
            cpi::accounts::Consume {
                config: ctx.accounts.rl_config.to_account_info(),
                bucket: ctx.accounts.rl_bucket.to_account_info(),
                user:   ctx.accounts.user.to_account_info(),
            },
        )
    )?;  // Returns RateLimited error if over limit

    // Proceed — user is within their rate limit
    do_your_work(ctx)
}
```

Add to your `Cargo.toml`:

```toml
[dependencies]
solana-rate-limiter = { git = "https://github.com/YOUR/solana-rate-limiter", features = ["cpi"] }
```

---

## 📜 Instructions Reference

| Instruction | Signer | Description |
|---|---|---|
| `initialize_config` | authority | Create a rate-limit policy for a resource |
| `update_config` | authority | Mutate capacity, refill rate, interval, cost |
| `initialize_bucket` | user | Open a token bucket — starts full |
| `consume` | user | Deduct tokens → allow; or → `RateLimited` error |
| `refill_bucket` | authority | Fill user's bucket to capacity (whitelist/reset) |
| `drain_bucket` | authority | Set user's tokens to 0 (temporary ban) |

## 📡 Events (On-Chain Audit Trail)

| Event | Fields |
|---|---|
| `ConfigInitialized` | authority, resource_id, capacity, refill_rate, interval, cost |
| `RequestAllowed` | user, resource_id, tokens_remaining, timestamp |
| `RequestRejected` | user, resource_id, tokens_available, tokens_needed, timestamp |
| `BucketRefilled` | user, resource_id, new_tokens |
| `BucketDrained` | user, resource_id |

---

## 🧠 Design Decisions

**Token-bucket over fixed-window:** Token bucket handles burst traffic gracefully. A user with 10 capacity and no recent requests can burst 10 calls instantly, then is limited. Fixed-window would require tracking window boundaries, adding edge cases.

**PDAs over a registry:** PDAs are deterministically addressable — anyone can compute `configPda` and `bucketPda` from public inputs. No lookup table or account registry needed. This is the idiomatic Solana approach to "foreign keys."

**`[u8; 32]` for resource IDs:** Fixed-size arrays are maximally efficient on-chain. Any string ≤ 32 chars can be packed in with zero-padding. No heap allocation, no dynamic sizing.

**Fractional interval preservation:** We advance `last_refill_timestamp` by `intervals * interval_seconds`, not to `now`. This ensures time between calls isn't wasted — a call at t=17s with a 10s interval gets exactly 1 interval of refill, and the 7s remainder carries forward.

**Lazy refill:** Tokens are only calculated when `consume()` is called. No background process needed. This matches how Redis TTLs work — the state is only evaluated at read time.

---

## 📜 License

MIT
