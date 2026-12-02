import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
  unpackAccount,
} from "@solana/spl-token";
import { MPL_CORE_PROGRAM_ID } from "@metaplex-foundation/mpl-core";
import { fromWorkspace, LiteSVMProvider } from "anchor-litesvm";
import { expect } from "chai";
import { AnchorCoreStaking } from "../target/types/anchor_core_staking";
import idl from "../target/idl/anchor_core_staking.json";

const SECONDS_PER_DAY = 86400;
const REWARDS_BPS = 10000;
const FREEZE_PERIOD_IN_DAYS = 7;

describe("Task 1: NFT Staking Core (LiteSVM)", () => {
  const svm = fromWorkspace(".");
  svm.addProgramFromFile(
    new PublicKey(MPL_CORE_PROGRAM_ID),
    "tests/fixtures/mpl_core.so"
  );

  const initClock = svm.getClock();
  initClock.unixTimestamp = BigInt(1_700_000_000);
  svm.setClock(initClock);

  const provider = new LiteSVMProvider(svm);
  anchor.setProvider(provider);
  const program = new Program<AnchorCoreStaking>(idl as any, provider);

  const owner = provider.wallet.publicKey;
  const collectionKeypair = Keypair.generate();
  const nft1Keypair = Keypair.generate();
  const nft2Keypair = Keypair.generate();

  const [updateAuthority] = PublicKey.findProgramAddressSync(
    [Buffer.from("update_authority"), collectionKeypair.publicKey.toBuffer()],
    program.programId
  );
  const [config] = PublicKey.findProgramAddressSync(
    [Buffer.from("config"), collectionKeypair.publicKey.toBuffer()],
    program.programId
  );
  const [rewardsMint] = PublicKey.findProgramAddressSync(
    [Buffer.from("rewards_mint"), config.toBuffer()],
    program.programId
  );
  const userRewardsAta = getAssociatedTokenAddressSync(
    rewardsMint, owner, false, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID
  );

  function warpDays(days: number) {
    const clock = svm.getClock();
    clock.unixTimestamp += BigInt(days * SECONDS_PER_DAY);
    svm.setClock(clock);
    svm.expireBlockhash();
  }

  function getTokenBalance(ata: PublicKey): number {
    const acc = svm.getAccount(ata);
    if (!acc) return 0;
    const decoded = unpackAccount(ata, { ...acc, data: Buffer.from(acc.data) });
    return Number(decoded.amount) / 1_000_000;
  }

  function getTotalStakedFromCollection(): string {
    const acc = svm.getAccount(collectionKeypair.publicKey);
    expect(acc, "Collection account should exist").to.not.be.null;
    const buf = Buffer.from(acc!.data);
    const marker = "total_staked";
    const keyPos = buf.indexOf(Buffer.from(marker, "utf8"));
    expect(keyPos, "total_staked attribute should exist").to.be.greaterThan(-1);
    const valLenOffset = keyPos + marker.length;
    const valLen = buf.readUInt32LE(valLenOffset);
    return buf.subarray(valLenOffset + 4, valLenOffset + 4 + valLen).toString("utf8");
  }

  it("1. Creates collection with total_staked = 0 and initializes config", async () => {
    await program.methods
      .createCollection("Test Collection", "https://example.com/collection")
      .accountsPartial({
        payer: owner, collection: collectionKeypair.publicKey,
        updateAuthority, systemProgram: SystemProgram.programId,
        mplCoreProgram: MPL_CORE_PROGRAM_ID,
      })
      .signers([collectionKeypair])
      .rpc();
    expect(getTotalStakedFromCollection()).to.equal("0");

    await program.methods
      .initialize(REWARDS_BPS, FREEZE_PERIOD_IN_DAYS)
      .accountsPartial({
        admin: owner, collection: collectionKeypair.publicKey,
        updateAuthority, config, rewardsMint,
        systemProgram: SystemProgram.programId, tokenProgram: TOKEN_PROGRAM_ID,
      })
      .rpc();
  });

  it("2. Mints and stakes 2 NFTs, incrementing total_staked to 2", async () => {
    for (const [idx, kp] of [nft1Keypair, nft2Keypair].entries()) {
      await program.methods
        .mintAsset(`Test NFT #${idx + 1}`, `https://example.com/nft/${idx + 1}`)
        .accountsPartial({
          user: owner, asset: kp.publicKey, collection: collectionKeypair.publicKey,
          updateAuthority, systemProgram: SystemProgram.programId,
          mplCoreProgram: MPL_CORE_PROGRAM_ID,
        })
        .signers([kp])
        .rpc();

      await program.methods
        .stake()
        .accountsPartial({
          owner, updateAuthority, config, asset: kp.publicKey,
          collection: collectionKeypair.publicKey,
          systemProgram: SystemProgram.programId, mplCoreProgram: MPL_CORE_PROGRAM_ID,
        })
        .rpc();
      expect(getTotalStakedFromCollection()).to.equal(String(idx + 1));
    }
  });

  it("3. Claims rewards without unstaking and prevents double-claims", async () => {
    const claimAccounts = {
      owner, config, asset: nft1Keypair.publicKey,
      collection: collectionKeypair.publicKey, updateAuthority,
      rewardsMint, userRewardsAta, tokenProgram: TOKEN_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId, mplCoreProgram: MPL_CORE_PROGRAM_ID,
    };

    let failedEarly = false;
    try { await program.methods.claimRewards().accountsPartial(claimAccounts).rpc(); }
    catch { failedEarly = true; }
    expect(failedEarly, "Claim before 1 day should fail").to.be.true;

    warpDays(3);
    const tx = await program.methods.claimRewards().accountsPartial(claimAccounts).transaction();
    tx.recentBlockhash = svm.latestBlockhash();
    tx.feePayer = owner;
    tx.sign(provider.wallet.payer);
    const res = svm.sendTransaction(tx);
    if ("err" in res) { console.log("CLAIM LOGS:", res.meta().logs()); throw new Error(res.toString()); }
    expect(getTokenBalance(userRewardsAta)).to.equal(3);
    expect(getTotalStakedFromCollection()).to.equal("2");

    let failedDouble = false;
    try { await program.methods.claimRewards().accountsPartial(claimAccounts).rpc(); }
    catch { failedDouble = true; }
    expect(failedDouble, "Double-claim should fail").to.be.true;
  });

  it("4. Unstakes NFT #1 and decrements total_staked to 1", async () => {
    warpDays(7);
    await program.methods.unstake().accountsPartial({
      owner, updateAuthority, config, rewardsMint, userRewardsAta,
      asset: nft1Keypair.publicKey, collection: collectionKeypair.publicKey,
      mplCoreProgram: MPL_CORE_PROGRAM_ID, systemProgram: SystemProgram.programId,
      tokenProgram: TOKEN_PROGRAM_ID, associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
    }).rpc();
    expect(getTokenBalance(userRewardsAta)).to.equal(10);
    expect(getTotalStakedFromCollection()).to.equal("1");
  });

  it("5. Burns staked NFT #2 via BurnDelegate, mints bonus + rewards, decrements total_staked to 0", async () => {
    await program.methods.burnStakedNft().accountsPartial({
      owner, config, asset: nft2Keypair.publicKey,
      collection: collectionKeypair.publicKey, updateAuthority,
      rewardsMint, userRewardsAta, tokenProgram: TOKEN_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId, mplCoreProgram: MPL_CORE_PROGRAM_ID,
    }).rpc();
    expect(getTokenBalance(userRewardsAta)).to.equal(120);
    expect(getTotalStakedFromCollection()).to.equal("0");
    const burnedAcc = svm.getAccount(nft2Keypair.publicKey);
    expect(burnedAcc === null || burnedAcc.lamports === 0 || (burnedAcc.data.length === 1 && burnedAcc.data[0] === 0)).to.be.true;
  });
});
