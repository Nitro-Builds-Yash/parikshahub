import { Redis } from "ioredis";
import { config } from "./config.js";

let client: Redis | undefined;
// maxRetriesPerRequest: null is required by BullMQ for blocking commands.
export const newRedis = () => new Redis(config.redisUrl, { maxRetriesPerRequest: null });
export const redis = () => (client ??= newRedis());
