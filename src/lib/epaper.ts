/**
 * E-Paper profiles: pages that are rendered in advance on a schedule, so that a battery powered display (typically an
 * ESP32 with an e-paper panel) only has to download a finished image instead of waiting for the page to be built.
 *
 * Everything in here is free of side effects, because it is shared by the adapter, which renders the images, and by
 * the web extension, which runs in the process of `ioBroker.web` and serves them.
 */
import { createHash } from 'node:crypto';

/** Folder in the file storage of the instance (`puppeteer.0`) that keeps the rendered images */
export const EPAPER_FOLDER = 'epaper';

/** Letters, digits, `_` and `-`: the name becomes part of an object ID, a file name and a URL */
export const EPAPER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** `/epaper/<name>`, optionally with the extension of the image */
const EPAPER_REQUEST_PATTERN = /^\/epaper\/([A-Za-z0-9_-]{1,64})(?:\.(?:png|jpe?g))?\/?$/;

const VALID_WAIT_UNTIL = ['load', 'domcontentloaded', 'networkidle0', 'networkidle2'] as const;

export type EpaperImageType = 'png' | 'jpeg';
export type EpaperWaitUntil = (typeof VALID_WAIT_UNTIL)[number];

export const EPAPER_CONTENT_TYPES: Record<EpaperImageType, string> = {
    png: 'image/png',
    jpeg: 'image/jpeg',
};

export const EPAPER_DEFAULTS = {
    width: 800,
    height: 480,
    intervalMinutes: 15,
    jpegQuality: 90,
    // vis, vis-2, Lovelace and Grafana keep a WebSocket open, so `networkidle*` would only end with the timeout
    waitUntil: 'load' as EpaperWaitUntil,
    navigationTimeout: 30_000,
};

/** A profile as it is stored in the instance configuration: whatever the admin UI or a manual edit left there */
export interface EpaperProfileConfig {
    /** `false` keeps the profile, its objects and its last image, but does not render it */
    enabled?: boolean;
    /** Name of the profile: part of the object IDs, the file name and the URL of the image */
    name?: string;
    /** Absolute http(s) URL of the page to render, e.g. a vis-2 view */
    url?: string;
    /** Width of the display in pixels */
    width?: number | string;
    /** Height of the display in pixels */
    height?: number | string;
    /** Image format: `png` or `jpeg` */
    type?: string;
    /** JPEG quality 1-100 */
    quality?: number | string;
    /** When the navigation counts as finished: `load`, `domcontentloaded`, `networkidle0` or `networkidle2` */
    waitUntil?: string;
    /** CSS selector to wait for before the picture is taken */
    waitForSelector?: string;
    /** Milliseconds to wait after the page (and the selector, if any) is there */
    waitForTimeout?: number | string;
    /** `interval` or `cron` */
    scheduleType?: string;
    /** Minutes between two renders, for `scheduleType: 'interval'` */
    interval?: number | string;
    /** CRON pattern (5 fields, or 6 with seconds), for `scheduleType: 'cron'` */
    cron?: string;
}

/** When a profile is rendered: every few minutes, or on a CRON pattern */
export type EpaperSchedule = { type: 'interval'; minutes: number } | { type: 'cron'; pattern: string };

/** A validated profile: see {@link EpaperProfileConfig} for the meaning of the properties */
export interface EpaperProfile {
    /** `false`: not rendered, but its objects and its last image are kept */
    enabled: boolean;
    /** Letters, digits, `_` and `-` only */
    name: string;
    /** Absolute http(s) URL of the page */
    url: string;
    /** Width of the display in pixels */
    width: number;
    /** Height of the display in pixels */
    height: number;
    /** Image format */
    type: EpaperImageType;
    /** Only for JPEG */
    quality?: number;
    /** When the navigation counts as finished */
    waitUntil: EpaperWaitUntil;
    /** CSS selector to wait for before the picture is taken */
    waitForSelector?: string;
    /** Milliseconds to wait after the page (and the selector, if any) is there, e.g. for chart animations */
    waitForTimeout: number;
    /** When the profile is rendered */
    schedule: EpaperSchedule;
}

/**
 * Checks that a value is an absolute http(s) URL.
 *
 * @param value value to check
 */
export function isHttpUrl(value: unknown): value is string {
    if (typeof value !== 'string') {
        return false;
    }
    try {
        const { protocol } = new URL(value);
        return protocol === 'http:' || protocol === 'https:';
    } catch {
        return false;
    }
}

/**
 * Reads an integer from a config value that may also be a string, and keeps it within limits.
 *
 * @param value raw value
 * @param defaultValue value for a missing or unreadable input
 * @param min smallest allowed value
 * @param max largest allowed value
 */
function toInteger(value: unknown, defaultValue: number, min: number, max: number): number {
    const parsed = typeof value === 'number' ? value : typeof value === 'string' ? parseFloat(value) : NaN;
    if (!Number.isFinite(parsed)) {
        return defaultValue;
    }
    return Math.min(max, Math.max(min, Math.round(parsed)));
}

/**
 * Turns the profiles of the instance configuration into validated profiles.
 *
 * Invalid profiles are left out with a warning instead of stopping the adapter, so one typo does not take the other
 * displays down. Disabled profiles are returned too (with `enabled: false`): they are not rendered, but their objects
 * and their last image are kept.
 *
 * @param raw the `epaperProfiles` property of the instance configuration
 */
export function normalizeEpaperProfiles(raw: unknown): { profiles: EpaperProfile[]; warnings: string[] } {
    const profiles: EpaperProfile[] = [];
    const warnings: string[] = [];

    if (raw === undefined || raw === null) {
        return { profiles, warnings };
    }
    if (!Array.isArray(raw)) {
        warnings.push('The E-Paper profiles are not a list and are ignored');
        return { profiles, warnings };
    }

    // case-insensitive, because the image is a file, and file names do not differ by case on every system
    const seen = new Set<string>();

    raw.forEach((entry: EpaperProfileConfig, index: number) => {
        if (!entry || typeof entry !== 'object') {
            warnings.push(`Profile ${index + 1} is not an object and is ignored`);
            return;
        }

        const name = typeof entry.name === 'string' ? entry.name.trim() : '';
        const label = name ? `Profile "${name}"` : `Profile ${index + 1}`;

        if (!EPAPER_NAME_PATTERN.test(name)) {
            warnings.push(
                `${label} is ignored: the name must consist of 1 to 64 letters, digits, "_" or "-" (no spaces or dots)`,
            );
            return;
        }
        if (seen.has(name.toLowerCase())) {
            warnings.push(`${label} is ignored: another profile has the same name`);
            return;
        }

        const url = typeof entry.url === 'string' ? entry.url.trim() : '';
        if (!isHttpUrl(url)) {
            warnings.push(
                `${label} is ignored: the URL must be an absolute http(s) URL, e.g. http://192.168.1.2:8082/vis-2/?main#EPaper`,
            );
            return;
        }

        let schedule: EpaperSchedule;
        const cron = typeof entry.cron === 'string' ? entry.cron.trim() : '';
        if (entry.scheduleType === 'cron') {
            if (!cron) {
                warnings.push(`${label} is ignored: the schedule is CRON, but no CRON pattern is set`);
                return;
            }
            schedule = { type: 'cron', pattern: cron };
        } else {
            schedule = {
                type: 'interval',
                minutes: toInteger(entry.interval, EPAPER_DEFAULTS.intervalMinutes, 1, 7 * 24 * 60),
            };
        }

        const type: EpaperImageType = entry.type === 'jpeg' || entry.type === 'jpg' ? 'jpeg' : 'png';
        const waitUntil = (VALID_WAIT_UNTIL as readonly string[]).includes(entry.waitUntil as string)
            ? (entry.waitUntil as EpaperWaitUntil)
            : EPAPER_DEFAULTS.waitUntil;
        const waitForSelector = typeof entry.waitForSelector === 'string' ? entry.waitForSelector.trim() : '';

        seen.add(name.toLowerCase());
        profiles.push({
            enabled: entry.enabled !== false,
            name,
            url,
            width: toInteger(entry.width, EPAPER_DEFAULTS.width, 1, 10_000),
            height: toInteger(entry.height, EPAPER_DEFAULTS.height, 1, 10_000),
            type,
            quality: type === 'jpeg' ? toInteger(entry.quality, EPAPER_DEFAULTS.jpegQuality, 1, 100) : undefined,
            waitUntil,
            waitForSelector: waitForSelector || undefined,
            waitForTimeout: toInteger(entry.waitForTimeout, 0, 0, 120_000),
            schedule,
        });
    });

    return { profiles, warnings };
}

/**
 * Path of the image of a profile in the file storage of the instance.
 *
 * @param profile the profile
 */
export function epaperFileName(profile: Pick<EpaperProfile, 'name' | 'type'>): string {
    return `${EPAPER_FOLDER}/${profile.name}.${profile.type === 'jpeg' ? 'jpg' : 'png'}`;
}

/**
 * Finds the profile name in the path of a request to the web extension, e.g. `/epaper/kitchen.png` → `kitchen`.
 *
 * @param path the request path below the route of the extension
 * @returns the name, or `null` if the request is not for an E-Paper image
 */
export function matchEpaperRequest(path: string): string | null {
    const match = EPAPER_REQUEST_PATTERN.exec(path);
    return match ? match[1] : null;
}

/**
 * A strong ETag for the content of an image.
 *
 * @param content the image
 */
export function computeEtag(content: Uint8Array): string {
    return `"${createHash('sha1').update(content).digest('hex')}"`;
}

/**
 * Evaluates an `If-None-Match` header against the current ETag.
 *
 * @param header the header as the client sent it: one ETag, a comma separated list, or `*`
 * @param etag the current ETag
 */
export function etagMatches(header: string | string[] | undefined, etag: string): boolean {
    if (!header) {
        return false;
    }
    const value = Array.isArray(header) ? header.join(',') : header;
    return value
        .split(',')
        .map(tag => tag.trim().replace(/^W\//, ''))
        .some(tag => tag === '*' || tag === etag);
}

/**
 * Seconds until a display should ask again: when the next render is due, plus the time the last render took, so the
 * new image is there when the display wakes up.
 *
 * @param nextRender time of the next scheduled render (ms since epoch)
 * @param lastDuration how long the last render took (ms)
 * @param now current time (ms since epoch)
 */
export function secondsUntilNextImage(nextRender: number, lastDuration: number, now: number): number {
    const expected = nextRender + Math.max(0, lastDuration);
    return Math.max(0, Math.ceil((expected - now) / 1000));
}

/**
 * Path below which the web extension answers, e.g. `/puppeteer`: the `webPath` setting, or the namespace of the
 * instance if it is empty.
 *
 * @param webPath the `webPath` setting
 * @param namespace namespace of the puppeteer instance, e.g. `puppeteer.0`
 */
export function extensionRoute(webPath: unknown, namespace: string): string {
    const path = (typeof webPath === 'string' && webPath ? webPath : namespace).replace(/^\/+|\/+$/g, '');
    return `/${path || namespace}`;
}

/** What the address of an `ioBroker.web` instance is made of */
export interface WebServerInfo {
    /** e.g. `web.0` */
    id: string;
    /** `false` if the instance is disabled */
    enabled: boolean;
    /** `true` for https */
    secure: boolean;
    /** The port the server listens on */
    port: number;
    /** The address the server listens on: `0.0.0.0` or `::` for all of its host */
    bind: string;
    /** The addresses of its host, the one a display most likely reaches first */
    addresses: string[];
    /** Name of its host, for a host without known addresses */
    hostname: string;
}

/** The parts of an `ioBroker.web` instance object that tell its address */
export interface WebInstanceObjectLike {
    /** e.g. `system.adapter.web.0` */
    _id: string;
    /** Whether the instance is enabled, and the host it runs on */
    common?: { enabled?: boolean; host?: string };
    /** The settings of the web server */
    native?: { secure?: unknown; port?: unknown; bind?: unknown };
}

/** The parts of a `system.host.X` object that tell its addresses */
export interface HostObjectLike {
    /** The name of the host and all its addresses */
    common?: { hostname?: string; address?: string[] };
    /** The network interfaces of the host, by name */
    native?: {
        hardware?: {
            networkInterfaces?: Record<
                string,
                { address?: string; family?: string | number; internal?: boolean }[] | undefined
            >;
        };
    };
}

/** Containers, bridges of Docker, VPNs and tunnels: their addresses are rarely the ones a display in the LAN reaches */
const VIRTUAL_INTERFACE = /^(docker|br-|veth|virbr|cni|flannel|kube|lxc|lxd|tailscale|zt|wg|tun|tap|vethernet)/i;

/**
 * Checks that an IPv4 address lies in one of the private ranges of a LAN (10/8, 172.16/12, 192.168/16).
 *
 * @param address the IPv4 address
 */
function isPrivateIPv4(address: string): boolean {
    const [a, b] = address.split('.').map(Number);
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * The addresses of a host, sorted by how likely an ESP32 in the LAN reaches them: IPv4 before IPv6 (the Arduino
 * network stack rarely speaks IPv6), physical interfaces before containers and VPNs, private ranges before the rest.
 * Loopback and link-local addresses are left out.
 *
 * @param host the `system.host.X` object
 */
export function rankHostAddresses(host: HostObjectLike | null | undefined): string[] {
    const candidates: { address: string; ipv4: boolean; virtual: boolean }[] = [];
    const interfaces = host?.native?.hardware?.networkInterfaces;

    if (interfaces && typeof interfaces === 'object') {
        for (const [name, entries] of Object.entries(interfaces)) {
            for (const entry of entries || []) {
                if (entry?.address && !entry.internal) {
                    candidates.push({
                        address: entry.address,
                        ipv4: entry.family === 'IPv4' || entry.family === 4,
                        virtual: VIRTUAL_INTERFACE.test(name),
                    });
                }
            }
        }
    } else {
        for (const address of host?.common?.address || []) {
            if (typeof address === 'string' && address) {
                candidates.push({ address, ipv4: !address.includes(':'), virtual: false });
            }
        }
    }

    const score = (candidate: (typeof candidates)[number]): number => {
        if (!candidate.ipv4) {
            return 4 + (candidate.virtual ? 1 : 0);
        }
        return (candidate.virtual ? 2 : 0) + (isPrivateIPv4(candidate.address) ? 0 : 1);
    };

    return candidates
        .filter(({ address }) => {
            const lower = address.toLowerCase();
            return (
                !lower.startsWith('127.') &&
                lower !== '::1' &&
                !lower.startsWith('169.254.') &&
                !lower.startsWith('fe80:')
            );
        })
        .map((candidate, index) => ({ ...candidate, index, score: score(candidate) }))
        .sort((a, b) => a.score - b.score || a.index - b.index)
        .map(({ address }) => address);
}

/**
 * Collects the address of a web instance from its instance object and the object of its host.
 *
 * @param instance the `system.adapter.web.X` object
 * @param host the `system.host.X` object of the host the instance runs on
 */
export function toWebServerInfo(
    instance: WebInstanceObjectLike,
    host: HostObjectLike | null | undefined,
): WebServerInfo {
    const rawPort = instance.native?.port;
    const port = typeof rawPort === 'number' ? rawPort : typeof rawPort === 'string' ? parseInt(rawPort, 10) : NaN;
    return {
        id: instance._id.replace(/^system\.adapter\./, ''),
        enabled: !!instance.common?.enabled,
        secure: instance.native?.secure === true || instance.native?.secure === 'true',
        port: Number.isFinite(port) && port > 0 ? port : 8082,
        bind: typeof instance.native?.bind === 'string' ? instance.native.bind.trim() : '',
        addresses: rankHostAddresses(host),
        hostname: host?.common?.hostname || instance.common?.host || '',
    };
}

/**
 * Picks the web instance whose address is shown for the images.
 *
 * With one configured instance it is that one. With `*` (all of them) it is the best one: running before disabled,
 * http before https (an ESP32 fetches http with much less code and memory), then the lowest instance number.
 *
 * @param servers all web instances
 * @param webInstance the `webInstance` setting: `*` or e.g. `web.0`
 * @returns the instance, or `null` if there is none
 */
export function pickWebServer(servers: WebServerInfo[], webInstance: string | undefined): WebServerInfo | null {
    const wanted = webInstance || '*';
    if (wanted !== '*') {
        return servers.find(server => server.id === wanted) || null;
    }
    const number = (id: string): number => parseInt(id.split('.').pop() || '', 10) || 0;
    return (
        [...servers].sort(
            (a, b) =>
                Number(b.enabled) - Number(a.enabled) ||
                Number(a.secure) - Number(b.secure) ||
                number(a.id) - number(b.id),
        )[0] || null
    );
}

/**
 * Base URL of a web instance, e.g. `http://192.168.1.2:8082`.
 *
 * @param server the web instance
 */
export function webServerBaseUrl(server: WebServerInfo): string {
    const listensOnAll = !server.bind || server.bind === '0.0.0.0' || server.bind === '::';
    const address = (listensOnAll ? server.addresses[0] : server.bind) || server.hostname || 'localhost';
    const host = address.includes(':') ? `[${address}]` : address;
    return `${server.secure ? 'https' : 'http'}://${host}:${server.port}`;
}

/**
 * Reads the base URL the user entered for the displays: `192.168.1.2:8082` is taken as http.
 *
 * @param value the `epaperBaseUrl` setting
 * @returns the URL without a trailing slash, or `null` if it is empty or no http(s) URL
 */
export function normalizeBaseUrl(value: unknown): string | null {
    if (typeof value !== 'string' || !value.trim()) {
        return null;
    }
    const trimmed = value.trim();
    const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
    return isHttpUrl(url) ? url.replace(/\/+$/, '') : null;
}

/**
 * The URL a display downloads the image of a profile from.
 *
 * @param baseUrl base URL of the web instance, e.g. `http://192.168.1.2:8082`
 * @param route path of the web extension, e.g. `/puppeteer`
 * @param profile the profile
 */
export function epaperImageUrl(baseUrl: string, route: string, profile: Pick<EpaperProfile, 'name' | 'type'>): string {
    return `${baseUrl.replace(/\/+$/, '')}${route}/${epaperFileName(profile)}`;
}
