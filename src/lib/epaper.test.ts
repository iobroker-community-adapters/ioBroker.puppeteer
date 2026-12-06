import { expect } from 'chai';
import {
    computeEtag,
    epaperFileName,
    etagMatches,
    matchEpaperRequest,
    normalizeEpaperProfiles,
    secondsUntilNextImage,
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
