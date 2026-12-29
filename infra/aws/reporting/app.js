import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";

const s3 = new S3Client({});
export const handler = async (event = {}) => {
  const endpoint = process.env.REPORT_API_URL;
  const token = process.env.REPORT_API_TOKEN;
  const bucket = process.env.REPORT_BUCKET;
  if (!endpoint || !token || !bucket) throw new Error("REPORT_API_URL, REPORT_API_TOKEN and REPORT_BUCKET are required");
  const response = await fetch(endpoint, { headers: { "x-report-token": token }, signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error("Occupancy API returned HTTP " + response.status);
  const report = await response.json();
  const date = new Date().toISOString().slice(0, 10);
  const suffix = event.source === "daily-schedule" ? "daily" : "event-" + String(event.id || Date.now());
  const key = suffix === "daily" ? "daily/occupancy-" + date + ".json" : "events/occupancy-" + date + "-" + suffix + ".json";
  await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: JSON.stringify({ trigger: event["detail-type"] || event.source || "manual", report }, null, 2) + "\n", ContentType: "application/json", ServerSideEncryption: "AES256" }));
  console.log(JSON.stringify({ event: "occupancy_report_written", bucket, key, generatedAt: report.generatedAt }));
  return { statusCode: 200, bucket, key };
};
