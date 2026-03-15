import * as anchor from "@coral-xyz/anchor";
import { Connection, PublicKey } from "@solana/web3.js";
import { PROGRAM_ID } from "./pda";

const RPC_URL =
  import.meta.env.VITE_RPC_URL ?? "https://api.devnet.solana.com";

export function getConnection(): Connection {
  return new Connection(RPC_URL, "confirmed");
}

/** Build an Anchor Program instance from a wallet adapter wallet. */
export function getProgram(wallet: anchor.Wallet) {
  const connection = getConnection();
  const provider = new anchor.AnchorProvider(connection, wallet, {
    preflightCommitment: "confirmed",
  });
  anchor.setProvider(provider);

  // IDL is bundled at build time via import
  // In production, replace with: import idl from "../../target/idl/solana_rate_limiter.json"
  const idl = getIdl();
  return new anchor.Program(idl as anchor.Idl, PROGRAM_ID, provider);
}

/** Minimal embedded IDL — sufficient for account reads + all instructions. */
function getIdl(): object {
  return {
    version: "0.1.0",
    name: "solana_rate_limiter",
    instructions: [
      {
        name: "initializeConfig",
        accounts: [
          { name: "config", isMut: true, isSigner: false },
          { name: "authority", isMut: true, isSigner: true },
          { name: "systemProgram", isMut: false, isSigner: false },
        ],
        args: [
          { name: "resourceId", type: { array: ["u8", 32] } },
          { name: "capacity", type: "u64" },
          { name: "refillRate", type: "u64" },
          { name: "refillIntervalSeconds", type: "u64" },
          { name: "costPerRequest", type: "u64" },
        ],
      },
      {
        name: "updateConfig",
        accounts: [
          { name: "config", isMut: true, isSigner: false },
          { name: "authority", isMut: false, isSigner: true },
        ],
        args: [
          { name: "capacity", type: "u64" },
          { name: "refillRate", type: "u64" },
          { name: "refillIntervalSeconds", type: "u64" },
          { name: "costPerRequest", type: "u64" },
        ],
      },
      {
        name: "initializeBucket",
        accounts: [
          { name: "bucket", isMut: true, isSigner: false },
          { name: "config", isMut: false, isSigner: false },
          { name: "user", isMut: true, isSigner: true },
          { name: "systemProgram", isMut: false, isSigner: false },
        ],
        args: [],
      },
      {
        name: "consume",
        accounts: [
          { name: "config", isMut: true, isSigner: false },
          { name: "bucket", isMut: true, isSigner: false },
          { name: "user", isMut: false, isSigner: true },
        ],
        args: [],
      },
      {
        name: "refillBucket",
        accounts: [
          { name: "config", isMut: true, isSigner: false },
          { name: "bucket", isMut: true, isSigner: false },
          { name: "authority", isMut: false, isSigner: true },
        ],
        args: [],
      },
      {
        name: "drainBucket",
        accounts: [
          { name: "config", isMut: true, isSigner: false },
          { name: "bucket", isMut: true, isSigner: false },
          { name: "authority", isMut: false, isSigner: true },
        ],
        args: [],
      },
    ],
    accounts: [
      {
        name: "RateLimiterConfig",
        type: {
          kind: "struct",
          fields: [
            { name: "authority", type: "publicKey" },
            { name: "resourceId", type: { array: ["u8", 32] } },
            { name: "capacity", type: "u64" },
            { name: "refillRate", type: "u64" },
            { name: "refillIntervalSeconds", type: "u64" },
            { name: "costPerRequest", type: "u64" },
            { name: "totalRequestsAllowed", type: "u64" },
            { name: "totalRequestsRejected", type: "u64" },
            { name: "bump", type: "u8" },
          ],
        },
      },
      {
        name: "BucketState",
        type: {
          kind: "struct",
          fields: [
            { name: "user", type: "publicKey" },
            { name: "config", type: "publicKey" },
            { name: "resourceId", type: { array: ["u8", 32] } },
            { name: "tokens", type: "u64" },
            { name: "lastRefillTimestamp", type: "u64" },
            { name: "totalConsumed", type: "u64" },
            { name: "totalRejected", type: "u64" },
            { name: "bump", type: "u8" },
          ],
        },
      },
    ],
    errors: [
      { code: 6000, name: "RateLimited", msg: "Rate limit exceeded. Wait for your bucket to refill." },
      { code: 6001, name: "InvalidCapacity", msg: "Capacity must be greater than zero." },
      { code: 6002, name: "InvalidRefillRate", msg: "Refill rate must be greater than zero." },
      { code: 6003, name: "InvalidInterval", msg: "Refill interval must be greater than zero." },
      { code: 6004, name: "InvalidCost", msg: "Cost per request must be greater than zero." },
      { code: 6005, name: "CostExceedsCapacity", msg: "Cost per request cannot exceed bucket capacity." },
    ],
  };
}
