import { expect } from 'chai';
import PuppeteerWebExtension from './extension';
import { computeEtag } from './lib/epaper';

const PNG = Buffer.from('89504e470d0a1a0a-fake-png', 'utf8');
const JPG = Buffer.from('ffd8ff-fake-jpeg', 'utf8');

interface FakeResponse {
    statusCode: number;
    headers: Record<string, string>;
    body?: unknown;
}

/**
 * Builds the extension with a fake web adapter and a fake express app, as `ioBroker.web` would.
 *
 * @param options files in the storage of `puppeteer.0` and its states
 * @param options.files files by path
 * @param options.states state values by ID
 */
function createExtension(options: { files?: Record<string, Buffer>; states?: Record<string, unknown> }): {
    request: (path: string, init?: { method?: string; headers?: Record<string, string> }) => Promise<FakeResponse>;
} {
    let handler: ((req: any, res: any, next: () => void) => void) | undefined;
    const app = {
        use: (_route: string, fn: typeof handler) => {
            handler = fn;
        },
    };
    const log = { info: () => undefined, debug: () => undefined, warn: () => undefined, error: () => undefined };
    const adapter = {
        namespace: 'web.0',
        log,
        readFileAsync: (id: string, path: string) => {
            const file = id === 'puppeteer.0' ? options.files?.[path] : undefined;
            return file ? Promise.resolve({ file }) : Promise.reject(new Error('Not exists'));
        },
        getForeignStateAsync: (id: string) =>
            Promise.resolve(id in (options.states || {}) ? { val: options.states![id] } : null),
        sendTo: () => undefined,
    };
    const instance = {
        _id: 'system.adapter.puppeteer.0',
        native: {
            webInstance: '*',
            webPath: 'puppeteer',
            epaperProfiles: [
                { name: 'kitchen', url: 'http://localhost:8082/vis-2/?main#Kitchen' },
                { name: 'hall', url: 'http://localhost:8082/vis-2/?main#Hall', type: 'jpeg' },
                { name: 'off', url: 'http://localhost:8082/vis-2/?main#Off', enabled: false },
            ],
        },
    };

    new PuppeteerWebExtension({} as any, { secure: false, port: 8082 }, adapter as any, instance as any, app as any);

    return {
        request: (path, init = {}) =>
            new Promise(resolve => {
                const res: FakeResponse & Record<string, any> = {
                    statusCode: 200,
                    headers: {},
                    headersSent: false,
                    setHeader(name: string, value: string) {
                        this.headers[name.toLowerCase()] = value;
                    },
                    status(code: number) {
                        this.statusCode = code;
                        return this;
                    },
                    json(body: unknown) {
                        this.body = body;
                        this.headersSent = true;
                        resolve(this);
                    },
                    send(body: unknown) {
                        this.body = body;
                        this.headersSent = true;
                        resolve(this);
                    },
                    end() {
                        this.headersSent = true;
                        resolve(this);
                    },
                };
                const req = { path, method: init.method || 'GET', headers: init.headers || {}, query: {} };
                handler!(req, res, () => resolve({ statusCode: -1, headers: {} }));
            }),
    };
}

describe('extension => E-Paper images', () => {
    it('serves the stored image with ETag and no-cache', async () => {
        const { request } = createExtension({ files: { 'epaper/kitchen.png': PNG } });
        const res = await request('/epaper/kitchen.png');
        expect(res.statusCode).to.equal(200);
        expect(res.headers['content-type']).to.equal('image/png');
        expect(res.headers.etag).to.equal(computeEtag(PNG));
        expect(res.headers['cache-control']).to.equal('no-cache');
        expect(res.body).to.deep.equal(PNG);
    });

    it('serves the same image without the extension', async () => {
        const { request } = createExtension({ files: { 'epaper/kitchen.png': PNG } });
        const res = await request('/epaper/kitchen');
        expect(res.statusCode).to.equal(200);
        expect(res.body).to.deep.equal(PNG);
    });

    it('serves a JPEG profile as JPEG', async () => {
        const { request } = createExtension({ files: { 'epaper/hall.jpg': JPG } });
        const res = await request('/epaper/hall.jpg');
        expect(res.statusCode).to.equal(200);
        expect(res.headers['content-type']).to.equal('image/jpeg');
        expect(res.body).to.deep.equal(JPG);
    });

    it('answers 304 while the image is unchanged', async () => {
        const { request } = createExtension({ files: { 'epaper/kitchen.png': PNG } });
        const res = await request('/epaper/kitchen.png', { headers: { 'if-none-match': computeEtag(PNG) } });
        expect(res.statusCode).to.equal(304);
        expect(res.body).to.equal(undefined);
        expect(res.headers.etag).to.equal(computeEtag(PNG));
    });

    it('answers 200 once the image changed', async () => {
        const { request } = createExtension({ files: { 'epaper/kitchen.png': PNG } });
        const res = await request('/epaper/kitchen.png', { headers: { 'if-none-match': '"outdated"' } });
        expect(res.statusCode).to.equal(200);
        expect(res.body).to.deep.equal(PNG);
    });

    it('tells the display when the next image is expected', async () => {
        const { request } = createExtension({
            files: { 'epaper/kitchen.png': PNG },
            states: {
                'puppeteer.0.epaper.kitchen.nextRender': Date.now() + 60_000,
                'puppeteer.0.epaper.kitchen.duration': 5_000,
            },
        });
        const res = await request('/epaper/kitchen.png');
        const seconds = Number(res.headers['x-next-update']);
        expect(seconds).to.be.within(64, 65);
    });

    it('leaves the hint out when the next render lies in the past (adapter not running)', async () => {
        const { request } = createExtension({
            files: { 'epaper/kitchen.png': PNG },
            states: { 'puppeteer.0.epaper.kitchen.nextRender': Date.now() - 3_600_000 },
        });
        const res = await request('/epaper/kitchen.png');
        expect(res.statusCode).to.equal(200);
        expect(res.headers).to.not.have.property('x-next-update');
    });

    it('answers 404 for an image that was not rendered yet', async () => {
        const { request } = createExtension({});
        const res = await request('/epaper/kitchen.png');
        expect(res.statusCode).to.equal(404);
    });

    it('answers 404 for unknown and disabled profiles', async () => {
        const { request } = createExtension({ files: { 'epaper/off.png': PNG } });
        expect((await request('/epaper/unknown.png')).statusCode).to.equal(404);
        expect((await request('/epaper/off.png')).statusCode).to.equal(404);
    });

    it('answers 405 for anything but GET and HEAD', async () => {
        const { request } = createExtension({ files: { 'epaper/kitchen.png': PNG } });
        const res = await request('/epaper/kitchen.png', { method: 'POST' });
        expect(res.statusCode).to.equal(405);
        expect(res.headers.allow).to.equal('GET, HEAD');
    });

    it('lists the active profiles with their links', async () => {
        const { request } = createExtension({});
        const res = await request('/epaper/');
        expect(res.statusCode).to.equal(200);
        expect(res.body).to.deep.equal({
            profiles: [
                { name: 'kitchen', width: 800, height: 480, type: 'png', path: '/puppeteer/epaper/kitchen.png' },
                { name: 'hall', width: 800, height: 480, type: 'jpeg', path: '/puppeteer/epaper/hall.jpg' },
            ],
        });
    });

    it('still asks for a url on the screenshot route', async () => {
        const { request } = createExtension({});
        const res = await request('/');
        expect(res.statusCode).to.equal(400);
    });
});
