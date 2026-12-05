// All configuration comes from environment variables so the same image runs
// locally, in compose, and on the deployed VM.
const env = (k: string, d?: string) => {
  const v = process.env[k] ?? d;
  if (v === undefined) throw new Error(`missing env ${k}`);
  return v;
};

export const config = {
  service: env("SERVICE_NAME", "unknown"),
  port: Number(env("PORT", "3000")),
  databaseUrl: env("DATABASE_URL", "postgres://postgres:postgres@localhost:5432/pariksha"),
  redisUrl: env("REDIS_URL", "redis://localhost:6379"),
  s3: {
    endpoint: env("S3_ENDPOINT", "http://localhost:9000"),
    accessKey: env("S3_ACCESS_KEY", "minioadmin"),
    secretKey: env("S3_SECRET_KEY", "minioadmin"),
    bucket: env("S3_BUCKET", "pariksha"),
  },
  jwtSecret: env("JWT_SECRET", "dev-only-secret"),
  qrSecret: env("QR_SECRET", "dev-only-qr-secret"),
  gateway: {
    url: env("GATEWAY_URL", "http://localhost:4000/gateway"),
    secret: env("GATEWAY_SECRET", "dev-gateway-secret"),
    timeoutMs: Number(env("GATEWAY_TIMEOUT_MS", "2000")),
  },
  urls: {
    registration: env("REGISTRATION_URL", "http://localhost:3001"),
    allocation: env("ALLOCATION_URL", "http://localhost:3002"),
    scoring: env("SCORING_URL", "http://localhost:3003"),
    results: env("RESULTS_URL", "http://localhost:3004"),
    notifications: env("NOTIFICATIONS_URL", "http://localhost:3005"),
    simulators: env("SIMULATORS_URL", "http://localhost:4000"),
    public: env("PUBLIC_URL", "http://localhost:3002"),
  },
};
