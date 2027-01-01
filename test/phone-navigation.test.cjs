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
