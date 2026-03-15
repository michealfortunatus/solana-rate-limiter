use anchor_lang::prelude::*;

declare_id!("RLim1111111111111111111111111111111111111111");

/// ─────────────────────────────────────────────────────────────────────────────
/// Solana On-Chain Rate Limiter
///
/// Web2 analogy
/// ────────────
/// A Redis-backed token-bucket middleware that wraps every API endpoint.
/// State lives in a Redis hash per user per endpoint and is mutated on
/// every request. The server is trusted to apply the rule faithfully.
///
/// Solana translation
/// ──────────────────
/// State lives in PDA accounts on-chain, verifiable by anyone.
/// Logic runs inside this deployed program — deterministic and immutable.
/// Two account types:
///
///   RateLimiterConfig  — policy (capacity, refill rate, cost)
///     seeds = ["config", authority, resource_id]
///
///   BucketState        — per-user token bucket
///     seeds = ["bucket", config_pda, user]
///
/// Token-Bucket Algorithm
/// ──────────────────────
/// On every `consume` call:
///   1. elapsed  = now - last_refill_timestamp
///   2. intervals = floor(elapsed / refill_interval_seconds)
///   3. tokens   += intervals * refill_rate   (capped at capacity)
///   4. last_refill_timestamp += intervals * interval  (preserves fractional time)
///   5. tokens >= cost  → deduct & allow
///      tokens <  cost  → reject with RateLimited error
/// ─────────────────────────────────────────────────────────────────────────────

#[program]
pub mod solana_rate_limiter {
    use super::*;

    /// Create a rate-limit policy for one resource/endpoint.
    /// Only the authority keypair can call this — equivalent to an
    /// API-platform admin writing a new rule to the config store.
    pub fn initialize_config(
        ctx: Context<InitializeConfig>,
        resource_id: [u8; 32],
        capacity: u64,
        refill_rate: u64,
        refill_interval_seconds: u64,
        cost_per_request: u64,
    ) -> Result<()> {
        require!(capacity > 0, RateLimiterError::InvalidCapacity);
        require!(refill_rate > 0, RateLimiterError::InvalidRefillRate);
        require!(refill_interval_seconds > 0, RateLimiterError::InvalidInterval);
        require!(cost_per_request > 0, RateLimiterError::InvalidCost);
        require!(cost_per_request <= capacity, RateLimiterError::CostExceedsCapacity);

        let config = &mut ctx.accounts.config;
        config.authority             = ctx.accounts.authority.key();
        config.resource_id           = resource_id;
        config.capacity              = capacity;
        config.refill_rate           = refill_rate;
        config.refill_interval_seconds = refill_interval_seconds;
        config.cost_per_request      = cost_per_request;
        config.total_requests_allowed  = 0;
        config.total_requests_rejected = 0;
        config.bump                  = ctx.bumps.config;

        emit!(ConfigInitialized {
            authority: config.authority,
            resource_id,
            capacity,
            refill_rate,
            refill_interval_seconds,
            cost_per_request,
        });

        Ok(())
    }

    /// Mutate an existing config's policy parameters. Authority-only.
    /// Equivalent to an admin patching the rate-limit rule in the DB.
    pub fn update_config(
        ctx: Context<UpdateConfig>,
        capacity: u64,
        refill_rate: u64,
        refill_interval_seconds: u64,
        cost_per_request: u64,
    ) -> Result<()> {
        require!(capacity > 0, RateLimiterError::InvalidCapacity);
        require!(refill_rate > 0, RateLimiterError::InvalidRefillRate);
        require!(refill_interval_seconds > 0, RateLimiterError::InvalidInterval);
        require!(cost_per_request > 0, RateLimiterError::InvalidCost);
        require!(cost_per_request <= capacity, RateLimiterError::CostExceedsCapacity);

        let config          = &mut ctx.accounts.config;
        config.capacity              = capacity;
        config.refill_rate           = refill_rate;
        config.refill_interval_seconds = refill_interval_seconds;
        config.cost_per_request      = cost_per_request;

        Ok(())
    }

    /// Open a token bucket for the calling user on a given resource.
    /// Bucket starts full. Anyone can open their own bucket — analogous
    /// to a first-request lazily creating a Redis key with TTL.
    pub fn initialize_bucket(ctx: Context<InitializeBucket>) -> Result<()> {
        let config = &ctx.accounts.config;
        let bucket = &mut ctx.accounts.bucket;
        let clock  = Clock::get()?;

        bucket.user                  = ctx.accounts.user.key();
        bucket.config                = ctx.accounts.config.key();
        bucket.resource_id           = config.resource_id;
        bucket.tokens                = config.capacity; // start full
        bucket.last_refill_timestamp = clock.unix_timestamp as u64;
        bucket.total_consumed        = 0;
        bucket.total_rejected        = 0;
        bucket.bump                  = ctx.bumps.bucket;

        Ok(())
    }

    /// Core instruction — equivalent to `limiter.consume(user_id, resource)`.
    ///
    /// Atomically:
    ///   1. Refill tokens based on wall-clock intervals elapsed.
    ///   2. Deduct cost if sufficient tokens exist → allow.
    ///   3. Otherwise → reject with RateLimited error.
    ///
    /// The entire operation is one atomic Solana transaction: no race
    /// conditions, no distributed locks, no Redis WATCH/MULTI needed.
    pub fn consume(ctx: Context<Consume>) -> Result<()> {
        let config = &mut ctx.accounts.config;
        let bucket = &mut ctx.accounts.bucket;
        let clock  = Clock::get()?;

        let now = clock.unix_timestamp as u64;

        // ── Refill ────────────────────────────────────────────────────────────
        // Only complete intervals count — fractional time is preserved by NOT
        // advancing last_refill_timestamp all the way to `now`.
        let elapsed          = now.saturating_sub(bucket.last_refill_timestamp);
        let intervals        = elapsed / config.refill_interval_seconds;

        if intervals > 0 {
            let add = intervals
                .saturating_mul(config.refill_rate);

            bucket.tokens = bucket
                .tokens
                .saturating_add(add)
                .min(config.capacity);

            bucket.last_refill_timestamp = bucket
                .last_refill_timestamp
                .saturating_add(intervals * config.refill_interval_seconds);
        }

        // ── Allow / Reject ────────────────────────────────────────────────────
        if bucket.tokens >= config.cost_per_request {
            bucket.tokens            -= config.cost_per_request;
            bucket.total_consumed    += 1;
            config.total_requests_allowed += 1;

            emit!(RequestAllowed {
                user:             bucket.user,
                resource_id:      config.resource_id,
                tokens_remaining: bucket.tokens,
                timestamp:        now,
            });
        } else {
            bucket.total_rejected          += 1;
            config.total_requests_rejected += 1;

            emit!(RequestRejected {
                user:            bucket.user,
                resource_id:     config.resource_id,
                tokens_available: bucket.tokens,
                tokens_needed:   config.cost_per_request,
                timestamp:       now,
            });

            return Err(RateLimiterError::RateLimited.into());
        }

        Ok(())
    }

    /// Instantly fill a user's bucket to capacity (authority-only).
    /// Equivalent to a Web2 admin API: POST /admin/users/:id/rate-limit/reset
    /// Use-case: premium upgrade, support ticket, whitelist bypass.
    pub fn refill_bucket(ctx: Context<ManageBucket>) -> Result<()> {
        let config = &ctx.accounts.config;
        let bucket = &mut ctx.accounts.bucket;
        let clock  = Clock::get()?;

        bucket.tokens                = config.capacity;
        bucket.last_refill_timestamp = clock.unix_timestamp as u64;

        emit!(BucketRefilled {
            user:       bucket.user,
            resource_id: config.resource_id,
            new_tokens: bucket.tokens,
        });

        Ok(())
    }

    /// Drain a user's bucket to zero (authority-only).
    /// Equivalent to a temporary ban / throttle-to-zero.
    /// Tokens will naturally refill on the next interval.
    pub fn drain_bucket(ctx: Context<ManageBucket>) -> Result<()> {
        let bucket = &mut ctx.accounts.bucket;
        bucket.tokens = 0;

        emit!(BucketDrained {
            user:        bucket.user,
            resource_id: ctx.accounts.config.resource_id,
        });

        Ok(())
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Account Validation Structs
// ─────────────────────────────────────────────────────────────────────────────

/// Create a new rate-limit policy. Authority pays rent.
#[derive(Accounts)]
#[instruction(resource_id: [u8; 32])]
pub struct InitializeConfig<'info> {
    #[account(
        init,
        payer  = authority,
        space  = RateLimiterConfig::LEN,
        seeds  = [b"config", authority.key().as_ref(), resource_id.as_ref()],
        bump
    )]
    pub config: Account<'info, RateLimiterConfig>,

    #[account(mut)]
    pub authority: Signer<'info>,

    pub system_program: Program<'info, System>,
}

/// Mutate an existing policy. Anchor's `has_one` enforces authority.
#[derive(Accounts)]
pub struct UpdateConfig<'info> {
    #[account(
        mut,
        has_one  = authority,
        seeds    = [b"config", authority.key().as_ref(), config.resource_id.as_ref()],
        bump     = config.bump
    )]
    pub config: Account<'info, RateLimiterConfig>,

    pub authority: Signer<'info>,
}

/// Open a bucket. User pays their own rent — same as a self-serve signup.
#[derive(Accounts)]
pub struct InitializeBucket<'info> {
    #[account(
        init,
        payer  = user,
        space  = BucketState::LEN,
        seeds  = [b"bucket", config.key().as_ref(), user.key().as_ref()],
        bump
    )]
    pub bucket: Account<'info, BucketState>,

    pub config: Account<'info, RateLimiterConfig>,

    #[account(mut)]
    pub user: Signer<'info>,

    pub system_program: Program<'info, System>,
}

/// Consume a token. Both config and bucket are writable (stats updated).
/// `has_one = config` ensures bucket belongs to the passed config account.
#[derive(Accounts)]
pub struct Consume<'info> {
    #[account(
        mut,
        seeds = [b"config", config.authority.as_ref(), config.resource_id.as_ref()],
        bump  = config.bump
    )]
    pub config: Account<'info, RateLimiterConfig>,

    #[account(
        mut,
        has_one = config,
        seeds   = [b"bucket", config.key().as_ref(), user.key().as_ref()],
        bump    = bucket.bump
    )]
    pub bucket: Account<'info, BucketState>,

    pub user: Signer<'info>,
}

/// Admin operations (refill / drain). `has_one = authority` on config
/// enforces that only the config creator can manage buckets.
#[derive(Accounts)]
pub struct ManageBucket<'info> {
    #[account(
        mut,
        has_one  = authority,
        seeds    = [b"config", authority.key().as_ref(), config.resource_id.as_ref()],
        bump     = config.bump
    )]
    pub config: Account<'info, RateLimiterConfig>,

    #[account(
        mut,
        has_one = config,
        seeds   = [b"bucket", config.key().as_ref(), bucket.user.as_ref()],
        bump    = bucket.bump
    )]
    pub bucket: Account<'info, BucketState>,

    pub authority: Signer<'info>,
}

// ─────────────────────────────────────────────────────────────────────────────
// On-Chain State
// ─────────────────────────────────────────────────────────────────────────────

/// Rate-limit policy for one (authority, resource) pair.
///
/// Web2 analogy: a row in a `rate_limit_configs` table, or an entry in a
/// Redis hash like `rl_policy:{resource_id}`. Unlike a DB row, this account
/// is deterministically addressed by its seeds — no lookup table needed.
#[account]
pub struct RateLimiterConfig {
    /// Who can manage this config and drain/refill user buckets.
    pub authority:               Pubkey,   // 32
    /// Opaque 32-byte resource identifier. Pack any string ≤ 32 chars.
    pub resource_id:             [u8; 32], // 32
    /// Maximum tokens a bucket can hold.
    pub capacity:                u64,      // 8
    /// Tokens added per refill interval.
    pub refill_rate:             u64,      // 8
    /// How many seconds constitute one refill interval.
    pub refill_interval_seconds: u64,      // 8
    /// Token cost deducted per successful `consume` call.
    pub cost_per_request:        u64,      // 8
    /// Global counter — total requests allowed across all users.
    pub total_requests_allowed:  u64,      // 8
    /// Global counter — total requests rejected across all users.
    pub total_requests_rejected: u64,      // 8
    /// PDA bump seed, stored to avoid recomputing on every instruction.
    pub bump:                    u8,       // 1
}

impl RateLimiterConfig {
    /// discriminator(8) + all fields
    pub const LEN: usize = 8 + 32 + 32 + 8 + 8 + 8 + 8 + 8 + 8 + 1;
}

/// Per-user token bucket for one resource.
///
/// Web2 analogy: a Redis hash key like `rate:{user_id}:{resource_id}`
/// containing `tokens` and `last_refill`. Here it is a typed, rent-exempt
/// account owned by this program — tamper-proof and publicly readable.
#[account]
pub struct BucketState {
    /// The wallet that owns this bucket and must sign `consume` calls.
    pub user:                    Pubkey,   // 32
    /// The config PDA this bucket belongs to.
    pub config:                  Pubkey,   // 32
    /// Cached from config — lets callers find all buckets for a resource.
    pub resource_id:             [u8; 32], // 32
    /// Current token count. Decremented on allow, refilled over time.
    pub tokens:                  u64,      // 8
    /// Unix timestamp (seconds) of the last refill calculation.
    pub last_refill_timestamp:   u64,      // 8
    /// Lifetime count of successful consume calls.
    pub total_consumed:          u64,      // 8
    /// Lifetime count of rejected consume calls.
    pub total_rejected:          u64,      // 8
    /// PDA bump seed.
    pub bump:                    u8,       // 1
}

impl BucketState {
    /// discriminator(8) + all fields
    pub const LEN: usize = 8 + 32 + 32 + 32 + 8 + 8 + 8 + 8 + 1;
}

// ─────────────────────────────────────────────────────────────────────────────
// Events  (emitted into transaction logs — the on-chain audit trail)
// ─────────────────────────────────────────────────────────────────────────────

#[event]
pub struct ConfigInitialized {
    pub authority:               Pubkey,
    pub resource_id:             [u8; 32],
    pub capacity:                u64,
    pub refill_rate:             u64,
    pub refill_interval_seconds: u64,
    pub cost_per_request:        u64,
}

#[event]
pub struct RequestAllowed {
    pub user:             Pubkey,
    pub resource_id:      [u8; 32],
    pub tokens_remaining: u64,
    pub timestamp:        u64,
}

#[event]
pub struct RequestRejected {
    pub user:             Pubkey,
    pub resource_id:      [u8; 32],
    pub tokens_available: u64,
    pub tokens_needed:    u64,
    pub timestamp:        u64,
}

#[event]
pub struct BucketRefilled {
    pub user:        Pubkey,
    pub resource_id: [u8; 32],
    pub new_tokens:  u64,
}

#[event]
pub struct BucketDrained {
    pub user:        Pubkey,
    pub resource_id: [u8; 32],
}

// ─────────────────────────────────────────────────────────────────────────────
// Errors
// ─────────────────────────────────────────────────────────────────────────────

#[error_code]
pub enum RateLimiterError {
    #[msg("Rate limit exceeded. Wait for your bucket to refill.")]
    RateLimited,

    #[msg("Capacity must be greater than zero.")]
    InvalidCapacity,

    #[msg("Refill rate must be greater than zero.")]
    InvalidRefillRate,

    #[msg("Refill interval must be greater than zero.")]
    InvalidInterval,

    #[msg("Cost per request must be greater than zero.")]
    InvalidCost,

    #[msg("Cost per request cannot exceed bucket capacity.")]
    CostExceedsCapacity,
}
