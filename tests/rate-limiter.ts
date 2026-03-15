/**
 * solana-rate-limiter — full test suite
 *
 * Run with: anchor test
 * Or against devnet: anchor test --skip-local-validator
 *
 * Coverage:
 *  1.  initializeConfig — happy path + field assertions
 *  2.  initializeBucket — bucket starts full
 *  3.  consume ×5 — within limit
 *  4.  consume until exhausted → RateLimited error
 *  5.  time-based refill — tokens restored after interval
 *  6.  drainBucket (authority) → tokens = 0
 *  7.  refillBucket (authority) → tokens = capacity
 *  8.  updateConfig — authority can change params
 *  9.  unauthorized drain → constraint violation
 *  10. final state summary printout
 */

import * as anchor from "@coral-xyz/anchor";
import { BN, Program } from "@coral-xyz/anchor";
import { SolanaRateLimiter } from "../target/types/solana_rate_limiter";
import { PublicKey, Keypair, SystemProgram } from "@solana/web3.js";
import { assert } from "chai";

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Pack a UTF-8 string into a 32-byte zero-padded array. */
function resourceIdFromString(s: string): number[] {
  const buf = Buffer.alloc(32);
  Buffer.from(s).copy(buf);
  return Array.from(buf);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── Suite ─────────────────────────────────────────────────────────────────────

describe("solana-rate-limiter", () => {
  const provider  = anchor.AnchorProvider.env();
  anchor.setProvider(provider);

  const program   = anchor.workspace.SolanaRateLimiter as Program<SolanaRateLimiter>;
  const authority = provider.wallet as anchor.Wallet;

  // A fresh keypair represents a different user (not the authority).
  const user      = Keypair.generate();

  // Resource identifier: "api/v1/search" packed into [u8; 32]
  const resourceId = resourceIdFromString("api/v1/search");

  let configPda: PublicKey;
  let bucketPda: PublicKey;

  // ── Setup ──────────────────────────────────────────────────────────────────
  before(async () => {
    // Fund the test user wallet from devnet faucet
    const sig = await provider.connection.requestAirdrop(
      user.publicKey,
      2 * anchor.web3.LAMPORTS_PER_SOL
    );
    await provider.connection.confirmTransaction(sig, "confirmed");

    // Derive PDAs deterministically — same seeds used by the program
    [configPda] = PublicKey.findProgramAddressSync(
      [
        Buffer.from("config"),
        authority.publicKey.toBuffer(),
        Buffer.from(resourceId),
      ],
      program.programId
    );

    [bucketPda] = PublicKey.findProgramAddressSync(
      [
        Buffer.from("bucket"),
        configPda.toBuffer(),
        user.publicKey.toBuffer(),
      ],
      program.programId
    );

    console.log("\n  ── Program addresses ──────────────────────────────────────");
    console.log("  Program ID :", program.programId.toBase58());
    console.log("  Config PDA :", configPda.toBase58());
    console.log("  Bucket PDA :", bucketPda.toBase58());
    console.log("  User       :", user.publicKey.toBase58());
    console.log("  ─────────────────────────────────────────────────────────\n");
  });

  // ── 1. Initialize Config ───────────────────────────────────────────────────
  it("1. initializes a rate-limiter config", async () => {
    const tx = await program.methods
      .initializeConfig(
        resourceId,
        new BN(10), // capacity
        new BN(5),  // refill_rate
        new BN(5),  // refill_interval_seconds
        new BN(1)   // cost_per_request
      )
      .accounts({
        config:        configPda,
        authority:     authority.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    console.log(
      "  initializeConfig →",
      `https://explorer.solana.com/tx/${tx}?cluster=devnet`
    );

    const config = await program.account.rateLimiterConfig.fetch(configPda);

    assert.equal(config.capacity.toNumber(),              10, "capacity");
    assert.equal(config.refillRate.toNumber(),             5, "refill_rate");
    assert.equal(config.refillIntervalSeconds.toNumber(),  5, "interval");
    assert.equal(config.costPerRequest.toNumber(),         1, "cost");
    assert.equal(config.totalRequestsAllowed.toNumber(),   0, "allowed count starts 0");
    assert.equal(config.totalRequestsRejected.toNumber(),  0, "rejected count starts 0");
    assert.deepEqual(
      config.authority.toBase58(),
      authority.publicKey.toBase58(),
      "authority stored correctly"
    );
  });

  // ── 2. Initialize Bucket ───────────────────────────────────────────────────
  it("2. initializes a bucket that starts full", async () => {
    const tx = await program.methods
      .initializeBucket()
      .accounts({
        bucket:        bucketPda,
        config:        configPda,
        user:          user.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .signers([user])
      .rpc();

    console.log(
      "  initializeBucket →",
      `https://explorer.solana.com/tx/${tx}?cluster=devnet`
    );

    const bucket = await program.account.bucketState.fetch(bucketPda);

    assert.equal(bucket.tokens.toNumber(), 10, "bucket starts full (capacity=10)");
    assert.equal(bucket.totalConsumed.toNumber(), 0, "no consumed yet");
    assert.equal(bucket.totalRejected.toNumber(), 0, "no rejections yet");
    assert.deepEqual(
      bucket.user.toBase58(),
      user.publicKey.toBase58(),
      "user stored correctly"
    );
    assert.deepEqual(
      bucket.config.toBase58(),
      configPda.toBase58(),
      "config backlink correct"
    );
  });

  // ── 3. Consume within budget ───────────────────────────────────────────────
  it("3. allows 5 consecutive requests within token budget", async () => {
    for (let i = 0; i < 5; i++) {
      await program.methods
        .consume()
        .accounts({ config: configPda, bucket: bucketPda, user: user.publicKey })
        .signers([user])
        .rpc();
    }

    const bucket = await program.account.bucketState.fetch(bucketPda);
    const config = await program.account.rateLimiterConfig.fetch(configPda);

    assert.equal(bucket.tokens.toNumber(),       5, "5 tokens remain after 5 consumes");
    assert.equal(bucket.totalConsumed.toNumber(), 5, "totalConsumed = 5");
    assert.equal(config.totalRequestsAllowed.toNumber(), 5, "global allowed = 5");

    console.log("  5 requests consumed — 5 tokens remaining ✓");
  });

  // ── 4. Exhaust bucket → RateLimited ───────────────────────────────────────
  it("4. rejects requests once bucket is exhausted", async () => {
    // Drain remaining 5 tokens
    for (let i = 0; i < 5; i++) {
      await program.methods
        .consume()
        .accounts({ config: configPda, bucket: bucketPda, user: user.publicKey })
        .signers([user])
        .rpc();
    }

    // This one should fail
    try {
      await program.methods
        .consume()
        .accounts({ config: configPda, bucket: bucketPda, user: user.publicKey })
        .signers([user])
        .rpc();

      assert.fail("Expected RateLimited error — should not reach here");
    } catch (err: any) {
      assert.include(
        err.message,
        "RateLimited",
        "Error message must contain RateLimited"
      );
    }

    const bucket = await program.account.bucketState.fetch(bucketPda);
    const config = await program.account.rateLimiterConfig.fetch(configPda);

    assert.equal(bucket.tokens.toNumber(),        0, "bucket empty");
    assert.equal(bucket.totalRejected.toNumber(),  1, "1 rejection on bucket");
    assert.equal(config.totalRequestsRejected.toNumber(), 1, "global rejected = 1");

    console.log("  Bucket empty — request correctly rejected ✓");
  });

  // ── 5. Refill over time ────────────────────────────────────────────────────
  it("5. refills tokens after one interval elapses (6s wait)", async () => {
    console.log("  Waiting 6s for refill interval to pass...");
    await sleep(6000); // interval = 5s, wait 6s to be safe

    // First consume after wait triggers the refill calculation
    const tx = await program.methods
      .consume()
      .accounts({ config: configPda, bucket: bucketPda, user: user.publicKey })
      .signers([user])
      .rpc();

    console.log(
      "  consume (post-refill) →",
      `https://explorer.solana.com/tx/${tx}?cluster=devnet`
    );

    const bucket = await program.account.bucketState.fetch(bucketPda);

    // was 0 → +5 (one interval) → -1 (consume) = 4
    assert.equal(
      bucket.tokens.toNumber(),
      4,
      "after 1 interval refill (+5) and one consume (-1) → 4 tokens"
    );

    console.log(`  Tokens after refill: ${bucket.tokens.toNumber()} ✓`);
  });

  // ── 6. Authority: drain ────────────────────────────────────────────────────
  it("6. authority can drain a user bucket to zero", async () => {
    const tx = await program.methods
      .drainBucket()
      .accounts({
        config:    configPda,
        bucket:    bucketPda,
        authority: authority.publicKey,
      })
      .rpc();

    console.log(
      "  drainBucket →",
      `https://explorer.solana.com/tx/${tx}?cluster=devnet`
    );

    const bucket = await program.account.bucketState.fetch(bucketPda);
    assert.equal(bucket.tokens.toNumber(), 0, "bucket drained to zero");
  });

  // ── 7. Authority: refill ───────────────────────────────────────────────────
  it("7. authority can refill a user bucket to capacity", async () => {
    const tx = await program.methods
      .refillBucket()
      .accounts({
        config:    configPda,
        bucket:    bucketPda,
        authority: authority.publicKey,
      })
      .rpc();

    console.log(
      "  refillBucket →",
      `https://explorer.solana.com/tx/${tx}?cluster=devnet`
    );

    const bucket = await program.account.bucketState.fetch(bucketPda);
    assert.equal(bucket.tokens.toNumber(), 10, "bucket restored to capacity");
  });

  // ── 8. Update config ───────────────────────────────────────────────────────
  it("8. authority can update config parameters", async () => {
    const tx = await program.methods
      .updateConfig(
        new BN(20), // new capacity
        new BN(10), // new refill_rate
        new BN(3),  // new interval
        new BN(2)   // new cost
      )
      .accounts({
        config:    configPda,
        authority: authority.publicKey,
      })
      .rpc();

    console.log(
      "  updateConfig →",
      `https://explorer.solana.com/tx/${tx}?cluster=devnet`
    );

    const config = await program.account.rateLimiterConfig.fetch(configPda);

    assert.equal(config.capacity.toNumber(),     20, "capacity updated");
    assert.equal(config.refillRate.toNumber(),   10, "refill_rate updated");
    assert.equal(config.refillIntervalSeconds.toNumber(), 3, "interval updated");
    assert.equal(config.costPerRequest.toNumber(), 2, "cost updated");
  });

  // ── 9. Unauthorized management attempt ────────────────────────────────────
  it("9. non-authority cannot drain buckets (constraint violation)", async () => {
    let threw = false;

    try {
      await program.methods
        .drainBucket()
        .accounts({
          config:    configPda,
          bucket:    bucketPda,
          authority: user.publicKey, // wrong authority
        })
        .signers([user])
        .rpc();
    } catch (err: any) {
      threw = true;
      // Anchor will throw a ConstraintHasOne or similar error
      assert.ok(
        err.message.length > 0,
        "Should receive an error for unauthorized drain"
      );
    }

    assert.isTrue(threw, "Expected an error but none was thrown");
    console.log("  Unauthorized drain correctly rejected ✓");
  });

  // ── 10. Final summary ─────────────────────────────────────────────────────
  it("10. prints final on-chain state", async () => {
    const config = await program.account.rateLimiterConfig.fetch(configPda);
    const bucket = await program.account.bucketState.fetch(bucketPda);

    const allowed  = config.totalRequestsAllowed.toNumber();
    const rejected = config.totalRequestsRejected.toNumber();
    const total    = allowed + rejected;
    const rate     = total > 0 ? ((allowed / total) * 100).toFixed(1) : "N/A";

    console.log("\n  ━━━ On-Chain State (Final) ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
    console.log(`  Config capacity          : ${config.capacity.toNumber()}`);
    console.log(`  Config cost/request      : ${config.costPerRequest.toNumber()}`);
    console.log(`  Config refill            : +${config.refillRate.toNumber()} every ${config.refillIntervalSeconds.toNumber()}s`);
    console.log(`  Total requests allowed   : ${allowed}`);
    console.log(`  Total requests rejected  : ${rejected}`);
    console.log(`  Allow rate               : ${rate}%`);
    console.log(`  User bucket tokens       : ${bucket.tokens.toNumber()}`);
    console.log(`  User total consumed      : ${bucket.totalConsumed.toNumber()}`);
    console.log(`  User total rejected      : ${bucket.totalRejected.toNumber()}`);
    console.log("  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n");
  });
});
