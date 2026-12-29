import express from "express";
import { createRemoteJWKSet, jwtVerify } from "jose";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import swaggerUi from "swagger-ui-express";

const app = express();
const port = Number(process.env.PORT || 8080);
const hotelServiceUrl = process.env.HOTEL_SERVICE_URL || "http://localhost:8081";
const reservationServiceUrl = process.env.RESERVATION_SERVICE_URL || "http://localhost:8082";
const internalToken = process.env.INTERNAL_API_TOKEN;
const authMode = process.env.AUTH_MODE || "cognito";
const nodeEnv = process.env.NODE_ENV || "production";
const webOrigin = process.env.WEB_ORIGIN || "http://localhost:5173";
const reportToken = process.env.REPORT_API_TOKEN;

if (!internalToken) throw new Error("INTERNAL_API_TOKEN is required");
if (nodeEnv === "production" && authMode !== "cognito") {
  throw new Error("Development authentication cannot be enabled in production");
}

const here = path.dirname(fileURLToPath(import.meta.url));
const openapi = YAML.parse(fs.readFileSync(path.join(here, "openapi.yaml"), "utf8"));
let remoteJwks;

app.disable("x-powered-by");
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", webOrigin);
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Idempotency-Key, X-Dev-Sub, X-Dev-Groups, X-Dev-Email, X-Report-Token");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  res.setHeader("Vary", "Origin");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});
app.use(express.json({ limit: "1mb" }));

app.get("/health", (_req, res) => res.json({ service: "api-gateway", status: "ok" }));
app.get("/api/v1/openapi.yaml", (_req, res) => res.type("text/yaml").send(fs.readFileSync(path.join(here, "openapi.yaml"), "utf8")));
app.use("/api/v1/docs", swaggerUi.serve, swaggerUi.setup(openapi, { explorer: true }));

function groupsFrom(payload) {
  const groups = payload["cognito:groups"] || payload.groups || [];
  return Array.isArray(groups) ? groups : [groups];
}

function isPublicHotelRead(req) {
  if (req.method !== "GET") return false;
  return /^\/hotels(?:\/[^/]+(?:\/(?:reviews|images|images\/primary))?)?$/.test(req.path);
}

function isAdminRoute(req) {
  return req.path.startsWith("/admin/");
}

async function verifyUser(req) {
  if (authMode === "development" && nodeEnv === "development") {
    return {
      sub: req.get("x-dev-sub") || "demo-customer",
      groups: (req.get("x-dev-groups") || "CUSTOMER").split(",").map((value) => value.trim()).filter(Boolean),
      email: req.get("x-dev-email") || "demo@example.test"
    };
  }

  const authorization = req.get("authorization") || "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  const issuer = process.env.COGNITO_ISSUER;
  const clientId = process.env.COGNITO_CLIENT_ID;
  if (!issuer || !clientId) throw new Error("Cognito issuer and client ID are required");
  if (!remoteJwks) remoteJwks = createRemoteJWKSet(new URL(issuer + "/.well-known/jwks.json"));
  const { payload } = await jwtVerify(match[1], remoteJwks, { issuer });
  const tokenMatchesClient = payload.aud === clientId || payload.client_id === clientId;
  if (!tokenMatchesClient || !["id", "access"].includes(payload.token_use)) {
    throw new Error("Token was issued for a different client or token use");
  }
  return { sub: payload.sub, groups: groupsFrom(payload), email: payload.email || "" };
}

async function proxy(req, res, targetBase, rewrittenPath) {
  try {
    const target = new URL(rewrittenPath || req.originalUrl, targetBase);
    const headers = new Headers();
    headers.set("x-internal-token", internalToken);
    headers.set("accept", req.get("accept") || "application/json");
    if (req.auth) {
      headers.set("x-auth-sub", String(req.auth.sub));
      headers.set("x-auth-groups", req.auth.groups.join(","));
      headers.set("x-auth-email", String(req.auth.email || ""));
    }
    if (req.get("idempotency-key")) headers.set("idempotency-key", req.get("idempotency-key"));
    const body = ["GET", "HEAD"].includes(req.method) ? undefined : JSON.stringify(req.body ?? {});
    if (body !== undefined) headers.set("content-type", "application/json");
    const upstream = await fetch(target, { method: req.method, headers, body, signal: AbortSignal.timeout(10000) });
    const text = await upstream.text();
    res.status(upstream.status);
    const contentType = upstream.headers.get("content-type");
    if (contentType) res.setHeader("content-type", contentType);
    const cacheStatus = upstream.headers.get("x-cache");
    if (cacheStatus) res.setHeader("x-cache", cacheStatus);
    res.send(text);
  } catch (error) {
    console.error("Gateway upstream request failed", { path: req.path, message: error.message });
    res.status(502).json({ error: { code: "UPSTREAM_UNAVAILABLE", message: "A backend service is unavailable." } });
  }
}

app.use("/api/v1", async (req, res, next) => {
  try {
    if (req.path === "/internal/reports/occupancy") {
      if (!reportToken || req.get("x-report-token") !== reportToken) {
        return res.status(403).json({ error: { code: "FORBIDDEN", message: "Report service token required." } });
      }
      return proxy(req, res, reservationServiceUrl, "/internal/reports/occupancy" + (req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : ""));
    }

    const user = await verifyUser(req);
    if (!user && !isPublicHotelRead(req)) {
      return res.status(401).json({ error: { code: "UNAUTHENTICATED", message: "Sign in is required." } });
    }
    if (isAdminRoute(req) && !groupsFrom(user || {}).includes("HOTEL_ADMIN")) {
      return res.status(403).json({ error: { code: "FORBIDDEN", message: "Hotel administrator role required." } });
    }
    req.auth = user;
    if (req.path.startsWith("/hotels") || req.path.startsWith("/admin/hotels")) {
      return proxy(req, res, hotelServiceUrl);
    }
    if (req.path.startsWith("/reservations") || req.path.startsWith("/admin/inventory")) {
      return proxy(req, res, reservationServiceUrl);
    }
    return res.status(404).json({ error: { code: "NOT_FOUND", message: "API route not found." } });
  } catch (error) {
    console.error("Gateway authentication or routing error", { path: req.path, message: error.message });
    return res.status(401).json({ error: { code: "INVALID_TOKEN", message: "The supplied identity token could not be verified." } });
  }
});

app.use((error, _req, res, _next) => {
  console.error("Gateway request error", error.message);
  res.status(400).json({ error: { code: "BAD_REQUEST", message: "Request body or parameters are invalid." } });
});

app.listen(port, () => console.log("API gateway listening on " + port));

