const { PNG } = require('pngjs');
const {
    createLocalVision,
    toFullImage,
    parserCloseCandidates,
} = require('../src/server/goog-device/services/LocalPhoneVision.cjs');
const assert = require('node:assert/strict');
const test = require('node:test');

function screenshot(width = 400, height = 800) {
    const png = new PNG({ width, height });
    png.data.fill(255);
    return { width, height, image: 'data:image/png;base64,' + PNG.sync.write(png).toString('base64') };
}

test('local provider checks only the Ollama loopback endpoint', async () => {
    const vision = createLocalVision(async (url) => {
        assert.equal(url, 'http://127.0.0.1:11434/api/tags');
        return Response.json({ models: [{ name: 'qwen2.5vl:3b' }, { name: 'other' }] });
    });
    assert.deepEqual(await vision.status(), { reachable: true, models: ['qwen2.5vl:3b'] });
});

test('overlays with delayed close controls are zoomed, checked, and mapped back without a cloud request', async () => {
    const calls = [];
    const vision = createLocalVision(async (url, options) => {
        assert.match(url, /^http:\/\/127\.0\.0\.1:/);
        const payload = JSON.parse(options.body);
        calls.push({ url, payload });
        if (url.endsWith('/parse/')) {
            assert.equal(typeof payload.base64_image, 'string');
            return Response.json({
                parsed_content_list: [
                    { type: 'icon', interactivity: true, content: 'close icon', bbox: [0.91, 0.03, 0.98, 0.06] },
                    { type: 'icon', interactivity: true, content: 'Play Store', bbox: [0.8, 0.03, 0.88, 0.07] },
                ],
            });
        }
        const zoomed = payload.messages[1].images.length === 2;
        if (zoomed) {
            const crop = PNG.sync.read(Buffer.from(payload.messages[1].images[0], 'base64'));
            assert.equal(crop.width, 144);
            assert.equal(crop.height, 240);
            assert.match(payload.messages[1].content, /945/);
        }
        return Response.json({
            message: {
                content: JSON.stringify(
                    zoomed
                        ? { action: 'recover', view: 0, x: 950, y: 200, message: 'A delayed close icon is visible.' }
                        : { action: 'recover', message: 'An ad is covering Calendar.' },
                ),
            },
        });
    });
    assert.deepEqual(await vision.plan('qwen2.5vl:3b', screenshot(), { goal: 'Open Calendar' }), {
        action: 'recover',
        message: 'Found a possible close control after zooming.',
        x: 982,
        y: 60,
    });
    assert.equal(calls.length, 3);
    assert.match(calls[0].payload.messages[1].content, /Calendar/);
});

test('optional detector outages fall back to local crops and never fabricate a close', async () => {
    const vision = createLocalVision(async (url) => {
        if (url.endsWith('/parse/')) throw Error('Detector absent');
        return Response.json({ message: { content: '{"action":"recover","message":"No visible close yet"}' } });
    });
    assert.deepEqual(await vision.plan('qwen2.5vl:7b', screenshot(), { goal: 'Return to the article' }), {
        action: 'recover',
        message: 'No visible close yet',
    });
});

test('detector filters ads, large rectangles, and boxes outside the screen', () => {
    const icon = (content, bbox) => ({ type: 'icon', interactivity: true, content, bbox });
    assert.deepEqual(
        parserCloseCandidates([
            icon('close', [0.9, 0.01, 0.95, 0.06]),
            icon('install', [0.8, 0.04, 0.97, 0.12]),
            icon('close', [0, 0, 1, 1]),
            icon('close', [-0.1, 0, 0.1, 0.1]),
        ]),
        [{ x: 925, y: 35 }],
    );
    assert.deepEqual(
        toFullImage({ x: 500, y: 500 }, { left: 0, top: 0, width: 144, height: 240 }, { width: 400, height: 800 }),
        { x: 180, y: 150 },
    );
});

test('normalizes scroll_down from a local model even when it omits message', async () => {
    const vision = createLocalVision(async (_url, options) => {
        const payload = JSON.parse(options.body);
        assert.ok(payload.format.properties.action.enum.includes('scroll'));
        return Response.json({ message: { content: '{"action":"scroll_down","target":2}' } });
    });
    assert.deepEqual(await vision.plan('qwen2.5vl:3b', screenshot(), { goal: 'Scroll to the bottom' }), {
        action: 'scroll',
        direction: 'down',
        target: '2',
        message: 'Scrolling down.',
    });
});

test('retries an unsupported model reply once with the same task and screenshot', async () => {
    const requests = [];
    const vision = createLocalVision(async (_url, options) => {
        requests.push(JSON.parse(options.body));
        return Response.json({
            message: {
                content:
                    requests.length === 1
                        ? '{"action":"keep_scrolling","message":"Continue"}'
                        : '{"action":"scroll","direction":"down","message":"Scroll down the player list"}',
            },
        });
    });
    assert.equal(
        (await vision.plan('qwen2.5vl:3b', screenshot(), { goal: 'Scroll down this player list' })).action,
        'scroll',
    );
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0].messages[1], requests[1].messages[1]);
    assert.match(requests[1].messages[0].content, /last reply was invalid/);
});
