import type { FastifyInstance } from "fastify";
import type { Deps } from "../context.ts";

/** The Node support chat runs on LONGYU's own deployment only. */
export function registerNodeChat(_app: FastifyInstance, _deps: Deps): void {}
