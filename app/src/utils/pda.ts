import { PublicKey } from "@solana/web3.js";

export const PROGRAM_ID = new PublicKey(
  import.meta.env.VITE_PROGRAM_ID ?? "RLim1111111111111111111111111111111111111111"
);

/** Pack a UTF-8 string into a 32-byte zero-padded Uint8Array. */
export function resourceIdFromString(s: string): number[] {
  const buf = new Uint8Array(32);
  const encoded = new TextEncoder().encode(s.slice(0, 32));
  buf.set(encoded);
  return Array.from(buf);
}

export function deriveConfigPda(
  authority: PublicKey,
  resourceId: number[]
): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [
      Buffer.from("config"),
      authority.toBuffer(),
      Buffer.from(resourceId),
    ],
    PROGRAM_ID
  );
  return pda;
}

export function deriveBucketPda(
  configPda: PublicKey,
  user: PublicKey
): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from("bucket"), configPda.toBuffer(), user.toBuffer()],
    PROGRAM_ID
  );
  return pda;
}

export function explorerUrl(sig: string, type: "tx" | "address" = "tx"): string {
  const base =
    type === "tx"
      ? "https://explorer.solana.com/tx/"
      : "https://explorer.solana.com/address/";
  return `${base}${sig}?cluster=devnet`;
}

export function shortKey(pk: string, n = 8): string {
  return `${pk.slice(0, n)}…${pk.slice(-4)}`;
}
