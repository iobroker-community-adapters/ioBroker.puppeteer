/* global before, after, it */
import { tests } from '@iobroker/testing';
import { expect } from 'chai';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Reads a state through the callback API of the states client, which every js-controller version offers
 *
 * @param {object} states the states client of the harness
 * @param {string} id the state ID
 */
const getState = (states, id) =>
    new Promise((resolve, reject) => states.getState(id, (err, state) => (err ? reject(err) : resolve(state))));

/**
 * Writes a state through the callback API of the states client
 *
 * @param {object} states the states client of the harness
 * @param {string} id the state ID
 * @param {object} state the state to write
 */
const setState = (states, id, state) =>
    new Promise((resolve, reject) => states.setState(id, state, err => (err ? reject(err) : resolve())));

/**
 * Sets properties of the native part of an instance object, replacing lists instead of merging them
 *
 * @param {object} objects the objects client of the harness
 * @param {string} id the ID of the instance object
 * @param {object} native the properties to set
 */
const setInstanceNative = (objects, id, native) =>
    new Promise((resolve, reject) =>
        objects.getObject(id, (err, obj) => {
            if (err || !obj) {
                return reject(err || new Error(`${id} does not exist`));
            }
            Object.assign(obj.native, native);
            objects.setObject(id, obj, setErr => (setErr ? reject(setErr) : resolve()));
        }),
    );

/**
 * Reads a file through the callback API of the objects client
 *
 * @param {object} objects the objects client of the harness
 * @param {string} id the meta object that holds the file
 * @param {string} name the path of the file
 */
const readFile = (objects, id, name) =>
    new Promise((resolve, reject) =>
        objects.readFile(id, name, null, (err, file) => (err ? reject(err) : resolve(Buffer.from(file)))),
    );

/**
 * Waits until a state has a truthy value
 *
 * @param {object} states the states client of the harness
 * @param {string} id the state ID
 * @param {number} timeout milliseconds to wait at most
 */
async function waitForState(states, id, timeout) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        const state = await getState(states, id);
        if (state?.val) {
            return state;
        }
        await delay(500);
    }
    throw new Error(`${id} was not set within ${timeout} ms`);
}

// Run integration tests - See https://github.com/ioBroker/testing for a detailed explanation and further options
tests.integration(join(dirname(fileURLToPath(import.meta.url)), '..'), {
    defineAdditionalTests({ suite }) {
        suite('E-Paper profiles', getHarness => {
            let server;
            let pageUrl = '';

            before(async () => {
                // the page to render: it only shows its marker once a script ran, like a dashboard after its data
                server = createServer((_req, res) => {
                    res.setHeader('Content-Type', 'text/html');
                    res.end(
                        '<!DOCTYPE html><html><body style="margin:0;background:#fff">' +
                            '<script>setTimeout(() => document.body.innerHTML = ' +
                            '\'<div id="ready" style="width:100px;height:50px;background:#000"></div>\', 300);</script>' +
                            '</body></html>',
                    );
                });
                await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
                pageUrl = `http://127.0.0.1:${server.address().port}/`;
            });

            after(() => server?.close());

            it('renders a profile in advance and keeps the image in the file storage', async function () {
                this.timeout(180_000);
                const harness = getHarness();

                // not changeAdapterConfig(): its deep merge turns a list into an object with the keys "0", "1", ...
                // when the instance object does not have the list yet
                await setInstanceNative(harness.objects, 'system.adapter.puppeteer.0', {
                    epaperProfiles: [
                        {
                            enabled: true,
                            name: 'test',
                            url: pageUrl,
                            width: 400,
                            height: 300,
                            type: 'png',
                            waitUntil: 'load',
                            waitForSelector: '#ready',
                            waitForTimeout: 0,
                            scheduleType: 'interval',
                            interval: 5,
                        },
                        // invalid: must be skipped with a warning without taking the valid profile down
                        { enabled: true, name: 'not valid', url: pageUrl },
                    ],
                    // the test system has no web instance to take the address from
                    epaperBaseUrl: '192.168.1.2:8082/',
                });
                await harness.startAdapterAndWait();

                const lastRender = await waitForState(harness.states, 'puppeteer.0.epaper.test.lastRender', 120_000);
                expect(lastRender.ack).to.equal(true);

                const error = await getState(harness.states, 'puppeteer.0.epaper.test.error');
                expect(error?.val).to.equal('');

                const duration = await getState(harness.states, 'puppeteer.0.epaper.test.duration');
                expect(duration?.val).to.be.a('number').and.greaterThan(0);

                // interval of 5 minutes: the next render lies about 5 minutes ahead
                const nextRender = await getState(harness.states, 'puppeteer.0.epaper.test.nextRender');
                expect(nextRender?.val)
                    .to.be.a('number')
                    .and.greaterThan(Date.now() + 3 * 60_000);

                const url = await getState(harness.states, 'puppeteer.0.epaper.test.url');
                expect(url?.val).to.equal('http://192.168.1.2:8082/puppeteer/epaper/test.png');

                const png = await readFile(harness.objects, 'puppeteer.0', 'epaper/test.png');
                expect(png.subarray(0, 8).toString('hex')).to.equal('89504e470d0a1a0a');
                // IHDR: the image has exactly the size of the display
                expect(png.readUInt32BE(16)).to.equal(400);
                expect(png.readUInt32BE(20)).to.equal(300);
            });

            it('renders again when the render button is pressed', async function () {
                this.timeout(120_000);
                const harness = getHarness();

                const before = await getState(harness.states, 'puppeteer.0.epaper.test.lastRender');
                await setState(harness.states, 'puppeteer.0.epaper.test.render', { val: true, ack: false });

                const deadline = Date.now() + 90_000;
                let after = before;
                while (Date.now() < deadline && after?.val === before?.val) {
                    await delay(500);
                    after = await getState(harness.states, 'puppeteer.0.epaper.test.lastRender');
                }
                expect(after?.val).to.be.greaterThan(before?.val);

                const button = await getState(harness.states, 'puppeteer.0.epaper.test.render');
                expect(button?.val).to.equal(false);
                expect(button?.ack).to.equal(true);
            });

            it('tells the settings dialog the URL of the image, with the values not saved yet', async function () {
                this.timeout(30_000);
                const harness = getHarness();
                const ask = message =>
                    new Promise(resolve => harness.sendTo('puppeteer.0', 'epaperUrl', message, resolve));

                const answer = await ask({
                    name: 'kitchen',
                    type: 'jpeg',
                    webInstance: '*',
                    webPath: 'screens',
                    baseUrl: 'http://192.168.1.3:8082',
                });
                expect(answer.text).to.equal('http://192.168.1.3:8082/screens/epaper/kitchen.jpg');

                // what the settings dialog sends for values that are not there: the saved settings are used
                const saved = await ask({
                    name: 'test',
                    type: 'png',
                    webInstance: 'undefined',
                    webPath: 'undefined',
                    baseUrl: 'undefined',
                });
                expect(saved.text).to.equal('http://192.168.1.2:8082/puppeteer/epaper/test.png');

                const invalid = await ask({ name: 'not valid', type: 'png' });
                expect(invalid.style).to.deep.equal({ color: 'orange' });
            });
        });
    },
});
