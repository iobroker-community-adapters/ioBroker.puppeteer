"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var epaper_exports = {};
__export(epaper_exports, {
  EPAPER_CONTENT_TYPES: () => EPAPER_CONTENT_TYPES,
  EPAPER_DEFAULTS: () => EPAPER_DEFAULTS,
  EPAPER_FOLDER: () => EPAPER_FOLDER,
  EPAPER_NAME_PATTERN: () => EPAPER_NAME_PATTERN,
  computeEtag: () => computeEtag,
  epaperFileName: () => epaperFileName,
  etagMatches: () => etagMatches,
  isHttpUrl: () => isHttpUrl,
  matchEpaperRequest: () => matchEpaperRequest,
  normalizeEpaperProfiles: () => normalizeEpaperProfiles,
  secondsUntilNextImage: () => secondsUntilNextImage
});
module.exports = __toCommonJS(epaper_exports);
var import_node_crypto = require("node:crypto");
const EPAPER_FOLDER = "epaper";
const EPAPER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const EPAPER_REQUEST_PATTERN = /^\/epaper\/([A-Za-z0-9_-]{1,64})(?:\.(?:png|jpe?g))?\/?$/;
const VALID_WAIT_UNTIL = ["load", "domcontentloaded", "networkidle0", "networkidle2"];
const EPAPER_CONTENT_TYPES = {
  png: "image/png",
  jpeg: "image/jpeg"
};
const EPAPER_DEFAULTS = {
  width: 800,
  height: 480,
  intervalMinutes: 15,
  jpegQuality: 90,
  // vis, vis-2, Lovelace and Grafana keep a WebSocket open, so `networkidle*` would only end with the timeout
  waitUntil: "load",
  navigationTimeout: 3e4
};
function isHttpUrl(value) {
  if (typeof value !== "string") {
    return false;
  }
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}
function toInteger(value, defaultValue, min, max) {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? parseFloat(value) : NaN;
  if (!Number.isFinite(parsed)) {
    return defaultValue;
  }
  return Math.min(max, Math.max(min, Math.round(parsed)));
}
function normalizeEpaperProfiles(raw) {
  const profiles = [];
  const warnings = [];
  if (raw === void 0 || raw === null) {
    return { profiles, warnings };
  }
  if (!Array.isArray(raw)) {
    warnings.push("The E-Paper profiles are not a list and are ignored");
    return { profiles, warnings };
  }
  const seen = /* @__PURE__ */ new Set();
  raw.forEach((entry, index) => {
    if (!entry || typeof entry !== "object") {
      warnings.push(`Profile ${index + 1} is not an object and is ignored`);
      return;
    }
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    const label = name ? `Profile "${name}"` : `Profile ${index + 1}`;
    if (!EPAPER_NAME_PATTERN.test(name)) {
      warnings.push(
        `${label} is ignored: the name must consist of 1 to 64 letters, digits, "_" or "-" (no spaces or dots)`
      );
      return;
    }
    if (seen.has(name.toLowerCase())) {
      warnings.push(`${label} is ignored: another profile has the same name`);
      return;
    }
    const url = typeof entry.url === "string" ? entry.url.trim() : "";
    if (!isHttpUrl(url)) {
      warnings.push(
        `${label} is ignored: the URL must be an absolute http(s) URL, e.g. http://192.168.1.2:8082/vis-2/?main#EPaper`
      );
      return;
    }
    let schedule;
    const cron = typeof entry.cron === "string" ? entry.cron.trim() : "";
    if (entry.scheduleType === "cron") {
      if (!cron) {
        warnings.push(`${label} is ignored: the schedule is CRON, but no CRON pattern is set`);
        return;
      }
      schedule = { type: "cron", pattern: cron };
    } else {
      schedule = {
        type: "interval",
        minutes: toInteger(entry.interval, EPAPER_DEFAULTS.intervalMinutes, 1, 7 * 24 * 60)
      };
    }
    const type = entry.type === "jpeg" || entry.type === "jpg" ? "jpeg" : "png";
    const waitUntil = VALID_WAIT_UNTIL.includes(entry.waitUntil) ? entry.waitUntil : EPAPER_DEFAULTS.waitUntil;
    const waitForSelector = typeof entry.waitForSelector === "string" ? entry.waitForSelector.trim() : "";
    seen.add(name.toLowerCase());
    profiles.push({
      enabled: entry.enabled !== false,
      name,
      url,
      width: toInteger(entry.width, EPAPER_DEFAULTS.width, 1, 1e4),
      height: toInteger(entry.height, EPAPER_DEFAULTS.height, 1, 1e4),
      type,
      quality: type === "jpeg" ? toInteger(entry.quality, EPAPER_DEFAULTS.jpegQuality, 1, 100) : void 0,
      waitUntil,
      waitForSelector: waitForSelector || void 0,
      waitForTimeout: toInteger(entry.waitForTimeout, 0, 0, 12e4),
      schedule
    });
  });
  return { profiles, warnings };
}
function epaperFileName(profile) {
  return `${EPAPER_FOLDER}/${profile.name}.${profile.type === "jpeg" ? "jpg" : "png"}`;
}
function matchEpaperRequest(path) {
  const match = EPAPER_REQUEST_PATTERN.exec(path);
  return match ? match[1] : null;
}
function computeEtag(content) {
  return `"${(0, import_node_crypto.createHash)("sha1").update(content).digest("hex")}"`;
}
function etagMatches(header, etag) {
  if (!header) {
    return false;
  }
  const value = Array.isArray(header) ? header.join(",") : header;
  return value.split(",").map((tag) => tag.trim().replace(/^W\//, "")).some((tag) => tag === "*" || tag === etag);
}
function secondsUntilNextImage(nextRender, lastDuration, now) {
  const expected = nextRender + Math.max(0, lastDuration);
  return Math.max(0, Math.ceil((expected - now) / 1e3));
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  EPAPER_CONTENT_TYPES,
  EPAPER_DEFAULTS,
  EPAPER_FOLDER,
  EPAPER_NAME_PATTERN,
  computeEtag,
  epaperFileName,
  etagMatches,
  isHttpUrl,
  matchEpaperRequest,
  normalizeEpaperProfiles,
  secondsUntilNextImage
});
//# sourceMappingURL=epaper.js.map
