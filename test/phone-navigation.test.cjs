const assert = require('node:assert/strict');
const test = require('node:test');
const { runPhoneAgent, parseScreen } = require('../src/server/goog-device/services/PhoneNavigationEngine.cjs');

function phone(screens, width) {
    let index = 0;
    const gestures = [];
    let captures = 0;
    return {
        gestures,
        get captures() {
            return captures;
        },
        observe: async () =>
            parseScreen(
                '<hierarchy><node class="android.widget.Button" package="app.calendar" text="' +
                    screens[index] +
                    '" clickable="true" enabled="true" bounds="[0,0][' +
                    width +
                    ',80]"/></hierarchy>',
            ),
        frame: async () => ({ image: 'screen-' + ++captures, width, height: 500 }),
        input: async (args) => {
            gestures.push(args);
            index = Math.min(index + 1, screens.length - 1);
        },
    };
}

function run(device, options) {
    return runPhoneAgent(device, {
        goal: 'Open Calendar',
        history: [],
        signal: new AbortController().signal,
        delay: async () => {},
        approve: async () => {
            assert.fail('The grounded navigation should not need review.');
        },
        report() {},
        ...options,
    });
}

test('captures each phone independently, closes a popup and resumes the original chat task', async () => {
    const first = phone(['Close', 'Calendar', 'Calendar week'], 200);
    const second = phone(['Calendar', 'Calendar week'], 400);
    const chats = [];
    const planNext = async (_image, state) => {
        const observed = state.observations[0];
        chats.push([state.goal, observed.label, [...state.history]]);
        return observed.label === 'Calendar week'
            ? { action: 'done', message: 'Calendar week is visible.' }
            : { action: 'tap', target: observed.id, message: 'Opened ' + observed.label };
    };
    const results = await Promise.all([run(first, { planNext }), run(second, { planNext })]);
    assert.deepEqual(
        results.map((r) => r.status),
        ['done', 'done'],
    );
    assert.deepEqual(first.gestures, [
        ['tap', 100, 40],
        ['tap', 100, 40],
    ]);
    assert.deepEqual(second.gestures, [['tap', 200, 40]]);
    assert.equal(first.captures, 3);
    assert.equal(second.captures, 2);
    assert.ok(
        chats.some(
            ([goal, label, history]) =>
                goal === 'Open Calendar' && label === 'Calendar' && history.includes('Opened Close'),
        ),
    );
});

test('asks for review before pressing Save', async () => {
    const device = phone(['Save'], 200);
    let reviewed = false;
    const result = await run(device, {
        goal: 'Save this appointment',
        planNext: async () => ({ action: 'tap', target: '0', message: 'Save' }),
        approve: async (_frame, action) => {
            reviewed = action.label === 'Save';
            return false;
        },
    });
    assert.equal(reviewed, true);
    assert.equal(result.status, 'waiting');
    assert.equal(device.gestures.length, 0);
});

test('does not repeat a failed action forever', async () => {
    const device = phone(['Close'], 200);
    const result = await run(device, {
        planNext: async () => ({ action: 'tap', target: '0', message: 'Dismiss popup' }),
    });
    assert.equal(result.status, 'waiting');
    assert.equal(device.gestures.length, 2);
});

function recoveryPhone(stages, transition) {
    let stage = 0;
    let adWaits = 0;
    const calls = [];
    function refresh() {
        const screen = stages[stage];
        const dynamic = screen.after !== undefined && adWaits >= screen.after ? screen.delayed : [];
        return parseScreen(
            '<hierarchy><node class="android.widget.FrameLayout" package="' +
                screen.app +
                '" enabled="true" bounds="[0,0][400,800]">' +
                [...screen.labels, ...dynamic]
                    .map(
                        (label, i) =>
                            '<node class="android.widget.Button" package="' +
                            screen.app +
                            '" text="' +
                            label +
                            '" enabled="true" clickable="true" bounds="[20,' +
                            (20 + i * 50) +
                            '][180,' +
                            (60 + i * 50) +
                            ']"/>',
                    )
                    .join('') +
                '</node></hierarchy>',
        );
    }
    return {
        calls,
        observe: async () => refresh(),
        frame: async () => ({ image: 'frame' + stage + ':' + adWaits, width: 400, height: 800 }),
        input: async (args) => {
            calls.push(args);
            const next = transition(stage, args);
            if (next !== stage) {
                stage = next;
                adWaits = 0;
            }
        },
        reopen: async (app, url) => {
            calls.push(['reopen', app, url]);
            stage = stages.length - 1;
        },
        delay: async (ms) => {
            if (ms === 1800) adWaits++;
        },
    };
}

test('waits for a delayed close on both ad stages and continues the Calendar task', async () => {
    const app = 'com.example.calendar';
    const device = recoveryPhone(
        [
            { app, labels: ['Open Calendar'] },
            { app, labels: ['Advertisement', 'Open in Play Store'], after: 2, delayed: ['Close ad'] },
            { app, labels: ['Advertisement', 'Open in Play Store'], after: 3, delayed: ['Close ad'] },
            { app, labels: ['Calendar week'] },
        ],
        (stage, args) => {
            assert.equal(args[0], 'tap');
            assert.equal(args[2], stage ? 140 : 40);
            return stage + 1;
        },
    );
    const result = await run(device, {
        delay: device.delay,
        planNext: async (_frame, state) =>
            state.observations[0].label === 'Calendar week'
                ? { action: 'done', message: 'Week is visible.' }
                : { action: 'tap', target: '0', message: 'Open Calendar' },
    });
    assert.equal(result.status, 'done');
    assert.deepEqual(device.calls, [
        ['tap', 100, 40],
        ['tap', 100, 140],
        ['tap', 100, 140],
    ]);
});

test('uses Back and reopens the last app when a Store redirect persists', async () => {
    const app = 'com.example.calendar';
    const device = recoveryPhone(
        [
            { app, labels: ['Open Calendar'] },
            { app: 'com.android.vending', labels: ['Install'] },
            { app, labels: ['Calendar week'] },
        ],
        (stage, args) => {
            if (stage) {
                assert.deepEqual(args, ['keyevent', 4]);
                return stage;
            }
            return 1;
        },
    );
    const result = await run(device, {
        delay: device.delay,
        planNext: async (_frame, state) =>
            state.observations[0].label === 'Calendar week'
                ? { action: 'done', message: 'Week is visible.' }
                : { action: 'tap', target: '0', message: 'Open Calendar' },
    });
    assert.equal(result.status, 'done');
    assert.deepEqual(device.calls, [
        ['tap', 100, 40],
        ['keyevent', 4],
        ['keyevent', 4],
        ['reopen', app, undefined],
    ]);
});

test('reveals hidden controls with one tap in a verified clear ad surface', () => {
    const { createRecovery } = require('../src/server/goog-device/services/PhoneInterruption.cjs');
    const recover = createRecovery('Open Calendar');
    const frame = { width: 400, height: 800, image: 'ad' };
    const nodes = [
        { package: 'com.example.calendar', label: 'Advertisement', text: '', bounds: [0, 0, 400, 800] },
        {
            package: 'com.example.calendar',
            label: 'Open in Play Store',
            text: '',
            bounds: [150, 600, 280, 720],
            clickable: true,
        },
    ];
    const items = nodes.map((node) => ({ node, label: node.label, target: node.clickable ? node : undefined }));
    for (let n = 0; n < 8; n++) assert.equal(recover.step(nodes, items, frame).action, 'wait');
    assert.deepEqual(recover.step(nodes, items, frame).args, ['tap', 48, 656]);
    assert.equal(recover.step(nodes, items, frame).action, 'back');
});

test('scrolls inside the player list and finishes after it stops moving', async () => {
    let page = 0;
    const inputs = [];
    const device = {
        observe: async () =>
            parseScreen(
                '<hierarchy><node class="androidx.recyclerview.widget.RecyclerView" package="app.sports" enabled="true" scrollable="true" bounds="[40,100][360,700]"><node class="android.widget.TextView" package="app.sports" enabled="true" text="Player ' +
                    page +
                    '" bounds="[40,130][360,180]"/></node></hierarchy>',
            ),
        frame: async () => ({ image: 'page-' + page, width: 400, height: 800 }),
        input: async (args) => {
            inputs.push(args);
            page = Math.min(page + 1, 3);
        },
    };
    const result = await run(device, {
        goal: 'Scroll down this player list to the bottom of the page',
        planNext: async (_frame, state) => {
            const list = state.observations.find((item) => item.scrollable);
            assert.ok(list);
            return { action: 'scroll', direction: 'down', target: list.id, message: 'Scroll down' };
        },
    });
    assert.equal(result.status, 'done');
    assert.match(result.message, /stopped moving/);
    assert.deepEqual(inputs, Array(5).fill(['swipe', 200, 568, 200, 280, 450]));
});
