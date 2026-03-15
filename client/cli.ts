#!/usr/bin/env ts-node
/**
 * Solana Rate Limiter — CLI Client
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * Usage:
 *   ts-node client/cli.ts init-config <resource> <cap> <rate> <interval> <cost>
 *   ts-node client/cli.ts init-bucket <resource>
 *   ts-node client/cli.ts consume     <resource>
 *   ts-node client/cli.ts status      <resource>
 *   ts-node client/cli.ts refill      <resource> [user_pubkey]
 *   ts-node client/cli.ts drain       <resource> [user_pubkey]
 *
 * Environment variables:
 *   ANCHOR_WALLET        — path to Solana keypair JSON (default: ~/.config/solana/id.json)
 *   ANCHOR_PROVIDER_URL  — RPC URL (default: https://api.devnet.solana.com)
 *   PROGRAM_ID           — override deployed program ID
 *
 * Example session:
 *   ts-node client/cli.ts init-config "api/search" 10 5 5 1
 *   ts-node client/cli.ts init-bucket "api/search"
 *   ts-node client/cli.ts consume     "api/search"
 *   ts-node client/cli.ts status      "api/search"
 */

import * as anchor from "@coral-xyz/anchor";
import { BN, Program } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import * as fs   from "fs";
import * as os   from "os";
import * as path from "path";

// ── Config ────────────────────────────────────────────────────────────────────

const DEFAULT_PROGRAM_ID =
  process.env.PROGRAM_ID ?? "RLim1111111111111111111111111111111111111111";

const DEFAULT_RPC =
  process.env.ANCHOR_PROVIDER_URL ?? "https://api.devnet.solana.com";

// ── ANSI helpers ──────────────────────────────────────────────────────────────
const C = {
  reset:  "\x1b[0m",
  bold:   "\x1b[1m",
  dim:    "\x1b[2m",
  green:  "\x1b[32m",
  red:    "\x1b[31m",
  yellow: "\x1b[33m",
  cyan:   "\x1b[36m",
  blue:   "\x1b[34m",
  gray:   "\x1b[90m",
};

function ok(msg: string)   { console.log(`${C.green}✓${C.reset} ${msg}`); }
function err(msg: string)  { console.log(`${C.red}✗${C.reset} ${msg}`); }
function info(msg: string) { console.log(`${C.cyan}→${C.reset} ${msg}`); }
function dim(msg: string)  { console.log(`${C.gray}${msg}${C.reset}`); }

function bar(current: number, max: number, width = 24): string {
  const filled = Math.round((current / max) * width);
  const pct    = Math.round((current / max) * 100);
  const color  = pct > 60 ? C.green : pct > 30 ? C.yellow : C.red;
  return (
    `${color}${"█".repeat(filled)}${C.gray}${"░".repeat(width - filled)}${C.reset}` +
    `  ${C.bold}${current}${C.reset}/${max} tokens  (${pct}%)`
  );
}

function explorerUrl(tx: string): string {
  return `https://explorer.solana.com/tx/${tx}?cluster=devnet`;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function resourceIdFromString(s: string): number[] {
  const buf = Buffer.alloc(32);
  Buffer.from(s).copy(buf);
  return Array.from(buf);
}

function loadKeypair(filePath?: string): Keypair {
  const p = filePath ?? path.join(os.homedir(), ".config", "solana", "id.json");
  if (!fs.existsSync(p)) {
    console.error(`${C.red}Wallet file not found: ${p}${C.reset}`);
    console.error("Set ANCHOR_WALLET or run: solana-keygen new");
    process.exit(1);
  }
  return Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(p, "utf-8")))
  );
}

function deriveConfigPda(
  authority: PublicKey,
  resourceId: number[],
  programId: PublicKey
): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from("config"), authority.toBuffer(), Buffer.from(resourceId)],
    programId
  );
  return pda;
}

function deriveBucketPda(
  configPda: PublicKey,
  user: PublicKey,
  programId: PublicKey
): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from("bucket"), configPda.toBuffer(), user.toBuffer()],
    programId
  );
  return pda;
}

// ── Setup ─────────────────────────────────────────────────────────────────────

function setup() {
  const keypair   = loadKeypair(process.env.ANCHOR_WALLET);
  const connection = new Connection(DEFAULT_RPC, "confirmed");
  const wallet    = new anchor.Wallet(keypair);
  const provider  = new anchor.AnchorProvider(connection, wallet, {
    preflightCommitment: "confirmed",
  });
  anchor.setProvider(provider);

  const programId = new PublicKey(DEFAULT_PROGRAM_ID);

  // Load IDL from build artifact
  const idlPath = path.join(__dirname, "../target/idl/solana_rate_limiter.json");
  if (!fs.existsSync(idlPath)) {
    console.error(`${C.red}IDL not found at ${idlPath}${C.reset}`);
    console.error("Run: anchor build");
    process.exit(1);
  }
  const idl = JSON.parse(fs.readFileSync(idlPath, "utf-8"));
  const program = new Program(idl, programId, provider) as Program;

  return { program, authority: keypair.publicKey, user: keypair.publicKey };
}

// ── Commands ──────────────────────────────────────────────────────────────────

async function cmdInitConfig(
  program: Program,
  authority: PublicKey,
  resourceName: string,
  capacity: number,
  refillRate: number,
  intervalSecs: number,
  cost: number
) {
  const resourceId = resourceIdFromString(resourceName);
  const configPda  = deriveConfigPda(authority, resourceId, program.programId);

  console.log(`\n${C.bold}Initializing rate-limit config${C.reset}`);
  dim(`  Resource : "${resourceName}"`);
  dim(`  Config PDA: ${configPda.toBase58()}`);

  const tx = await (program.methods as any)
    .initializeConfig(resourceId, new BN(capacity), new BN(refillRate), new BN(intervalSecs), new BN(cost))
    .accounts({ config: configPda, authority, systemProgram: SystemProgram.programId })
    .rpc();

  ok("Config initialized!");
  info(`Capacity   : ${capacity} tokens`);
  info(`Refill     : +${refillRate} tokens every ${intervalSecs}s`);
  info(`Cost       : ${cost} token(s) per request`);
  dim(`  Tx: ${explorerUrl(tx)}`);
  console.log();
}

async function cmdInitBucket(
  program: Program,
  authority: PublicKey,
  user: PublicKey,
  resourceName: string
) {
  const resourceId = resourceIdFromString(resourceName);
  const configPda  = deriveConfigPda(authority, resourceId, program.programId);
  const bucketPda  = deriveBucketPda(configPda, user, program.programId);

  console.log(`\n${C.bold}Opening token bucket${C.reset}`);
  dim(`  User      : ${user.toBase58().slice(0, 12)}...`);
  dim(`  Bucket PDA: ${bucketPda.toBase58()}`);

  const tx = await (program.methods as any)
    .initializeBucket()
    .accounts({ bucket: bucketPda, config: configPda, user, systemProgram: SystemProgram.programId })
    .rpc();

  ok("Bucket initialized — starts full!");
  dim(`  Tx: ${explorerUrl(tx)}`);
  console.log();
}

async function cmdConsume(
  program: Program,
  authority: PublicKey,
  user: PublicKey,
  resourceName: string
) {
  const resourceId = resourceIdFromString(resourceName);
  const configPda  = deriveConfigPda(authority, resourceId, program.programId);
  const bucketPda  = deriveBucketPda(configPda, user, program.programId);

  const configBefore = await (program.account as any).rateLimiterConfig.fetch(configPda);
  const bucketBefore = await (program.account as any).bucketState.fetch(bucketPda);
  const cap          = configBefore.capacity.toNumber();

  console.log(`\n${C.bold}consume() → "${resourceName}"${C.reset}`);
  console.log(`  Before  ${bar(bucketBefore.tokens.toNumber(), cap)}`);

  try {
    const tx = await (program.methods as any)
      .consume()
      .accounts({ config: configPda, bucket: bucketPda, user })
      .rpc();

    const bucketAfter = await (program.account as any).bucketState.fetch(bucketPda);

    console.log(`  After   ${bar(bucketAfter.tokens.toNumber(), cap)}`);
    console.log();
    ok(`${C.green}${C.bold}ALLOWED${C.reset}`);
    dim(`  Tx: ${explorerUrl(tx)}`);
  } catch (e: any) {
    const bucketAfter = await (program.account as any).bucketState.fetch(bucketPda);
    const config      = configBefore;

    console.log(`  After   ${bar(bucketAfter.tokens.toNumber(), cap)}`);
    console.log();
    err(`${C.red}${C.bold}RATE LIMITED${C.reset}`);
    info(`Need ${config.costPerRequest.toNumber()} token(s), have ${bucketAfter.tokens.toNumber()}`);
    info(`Next refill: +${config.refillRate.toNumber()} tokens in ~${config.refillIntervalSeconds.toNumber()}s`);
    process.exit(1);
  }
  console.log();
}

async function cmdStatus(
  program: Program,
  authority: PublicKey,
  user: PublicKey,
  resourceName: string
) {
  const resourceId = resourceIdFromString(resourceName);
  const configPda  = deriveConfigPda(authority, resourceId, program.programId);
  const bucketPda  = deriveBucketPda(configPda, user, program.programId);

  const config = await (program.account as any).rateLimiterConfig.fetch(configPda);
  const bucket = await (program.account as any).bucketState.fetch(bucketPda);

  const cap      = config.capacity.toNumber();
  const tokens   = bucket.tokens.toNumber();
  const allowed  = config.totalRequestsAllowed.toNumber();
  const rejected = config.totalRequestsRejected.toNumber();
  const total    = allowed + rejected;
  const rate     = total > 0 ? `${((allowed / total) * 100).toFixed(1)}%` : "—";

  const sep = `${C.gray}${"─".repeat(56)}${C.reset}`;

  console.log(`\n${sep}`);
  console.log(` ${C.bold}Rate Limiter Status${C.reset}  ${C.gray}"${resourceName}"${C.reset}`);
  console.log(sep);
  console.log(` Config   ${C.gray}${configPda.toBase58().slice(0, 28)}…${C.reset}`);
  console.log(` Bucket   ${C.gray}${bucketPda.toBase58().slice(0, 28)}…${C.reset}`);
  console.log();
  console.log(` ${bar(tokens, cap)}`);
  console.log();
  console.log(` ${C.bold}Policy${C.reset}`);
  console.log(`   Capacity          ${cap} tokens`);
  console.log(`   Cost per request  ${config.costPerRequest.toNumber()} token(s)`);
  console.log(`   Refill            +${config.refillRate.toNumber()} every ${config.refillIntervalSeconds.toNumber()}s`);
  console.log();
  console.log(` ${C.bold}Global stats${C.reset}`);
  console.log(`   Total allowed     ${C.green}${allowed}${C.reset}`);
  console.log(`   Total rejected    ${C.red}${rejected}${C.reset}`);
  console.log(`   Allow rate        ${rate}`);
  console.log();
  console.log(` ${C.bold}Your bucket${C.reset}`);
  console.log(`   Consumed          ${bucket.totalConsumed.toNumber()}`);
  console.log(`   Rejected          ${bucket.totalRejected.toNumber()}`);
  console.log(`${sep}\n`);
}

async function cmdRefill(
  program: Program,
  authority: PublicKey,
  resourceName: string,
  targetUser: PublicKey
) {
  const resourceId = resourceIdFromString(resourceName);
  const configPda  = deriveConfigPda(authority, resourceId, program.programId);
  const bucketPda  = deriveBucketPda(configPda, targetUser, program.programId);

  const tx = await (program.methods as any)
    .refillBucket()
    .accounts({ config: configPda, bucket: bucketPda, authority })
    .rpc();

  ok(`Bucket refilled to capacity`);
  dim(`  Tx: ${explorerUrl(tx)}`);
  console.log();
}

async function cmdDrain(
  program: Program,
  authority: PublicKey,
  resourceName: string,
  targetUser: PublicKey
) {
  const resourceId = resourceIdFromString(resourceName);
  const configPda  = deriveConfigPda(authority, resourceId, program.programId);
  const bucketPda  = deriveBucketPda(configPda, targetUser, program.programId);

  const tx = await (program.methods as any)
    .drainBucket()
    .accounts({ config: configPda, bucket: bucketPda, authority })
    .rpc();

  ok(`Bucket drained to zero`);
  dim(`  Tx: ${explorerUrl(tx)}`);
  console.log();
}

// ── Main ──────────────────────────────────────────────────────────────────────

function printHelp() {
  console.log(`
${C.bold}Solana Rate Limiter — CLI${C.reset}
${"═".repeat(60)}

${C.bold}Commands${C.reset}
  init-config  <resource> <cap> <rate> <interval_s> <cost>
  init-bucket  <resource>
  consume      <resource>
  status       <resource>
  refill       <resource> [user_pubkey]
  drain        <resource> [user_pubkey]

${C.bold}Examples${C.reset}
  # Create a policy: 10 token capacity, +5 every 5s, 1 token/request
  ts-node client/cli.ts init-config "api/search" 10 5 5 1

  # Open your bucket (starts full)
  ts-node client/cli.ts init-bucket "api/search"

  # Make a request (returns 0 if allowed, 1 if rate limited)
  ts-node client/cli.ts consume "api/search"

  # Check current state
  ts-node client/cli.ts status "api/search"

  # Admin: refill another user's bucket
  ts-node client/cli.ts refill "api/search" 7xKX...

  # Admin: drain a user's bucket
  ts-node client/cli.ts drain "api/search" 7xKX...

${C.bold}Environment${C.reset}
  ANCHOR_WALLET        path to keypair JSON (default: ~/.config/solana/id.json)
  ANCHOR_PROVIDER_URL  RPC URL (default: https://api.devnet.solana.com)
  PROGRAM_ID           override program ID
`);
}

async function main() {
  const args = process.argv.slice(2);
  const cmd  = args[0];

  if (!cmd || cmd === "--help" || cmd === "-h") {
    printHelp();
    return;
  }

  const { program, authority, user } = setup();

  switch (cmd) {
    case "init-config": {
      const [resource, cap, rate, interval, cost] = args.slice(1);
      if (!resource || !cap || !rate || !interval || !cost) {
        err("Usage: init-config <resource> <cap> <rate> <interval_s> <cost>");
        process.exit(1);
      }
      await cmdInitConfig(
        program, authority, resource,
        parseInt(cap), parseInt(rate), parseInt(interval), parseInt(cost)
      );
      break;
    }

    case "init-bucket": {
      if (!args[1]) { err("Usage: init-bucket <resource>"); process.exit(1); }
      await cmdInitBucket(program, authority, user, args[1]);
      break;
    }

    case "consume": {
      if (!args[1]) { err("Usage: consume <resource>"); process.exit(1); }
      await cmdConsume(program, authority, user, args[1]);
      break;
    }

    case "status": {
      if (!args[1]) { err("Usage: status <resource>"); process.exit(1); }
      await cmdStatus(program, authority, user, args[1]);
      break;
    }

    case "refill": {
      if (!args[1]) { err("Usage: refill <resource> [user_pubkey]"); process.exit(1); }
      const target = args[2] ? new PublicKey(args[2]) : user;
      await cmdRefill(program, authority, args[1], target);
      break;
    }

    case "drain": {
      if (!args[1]) { err("Usage: drain <resource> [user_pubkey]"); process.exit(1); }
      const target = args[2] ? new PublicKey(args[2]) : user;
      await cmdDrain(program, authority, args[1], target);
      break;
    }

    default:
      err(`Unknown command: ${cmd}`);
      printHelp();
      process.exit(1);
  }
}

main().catch((e) => {
  console.error(`\n${C.red}Error:${C.reset}`, e.message ?? e);
  process.exit(1);
});
