/**
 * LONGYU Genesis mint passes. Anyone may mint one free token per wallet; each mint needs a pass the
 * collection checks on-chain. A pass is given after the human check (skipped with HUMAN_CHECK_OFF),
 * to a wallet holding at least GENESIS_MIN_BALANCE_WEI on LONGYU (a balance, not a price: nothing is
 * paid), and only to a few wallets per network a day, so one machine cannot mint the collection away.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { getAddress, isAddress } from "viem";
import { assertCountryAllowed, clientAddress, clientIp, type Deps } from "../context.ts";
import { badRequest, conflict, forbidden, tooMany, uuid } from "../lib/util.ts";

/** Passes one wallet may ask for in a day: a pass whose mint did not go through can be asked for again. */
export const GENESIS_PASSES_PER_WALLET_PER_DAY = 5;

export function registerGenesis(app: FastifyInstance, deps: Deps): void {
  app.post("/v1/genesis/pass", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (req) => {
    assertCountryAllowed(deps, req);
    const body = z.object({ address: z.string(), captchaToken: z.string().min(1).max(4000).optional() }).parse(req.body);
    if (!isAddress(body.address)) throw badRequest("address_invalid");
    const contract = deps.config.GENESIS_ADDRESS;
    if (!contract) throw forbidden("genesis_unavailable");
    if (deps.config.GENESIS_PAUSED) throw forbidden("genesis_paused", "Mint passes are paused for now");
    const wallet = getAddress(body.address);
    if (!deps.config.HUMAN_CHECK_OFF && !(body.captchaToken && (await deps.captcha.verify(body.captchaToken, clientAddress(deps, req))))) {
      throw forbidden("captcha_failed");
    }

    const ip = clientIp(deps, req);
    const since = deps.clock.now() - 86_400n;
    const counts = (await deps.db.query<{ other_wallets: bigint; this_wallet: bigint }>(
      `SELECT (SELECT count(DISTINCT address) FROM genesis_passes WHERE ip = $1 AND created_at > $2 AND address <> $3)::bigint AS other_wallets,
              (SELECT count(*) FROM genesis_passes WHERE address = $3 AND created_at > $2)::bigint AS this_wallet`,
      [ip, since, wallet],
    )).rows[0]!;
    if (counts.other_wallets >= BigInt(deps.config.GENESIS_PER_IP_PER_DAY)) throw tooMany("genesis_ip_limit", "Daily limit reached for this network");
    if (counts.this_wallet >= BigInt(GENESIS_PASSES_PER_WALLET_PER_DAY)) throw tooMany("genesis_wallet_limit", "Too many passes for this wallet today");

    const check = await deps.chain.genesisCheck(wallet);
    if (!check.open) throw forbidden("genesis_closed", "The mint is not open");
    if (check.minted) throw conflict("genesis_minted", "This wallet has already minted");
    if (check.balance < deps.config.GENESIS_MIN_BALANCE_WEI) {
      throw forbidden("genesis_low_balance", "Bridge a little BNB to LONGYU first");
    }

    const pass = await deps.chain.signGenesisPass(wallet);
    await deps.db.query("INSERT INTO genesis_passes (id, address, ip, created_at) VALUES ($1,$2,$3,$4)", [uuid(), wallet, ip, deps.clock.now()]);
    return { contract, wallet, deadline: pass.deadline.toString(), signature: pass.signature, minBalance: deps.config.GENESIS_MIN_BALANCE_WEI.toString() };
  });
}
