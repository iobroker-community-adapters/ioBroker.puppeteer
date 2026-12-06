"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var utils = __toESM(require("@iobroker/adapter-core"));
var import_puppeteer = __toESM(require("puppeteer"));
var import_croner = require("croner");
var import_node_path = require("node:path");
var import_tools = require("./lib/tools");
var import_epaper = require("./lib/epaper");
const VALID_WAIT_UNTIL = ["load", "domcontentloaded", "networkidle0", "networkidle2"];
const DEFAULT_WAIT_UNTIL = "networkidle2";
const DEFAULT_NAVIGATION_TIMEOUT_MS = 3e4;
class AsyncQueue {
  constructor(maxConcurrent) {
    this.queue = [];
    this.activeCount = 0;
    const parsed = Number(maxConcurrent);
    this.maxConcurrent = Number.isFinite(parsed) && parsed > 0 ? Math.max(1, Math.floor(parsed)) : 0;
  }
  async add(task) {
    if (this.maxConcurrent === 0) {
      return task();
    }
    if (this.activeCount >= this.maxConcurrent) {
      await new Promise((resolve2) => this.queue.push(resolve2));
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
  constructor(options = {}) {
    super({ ...options, name: "puppeteer" });
    this.unloading = false;
    /** All configured E-Paper profiles by name, disabled ones included */
    this.epaperProfiles = /* @__PURE__ */ new Map();
    this.epaperJobs = /* @__PURE__ */ new Map();
    /** Profiles being rendered right now: a render that is due while the last one still runs is skipped */
    this.epaperRendering = /* @__PURE__ */ new Set();
    /** ETag of the image last written per profile: an unchanged image is not written again (SD cards) */
    this.epaperEtags = /* @__PURE__ */ new Map();
    this.on("ready", this.onReady.bind(this));
    this.on("stateChange", this.onStateChange.bind(this));
    this.on("unload", this.onUnload.bind(this));
    this.on("message", this.onMessage.bind(this));
  }
  /**
   * Is called when databases are connected and adapter received configuration.
   */
  async onReady() {
    const args = ["--no-sandbox", "--disable-setuid-sandbox"];
    this.renderQueue = new AsyncQueue(this.config.maxParallelRenders || 0);
    if (this.config.additionalArgs) {
      for (const entry of this.config.additionalArgs) {
        if (!args.includes(entry.Argument)) {
          args.push(entry.Argument);
        }
      }
    }
    this.log.debug(`Launch arguments: ${JSON.stringify(args)}`);
    this.browser = await import_puppeteer.default.launch({
      headless: true,
      defaultViewport: null,
      executablePath: this.config.useExternalBrowser ? this.config.executablePath : void 0,
      args
    });
    this.subscribeStates("url");
    this.log.info("Ready to take screenshots");
    try {
      await this.startEpaperProfiles();
    } catch (e) {
      this.log.error(`Cannot start the E-Paper profiles: ${e.message}`);
    }
  }
  /**
   * Is called when the adapter shuts down - callback has to be called under any circumstances!
   *
   * @param callback callback which needs to be called
   */
  async onUnload(callback) {
    this.unloading = true;
    for (const job of this.epaperJobs.values()) {
      job.stop();
    }
    this.epaperJobs.clear();
    try {
      if (this.browser) {
        this.log.info("Closing browser");
        await this.browser.close();
        this.browser = void 0;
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
  async onMessage(obj) {
    var _a, _b;
    if (obj.command === "epaperUrl") {
      await this.onEpaperUrlRequest(obj);
      return;
    }
    if (!this.browser) {
      return;
    }
    this.log.debug(`Message: ${JSON.stringify(obj)}`);
    if (obj.command === "screenshot") {
      let url;
      let options;
      if (typeof obj.message === "string") {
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
      const waitUntil = (_a = PuppeteerAdapter.parseWaitUntil(options.waitUntil)) != null ? _a : DEFAULT_WAIT_UNTIL;
      const navigationTimeout = (_b = PuppeteerAdapter.parseNavigationTimeout(options.navigationTimeout)) != null ? _b : DEFAULT_NAVIGATION_TIMEOUT_MS;
      delete options.waitUntil;
      delete options.navigationTimeout;
      try {
        if (options.path) {
          this.validatePath(options.path);
        }
        await this.renderQueue.add(async () => {
          let page;
          let img;
          let error;
          try {
            page = await this.browser.newPage();
            page.setDefaultTimeout(navigationTimeout);
            if (viewport) {
              await page.setViewport(viewport);
            }
            await page.goto(url, { waitUntil, timeout: navigationTimeout });
            if (waitMethod === "waitForTimeout") {
              await this.delay(Number(waitParameter) || 0);
            } else if (waitMethod && waitMethod in page) {
              await page[waitMethod](waitParameter);
            }
            img = await page.screenshot(options);
            if (storagePath) {
              this.log.debug(`Write file to "${storagePath}"`);
              await this.writeFileAsync("0_userdata.0", storagePath, Buffer.from(img));
            }
          } catch (e) {
            error = e.message;
            this.log.error(`Could not take screenshot of "${url}": ${e.message}`);
          } finally {
            await PuppeteerAdapter.safeClosePage(page);
          }
          this.sendTo(
            obj.from,
            obj.command,
            error ? { error: { message: error } } : { result: img && encoding === "base64" ? Buffer.from(img).toString("base64") : img },
            obj.callback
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
        obj.callback
      );
    }
  }
  /**
   * Is called if a subscribed state changes
   *
   * @param id id of the changed state
   * @param state the state object
   */
  async onStateChange(id, state) {
    if (!this.browser) {
      return;
    }
    const epaperPrefix = `${this.namespace}.${import_epaper.EPAPER_FOLDER}.`;
    if (id.startsWith(epaperPrefix) && id.endsWith(".render")) {
      if ((state == null ? void 0 : state.val) && !state.ack) {
        await this.onEpaperRenderRequest(id, id.slice(epaperPrefix.length, -".render".length));
      }
      return;
    }
    if ((state == null ? void 0 : state.val) && !state.ack) {
      const options = await this.gatherScreenshotOptions();
      if (!options.path) {
        this.log.error("Please specify a filename before taking a screenshot");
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
        await this.renderQueue.add(async () => {
          let page;
          try {
            page = await this.browser.newPage();
            await page.goto(state.val, { waitUntil: DEFAULT_WAIT_UNTIL });
            await this.waitForConditions(page);
            await page.screenshot(options);
            this.log.info("Screenshot successfully saved");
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
  async capturePage(options) {
    if (!this.browser) {
      throw new Error("The browser is not running");
    }
    let page;
    try {
      page = await this.browser.newPage();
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
  async startEpaperProfiles() {
    const { profiles, warnings } = (0, import_epaper.normalizeEpaperProfiles)(this.config.epaperProfiles);
    for (const warning of warnings) {
      this.log.warn(`E-Paper: ${warning}`);
    }
    await this.cleanupEpaper(profiles);
    if (!profiles.length) {
      return;
    }
    await this.setForeignObjectNotExistsAsync(this.namespace, {
      type: "meta",
      common: { name: "E-Paper images", type: "meta.user" },
      native: {}
    });
    await this.extendObjectAsync(import_epaper.EPAPER_FOLDER, {
      type: "folder",
      common: { name: "E-Paper profiles" },
      native: {}
    });
    let baseUrl = null;
    try {
      baseUrl = await this.getEpaperBaseUrl();
    } catch (e) {
      this.log.warn(`E-Paper: cannot find out the address of the web instance: ${e.message}`);
    }
    if (!baseUrl) {
      this.log.warn(
        "E-Paper: no web instance found to deliver the images. Install ioBroker.web or enter its address in the settings"
      );
    }
    const route = (0, import_epaper.extensionRoute)(this.config.webPath, this.namespace);
    const imageUrls = /* @__PURE__ */ new Map();
    const active = [];
    for (const profile of profiles) {
      this.epaperProfiles.set(profile.name, profile);
      await this.createEpaperObjects(profile);
      const imageUrl = baseUrl ? (0, import_epaper.epaperImageUrl)(baseUrl, route, profile) : "";
      imageUrls.set(profile.name, imageUrl);
      await this.setStateChangedAsync(`${import_epaper.EPAPER_FOLDER}.${profile.name}.url`, imageUrl, true);
      if (!profile.enabled) {
        this.log.info(`E-Paper "${profile.name}" is disabled`);
        await this.setStateAsync(`${import_epaper.EPAPER_FOLDER}.${profile.name}.nextRender`, null, true);
        continue;
      }
      const job = await this.scheduleEpaper(profile);
      if (job) {
        this.epaperJobs.set(profile.name, job);
        active.push(profile);
      }
    }
    this.subscribeStates(`${import_epaper.EPAPER_FOLDER}.*.render`);
    for (const profile of active) {
      const schedule = profile.schedule.type === "cron" ? `CRON "${profile.schedule.pattern}"` : `every ${profile.schedule.minutes} min`;
      const imageUrl = imageUrls.get(profile.name);
      this.log.info(
        `E-Paper "${profile.name}": ${profile.width}x${profile.height} ${profile.type.toUpperCase()} of "${profile.url}", ${schedule}${imageUrl ? `, image: ${imageUrl}` : ""}`
      );
    }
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
  async scheduleEpaper(profile) {
    const { schedule } = profile;
    if (schedule.type === "cron") {
      try {
        const cron = new import_croner.Cron(
          schedule.pattern,
          { protect: true, catch: true },
          () => this.renderEpaper(profile)
        );
        const job = { stop: () => cron.stop(), nextRun: () => {
          var _a, _b;
          return (_b = (_a = cron.nextRun()) == null ? void 0 : _a.getTime()) != null ? _b : null;
        } };
        await this.setStateAsync(`${import_epaper.EPAPER_FOLDER}.${profile.name}.nextRender`, job.nextRun(), true);
        return job;
      } catch (e) {
        const message = `Invalid CRON pattern "${schedule.pattern}": ${e.message}`;
        this.log.warn(`E-Paper "${profile.name}": ${message}`);
        await this.setStateAsync(`${import_epaper.EPAPER_FOLDER}.${profile.name}.error`, message, true);
        await this.setStateAsync(`${import_epaper.EPAPER_FOLDER}.${profile.name}.nextRender`, null, true);
        return null;
      }
    }
    const intervalMs = schedule.minutes * 6e4;
    let next = Date.now() + intervalMs;
    const timer = this.setInterval(() => {
      next = Date.now() + intervalMs;
      void this.renderEpaper(profile);
    }, intervalMs);
    await this.setStateAsync(`${import_epaper.EPAPER_FOLDER}.${profile.name}.nextRender`, next, true);
    return { stop: () => this.clearInterval(timer), nextRun: () => next };
  }
  /**
   * Renders a profile and stores the image in the file storage of the instance.
   *
   * Never throws: a failed render is logged and written to the `error` state, and the last good image stays.
   *
   * @param profile the profile
   */
  async renderEpaper(profile) {
    var _a, _b;
    if (this.unloading || !this.browser) {
      return;
    }
    if (this.epaperRendering.has(profile.name)) {
      this.log.debug(`E-Paper "${profile.name}": the last render is still running, skipping this one`);
      return;
    }
    this.epaperRendering.add(profile.name);
    const base = `${import_epaper.EPAPER_FOLDER}.${profile.name}`;
    const started = Date.now();
    try {
      await this.setStateAsync(`${base}.nextRender`, (_b = (_a = this.epaperJobs.get(profile.name)) == null ? void 0 : _a.nextRun()) != null ? _b : null, true);
      const img = await this.renderQueue.add(
        () => this.capturePage({
          url: profile.url,
          viewport: { width: profile.width, height: profile.height, deviceScaleFactor: 1 },
          waitUntil: profile.waitUntil,
          navigationTimeout: import_epaper.EPAPER_DEFAULTS.navigationTimeout,
          waitForSelector: profile.waitForSelector,
          waitForTimeout: profile.waitForTimeout,
          // exactly the size of the display: nothing beyond the viewport
          screenshot: {
            type: profile.type,
            quality: profile.quality,
            fullPage: false,
            captureBeyondViewport: false
          }
        })
      );
      if (this.unloading) {
        return;
      }
      const etag = (0, import_epaper.computeEtag)(img);
      if (this.epaperEtags.get(profile.name) !== etag) {
        await this.writeFileAsync(this.namespace, (0, import_epaper.epaperFileName)(profile), Buffer.from(img));
        this.epaperEtags.set(profile.name, etag);
        this.log.debug(`E-Paper "${profile.name}": new image (${img.length} bytes)`);
      } else {
        this.log.debug(`E-Paper "${profile.name}": image unchanged`);
      }
      await this.setStateAsync(`${base}.lastRender`, Date.now(), true);
      await this.setStateAsync(`${base}.duration`, Date.now() - started, true);
      await this.setStateChangedAsync(`${base}.error`, "", true);
    } catch (e) {
      if (!this.unloading) {
        const message = e instanceof Error ? e.message : String(e);
        this.log.warn(`E-Paper "${profile.name}": cannot render "${profile.url}": ${message}`);
        await this.setStateAsync(`${base}.error`, message, true).catch(() => void 0);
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
  async onEpaperRenderRequest(id, name) {
    const profile = this.epaperProfiles.get(name);
    if (!(profile == null ? void 0 : profile.enabled)) {
      this.log.warn(`E-Paper "${name}" is ${profile ? "disabled" : "not configured"}, nothing to render`);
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
  async createEpaperObjects(profile) {
    const base = `${import_epaper.EPAPER_FOLDER}.${profile.name}`;
    await this.extendObjectAsync(base, {
      type: "channel",
      common: { name: profile.name, desc: profile.url },
      native: { file: (0, import_epaper.epaperFileName)(profile) }
    });
    const states = {
      url: {
        name: "URL of the image for the display",
        type: "string",
        role: "url",
        read: true,
        write: false,
        def: ""
      },
      render: {
        name: "Render now",
        type: "boolean",
        role: "button",
        read: false,
        write: true,
        def: false
      },
      lastRender: {
        name: "Last successful render",
        type: "number",
        role: "date",
        read: true,
        write: false
      },
      nextRender: {
        name: "Next scheduled render",
        type: "number",
        role: "date",
        read: true,
        write: false
      },
      duration: {
        name: "Duration of the last render",
        type: "number",
        role: "value",
        unit: "ms",
        read: true,
        write: false
      },
      error: {
        name: "Error of the last render (empty if it succeeded)",
        type: "string",
        role: "text",
        read: true,
        write: false,
        def: ""
      }
    };
    for (const [state, common] of Object.entries(states)) {
      await this.extendObjectAsync(`${base}.${state}`, { type: "state", common, native: {} });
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
  async getEpaperBaseUrl(settings = {}) {
    var _a, _b, _c;
    const configured = (0, import_epaper.normalizeBaseUrl)((_a = settings.baseUrl) != null ? _a : this.config.epaperBaseUrl);
    if (configured) {
      return configured;
    }
    const view = await this.getObjectViewAsync("system", "instance", {
      startkey: "system.adapter.web.",
      endkey: "system.adapter.web.\u9999"
    });
    const hosts = /* @__PURE__ */ new Map();
    const servers = [];
    for (const row of (view == null ? void 0 : view.rows) || []) {
      const instance = row.value;
      if (!instance || !/^system\.adapter\.web\.\d+$/.test(instance._id)) {
        continue;
      }
      const hostName = (_b = instance.common) == null ? void 0 : _b.host;
      if (hostName && !hosts.has(hostName)) {
        hosts.set(hostName, await this.getForeignObjectAsync(`system.host.${hostName}`));
      }
      servers.push((0, import_epaper.toWebServerInfo)(instance, hostName ? hosts.get(hostName) : null));
    }
    const server = (0, import_epaper.pickWebServer)(servers, (_c = settings.webInstance) != null ? _c : this.config.webInstance);
    return server ? (0, import_epaper.webServerBaseUrl)(server) : null;
  }
  /**
   * The settings dialog shows the URL of the image of a profile, so it can be copied into the firmware of the
   * display. It sends the values not saved yet, so the URL follows what is typed.
   *
   * @param obj the message: `{ name, type, webInstance?, webPath?, baseUrl? }`
   */
  async onEpaperUrlRequest(obj) {
    var _a, _b;
    const message = (0, import_tools.isObject)(obj.message) ? obj.message : {};
    const setting = (value) => typeof value === "string" && value !== "undefined" && value !== "null" ? value : void 0;
    let answer;
    const name = ((_a = setting(message.name)) == null ? void 0 : _a.trim()) || "";
    if (!import_epaper.EPAPER_NAME_PATTERN.test(name)) {
      answer = {
        text: 'Enter a name of letters, digits, "_" or "-" to see the URL',
        style: { color: "orange" }
      };
    } else {
      try {
        const baseUrl = await this.getEpaperBaseUrl({
          webInstance: setting(message.webInstance),
          baseUrl: setting(message.baseUrl)
        });
        const type = setting(message.type) === "jpeg" ? "jpeg" : "png";
        const webPath = (_b = setting(message.webPath)) != null ? _b : this.config.webPath;
        answer = baseUrl ? { text: (0, import_epaper.epaperImageUrl)(baseUrl, (0, import_epaper.extensionRoute)(webPath, this.namespace), { name, type }) } : {
          text: "No web instance found: install ioBroker.web or enter its address in the settings",
          style: { color: "red" }
        };
      } catch (e) {
        answer = { text: `Cannot find out the URL: ${e.message}`, style: { color: "red" } };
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
  async cleanupEpaper(profiles) {
    const names = new Set(profiles.map((profile) => profile.name));
    const files = new Set(profiles.map((profile) => (0, import_epaper.epaperFileName)(profile).substring(import_epaper.EPAPER_FOLDER.length + 1)));
    if (!profiles.length) {
      if (await this.getObjectAsync(import_epaper.EPAPER_FOLDER)) {
        this.log.info("No E-Paper profiles configured, removing their objects");
        await this.delObjectAsync(import_epaper.EPAPER_FOLDER, { recursive: true });
      }
    }
    const prefix = `${this.namespace}.${import_epaper.EPAPER_FOLDER}.`;
    const channels = await this.getForeignObjectsAsync(`${prefix}*`, "channel");
    for (const id of Object.keys(channels || {})) {
      const name = id.substring(prefix.length);
      if (!name.includes(".") && !names.has(name)) {
        this.log.info(`E-Paper "${name}" is no longer configured, removing its objects`);
        await this.delObjectAsync(`${import_epaper.EPAPER_FOLDER}.${name}`, { recursive: true });
      }
    }
    let entries = [];
    try {
      entries = await this.readDirAsync(this.namespace, import_epaper.EPAPER_FOLDER) || [];
    } catch {
    }
    for (const entry of entries) {
      if (!entry.isDir && !files.has(entry.file)) {
        this.log.info(`E-Paper: removing the image "${entry.file}" of a profile that is no longer configured`);
        await this.delFileAsync(this.namespace, `${import_epaper.EPAPER_FOLDER}/${entry.file}`);
      }
    }
  }
  /**
   * Determines the ScreenshotOptions by the current configuration states
   */
  async gatherScreenshotOptions() {
    const options = {};
    const filenameState = await this.getStateAsync("filename");
    if (filenameState && filenameState.val) {
      options.path = filenameState.val;
    }
    const fullPageState = await this.getStateAsync("fullPage");
    if (fullPageState) {
      options.fullPage = !!fullPageState.val;
    }
    if (!options.fullPage) {
      const clipOptions = await this.gatherScreenshotClipOptions();
      if (clipOptions) {
        options.clip = clipOptions;
      }
    } else {
      this.log.debug("Ignoring clip options, because full page is desired");
    }
    return options;
  }
  /**
   * Determines the ScreenshotClipOptions by the current configuration states
   */
  async gatherScreenshotClipOptions() {
    const options = {};
    const clipAttributes = {
      clipLeft: "x",
      clipTop: "y",
      clipHeight: "height",
      clipWidth: "width"
    };
    for (const [id, attributeName] of Object.entries(clipAttributes)) {
      const clipAttributeState = await this.getStateAsync(id);
      if (clipAttributeState && typeof clipAttributeState.val === "number") {
        options[attributeName] = clipAttributeState.val;
      } else {
        this.log.debug(`Ignoring clip, because "${id}" is not configured`);
        return;
      }
    }
    return options;
  }
  /**
   * Validates that the given path is valid to save a screenshot too, prevents node_modules and dataDir
   *
   * @param path path to check
   */
  validatePath(path) {
    path = (0, import_node_path.resolve)((0, import_node_path.normalize)(path));
    this.log.debug(`Checking path "${path}"`);
    if (path.startsWith(utils.getAbsoluteDefaultDataDir())) {
      throw new Error("Screenshots cannot be stored inside the ioBroker storage");
    }
    if (path.includes(`${import_node_path.sep}node_modules${import_node_path.sep}`)) {
      throw new Error("Screenshots cannot be stored inside a node_modules folder");
    }
  }
  /**
   * Waits until the user configured conditions are fullfilled
   *
   * @param page active page object
   */
  async waitForConditions(page) {
    var _a, _b;
    const selector = (_a = await this.getStateAsync("waitForSelector")) == null ? void 0 : _a.val;
    if (selector && typeof selector === "string") {
      this.log.debug(`Waiting for selector "${selector}"`);
      await page.waitForSelector(selector);
      return;
    }
    const renderTimeMs = (_b = await this.getStateAsync("renderTime")) == null ? void 0 : _b.val;
    if (renderTimeMs && typeof renderTimeMs === "number") {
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
  static parseWaitUntil(value) {
    if (typeof value !== "string") {
      return void 0;
    }
    return VALID_WAIT_UNTIL.includes(value) ? value : void 0;
  }
  /**
   * Parses a candidate `navigationTimeout` value (ms) from a query string or message.
   * Accepts numbers or numeric strings; returns `undefined` for missing/non-positive input.
   *
   * @param value raw value as provided by the caller
   */
  static parseNavigationTimeout(value) {
    const parsed = typeof value === "number" ? value : typeof value === "string" ? parseInt(value, 10) : NaN;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : void 0;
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
  static async safeClosePage(page) {
    if (!page) {
      return;
    }
    try {
      await page.close();
    } catch {
    }
  }
  /**
   * Extracts the ioBroker specific options from the message
   *
   * @param options obj.message part of a message passed by user
   */
  static extractIoBrokerOptionsFromMessage(options) {
    var _a, _b;
    let storagePath;
    if (typeof ((_a = options.ioBrokerOptions) == null ? void 0 : _a.storagePath) === "string") {
      storagePath = options.ioBrokerOptions.storagePath;
    }
    const encoding = ((_b = options.ioBrokerOptions) == null ? void 0 : _b.encoding) === "base64" ? "base64" : void 0;
    delete options.ioBrokerOptions;
    return { storagePath, encoding };
  }
  /**
   * Extracts the viewport specific options from the message
   *
   * @param options obj.message part of a message passed by user
   */
  static extractViewportOptionsFromMessage(options) {
    let viewportOptions;
    if ((0, import_tools.isObject)(options.viewportOptions) && typeof options.viewportOptions.width === "number" && typeof options.viewportOptions.height === "number") {
      viewportOptions = options.viewportOptions;
    }
    delete options.viewportOptions;
    return viewportOptions;
  }
  /**
   * Extracts the waitOption from a message
   *
   * @param options obj.message part of a message passed by user
   */
  static extractWaitOptionFromMessage(options) {
    let waitMethod;
    let waitParameter;
    if ("waitOption" in options) {
      if ((0, import_tools.isObject)(options.waitOption)) {
        waitMethod = Object.keys(options.waitOption)[0];
        waitParameter = Object.values(options.waitOption)[0];
      }
      delete options.waitOption;
    }
    return { waitMethod, waitParameter };
  }
}
if (require.main !== module) {
  module.exports = (options) => new PuppeteerAdapter(options);
} else {
  (() => new PuppeteerAdapter())();
}
//# sourceMappingURL=main.js.map
