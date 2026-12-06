import { expect } from 'chai';
import {
    computeEtag,
    epaperFileName,
    epaperImageUrl,
    etagMatches,
    extensionRoute,
    matchEpaperRequest,
    normalizeBaseUrl,
    normalizeEpaperProfiles,
    pickWebServer,
    rankHostAddresses,
    secondsUntilNextImage,
    toWebServerInfo,
    webServerBaseUrl,
    type HostObjectLike,
    type WebServerInfo,
} from './epaper';

const URL = 'http://192.168.1.2:8082/vis-2/?main#EPaper';

describe('epaper => normalizeEpaperProfiles', () => {
    it('returns nothing for a missing configuration', () => {
        expect(normalizeEpaperProfiles(undefined)).to.deep.equal({ profiles: [], warnings: [] });
        expect(normalizeEpaperProfiles(null)).to.deep.equal({ profiles: [], warnings: [] });
    });

    it('warns about a configuration that is not a list', () => {
        const { profiles, warnings } = normalizeEpaperProfiles({ name: 'kitchen' });
        expect(profiles).to.be.empty;
        expect(warnings).to.have.length(1);
    });

    it('fills in the defaults', () => {
        const { profiles, warnings } = normalizeEpaperProfiles([{ name: 'kitchen', url: URL }]);
        expect(warnings).to.be.empty;
        expect(profiles).to.deep.equal([
            {
                enabled: true,
                name: 'kitchen',
                url: URL,
                width: 800,
                height: 480,
                type: 'png',
                quality: undefined,
                waitUntil: 'load',
                waitForSelector: undefined,
                waitForTimeout: 0,
                schedule: { type: 'interval', minutes: 15 },
            },
        ]);
    });

    it('reads numbers given as strings and keeps them within limits', () => {
        const [profile] = normalizeEpaperProfiles([
            {
                name: 'p',
                url: URL,
                width: '600',
                height: 0,
                type: 'jpg',
                quality: 500,
                waitForTimeout: '-5',
                interval: '0.2',
            },
        ]).profiles;
        expect(profile.width).to.equal(600);
        expect(profile.height).to.equal(1);
        expect(profile.type).to.equal('jpeg');
        expect(profile.quality).to.equal(100);
        expect(profile.waitForTimeout).to.equal(0);
        expect(profile.schedule).to.deep.equal({ type: 'interval', minutes: 1 });
    });

    it('takes a CRON schedule and the wait options', () => {
        const [profile] = normalizeEpaperProfiles([
            {
                name: 'p',
                url: URL,
                scheduleType: 'cron',
                cron: ' */10 6-22 * * * ',
                waitUntil: 'networkidle0',
                waitForSelector: ' #materialUI ',
                waitForTimeout: 1500,
            },
        ]).profiles;
        expect(profile.schedule).to.deep.equal({ type: 'cron', pattern: '*/10 6-22 * * *' });
        expect(profile.waitUntil).to.equal('networkidle0');
        expect(profile.waitForSelector).to.equal('#materialUI');
        expect(profile.waitForTimeout).to.equal(1500);
    });

    it('falls back to "load" for an unknown waitUntil', () => {
        const [profile] = normalizeEpaperProfiles([{ name: 'p', url: URL, waitUntil: 'whenever' }]).profiles;
        expect(profile.waitUntil).to.equal('load');
    });

    it('keeps disabled profiles, marked as disabled', () => {
        const [profile] = normalizeEpaperProfiles([{ name: 'p', url: URL, enabled: false }]).profiles;
        expect(profile.enabled).to.equal(false);
    });

    it('skips invalid profiles with a warning and keeps the valid ones', () => {
        const { profiles, warnings } = normalizeEpaperProfiles([
            { name: 'ok', url: URL },
            { name: 'has space', url: URL },
            { name: 'dot.ted', url: URL },
            { name: '', url: URL },
            { name: 'OK', url: URL }, // same name as "ok", only the case differs
            { name: 'local', url: 'file:///etc/passwd' },
            { name: 'relative', url: 'vis-2/?main#EPaper' },
            { name: 'nocron', url: URL, scheduleType: 'cron', cron: '' },
            null,
        ]);
        expect(profiles.map(profile => profile.name)).to.deep.equal(['ok']);
        expect(warnings).to.have.length(8);
    });
});

describe('epaper => epaperFileName', () => {
    it('uses the extension of the format', () => {
        expect(epaperFileName({ name: 'kitchen', type: 'png' })).to.equal('epaper/kitchen.png');
        expect(epaperFileName({ name: 'kitchen', type: 'jpeg' })).to.equal('epaper/kitchen.jpg');
    });
});

describe('epaper => matchEpaperRequest', () => {
    it('finds the name with or without extension', () => {
        expect(matchEpaperRequest('/epaper/kitchen')).to.equal('kitchen');
        expect(matchEpaperRequest('/epaper/kitchen.png')).to.equal('kitchen');
        expect(matchEpaperRequest('/epaper/kitchen.jpg')).to.equal('kitchen');
        expect(matchEpaperRequest('/epaper/kitchen.jpeg')).to.equal('kitchen');
        expect(matchEpaperRequest('/epaper/kitchen/')).to.equal('kitchen');
        expect(matchEpaperRequest('/epaper/Living_Room-2')).to.equal('Living_Room-2');
    });

    it('ignores everything else', () => {
        expect(matchEpaperRequest('/')).to.equal(null);
        expect(matchEpaperRequest('/epaper/')).to.equal(null);
        expect(matchEpaperRequest('/epaper/../../etc/passwd')).to.equal(null);
        expect(matchEpaperRequest('/epaper/kitchen.gif')).to.equal(null);
        expect(matchEpaperRequest('/epaper/kit.chen.png')).to.equal(null);
        expect(matchEpaperRequest('/other/kitchen')).to.equal(null);
    });
});

describe('epaper => ETag', () => {
    const etag = computeEtag(Buffer.from('image'));

    it('depends on the content only', () => {
        expect(etag).to.match(/^"[0-9a-f]{40}"$/);
        expect(computeEtag(Buffer.from('image'))).to.equal(etag);
        expect(computeEtag(Buffer.from('other'))).to.not.equal(etag);
    });

    it('evaluates If-None-Match', () => {
        expect(etagMatches(undefined, etag)).to.equal(false);
        expect(etagMatches('', etag)).to.equal(false);
        expect(etagMatches(etag, etag)).to.equal(true);
        expect(etagMatches(`W/${etag}`, etag)).to.equal(true);
        expect(etagMatches(`"abc", ${etag}`, etag)).to.equal(true);
        expect(etagMatches(['"abc"', etag], etag)).to.equal(true);
        expect(etagMatches('*', etag)).to.equal(true);
        expect(etagMatches('"abc"', etag)).to.equal(false);
    });
});

describe('epaper => secondsUntilNextImage', () => {
    it('adds the duration of the last render to the next render', () => {
        expect(secondsUntilNextImage(60_000, 5_000, 0)).to.equal(65);
        expect(secondsUntilNextImage(60_000, 5_001, 0)).to.equal(66);
    });

    it('never goes below zero', () => {
        expect(secondsUntilNextImage(1_000, 0, 10_000)).to.equal(0);
        expect(secondsUntilNextImage(60_000, -5_000, 0)).to.equal(60);
    });
});

describe('epaper => extensionRoute', () => {
    it('uses the web path, or the namespace without one', () => {
        expect(extensionRoute('puppeteer', 'puppeteer.0')).to.equal('/puppeteer');
        expect(extensionRoute('/screens/', 'puppeteer.0')).to.equal('/screens');
        expect(extensionRoute('', 'puppeteer.1')).to.equal('/puppeteer.1');
        expect(extensionRoute(undefined, 'puppeteer.1')).to.equal('/puppeteer.1');
        expect(extensionRoute('/', 'puppeteer.1')).to.equal('/puppeteer.1');
    });
});

/** A host with a LAN bridge, Docker, a VPN and the usual loopback and link-local addresses */
const HOST: HostObjectLike = {
    common: {
        hostname: 'server',
        address: ['100.64.0.5', '192.168.1.10', 'fd00::10', 'fe80::1', '172.17.0.1'],
    },
    native: {
        hardware: {
            networkInterfaces: {
                lo: [
                    { address: '127.0.0.1', family: 'IPv4', internal: true },
                    { address: '::1', family: 'IPv6', internal: true },
                ],
                tailscale0: [{ address: '100.64.0.5', family: 'IPv4', internal: false }],
                docker0: [{ address: '172.17.0.1', family: 'IPv4', internal: false }],
                br0: [
                    { address: 'fd00::10', family: 'IPv6', internal: false },
                    { address: 'fe80::1', family: 'IPv6', internal: false },
                    { address: '192.168.1.10', family: 'IPv4', internal: false },
                ],
            },
        },
    },
};

describe('epaper => rankHostAddresses', () => {
    it('puts the private IPv4 address of a physical interface first', () => {
        expect(rankHostAddresses(HOST)).to.deep.equal(['192.168.1.10', '172.17.0.1', '100.64.0.5', 'fd00::10']);
    });

    it('takes the address list when the interfaces are unknown', () => {
        expect(
            rankHostAddresses({ common: { address: ['fd00::10', '8.8.4.4', '10.0.0.2', '127.0.0.1'] } }),
        ).to.deep.equal(['10.0.0.2', '8.8.4.4', 'fd00::10']);
    });

    it('copes with a missing host', () => {
        expect(rankHostAddresses(null)).to.deep.equal([]);
        expect(rankHostAddresses({})).to.deep.equal([]);
    });
});

describe('epaper => web server address', () => {
    const web0 = toWebServerInfo(
        {
            _id: 'system.adapter.web.0',
            common: { enabled: true, host: 'server' },
            native: { port: 8082, secure: false, bind: '0.0.0.0' },
        },
        HOST,
    );
    const web1 = toWebServerInfo(
        {
            _id: 'system.adapter.web.1',
            common: { enabled: true, host: 'server' },
            // the port is a string in some configurations
            native: { port: '8000', secure: true, bind: '0.0.0.0' },
        },
        HOST,
    );
    const web2 = toWebServerInfo(
        { _id: 'system.adapter.web.2', common: { enabled: false, host: 'server' }, native: { port: 8090 } },
        HOST,
    );

    it('reads the instance and its host', () => {
        expect(web0).to.deep.equal({
            id: 'web.0',
            enabled: true,
            secure: false,
            port: 8082,
            bind: '0.0.0.0',
            addresses: ['192.168.1.10', '172.17.0.1', '100.64.0.5', 'fd00::10'],
            hostname: 'server',
        });
        expect(web1.port).to.equal(8000);
        expect(web1.secure).to.equal(true);
    });

    it('builds the base URL from the best address of the host', () => {
        expect(webServerBaseUrl(web0)).to.equal('http://192.168.1.10:8082');
        expect(webServerBaseUrl(web1)).to.equal('https://192.168.1.10:8000');
    });

    it('takes the bind address if the server listens on one address only', () => {
        expect(webServerBaseUrl({ ...web0, bind: '192.168.1.11' })).to.equal('http://192.168.1.11:8082');
        expect(webServerBaseUrl({ ...web0, bind: 'fd00::11' })).to.equal('http://[fd00::11]:8082');
        expect(webServerBaseUrl({ ...web0, bind: '::' })).to.equal('http://192.168.1.10:8082');
    });

    it('falls back to the host name', () => {
        const unknown: WebServerInfo = { ...web0, addresses: [] };
        expect(webServerBaseUrl(unknown)).to.equal('http://server:8082');
    });

    it('takes the configured instance', () => {
        expect(pickWebServer([web0, web1], 'web.1')).to.equal(web1);
        expect(pickWebServer([web0, web1], 'web.5')).to.equal(null);
    });

    it('prefers a running http instance when all instances are configured', () => {
        expect(pickWebServer([web1, web2, web0], '*')).to.equal(web0);
        expect(pickWebServer([web1, web2], '*')).to.equal(web1);
        expect(pickWebServer([web2], undefined)).to.equal(web2);
        expect(pickWebServer([], '*')).to.equal(null);
    });
});

describe('epaper => normalizeBaseUrl', () => {
    it('takes the URL without the trailing slash', () => {
        expect(normalizeBaseUrl(' http://192.168.1.2:8082/ ')).to.equal('http://192.168.1.2:8082');
        expect(normalizeBaseUrl('https://iobroker.local')).to.equal('https://iobroker.local');
    });

    it('adds http to an address without scheme', () => {
        expect(normalizeBaseUrl('192.168.1.2:8082')).to.equal('http://192.168.1.2:8082');
    });

    it('ignores empty and non-http values', () => {
        expect(normalizeBaseUrl('')).to.equal(null);
        expect(normalizeBaseUrl('   ')).to.equal(null);
        expect(normalizeBaseUrl(undefined)).to.equal(null);
        expect(normalizeBaseUrl('ftp://192.168.1.2')).to.equal(null);
    });
});

describe('epaper => epaperImageUrl', () => {
    it('joins the base URL, the route and the file', () => {
        expect(epaperImageUrl('http://192.168.1.2:8082', '/puppeteer', { name: 'kitchen', type: 'png' })).to.equal(
            'http://192.168.1.2:8082/puppeteer/epaper/kitchen.png',
        );
        expect(epaperImageUrl('http://192.168.1.2:8082/', '/puppeteer', { name: 'hall', type: 'jpeg' })).to.equal(
            'http://192.168.1.2:8082/puppeteer/epaper/hall.jpg',
        );
    });
});
