// Anchor deploy migration
// Run automatically with: anchor migrate --provider.cluster devnet
//
// This script is intentionally minimal — program initialization
// happens via the CLI or tests. Add any post-deploy setup here.

import * as anchor from "@coral-xyz/anchor";

module.exports = async function (provider: anchor.AnchorProvider) {
  anchor.setProvider(provider);

  console.log("✅ solana-rate-limiter deployed.");
  console.log("   Program ID:", provider.wallet.publicKey.toBase58());
  console.log("");
  console.log("Next steps:");
  console.log("  1. ts-node client/cli.ts init-config \"api/search\" 10 5 5 1");
  console.log("  2. ts-node client/cli.ts init-bucket \"api/search\"");
  console.log("  3. ts-node client/cli.ts consume \"api/search\"");
  console.log("  4. ts-node client/cli.ts status  \"api/search\"");
};
