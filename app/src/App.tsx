import React, { useState, useCallback, useEffect, useRef } from "react";
import * as anchor from "@coral-xyz/anchor";
import { BN } from "@coral-xyz/anchor";
import { Keypair, SystemProgram, PublicKey } from "@solana/web3.js";
import {
  deriveConfigPda,
  deriveBucketPda,
  resourceIdFromString,
  explorerUrl,
  shortKey,
  PROGRAM_ID,
} from "./utils/pda";
import { getProgram, getConnection } from "./utils/program";

// ── Types ─────────────────────────────────────────────────────────────────────

interface LogEntry {
  id: number;
  type: "allowed" | "rejected" | "admin" | "info" | "error";
  msg: string;
  tx?: string;
  ts: Date;
}

interface BucketData {
  tokens: number;
  totalConsumed: number;
  totalRejected: number;
}

interface ConfigData {
  capacity: number;
  refillRate: number;
  refillIntervalSeconds: number;
  costPerRequest: number;
  totalRequestsAllowed: number;
  totalRequestsRejected: number;
}

// ── Ephemeral wallet (demo — swap for wallet adapter in production) ────────────

function useEphemeralWallet() {
  const ref = useRef<Keypair | null>(null);
  if (!ref.current) {
    try {
      const stored = sessionStorage.getItem("demo-keypair");
      ref.current = stored
        ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(stored)))
        : (() => {
            const kp = Keypair.generate();
            sessionStorage.setItem("demo-keypair", JSON.stringify(Array.from(kp.secretKey)));
            return kp;
          })();
    } catch {
      ref.current = Keypair.generate();
    }
  }
  const kp = ref.current;
  const wallet: anchor.Wallet = {
    publicKey: kp.publicKey,
    payer: kp,
    signTransaction: async (tx) => { tx.partialSign(kp); return tx; },
    signAllTransactions: async (txs) => { txs.forEach(t => t.partialSign(kp)); return txs; },
  };
  return { keypair: kp, wallet };
}

// ── Sub-components ────────────────────────────────────────────────────────────

function Spinner() {
  return (
    <span style={{
      display:"inline-block",width:13,height:13,
      border:"2px solid rgba(255,255,255,0.2)",
      borderTopColor:"#fff",borderRadius:"50%",
      animation:"spin 0.7s linear infinite",
    }}/>
  );
}

function BucketViz({ tokens, cap }: { tokens: number; cap: number }) {
  const pct = cap > 0 ? tokens / cap : 0;
  const fill = Math.round(130 * pct);
  const col = pct > 0.6 ? "#1adb8a" : pct > 0.3 ? "#f5a623" : "#ff5757";
  return (
    <svg width="90" height="145" viewBox="0 0 90 145">
      <defs><clipPath id="bc2">
        <path d="M8 16 L82 16 L74 134 Q57 144 45 144 Q33 144 16 134 Z"/>
      </clipPath></defs>
      <rect x="8" y={134-fill} width="74" height={fill}
        fill={col} opacity="0.22" clipPath="url(#bc2)"
        style={{transition:"y 0.4s,height 0.4s"}}/>
      <path d="M6 14 L84 14 L76 136 Q58 147 45 147 Q32 147 14 136 Z"
        fill="none" stroke="rgba(255,255,255,0.1)" strokeWidth="1.5"/>
      <path d="M8 16 L82 16 L74 134 Q57 144 45 144 Q33 144 16 134 Z"
        fill="none" stroke={col} strokeWidth="0.8" opacity="0.5"/>
      <text x="45" y="88" textAnchor="middle" fontSize="20" fontWeight="600"
        fill={col} fontFamily="'IBM Plex Mono',monospace"
        style={{transition:"fill 0.3s"}}>{tokens}</text>
      <text x="45" y="104" textAnchor="middle" fontSize="10"
        fill="rgba(255,255,255,0.3)" fontFamily="'IBM Plex Mono',monospace">/{cap}</text>
    </svg>
  );
}

function StatCard({ label, value, color }: { label:string; value:string|number; color?:string }) {
  return (
    <div style={{background:"rgba(255,255,255,0.04)",borderRadius:8,padding:"10px 14px",textAlign:"center"}}>
      <div style={{fontSize:20,fontWeight:600,color:color??"var(--text)",fontFamily:"var(--font-mono)"}}>{value}</div>
      <div style={{fontSize:11,color:"var(--text-dim)",marginTop:2}}>{label}</div>
    </div>
  );
}

function LogRow({ entry }: { entry: LogEntry }) {
  const cfg: Record<string,{dot:string;bg:string}> = {
    allowed:  {dot:"var(--green)",  bg:"var(--green-bg)"},
    rejected: {dot:"var(--red)",    bg:"var(--red-bg)"},
    admin:    {dot:"var(--amber)",  bg:"var(--amber-bg)"},
    info:     {dot:"rgba(255,255,255,0.25)",bg:"rgba(255,255,255,0.03)"},
    error:    {dot:"var(--red)",    bg:"var(--red-bg)"},
  };
  const c = cfg[entry.type];
  const ts = entry.ts.toLocaleTimeString([],{hour12:false});
  return (
    <div style={{display:"flex",gap:10,alignItems:"flex-start",
      background:c.bg,borderRadius:7,padding:"7px 10px",
      animation:"fadeIn 0.2s ease",marginBottom:6}}>
      <div style={{width:6,height:6,borderRadius:"50%",background:c.dot,flexShrink:0,marginTop:5}}/>
      <div style={{flex:1,fontSize:12,fontFamily:"var(--font-mono)",lineHeight:1.5,color:"var(--text-mid)"}}>
        {entry.msg}
        {entry.tx && <> <a href={explorerUrl(entry.tx)} target="_blank" rel="noreferrer"
          style={{color:"var(--purple)",fontSize:11}}>[tx ↗]</a></>}
      </div>
      <div style={{fontSize:10,color:"var(--text-dim)",whiteSpace:"nowrap"}}>{ts}</div>
    </div>
  );
}

// ── Architecture tab ──────────────────────────────────────────────────────────

function ArchTab() {
  return (
    <div style={{maxWidth:760,margin:"0 auto",display:"flex",flexDirection:"column",gap:20}}>
      <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:16}}>
        {[
          {title:"Web2 (Redis)",accent:"#ff5757",rows:[
            ["State","Redis hash per user/endpoint"],
            ["Logic","Middleware fn, server-trusted"],
            ["Auth","API keys in headers"],
            ["Audit","Server logs (mutable)"],
            ["SPOF","Redis outage = limiter broken"],
          ]},
          {title:"Solana (On-chain)",accent:"#1adb8a",rows:[
            ["State","BucketState PDA per (config, user)"],
            ["Logic","consume() instruction, on-chain"],
            ["Auth","Tx signature — cryptographic"],
            ["Audit","Events in tx logs (immutable)"],
            ["Tradeoff","~400ms latency vs 1ms Redis"],
          ]},
        ].map(({title,accent,rows})=>(
          <div key={title} style={{background:"var(--bg2)",border:`0.5px solid ${accent}44`,borderRadius:14,padding:"18px 20px"}}>
            <div style={{color:accent,fontWeight:700,fontSize:13,marginBottom:14}}>{title}</div>
            {rows.map(([k,v])=>(
              <div key={k} style={{marginBottom:10}}>
                <div style={{fontSize:10,color:"var(--text-dim)",marginBottom:2}}>{k}</div>
                <div style={{fontSize:12,color:"var(--text-mid)"}}>{v}</div>
              </div>
            ))}
          </div>
        ))}
      </div>

      <div style={{background:"var(--bg2)",border:"0.5px solid var(--border)",borderRadius:14,padding:"22px 26px"}}>
        <h3 style={{fontWeight:600,marginBottom:16,fontSize:14}}>Account Layout</h3>
        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:14,marginBottom:22}}>
          {[
            {name:"RateLimiterConfig",seeds:["config","authority","resource_id"],
             fields:["authority: Pubkey","resource_id: [u8;32]","capacity: u64","refill_rate: u64","refill_interval_seconds: u64","cost_per_request: u64","total_requests_allowed: u64","total_requests_rejected: u64","bump: u8"]},
            {name:"BucketState",seeds:["bucket","config_pda","user"],
             fields:["user: Pubkey","config: Pubkey","resource_id: [u8;32]","tokens: u64","last_refill_timestamp: u64","total_consumed: u64","total_rejected: u64","bump: u8"]},
          ].map(({name,seeds,fields})=>(
            <div key={name} style={{background:"var(--bg3)",border:"0.5px solid var(--border)",borderRadius:10,overflow:"hidden",fontSize:11,fontFamily:"var(--font-mono)"}}>
              <div style={{background:"var(--purple-bg)",padding:"7px 12px",color:"var(--purple)",fontWeight:500}}>#{name}</div>
              <div style={{padding:"6px 12px",borderBottom:"0.5px solid var(--border)",color:"var(--text-dim)"}}>
                seeds:[{seeds.map((s,i)=><span key={i}><span style={{color:"var(--amber)"}}>&quot;{s}&quot;</span>{i<seeds.length-1?", ":""}</span>)}]
              </div>
              <div style={{padding:"8px 12px"}}>{fields.map(f=><div key={f} style={{color:"var(--text-mid)",paddingBottom:2}}>{f}</div>)}</div>
            </div>
          ))}
        </div>

        <h3 style={{fontWeight:600,marginBottom:12,fontSize:14}}>Instructions</h3>
        {[
          ["initialize_config","authority","Create a rate-limit policy for a resource"],
          ["update_config","authority","Mutate capacity, refill rate, interval, cost"],
          ["initialize_bucket","user","Open a token bucket — starts full"],
          ["consume","user","Deduct tokens → allow; or → RateLimited error"],
          ["refill_bucket","authority","Fill user's bucket to capacity (whitelist)"],
          ["drain_bucket","authority","Set user's tokens to 0 (temporary ban)"],
        ].map(([ix,sig,desc])=>(
          <div key={ix as string} style={{display:"flex",gap:12,alignItems:"flex-start",
            padding:"8px 0",borderBottom:"0.5px solid var(--border)"}}>
            <code style={{color:"var(--purple)",fontSize:11,minWidth:180,fontFamily:"var(--font-mono)"}}>{ix}</code>
            <span style={{color:"var(--amber)",fontSize:10,minWidth:76,fontFamily:"var(--font-mono)",paddingTop:1}}>{sig}</span>
            <span style={{color:"var(--text-mid)",fontSize:12}}>{desc}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

// ── Code tab ──────────────────────────────────────────────────────────────────

const SNIPPETS: Record<string,string> = {
  "consume (Rust)":
`pub fn consume(ctx: Context<Consume>) -> Result<()> {
    let config = &mut ctx.accounts.config;
    let bucket = &mut ctx.accounts.bucket;
    let now    = Clock::get()?.unix_timestamp as u64;

    // Refill: count complete intervals elapsed
    let elapsed   = now.saturating_sub(bucket.last_refill_timestamp);
    let intervals = elapsed / config.refill_interval_seconds;

    if intervals > 0 {
        let add = intervals.saturating_mul(config.refill_rate);
        bucket.tokens = bucket.tokens
            .saturating_add(add)
            .min(config.capacity);   // cap at capacity
        // Advance by intervals only — preserves fractional time
        bucket.last_refill_timestamp +=
            intervals * config.refill_interval_seconds;
    }

    if bucket.tokens >= config.cost_per_request {
        bucket.tokens         -= config.cost_per_request;
        bucket.total_consumed += 1;
        config.total_requests_allowed += 1;
        emit!(RequestAllowed { ... });
    } else {
        bucket.total_rejected          += 1;
        config.total_requests_rejected += 1;
        emit!(RequestRejected { ... });
        return Err(RateLimiterError::RateLimited.into());
    }
    Ok(())
}`,
  "PDA seeds":
`// Config PDA — one per (authority, resource)
seeds = [
    b"config",
    authority.key().as_ref(),
    resource_id.as_ref(),   // [u8; 32], e.g. "api/v1/search"
]

// Bucket PDA — one per (config, user)
seeds = [
    b"bucket",
    config.key().as_ref(),
    user.key().as_ref(),
]

// Derive off-chain (TypeScript):
const [configPda] = PublicKey.findProgramAddressSync(
  [Buffer.from("config"), authority.toBuffer(), Buffer.from(resourceId)],
  programId
);
const [bucketPda] = PublicKey.findProgramAddressSync(
  [Buffer.from("bucket"), configPda.toBuffer(), user.toBuffer()],
  programId
);`,
  "TypeScript client":
`import * as anchor from "@coral-xyz/anchor";
const { BN } = anchor;

// 1. Initialize policy (admin)
await program.methods
  .initializeConfig(resourceId, new BN(10), new BN(5), new BN(5), new BN(1))
  .accounts({ config: configPda, authority, systemProgram })
  .rpc();

// 2. Open bucket (user, self-serve)
await program.methods.initializeBucket()
  .accounts({ bucket: bucketPda, config: configPda, user, systemProgram })
  .rpc();

// 3. Consume — the hot path
try {
  const tx = await program.methods.consume()
    .accounts({ config: configPda, bucket: bucketPda, user })
    .rpc();
  console.log("✓ Allowed", tx);
} catch (e) {
  if (e.message.includes("RateLimited"))
    console.log("✗ Rate limited");
}`,
  "CPI (other programs)":
`// Use this limiter from any other Solana program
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
    )?;
    // If we reach here, the request was allowed
    do_your_work(ctx)
}`,
};

function CodeTab() {
  const keys = Object.keys(SNIPPETS);
  const [active, setActive] = useState(keys[0]);
  return (
    <div style={{maxWidth:760,margin:"0 auto"}}>
      <div style={{display:"flex",gap:8,marginBottom:16,flexWrap:"wrap"}}>
        {keys.map(k=>(
          <button key={k} onClick={()=>setActive(k)} style={{
            padding:"5px 14px",borderRadius:20,fontSize:11,
            fontFamily:"var(--font-mono)",border:"0.5px solid",cursor:"pointer",
            borderColor:active===k?"var(--purple)":"var(--border)",
            background:active===k?"var(--purple-bg)":"transparent",
            color:active===k?"var(--purple)":"var(--text-dim)",
          }}>{k}</button>
        ))}
      </div>
      <pre style={{
        background:"var(--bg2)",border:"0.5px solid var(--border)",
        borderRadius:12,padding:"20px 22px",fontFamily:"var(--font-mono)",
        fontSize:12,lineHeight:1.75,color:"var(--text-mid)",
        overflow:"auto",whiteSpace:"pre",
      }}>{SNIPPETS[active]}</pre>
    </div>
  );
}

// ── Main App ──────────────────────────────────────────────────────────────────

let _id = 0;

export default function App() {
  const { keypair, wallet }     = useEphemeralWallet();
  const [resource, setResource] = useState("api/v1/search");
  const [capacity, setCapacity] = useState(10);
  const [rate, setRate]         = useState(5);
  const [ivl, setIvl]           = useState(5);
  const [cost, setCost]         = useState(1);
  const [config, setConfig]     = useState<ConfigData|null>(null);
  const [bucket, setBucket]     = useState<BucketData|null>(null);
  const [logs, setLogs]         = useState<LogEntry[]>([]);
  const [loading, setLoading]   = useState<string|null>(null);
  const [funded, setFunded]     = useState(false);
  const [tab, setTab]           = useState<"sim"|"arch"|"code">("sim");

  const addLog = useCallback((type: LogEntry["type"], msg: string, tx?: string) => {
    setLogs(p => [{id:_id++,type,msg,tx,ts:new Date()},...p.slice(0,49)]);
  }, []);

  const prog = useCallback(() => getProgram(wallet), [wallet]);
  const pdas = useCallback(() => {
    const rid = resourceIdFromString(resource);
    const cp  = deriveConfigPda(keypair.publicKey, rid);
    const bp  = deriveBucketPda(cp, keypair.publicKey);
    return {rid, cp, bp};
  }, [resource, keypair.publicKey]);

  // Check balance
  useEffect(()=>{
    getConnection().getBalance(keypair.publicKey)
      .then(b=>{ if(b>0) setFunded(true); }).catch(()=>{});
  },[keypair]);

  const fetchState = useCallback(async()=>{
    const p = prog(); const {cp,bp} = pdas();
    try {
      const c = await (p.account as any).rateLimiterConfig.fetch(cp);
      setConfig({capacity:c.capacity.toNumber(),refillRate:c.refillRate.toNumber(),
        refillIntervalSeconds:c.refillIntervalSeconds.toNumber(),
        costPerRequest:c.costPerRequest.toNumber(),
        totalRequestsAllowed:c.totalRequestsAllowed.toNumber(),
        totalRequestsRejected:c.totalRequestsRejected.toNumber()});
    } catch { setConfig(null); }
    try {
      const b = await (p.account as any).bucketState.fetch(bp);
      setBucket({tokens:b.tokens.toNumber(),totalConsumed:b.totalConsumed.toNumber(),totalRejected:b.totalRejected.toNumber()});
    } catch { setBucket(null); }
  },[prog,pdas]);

  const airdrop = useCallback(async()=>{
    setLoading("airdrop");
    try {
      const c = getConnection();
      const s = await c.requestAirdrop(keypair.publicKey,2e9);
      await c.confirmTransaction(s,"confirmed");
      setFunded(true);
      addLog("info",`Airdrop 2 SOL → ${shortKey(keypair.publicKey.toBase58())}`);
    } catch(e:any){ addLog("error",`Airdrop: ${e.message}`); }
    finally { setLoading(null); }
  },[keypair,addLog]);

  const initConfig = useCallback(async()=>{
    setLoading("ic");
    try {
      const p = prog(); const {rid,cp} = pdas();
      const tx = await (p.methods as any).initializeConfig(rid,new BN(capacity),new BN(rate),new BN(ivl),new BN(cost))
        .accounts({config:cp,authority:keypair.publicKey,systemProgram:SystemProgram.programId}).rpc();
      addLog("admin",`initializeConfig("${resource}") cap=${capacity} refill=+${rate}/${ivl}s cost=${cost}`,tx);
      await fetchState();
    } catch(e:any){ addLog("error",`initializeConfig: ${e.message}`); }
    finally { setLoading(null); }
  },[prog,pdas,keypair,capacity,rate,ivl,cost,resource,addLog,fetchState]);

  const initBucket = useCallback(async()=>{
    setLoading("ib");
    try {
      const p = prog(); const {cp,bp} = pdas();
      const tx = await (p.methods as any).initializeBucket()
        .accounts({bucket:bp,config:cp,user:keypair.publicKey,systemProgram:SystemProgram.programId}).rpc();
      addLog("admin","initializeBucket() → starts full",tx);
      await fetchState();
    } catch(e:any){ addLog("error",`initializeBucket: ${e.message}`); }
    finally { setLoading(null); }
  },[prog,pdas,keypair,addLog,fetchState]);

  const consume = useCallback(async()=>{
    setLoading("consume");
    try {
      const p = prog(); const {cp,bp} = pdas();
      const tx = await (p.methods as any).consume()
        .accounts({config:cp,bucket:bp,user:keypair.publicKey}).rpc();
      addLog("allowed","consume() → ALLOWED",tx);
      await fetchState();
    } catch(e:any){
      if(e.message?.includes("RateLimited")) addLog("rejected","consume() → RATE LIMITED");
      else addLog("error",`consume: ${e.message}`);
      await fetchState();
    }
    finally { setLoading(null); }
  },[prog,pdas,keypair,addLog,fetchState]);

  const refill = useCallback(async()=>{
    setLoading("refill");
    try {
      const p = prog(); const {cp,bp} = pdas();
      const tx = await (p.methods as any).refillBucket()
        .accounts({config:cp,bucket:bp,authority:keypair.publicKey}).rpc();
      addLog("admin","refillBucket() → capacity restored",tx);
      await fetchState();
    } catch(e:any){ addLog("error",`refillBucket: ${e.message}`); }
    finally { setLoading(null); }
  },[prog,pdas,keypair,addLog,fetchState]);

  const drain = useCallback(async()=>{
    setLoading("drain");
    try {
      const p = prog(); const {cp,bp} = pdas();
      const tx = await (p.methods as any).drainBucket()
        .accounts({config:cp,bucket:bp,authority:keypair.publicKey}).rpc();
      addLog("admin","drainBucket() → tokens = 0",tx);
      await fetchState();
    } catch(e:any){ addLog("error",`drainBucket: ${e.message}`); }
    finally { setLoading(null); }
  },[prog,pdas,keypair,addLog,fetchState]);

  const {cp,bp} = pdas();
  const cap    = config?.capacity ?? capacity;
  const toks   = bucket?.tokens   ?? 0;
  const pct    = cap>0?toks/cap:0;
  const col    = pct>0.6?"var(--green)":pct>0.3?"var(--amber)":"var(--red)";
  const busy   = !!loading;

  const S = {
    root:{minHeight:"100vh",background:"var(--bg)"},
    header:{borderBottom:"0.5px solid var(--border)",padding:"0 24px",height:56,display:"flex",alignItems:"center",justifyContent:"space-between",position:"sticky" as const,top:0,background:"rgba(10,10,11,0.92)",backdropFilter:"blur(12px)",zIndex:10},
    logo:{display:"flex",alignItems:"center",gap:10,fontWeight:700,fontSize:15,letterSpacing:"-0.02em"},
    mark:{fontSize:22,color:"var(--purple)"},
    pill:{fontSize:10,fontFamily:"var(--font-mono)",padding:"3px 8px",borderRadius:20,border:"0.5px solid var(--green-dim)",color:"var(--green)",background:"var(--green-bg)"},
    wbadge:{fontSize:11,fontFamily:"var(--font-mono)",padding:"4px 10px",borderRadius:20,border:"0.5px solid var(--border)",color:"var(--text-dim)",textDecoration:"none"},
    btnAir:{fontSize:12,padding:"5px 14px",borderRadius:20,border:"0.5px solid var(--purple-dim)",background:"var(--purple-bg)",color:"var(--purple)",cursor:"pointer",fontFamily:"var(--font-sans)"},
    main:{padding:"28px 24px",maxWidth:1100,margin:"0 auto"},
    tabs:{display:"flex",gap:4,marginBottom:24,background:"var(--bg2)",borderRadius:12,padding:4,width:"fit-content"},
    tab:{padding:"7px 20px",borderRadius:9,fontSize:13,fontWeight:500,border:"none",background:"transparent",color:"var(--text-dim)",cursor:"pointer",transition:"all 0.15s"},
    tabA:{background:"var(--bg3)",color:"var(--text)",boxShadow:"0 0 0 0.5px var(--border)"},
    grid:{display:"grid",gridTemplateColumns:"340px 1fr",gap:20,alignItems:"start"},
    card:{background:"var(--bg2)",border:"0.5px solid var(--border)",borderRadius:14,padding:"20px 22px",marginBottom:16},
    cardTitle:{fontSize:12,fontWeight:600,color:"var(--text-dim)",textTransform:"uppercase" as const,letterSpacing:"0.06em",marginBottom:16},
    field:{marginBottom:12},
    label:{fontSize:11,color:"var(--text-dim)",display:"block",marginBottom:5},
    input:{width:"100%",background:"var(--bg3)",border:"0.5px solid var(--border)",borderRadius:8,padding:"8px 12px",color:"var(--text)",fontSize:13,outline:"none"},
    srow:{display:"flex",alignItems:"center",gap:10,marginBottom:10},
    slabel:{fontSize:11,color:"var(--text-dim)",width:70,flexShrink:0},
    sval:{fontSize:12,fontFamily:"var(--font-mono)",fontWeight:500,color:"var(--text)",width:22,textAlign:"right" as const},
    btnRow:{display:"flex",gap:8,marginTop:16},
    btn:{flex:1,padding:"9px",borderRadius:9,fontSize:12,fontFamily:"var(--font-mono)",fontWeight:500,cursor:"pointer",border:"0.5px solid var(--border)",background:"var(--bg3)",color:"var(--text)",transition:"background 0.15s"},
    btnMain:{flex:1,padding:"9px",borderRadius:9,fontSize:13,fontFamily:"var(--font-sans)",fontWeight:600,cursor:"pointer",border:"none",background:"var(--purple)",color:"#fff",transition:"opacity 0.15s"},
    btnConsume:{width:"100%",padding:"12px",borderRadius:10,fontSize:14,fontFamily:"var(--font-mono)",fontWeight:600,cursor:"pointer",border:"none",background:"var(--purple)",color:"#fff",marginBottom:10,transition:"opacity 0.15s"},
    bucketRow:{display:"flex",alignItems:"center",gap:20,marginBottom:20},
    bucketInfo:{flex:1},
    bigNum:{fontSize:40,fontWeight:700,lineHeight:1,marginBottom:4},
    bigLbl:{fontSize:12,color:"var(--text-dim)"},
    policy:{fontSize:11,fontFamily:"var(--font-mono)",color:"var(--text-mid)",marginTop:6,lineHeight:1.6},
    adminRow:{display:"flex",gap:8,marginBottom:14},
    ghostBtn:{flex:1,padding:"7px",borderRadius:8,fontSize:11,fontFamily:"var(--font-mono)",cursor:"pointer",border:"0.5px solid var(--border)",background:"transparent",color:"var(--text-dim)"},
    dangerBtn:{color:"var(--red)",borderColor:"var(--red-dim)"},
    statsGrid:{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:8,marginTop:4},
    log:{display:"flex",flexDirection:"column" as const,height:260,overflowY:"auto" as const,gap:0},
    logEmpty:{fontSize:12,color:"var(--text-dim)",fontStyle:"italic",textAlign:"center" as const,padding:"30px 0"},
    addrRow:{display:"flex",alignItems:"center",justifyContent:"space-between",gap:8,padding:"6px 0",borderBottom:"0.5px solid var(--border)"},
    addrLabel:{fontSize:11,color:"var(--text-dim)",fontFamily:"var(--font-mono)"},
    addr:{fontSize:11,fontFamily:"var(--font-mono)",color:"var(--purple)"},
    hint:{fontSize:11,color:"var(--text-dim)",marginTop:10,textAlign:"center" as const},
  };

  return (
    <div style={S.root}>
      <header style={S.header}>
        <div style={S.logo}>
          <span style={S.mark}>⬡</span>
          <span>Solana Rate Limiter</span>
        </div>
        <div style={{display:"flex",alignItems:"center",gap:10}}>
          <span style={S.pill}>Devnet</span>
          <a href={explorerUrl(keypair.publicKey.toBase58(),"address")} target="_blank" rel="noreferrer" style={S.wbadge}>
            {shortKey(keypair.publicKey.toBase58())}
          </a>
          {!funded && (
            <button style={S.btnAir} onClick={airdrop} disabled={loading==="airdrop"}>
              {loading==="airdrop"?<Spinner/>:"Airdrop 2 SOL"}
            </button>
          )}
        </div>
      </header>

      <main style={S.main}>
        <div style={S.tabs}>
          {(["sim","arch","code"] as const).map(t=>(
            <button key={t} style={{...S.tab,...(tab===t?S.tabA:{})}} onClick={()=>setTab(t)}>
              {t==="sim"?"Simulator":t==="arch"?"Architecture":"Code"}
            </button>
          ))}
        </div>

        {tab==="sim" && (
          <div style={S.grid}>
            {/* Left */}
            <div>
              <div style={S.card}>
                <div style={S.cardTitle}>1. Configure Policy</div>
                <div style={S.field}>
                  <label style={S.label}>Resource ID</label>
                  <input style={S.input} value={resource} onChange={e=>setResource(e.target.value)} placeholder="api/v1/search"/>
                </div>
                {[
                  {label:"Capacity",val:capacity,set:setCapacity,min:1,max:30},
                  {label:"Refill +",val:rate,set:setRate,min:1,max:20},
                  {label:"Every (s)",val:ivl,set:setIvl,min:1,max:30},
                  {label:"Cost/req",val:cost,set:setCost,min:1,max:Math.max(1,capacity)},
                ].map(({label,val,set,min,max})=>(
                  <div key={label} style={S.srow}>
                    <span style={S.slabel}>{label}</span>
                    <input type="range" min={min} max={max} value={val}
                      onChange={e=>set(+e.target.value)} style={{flex:1}}/>
                    <span style={S.sval}>{val}</span>
                  </div>
                ))}
                <div style={S.btnRow}>
                  <button style={S.btnMain} onClick={initConfig} disabled={!funded||busy}>
                    {loading==="ic"?<Spinner/>:"init_config()"}
                  </button>
                  <button style={S.btn} onClick={initBucket} disabled={!funded||busy||!config}>
                    {loading==="ib"?<Spinner/>:"init_bucket()"}
                  </button>
                </div>
                {!funded&&<p style={S.hint}>↑ Airdrop SOL first to pay account rent</p>}
              </div>

              <div style={S.card}>
                <div style={S.cardTitle}>PDA Addresses</div>
                {[
                  {lbl:"Config",addr:cp.toBase58()},
                  {lbl:"Bucket",addr:bp.toBase58()},
                  {lbl:"Program",addr:PROGRAM_ID.toBase58()},
                ].map(({lbl,addr})=>(
                  <div key={lbl} style={S.addrRow}>
                    <span style={S.addrLabel}>{lbl}</span>
                    <a href={explorerUrl(addr,"address")} target="_blank" rel="noreferrer" style={S.addr}>
                      {shortKey(addr,12)}
                    </a>
                  </div>
                ))}
              </div>
            </div>

            {/* Right */}
            <div>
              <div style={S.card}>
                <div style={S.cardTitle}>2. Token Bucket</div>
                <div style={S.bucketRow}>
                  <BucketViz tokens={bucket?toks:0} cap={cap}/>
                  <div style={S.bucketInfo}>
                    <div style={{...S.bigNum,color:col}}>{bucket?toks:"—"}</div>
                    <div style={S.bigLbl}>tokens remaining</div>
                    {config&&(
                      <div style={S.policy}>
                        capacity: {config.capacity}<br/>
                        +{config.refillRate} every {config.refillIntervalSeconds}s<br/>
                        costs {config.costPerRequest} token/req
                      </div>
                    )}
                  </div>
                </div>

                <button style={{...S.btnConsume,opacity:(!funded||busy||!bucket)?0.4:1}}
                  onClick={consume} disabled={!funded||busy||!bucket}>
                  {loading==="consume"?<Spinner/>:"consume()"}
                </button>

                <div style={S.adminRow}>
                  <button style={S.ghostBtn} onClick={refill} disabled={!funded||busy||!bucket}>
                    {loading==="refill"?<Spinner/>:"refill ↑"}
                  </button>
                  <button style={{...S.ghostBtn,...S.dangerBtn}} onClick={drain} disabled={!funded||busy||!bucket}>
                    {loading==="drain"?<Spinner/>:"drain ↓"}
                  </button>
                  <button style={S.ghostBtn} onClick={fetchState} disabled={busy}>refresh</button>
                </div>

                {config&&(
                  <div style={S.statsGrid}>
                    <StatCard label="allowed" value={config.totalRequestsAllowed} color="var(--green)"/>
                    <StatCard label="rejected" value={config.totalRequestsRejected} color="var(--red)"/>
                    <StatCard label="allow rate"
                      value={config.totalRequestsAllowed+config.totalRequestsRejected>0
                        ?`${Math.round(config.totalRequestsAllowed/(config.totalRequestsAllowed+config.totalRequestsRejected)*100)}%`
                        :"—"}/>
                  </div>
                )}
              </div>

              <div style={S.card}>
                <div style={S.cardTitle}>Transaction Log</div>
                <div style={S.log}>
                  {logs.length===0&&<p style={S.logEmpty}>Transactions will appear here after you interact.</p>}
                  {logs.map(e=><LogRow key={e.id} entry={e}/>)}
                </div>
              </div>
            </div>
          </div>
        )}

        {tab==="arch" && <ArchTab/>}
        {tab==="code" && <CodeTab/>}
      </main>
    </div>
  );
}
