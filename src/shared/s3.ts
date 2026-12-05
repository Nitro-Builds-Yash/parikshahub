import { S3Client, PutObjectCommand, GetObjectCommand, CreateBucketCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { config } from "./config.js";

// Files (sheet images, photos, admit cards, result snapshots) live in object
// storage, never in the database. Keys are content-addressed where possible.
export const s3 = new S3Client({
  endpoint: config.s3.endpoint,
  region: "us-east-1",
  forcePathStyle: true,
  credentials: { accessKeyId: config.s3.accessKey, secretAccessKey: config.s3.secretKey },
});

export async function ensureBucket() {
  try {
    await s3.send(new CreateBucketCommand({ Bucket: config.s3.bucket }));
  } catch (e: any) {
    if (!["BucketAlreadyOwnedByYou", "BucketAlreadyExists"].includes(e?.name)) throw e;
  }
}

export const putObject = (key: string, body: Buffer, contentType = "application/octet-stream") =>
  s3.send(new PutObjectCommand({ Bucket: config.s3.bucket, Key: key, Body: body, ContentType: contentType }));

export async function getObject(key: string): Promise<Buffer> {
  const r = await s3.send(new GetObjectCommand({ Bucket: config.s3.bucket, Key: key }));
  return Buffer.from(await r.Body!.transformToByteArray());
}

export async function objectExists(key: string) {
  try {
    await s3.send(new HeadObjectCommand({ Bucket: config.s3.bucket, Key: key }));
    return true;
  } catch {
    return false;
  }
}
