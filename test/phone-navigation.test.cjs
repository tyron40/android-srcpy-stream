const assert = require('node:assert/strict');
const test = require('node:test');
const { navigatePhone, parseScreen } = require('../src/server/goog-device/services/PhoneNavigationEngine.cjs');

function phone() {
    let page = 1;
    const touches = [];
    return {
        touches,
        observe: async () =>
            parseScreen(
                '<hierarchy>' +
                    '<node package="com.android.chrome" resource-id="com.android.chrome:id/url_bar" text="example.com/article/' +
                    page +
                    '" bounds="[0,0][400,50]"/>' +
                    '<node package="com.android.chrome" class="android.webkit.WebView" bounds="[0,50][400,800]">' +
                    (page <= 35
                        ? '<node package="com.android.chrome" text="Next page" enabled="true" clickable="true" bounds="[40,600][120,640]"/>'
                        : '') +
                    '</node></hierarchy>',
            ),
        input: async (action) => {
            touches.push(action);
            if (action[0] === 'tap') page++;
        },
    };
}

test('open-ended navigation passes the previous page cap and stops at the end', async () => {
    const first = phone();
    const second = phone();
    const run = (device, count) => navigatePhone(device, { count, kind: 'page', delay: async () => {}, report() {} });
    const [long, short] = await Promise.all([run(first, null), run(second, 2)]);
    assert.equal(long.reached, 35);
    assert.equal(short.reached, 2);
    assert.equal(first.touches.filter(([action]) => action === 'tap').length, 35);
    assert.equal(second.touches.filter(([action]) => action === 'tap').length, 2);
});

test('stops when the owner cancels the run', async () => {
    const device = phone();
    const controller = new AbortController();
    await assert.rejects(
        navigatePhone(device, {
            count: null,
            kind: 'page',
            signal: controller.signal,
            report() {},
            delay: async () => controller.abort(),
        }),
        /abort/i,
    );
    assert.equal(device.touches.length, 1);
});
