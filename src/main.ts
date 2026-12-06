import * as utils from '@iobroker/adapter-core';
import type { Page, Browser, ScreenshotOptions, ScreenshotClip, Viewport, PuppeteerLifeCycleEvent } from 'puppeteer';
import puppeteer from 'puppeteer';
import { Cron } from 'croner';
import { normalize, resolve, sep as pathSeparator } from 'node:path';
import { isObject } from './lib/tools';
import {
    EPAPER_DEFAULTS,
    EPAPER_FOLDER,
    EPAPER_NAME_PATTERN,
    computeEtag,
    epaperFileName,
    epaperImageUrl,
    extensionRoute,
    normalizeBaseUrl,
    normalizeEpaperProfiles,
    pickWebServer,
    toWebServerInfo,
    webServerBaseUrl,
    type EpaperProfile,
    type HostObjectLike,
    type WebServerInfo,
} from './lib/epaper';

const VALID_WAIT_UNTIL = ['load', 'domcontentloaded', 'networkidle0', 'networkidle2'] as const;
const DEFAULT_WAIT_UNTIL: PuppeteerLifeCycleEvent = 'networkidle2';
const DEFAULT_NAVIGATION_TIMEOUT_MS = 30_000;

/** What `capturePage()` needs to load a page and take its picture */
interface CaptureOptions {
    url: string;
    viewport?: Viewport;
    waitUntil: PuppeteerLifeCycleEvent;
    navigationTimeout: number;
    waitForSelector?: string;
    /** Milliseconds to wait after the page (and the selector, if any) is there */
    waitForTimeout?: number;
    screenshot: ScreenshotOptions;
}

/** The schedule of one E-Paper profile, whether it runs on an interval or on a CRON pattern */
interface EpaperJob {
    stop(): void;
    /** Time of the next scheduled render (ms since epoch), `null` if there is none */
    nextRun(): number | null;
}

class AsyncQueue {
    private queue: (() => void)[] = [];
    private activeCount = 0;
    private readonly maxConcurrent: number;

    constructor(maxConcurrent: unknown) {
        // A negative or garbage value (manual config edit) would otherwise block the queue forever
        const parsed = Number(maxConcurrent);
        this.maxConcurrent = Number.isFinite(parsed) && parsed > 0 ? Math.max(1, Math.floor(parsed)) : 0;
    }

    public async add<T>(task: () => Promise<T>): Promise<T> {
        if (this.maxConcurrent === 0) {
            return task(); // No limit
        }

        if (this.activeCount >= this.maxConcurrent) {
            await new Promise<void>(resolve => this.queue.push(resolve));
        }

        this.activeCount++;
        try {
            return await task();
        } finally {
            this.activeCount--;
            if (this.queue.length > 0) {
                const next = this.queue.shift();
                if (next) {
                    next();
                }
            }
        }
    }
}

class PuppeteerAdapter extends utils.Adapter {
    private browser: Browser | undefined;
    private renderQueue: AsyncQueue | undefined;
    private unloading = false;

    /** All configured E-Paper profiles by name, disabled ones included */
    private readonly epaperProfiles = new Map<string, EpaperProfile>();
    private readonly epaperJobs = new Map<string, EpaperJob>();
    /** Profiles being rendered right now: a render that is due while the last one still runs is skipped */
    private readonly epaperRendering = new Set<string>();
    /** ETag of the image last written per profile: an unchanged image is not written again (SD cards) */
    private readonly epaperEtags = new Map<string, string>();

    public constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({ ...options, name: 'puppeteer' });

        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
        this.on('message', this.onMessage.bind(this));
    }

    /**
     * Is called when databases are connected and adapter received configuration.
     */
    private async onReady(): Promise<void> {
        // Chrome needs to run without its sandbox on most ioBroker hosts (Docker,
        // root, and modern Linux distros that restrict unprivileged user namespaces
        // via AppArmor - otherwise the browser process fails to launch).
        const args = ['--no-sandbox', '--disable-setuid-sandbox'];

        this.renderQueue = new AsyncQueue(this.config.maxParallelRenders || 0);

        if (this.config.additionalArgs) {
            for (const entry of this.config.additionalArgs) {
                if (!args.includes(entry.Argument)) {
                    args.push(entry.Argument);
                }
            }
        }

        this.log.debug(`Launch arguments: ${JSON.stringify(args)}`);

        this.browser = await puppeteer.launch({
            headless: true,
            defaultViewport: null,
            executablePath: this.config.useExternalBrowser ? this.config.executablePath : undefined,
            args,
        });
        this.subscribeStates('url');
        this.log.info('Ready to take screenshots');

        try {
            await this.startEpaperProfiles();
        } catch (e) {
            // the screenshots on request must keep working even if the profiles cannot be set up
            this.log.error(`Cannot start the E-Paper profiles: ${e.message}`);
        }
    }

    /**
     * Is called when the adapter shuts down - callback has to be called under any circumstances!
     *
     * @param callback callback which needs to be called
     */
    private async onUnload(callback: () => void): Promise<void> {
        this.unloading = true;
        for (const job of this.epaperJobs.values()) {
            job.stop();
        }
        this.epaperJobs.clear();

        try {
            if (this.browser) {
                this.log.info('Closing browser');
                await this.browser.close();
                this.browser = undefined;
            }
            callback();
        } catch {
            callback();
        }
    }

    /**
     * Is called when a message received
     *
     * @param obj the ioBroker message object
     */
    private async onMessage(obj: ioBroker.Message): Promise<void> {
        if (obj.command === 'epaperUrl') {
            // asked by the settings dialog: needs no browser
            await this.onEpaperUrlRequest(obj);
            return;
        }

        if (!this.browser) {
            // unload called
            return;
        }

        this.log.debug(`Message: ${JSON.stringify(obj)}`);

        if (obj.command === 'screenshot') {
            let url: string;
            let options: Record<string, any>;

            if (typeof obj.message === 'string') {
                url = obj.message;
                options = {};
            } else {
                url = obj.message.url;
                options = obj.message;
                delete options.url;
            }

            const { waitMethod, waitParameter } = PuppeteerAdapter.extractWaitOptionFromMessage(options);
            const { storagePath, encoding } = PuppeteerAdapter.extractIoBrokerOptionsFromMessage(options);
            const viewport = PuppeteerAdapter.extractViewportOptionsFromMessage(options);
            const waitUntil = PuppeteerAdapter.parseWaitUntil(options.waitUntil) ?? DEFAULT_WAIT_UNTIL;
            const navigationTimeout =
                PuppeteerAdapter.parseNavigationTimeout(options.navigationTimeout) ?? DEFAULT_NAVIGATION_TIMEOUT_MS;
            delete options.waitUntil;
            delete options.navigationTimeout;

            try {
                if (options.path) {
                    this.validatePath(options.path);
                }

                await this.renderQueue!.add(async () => {
                    let page: Page | undefined;
                    let img: Uint8Array | undefined;
                    let error: string | undefined;
                    try {
                        page = await this.browser!.newPage();
                        // Bound subsequent ops (waitForSelector, screenshot, …) so they cannot hang forever.
                        page.setDefaultTimeout(navigationTimeout);

                        if (viewport) {
                            await page.setViewport(viewport);
                        }

                        await page.goto(url, { waitUntil, timeout: navigationTimeout });

                        // if wait options given, await them
                        if (waitMethod === 'waitForTimeout') {
                            // Page.waitForTimeout no longer exists in puppeteer, so wait here instead
                            await this.delay(Number(waitParameter) || 0);
                        } else if (waitMethod && waitMethod in page) {
                            await (page as any)[waitMethod](waitParameter);
                        }

                        img = await page.screenshot(options);
                        if (storagePath) {
                            this.log.debug(`Write file to "${storagePath}"`);
                            await this.writeFileAsync('0_userdata.0', storagePath, Buffer.from(img));
                        }
                    } catch (e) {
                        error = e.message;
                        this.log.error(`Could not take screenshot of "${url}": ${e.message}`);
                    } finally {
                        await PuppeteerAdapter.safeClosePage(page);
                    }

                    // A plain object, because an Error loses its message when serialized through the states database
                    this.sendTo(
                        obj.from,
                        obj.command,
                        error
                            ? { error: { message: error } }
                            : { result: img && encoding === 'base64' ? Buffer.from(img).toString('base64') : img },
                        obj.callback,
                    );
                });
            } catch (e) {
                this.log.error(`Could not take screenshot of "${url}": ${e.message}`);
                this.sendTo(obj.from, obj.command, { error: { message: e.message } }, obj.callback);
            }
        } else {
            this.log.error(`Unsupported message command: ${obj.command}`);
            this.sendTo(
                obj.from,
                obj.command,
                { error: new Error(`Unsupported message command: ${obj.command}`) },
                obj.callback,
            );
        }
    }

    /**
     * Is called if a subscribed state changes
     *
     * @param id id of the changed state
     * @param state the state object
     */
    private async onStateChange(id: string, state: ioBroker.State | null | undefined): Promise<void> {
        if (!this.browser) {
            // unload called
            return;
        }

        // the button of an E-Paper profile: render it now
        const epaperPrefix = `${this.namespace}.${EPAPER_FOLDER}.`;
        if (id.startsWith(epaperPrefix) && id.endsWith('.render')) {
            if (state?.val && !state.ack) {
                await this.onEpaperRenderRequest(id, id.slice(epaperPrefix.length, -'.render'.length));
            }
            return;
        }

        // user wants to perform a screenshot
        if (state?.val && !state.ack) {
            const options: ScreenshotOptions = await this.gatherScreenshotOptions();

            if (!options.path) {
                this.log.error('Please specify a filename before taking a screenshot');
                return;
            }

            try {
                this.validatePath(options.path);
            } catch (e) {
                this.log.error(`Cannot take screenshot: ${e.message}`);
                return;
            }

            this.log.debug(`Screenshot options: ${JSON.stringify(options)}`);
            this.log.info(`Taking screenshot of "${state.val}"`);

            try {
                await this.renderQueue!.add(async () => {
                    let page: Page | undefined;
                    try {
                        page = await this.browser!.newPage();
                        await page.goto(state.val as string, { waitUntil: DEFAULT_WAIT_UNTIL });

                        await this.waitForConditions(page);

                        await page.screenshot(options);

                        // set ack true to inform about screenshot creation
                        this.log.info('Screenshot successfully saved');
                        await this.setStateAsync(id, state.val, true);
                    } catch (e) {
                        this.log.error(`Could not take screenshot of "${state.val}": ${e.message}`);
                    } finally {
                        await PuppeteerAdapter.safeClosePage(page);
                    }
                });
            } catch (e) {
                this.log.error(`Could not take screenshot of "${state.val}": ${e.message}`);
            }
        }
    }

    /**
     * Loads a page in a new tab, waits for it and takes the picture.
     *
     * @param options what to load, how long to wait and how to take the picture
     */
    private async capturePage(options: CaptureOptions): Promise<Uint8Array> {
        if (!this.browser) {
            throw new Error('The browser is not running');
        }

        let page: Page | undefined;
        try {
            page = await this.browser.newPage();
            // Bound subsequent ops (waitForSelector, screenshot, …) so they cannot hang forever.
            page.setDefaultTimeout(options.navigationTimeout);

            if (options.viewport) {
                await page.setViewport(options.viewport);
            }

            await page.goto(options.url, { waitUntil: options.waitUntil, timeout: options.navigationTimeout });

            if (options.waitForSelector) {
                await page.waitForSelector(options.waitForSelector);
            }
            if (options.waitForTimeout) {
                await this.delay(options.waitForTimeout);
            }

            return await page.screenshot(options.screenshot);
        } finally {
            await PuppeteerAdapter.safeClosePage(page);
        }
    }

    /**
     * Reads the E-Paper profiles from the configuration, creates their objects, schedules them and renders each of
     * them once right away, so every display finds an image after a restart.
     */
    private async startEpaperProfiles(): Promise<void> {
        const { profiles, warnings } = normalizeEpaperProfiles(this.config.epaperProfiles);
        for (const warning of warnings) {
            this.log.warn(`E-Paper: ${warning}`);
        }

        await this.cleanupEpaper(profiles);

        if (!profiles.length) {
            return;
        }

        // the images live in the file storage of the instance, which needs a meta object to hold files
        await this.setForeignObjectNotExistsAsync(this.namespace, {
            type: 'meta',
            common: { name: 'E-Paper images', type: 'meta.user' },
            native: {},
        });
        await this.extendObjectAsync(EPAPER_FOLDER, {
            type: 'folder',
            common: { name: 'E-Paper profiles' },
            native: {},
        });

        let baseUrl: string | null = null;
        try {
            baseUrl = await this.getEpaperBaseUrl();
        } catch (e) {
            this.log.warn(`E-Paper: cannot find out the address of the web instance: ${e.message}`);
        }
        if (!baseUrl) {
            this.log.warn(
                'E-Paper: no web instance found to deliver the images. Install ioBroker.web or enter its address in the settings',
            );
        }
        const route = extensionRoute(this.config.webPath, this.namespace);
        const imageUrls = new Map<string, string>();

        const active: EpaperProfile[] = [];
        for (const profile of profiles) {
            this.epaperProfiles.set(profile.name, profile);
            await this.createEpaperObjects(profile);

            const imageUrl = baseUrl ? epaperImageUrl(baseUrl, route, profile) : '';
            imageUrls.set(profile.name, imageUrl);
            await this.setStateChangedAsync(`${EPAPER_FOLDER}.${profile.name}.url`, imageUrl, true);

            if (!profile.enabled) {
                this.log.info(`E-Paper "${profile.name}" is disabled`);
                await this.setStateAsync(`${EPAPER_FOLDER}.${profile.name}.nextRender`, null, true);
                continue;
            }

            const job = await this.scheduleEpaper(profile);
            if (job) {
                this.epaperJobs.set(profile.name, job);
                active.push(profile);
            }
        }

        this.subscribeStates(`${EPAPER_FOLDER}.*.render`);

        for (const profile of active) {
            const schedule =
                profile.schedule.type === 'cron'
                    ? `CRON "${profile.schedule.pattern}"`
                    : `every ${profile.schedule.minutes} min`;
            const imageUrl = imageUrls.get(profile.name);
            this.log.info(
                `E-Paper "${profile.name}": ${profile.width}x${profile.height} ${profile.type.toUpperCase()} of "${profile.url}", ${schedule}${imageUrl ? `, image: ${imageUrl}` : ''}`,
            );
        }

        // one after the other, so a restart does not open all pages at once
        void (async () => {
            for (const profile of active) {
                await this.renderEpaper(profile);
            }
        })();
    }

    /**
     * Starts the schedule of a profile.
     *
     * @param profile the profile
     * @returns the job, or `null` if the CRON pattern is invalid
     */
    private async scheduleEpaper(profile: EpaperProfile): Promise<EpaperJob | null> {
        const { schedule } = profile;

        if (schedule.type === 'cron') {
            try {
                const cron = new Cron(schedule.pattern, { protect: true, catch: true }, () =>
                    this.renderEpaper(profile),
                );
                const job: EpaperJob = { stop: () => cron.stop(), nextRun: () => cron.nextRun()?.getTime() ?? null };
                await this.setStateAsync(`${EPAPER_FOLDER}.${profile.name}.nextRender`, job.nextRun(), true);
                return job;
            } catch (e) {
                const message = `Invalid CRON pattern "${schedule.pattern}": ${e.message}`;
                this.log.warn(`E-Paper "${profile.name}": ${message}`);
                await this.setStateAsync(`${EPAPER_FOLDER}.${profile.name}.error`, message, true);
                await this.setStateAsync(`${EPAPER_FOLDER}.${profile.name}.nextRender`, null, true);
                return null;
            }
        }

        const intervalMs = schedule.minutes * 60_000;
        let next = Date.now() + intervalMs;
        const timer = this.setInterval(() => {
            next = Date.now() + intervalMs;
            void this.renderEpaper(profile);
        }, intervalMs);
        await this.setStateAsync(`${EPAPER_FOLDER}.${profile.name}.nextRender`, next, true);

        return { stop: () => this.clearInterval(timer), nextRun: () => next };
    }

    /**
     * Renders a profile and stores the image in the file storage of the instance.
     *
     * Never throws: a failed render is logged and written to the `error` state, and the last good image stays.
     *
     * @param profile the profile
     */
    private async renderEpaper(profile: EpaperProfile): Promise<void> {
        if (this.unloading || !this.browser) {
            return;
        }
        if (this.epaperRendering.has(profile.name)) {
            this.log.debug(`E-Paper "${profile.name}": the last render is still running, skipping this one`);
            return;
        }

        this.epaperRendering.add(profile.name);
        const base = `${EPAPER_FOLDER}.${profile.name}`;
        const started = Date.now();

        try {
            // already now, so the web extension can tell a display when to come back while this render runs
            await this.setStateAsync(`${base}.nextRender`, this.epaperJobs.get(profile.name)?.nextRun() ?? null, true);

            const img = await this.renderQueue!.add(() =>
                this.capturePage({
                    url: profile.url,
                    viewport: { width: profile.width, height: profile.height, deviceScaleFactor: 1 },
                    waitUntil: profile.waitUntil,
                    navigationTimeout: EPAPER_DEFAULTS.navigationTimeout,
                    waitForSelector: profile.waitForSelector,
                    waitForTimeout: profile.waitForTimeout,
                    // exactly the size of the display: nothing beyond the viewport
                    screenshot: {
                        type: profile.type,
                        quality: profile.quality,
                        fullPage: false,
                        captureBeyondViewport: false,
                    },
                }),
            );

            if (this.unloading) {
                return;
            }

            const etag = computeEtag(img);
            if (this.epaperEtags.get(profile.name) !== etag) {
                await this.writeFileAsync(this.namespace, epaperFileName(profile), Buffer.from(img));
                this.epaperEtags.set(profile.name, etag);
                this.log.debug(`E-Paper "${profile.name}": new image (${img.length} bytes)`);
            } else {
                this.log.debug(`E-Paper "${profile.name}": image unchanged`);
            }

            await this.setStateAsync(`${base}.lastRender`, Date.now(), true);
            await this.setStateAsync(`${base}.duration`, Date.now() - started, true);
            await this.setStateChangedAsync(`${base}.error`, '', true);
        } catch (e) {
            if (!this.unloading) {
                const message = e instanceof Error ? e.message : String(e);
                this.log.warn(`E-Paper "${profile.name}": cannot render "${profile.url}": ${message}`);
                await this.setStateAsync(`${base}.error`, message, true).catch(() => undefined);
            }
        } finally {
            this.epaperRendering.delete(profile.name);
        }
    }

    /**
     * The `render` button of a profile was pressed.
     *
     * @param id ID of the button state
     * @param name name of the profile
     */
    private async onEpaperRenderRequest(id: string, name: string): Promise<void> {
        const profile = this.epaperProfiles.get(name);
        if (!profile?.enabled) {
            this.log.warn(`E-Paper "${name}" is ${profile ? 'disabled' : 'not configured'}, nothing to render`);
            return;
        }
        await this.renderEpaper(profile);
        await this.setStateAsync(id, false, true);
    }

    /**
     * Creates the channel and the states of a profile.
     *
     * @param profile the profile
     */
    private async createEpaperObjects(profile: EpaperProfile): Promise<void> {
        const base = `${EPAPER_FOLDER}.${profile.name}`;

        await this.extendObjectAsync(base, {
            type: 'channel',
            common: { name: profile.name, desc: profile.url },
            native: { file: epaperFileName(profile) },
        });

        const states: Record<string, ioBroker.StateCommon> = {
            url: {
                name: 'URL of the image for the display',
                type: 'string',
                role: 'url',
                read: true,
                write: false,
                def: '',
            },
            render: {
                name: 'Render now',
                type: 'boolean',
                role: 'button',
                read: false,
                write: true,
                def: false,
            },
            lastRender: {
                name: 'Last successful render',
                type: 'number',
                role: 'date',
                read: true,
                write: false,
            },
            nextRender: {
                name: 'Next scheduled render',
                type: 'number',
                role: 'date',
                read: true,
                write: false,
            },
            duration: {
                name: 'Duration of the last render',
                type: 'number',
                role: 'value',
                unit: 'ms',
                read: true,
                write: false,
            },
            error: {
                name: 'Error of the last render (empty if it succeeded)',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
                def: '',
            },
        };

        for (const [state, common] of Object.entries(states)) {
            await this.extendObjectAsync(`${base}.${state}`, { type: 'state', common, native: {} });
        }
    }

    /**
     * Base URL of the web instance that delivers the images, as a display reaches it, e.g. `http://192.168.1.2:8082`.
     *
     * The address entered in the settings wins. Otherwise it is taken from the web instance (`webInstance`, or the best
     * of all of them for `*`) and the addresses of its host.
     *
     * @param settings settings to use instead of the saved ones: the settings dialog asks before they are saved
     * @param settings.webInstance the `webInstance` setting
     * @param settings.baseUrl the `epaperBaseUrl` setting
     * @returns the URL, or `null` if there is no web instance
     */
    private async getEpaperBaseUrl(settings: { webInstance?: string; baseUrl?: string } = {}): Promise<string | null> {
        const configured = normalizeBaseUrl(settings.baseUrl ?? this.config.epaperBaseUrl);
        if (configured) {
            return configured;
        }

        const view = await this.getObjectViewAsync('system', 'instance', {
            startkey: 'system.adapter.web.',
            endkey: 'system.adapter.web.\u9999',
        });
        const hosts = new Map<string, HostObjectLike | null>();
        const servers: WebServerInfo[] = [];
        for (const row of view?.rows || []) {
            const instance = row.value;
            if (!instance || !/^system\.adapter\.web\.\d+$/.test(instance._id)) {
                continue;
            }
            const hostName = instance.common?.host;
            if (hostName && !hosts.has(hostName)) {
                hosts.set(hostName, (await this.getForeignObjectAsync(`system.host.${hostName}`)) as HostObjectLike);
            }
            servers.push(toWebServerInfo(instance, hostName ? hosts.get(hostName) : null));
        }

        const server = pickWebServer(servers, settings.webInstance ?? this.config.webInstance);
        return server ? webServerBaseUrl(server) : null;
    }

    /**
     * The settings dialog shows the URL of the image of a profile, so it can be copied into the firmware of the
     * display. It sends the values not saved yet, so the URL follows what is typed.
     *
     * @param obj the message: `{ name, type, webInstance?, webPath?, baseUrl? }`
     */
    private async onEpaperUrlRequest(obj: ioBroker.Message): Promise<void> {
        const message = (isObject(obj.message) ? obj.message : {}) as Record<string, unknown>;
        // a pattern of the settings dialog turns a missing value into "undefined"
        const setting = (value: unknown): string | undefined =>
            typeof value === 'string' && value !== 'undefined' && value !== 'null' ? value : undefined;

        let answer: { text: string; style?: Record<string, string> };
        const name = setting(message.name)?.trim() || '';
        if (!EPAPER_NAME_PATTERN.test(name)) {
            answer = {
                text: 'Enter a name of letters, digits, "_" or "-" to see the URL',
                style: { color: 'orange' },
            };
        } else {
            try {
                const baseUrl = await this.getEpaperBaseUrl({
                    webInstance: setting(message.webInstance),
                    baseUrl: setting(message.baseUrl),
                });
                const type = setting(message.type) === 'jpeg' ? 'jpeg' : 'png';
                const webPath = setting(message.webPath) ?? this.config.webPath;
                answer = baseUrl
                    ? { text: epaperImageUrl(baseUrl, extensionRoute(webPath, this.namespace), { name, type }) }
                    : {
                          text: 'No web instance found: install ioBroker.web or enter its address in the settings',
                          style: { color: 'red' },
                      };
            } catch (e) {
                answer = { text: `Cannot find out the URL: ${e.message}`, style: { color: 'red' } };
            }
        }

        if (obj.callback) {
            this.sendTo(obj.from, obj.command, answer, obj.callback);
        }
    }

    /**
     * Removes the objects and images of profiles that are no longer configured.
     *
     * @param profiles all configured profiles, disabled ones included: those keep their objects and last image
     */
    private async cleanupEpaper(profiles: EpaperProfile[]): Promise<void> {
        const names = new Set(profiles.map(profile => profile.name));
        const files = new Set(profiles.map(profile => epaperFileName(profile).substring(EPAPER_FOLDER.length + 1)));

        if (!profiles.length) {
            if (await this.getObjectAsync(EPAPER_FOLDER)) {
                this.log.info('No E-Paper profiles configured, removing their objects');
                await this.delObjectAsync(EPAPER_FOLDER, { recursive: true });
            }
        }

        const prefix = `${this.namespace}.${EPAPER_FOLDER}.`;
        const channels = await this.getForeignObjectsAsync(`${prefix}*`, 'channel');
        for (const id of Object.keys(channels || {})) {
            const name = id.substring(prefix.length);
            if (!name.includes('.') && !names.has(name)) {
                this.log.info(`E-Paper "${name}" is no longer configured, removing its objects`);
                await this.delObjectAsync(`${EPAPER_FOLDER}.${name}`, { recursive: true });
            }
        }

        let entries: { file: string; isDir: boolean }[] = [];
        try {
            entries = (await this.readDirAsync(this.namespace, EPAPER_FOLDER)) || [];
        } catch {
            // no images yet
        }
        for (const entry of entries) {
            if (!entry.isDir && !files.has(entry.file)) {
                this.log.info(`E-Paper: removing the image "${entry.file}" of a profile that is no longer configured`);
                await this.delFileAsync(this.namespace, `${EPAPER_FOLDER}/${entry.file}`);
            }
        }
    }

    /**
     * Determines the ScreenshotOptions by the current configuration states
     */
    private async gatherScreenshotOptions(): Promise<ScreenshotOptions> {
        const options: ScreenshotOptions = {};

        // get the path
        const filenameState = await this.getStateAsync('filename');
        if (filenameState && filenameState.val) {
            options.path = filenameState.val as string;
        }

        // check fullPage flag
        const fullPageState = await this.getStateAsync('fullPage');
        if (fullPageState) {
            options.fullPage = !!fullPageState.val;
        }

        if (!options.fullPage) {
            const clipOptions: ScreenshotClip | void = await this.gatherScreenshotClipOptions();

            if (clipOptions) {
                options.clip = clipOptions;
            }
        } else {
            this.log.debug('Ignoring clip options, because full page is desired');
        }

        return options;
    }

    /**
     * Determines the ScreenshotClipOptions by the current configuration states
     */
    private async gatherScreenshotClipOptions(): Promise<ScreenshotClip | void> {
        const options: Partial<ScreenshotClip> = {};

        const clipAttributes = {
            clipLeft: 'x',
            clipTop: 'y',
            clipHeight: 'height',
            clipWidth: 'width',
        } as const;

        for (const [id, attributeName] of Object.entries(clipAttributes)) {
            const clipAttributeState = await this.getStateAsync(id);
            if (clipAttributeState && typeof clipAttributeState.val === 'number') {
                options[attributeName] = clipAttributeState.val;
            } else {
                this.log.debug(`Ignoring clip, because "${id}" is not configured`);
                return;
            }
        }

        return options as ScreenshotClip;
    }

    /**
     * Validates that the given path is valid to save a screenshot too, prevents node_modules and dataDir
     *
     * @param path path to check
     */
    private validatePath(path: string): void {
        path = resolve(normalize(path));
        this.log.debug(`Checking path "${path}"`);

        if (path.startsWith(utils.getAbsoluteDefaultDataDir())) {
            throw new Error('Screenshots cannot be stored inside the ioBroker storage');
        }

        if (path.includes(`${pathSeparator}node_modules${pathSeparator}`)) {
            throw new Error('Screenshots cannot be stored inside a node_modules folder');
        }
    }

    /**
     * Waits until the user configured conditions are fullfilled
     *
     * @param page active page object
     */
    private async waitForConditions(page: Page): Promise<void> {
        // selector has highest priority
        const selector = (await this.getStateAsync('waitForSelector'))?.val;
        if (selector && typeof selector === 'string') {
            this.log.debug(`Waiting for selector "${selector}"`);
            await page.waitForSelector(selector);
            return;
        }

        const renderTimeMs = (await this.getStateAsync('renderTime'))?.val;
        if (renderTimeMs && typeof renderTimeMs === 'number') {
            this.log.debug(`Waiting for timeout "${renderTimeMs}" ms`);
            await this.delay(renderTimeMs);
            return;
        }
    }

    /**
     * Parses a candidate `waitUntil` value (from query string or message) and returns
     * a valid `PuppeteerLifeCycleEvent`, or `undefined` if the value is missing/invalid.
     *
     * @param value raw value as provided by the caller
     */
    private static parseWaitUntil(value: unknown): PuppeteerLifeCycleEvent | undefined {
        if (typeof value !== 'string') {
            return undefined;
        }
        return (VALID_WAIT_UNTIL as readonly string[]).includes(value) ? (value as PuppeteerLifeCycleEvent) : undefined;
    }

    /**
     * Parses a candidate `navigationTimeout` value (ms) from a query string or message.
     * Accepts numbers or numeric strings; returns `undefined` for missing/non-positive input.
     *
     * @param value raw value as provided by the caller
     */
    private static parseNavigationTimeout(value: unknown): number | undefined {
        const parsed = typeof value === 'number' ? value : typeof value === 'string' ? parseInt(value, 10) : NaN;
        return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
    }

    /**
     * Closes a page and swallows any errors.
     *
     * Why: page.close() can reject when the renderer or browser is already gone (e.g. after an OOM kill
     * or a navigation crash). A throw here would bubble out of the finally block and skip the caller's
     * own error handling, which is exactly what previously caused renderer processes to leak.
     *
     * @param page page to close (maybe undefined if newPage() itself failed)
     */
    private static async safeClosePage(page: Page | undefined): Promise<void> {
        if (!page) {
            return;
        }
        try {
            await page.close();
        } catch {
            // ignore — the renderer is gone or already closing
        }
    }

    /**
     * Extracts the ioBroker specific options from the message
     *
     * @param options obj.message part of a message passed by user
     */
    private static extractIoBrokerOptionsFromMessage(options: Record<string, any>): {
        storagePath: string | undefined;
        encoding: 'base64' | undefined;
    } {
        let storagePath: string | undefined;
        if (typeof options.ioBrokerOptions?.storagePath === 'string') {
            storagePath = options.ioBrokerOptions.storagePath;
        }

        // The web extension asks for base64: the image travels through the states database as JSON,
        // where a raw Uint8Array degenerates into a map of indices that is several times the size.
        const encoding = options.ioBrokerOptions?.encoding === 'base64' ? 'base64' : undefined;

        delete options.ioBrokerOptions;
        return { storagePath, encoding };
    }

    /**
     * Extracts the viewport specific options from the message
     *
     * @param options obj.message part of a message passed by user
     */
    private static extractViewportOptionsFromMessage(options: Record<string, any>): Viewport | undefined {
        let viewportOptions: Viewport | undefined;
        if (
            isObject(options.viewportOptions) &&
            typeof options.viewportOptions.width === 'number' &&
            typeof options.viewportOptions.height === 'number'
        ) {
            viewportOptions = options.viewportOptions as Viewport;
        }

        delete options.viewportOptions;
        return viewportOptions;
    }

    /**
     * Extracts the waitOption from a message
     *
     * @param options obj.message part of a message passed by user
     */
    private static extractWaitOptionFromMessage(options: Record<string, any>): {
        waitMethod: string | undefined;
        waitParameter: unknown;
    } {
        let waitMethod: string | undefined;
        let waitParameter: unknown;

        if ('waitOption' in options) {
            if (isObject(options.waitOption)) {
                waitMethod = Object.keys(options.waitOption)[0];
                waitParameter = Object.values(options.waitOption)[0];
            }
            delete options.waitOption;
        }

        return { waitMethod, waitParameter };
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new PuppeteerAdapter(options);
} else {
    // otherwise start the instance directly
    (() => new PuppeteerAdapter())();
}
