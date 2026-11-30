/**
 * The servers' proof check and their messages' hash, from @longyu/node-proof: the node software uses
 * the same code, so both sides check and hash alike.
 */
import { agentMessageHash, verifyAccountProof } from "@longyu/node-proof";
import type { NodeProof } from "./node-chain.ts";

export const nodeProof: NodeProof = { agentMessageHash, verifyAccountProof };
