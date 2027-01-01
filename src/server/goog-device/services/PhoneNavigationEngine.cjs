const { setTimeout: wait } = require('timers/promises');
const { createRecovery, adCta } = require('./PhoneInterruption.cjs');

function decode(value) {
    return value
        .replace(/&(#x[\da-f]+|#\d+|amp|quot|apos|lt|gt);/gi, (entity, key) => {
            const named = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' };
            if (Object.hasOwn(named, key)) return named[key];
            const point = key.startsWith('#x') ? Number.parseInt(key.slice(2), 16) : Number(key.slice(1));
            return Number.isInteger(point) && point <= 0x10ffff ? String.fromCodePoint(point) : entity;
        })
        .trim();
}

function parseScreen(xml) {
    if (!xml.includes('<hierarchy') || !xml.includes('</hierarchy>')) return [];
    const nodes = [];
    const stack = [];
    for (const match of xml.matchAll(/<node\b([^>]*?)\s*(\/?)>|<\/node>/g)) {
        if (match[0] === '</node>') {
            stack.pop();
            continue;
        }
        const attrs = Object.fromEntries(
            [...match[1].matchAll(/([\w-]+)="([^"]*)"/g)].map(([, key, value]) => [key, decode(value)]),
        );
        const bounds = /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/
            .exec(attrs.bounds || '')
            ?.slice(1)
            .map(Number);
        const node = {
            id: attrs['resource-id'] || '',
            label: attrs['content-desc'] || attrs.text || '',
            text: attrs.text || '',
            type: attrs.class || '',
            package: attrs.package || '',
            clickable: attrs.clickable === 'true',
            scrollable: attrs.scrollable === 'true',
            enabled: attrs.enabled === 'true',
            focused: attrs.focused === 'true',
            password: attrs.password === 'true',
            bounds,
            parent: stack.at(-1),
        };
        if (bounds && bounds[2] > bounds[0] && bounds[3] > bounds[1]) nodes.push(node);
        if (!match[2]) stack.push(node);
    }
    return nodes;
}

const sensitive =
    /(?:sign[ -]?in|log[ -]?in|pass(?:word|code|key)|verification|captcha|payment|billing|security|permissions?|install|factory reset|unlock|bootloader|device admin|approve|grant access|subscribe)/i;
const edits =
    /^(?:save|create|add(?: event)?|send|submit|post|publish|delete|remove|buy|order|confirm|restore|allow|accept|join|connect|enable|disable|apply|ok|done|share|invite|continue|yes|start|go)(?:\b|$)/i;
const inspectOnly = /^(?:find|search|open|go to|navigate to|look|view|show|read|scroll)\b/i;
const safeLabel = /^[\p{L}\p{N}\s.,'’%+@:_!?()/&×–-]+$/u;
const usable = (node) => node.enabled && node.bounds && !node.password;

function describe(nodes) {
    const items = [];
    for (const node of nodes) {
        const label = node.label.slice(0, 180) || (node.scrollable ? 'Scrollable area' : '');
        if (!label || !usable(node)) continue;
        let hit = node;
        while (hit && !hit.clickable) hit = hit.parent;
        const target = hit && usable(hit) ? hit : undefined;
        items.push({ id: String(items.length), label, node, target });
        if (items.length >= 110) break;
    }
    return items;
}

function signature(nodes) {
    return JSON.stringify(nodes.map((n) => [n.package, n.id, n.type, n.bounds, n.label, n.enabled, n.password]));
}

function onProtectedScreen(nodes) {
    return nodes.some(
        (n) =>
            n.password || /(?:^com\.android\.permissioncontroller$|^com\.android\.packageinstaller$)/.test(n.package),
    );
}

function targetPoint(bounds, frame) {
    const x = Math.floor((bounds[0] + bounds[2]) / 2);
    const y = Math.floor((bounds[1] + bounds[3]) / 2);
    return x >= 0 && x < frame.width && y >= 0 && y < frame.height ? { x, y } : null;
}

function actionFor(plan, nodes, items, frame, goal) {
    if (plan.action === 'back' || plan.action === 'home') {
        return { args: ['keyevent', plan.action === 'back' ? 4 : 3], review: false };
    }
    if (plan.action === 'swipe' || plan.action === 'scroll') {
        const vectors = {
            up: [0.5, 0.78, 0.5, 0.3],
            down: [0.5, 0.3, 0.5, 0.78],
            left: [0.78, 0.5, 0.28, 0.5],
            right: [0.28, 0.5, 0.78, 0.5],
        };
        if (!Object.hasOwn(vectors, plan.direction)) return null;
        const inverse = { down: 'up', up: 'down', right: 'left', left: 'right' };
        const target = items.find((item) => item.id === String(plan.target) && item.node.scrollable);
        const areas = nodes.filter((node) => node.scrollable && usable(node));
        const area = target?.node || (areas.length === 1 ? areas[0] : undefined);
        const [left, top, right, bottom] = area?.bounds || [0, 0, frame.width, frame.height];
        const xStart = Math.max(0, left),
            yStart = Math.max(0, top);
        const width = Math.min(frame.width, right) - xStart,
            height = Math.min(frame.height, bottom) - yStart;
        if (width <= 0 || height <= 0) return null;
        const direction = plan.action === 'scroll' ? inverse[plan.direction] : plan.direction;
        const points = vectors[direction].map((n, i) => Math.floor(i % 2 ? yStart + n * height : xStart + n * width));
        return { args: ['swipe', ...points, 450], review: false };
    }
    if (plan.action === 'text') {
        const focused = nodes.find((n) => n.focused && /EditText/.test(n.type));
        // ADB's input text runs through a device shell. Admit only literal characters we can transport unchanged.
        if (
            !focused ||
            focused.password ||
            sensitive.test(focused.label + ' ' + focused.id) ||
            typeof plan.text !== 'string' ||
            !/^[a-z0-9 .,?!@+_-]{1,200}$/i.test(plan.text)
        )
            return null;
        return {
            args: ['text', "'" + plan.text.replace(/ /g, '%s') + "'"],
            review: true,
            label: 'Enter “' + plan.text + '”',
        };
    }
    if (plan.action !== 'tap') return null;
    const item = items.find(({ id }) => id === String(plan.target));
    const point = item?.target
        ? targetPoint(item.target.bounds, frame)
        : [plan.x, plan.y].every((n) => Number.isInteger(n) && n >= 0 && n < 1000)
        ? { x: Math.floor((plan.x * frame.width) / 1000), y: Math.floor((plan.y * frame.height) / 1000) }
        : null;
    if (!point) return null;
    const covering = items.filter(
        ({ node }) =>
            node.bounds[0] <= point.x &&
            node.bounds[2] > point.x &&
            node.bounds[1] <= point.y &&
            node.bounds[3] > point.y,
    );
    if ([item, ...covering].some((match) => match && (sensitive.test(match.label) || adCta.test(match.label))))
        return null;
    // The visible control, rather than the model's own description, determines whether a tap can run automatically.
    const label = item?.label || 'Tap the marked point';
    const goalMentionsLabel = label.length >= 3 && goal.toLowerCase().includes(label.toLowerCase());
    const navigation =
        /^(?:close|dismiss|not now|no thanks|[×✕✖]|x|back|next (?:article|page|story)|search|calendar|chrome|browser|apps)$/i.test(
            label,
        );
    const review =
        !item?.target ||
        !safeLabel.test(label) ||
        covering.some((entry) => edits.test(entry.label)) ||
        !(navigation || (inspectOnly.test(goal) && goalMentionsLabel && !edits.test(label)));
    return { args: ['tap', point.x, point.y], review, label, point, grounded: Boolean(item?.target) };
}

async function runPhoneAgent(
    device,
    { goal, history, signal, planNext, approve, report, learned, useVisionRecovery, delay = wait },
) {
    const recovery = createRecovery(goal, learned);
    async function rescue(action, nodes, state) {
        if (action.action === 'ask') return { status: 'waiting', message: action.message };
        report(action.message);
        if (action.action === 'wait') {
            await delay(1800, undefined, { signal });
            return null;
        }
        const latest = await device.observe();
        signal.throwIfAborted();
        if (
            onProtectedScreen(latest) ||
            signature(latest) !== state ||
            (action.frame && (await device.frame()).image !== action.frame)
        ) {
            recovery.mark(action, nodes, state, false);
            await delay(550, undefined, { signal });
            return null;
        }
        if (action.action === 'launch' || action.action === 'restore') await device.reopen(action.app, action.url);
        else await device.input(action.action === 'back' ? ['keyevent', 4] : action.args);
        recovery.mark(action, nodes, state);
        history.push(action.message);
        await delay(750, undefined, { signal });
        return null;
    }

    const recent = new Map();
    let unstable = 0;
    const bottomTask = /\bscroll\b[\s\S]{0,90}\bbottom\b/i.test(goal);
    let lastScroll;
    let stagnantScrolls = 0;
    let advanced = false;
    while (true) {
        signal.throwIfAborted();
        const nodes = await device.observe();
        if (onProtectedScreen(nodes))
            return { status: 'waiting', message: 'This phone needs your attention on a protected screen.' };
        const frame = await device.frame();
        const items = describe(nodes);
        const state = signature(nodes);
        const interruption = recovery.step(nodes, items, frame);
        if (lastScroll) {
            const sameApp = nodes[0]?.package === lastScroll.app;
            if (interruption || !sameApp) stagnantScrolls = 0;
            else if (state === lastScroll.state && frame.image === lastScroll.image) stagnantScrolls++;
            else {
                advanced = true;
                stagnantScrolls = 0;
            }
            lastScroll = undefined;
        }
        if (
            !interruption &&
            advanced &&
            stagnantScrolls >= 2 &&
            nodes.some((node) => node.scrollable && usable(node))
        ) {
            return { status: 'done', message: 'The list stopped moving after two more downward scrolls.' };
        }
        if (interruption && !(useVisionRecovery && interruption.inspect)) {
            const outcome = await rescue(interruption, nodes, state);
            if (outcome) return outcome;
            continue;
        }
        report('Inspecting the current screen.');
        const plan = await planNext(
            frame,
            {
                goal,
                observations: items.map(({ id, label, node, target }) => ({
                    id,
                    label,
                    actionable: Boolean(target) || node.scrollable,
                    scrollable: node.scrollable,
                })),
                foreground: nodes[0]?.package,
                history: history.slice(-12),
                ...recovery.context(),
            },
            signal,
        );
        signal.throwIfAborted();
        if (plan.action === 'recover') {
            const visual = recovery.step(nodes, items, frame, plan);
            const outcome = await rescue(visual, nodes, state);
            if (outcome) return outcome;
            continue;
        }
        if (interruption) {
            const outcome = await rescue(interruption, nodes, state);
            if (outcome) return outcome;
            continue;
        }
        recovery.resume(nodes);
        if (plan.action === 'ask' || plan.action === 'done') {
            return { status: plan.action === 'ask' ? 'waiting' : 'done', message: plan.message };
        }
        if (plan.action === 'wait') {
            const key = state + ':wait';
            const checks = (recent.get(key) || 0) + 1;
            recent.set(key, checks);
            if (checks > 3) return { status: 'waiting', message: 'The screen did not change after waiting.' };
            history.push('Waited and checked this screen again.');
            report('Waiting for the screen to change.');
            await delay(1500, undefined, { signal });
            continue;
        }
        const action = actionFor(plan, nodes, items, frame, goal);
        if (!action)
            return { status: 'waiting', message: 'The next action needs you to continue manually. ' + plan.message };
        const key = JSON.stringify([state, action.args]);
        const attempts = (recent.get(key) || 0) + 1;
        recent.set(key, attempts);
        if (attempts > 2)
            return {
                status: 'waiting',
                message: 'The same action did not advance this phone. Tell me what to try next.',
            };
        const latest = await device.observe();
        if (signature(latest) !== state || onProtectedScreen(latest)) {
            if (++unstable > 3)
                return {
                    status: 'waiting',
                    message: 'The screen keeps changing. Stop interacting briefly and try again.',
                };
            history.push('Screen changed while planning; action skipped.');
            continue;
        }
        if (action.review) {
            const allowed = await approve(frame, action, plan.message);
            signal.throwIfAborted();
            if (!allowed) return { status: 'waiting', message: 'Tap or text skipped. Tell me what to try next.' };
            if (
                signature(await device.observe()) !== state ||
                (action.point && !action.grounded && (await device.frame()).image !== frame.image)
            ) {
                history.push('The screen changed before confirmation; action skipped.');
                continue;
            }
        }
        unstable = 0;
        signal.throwIfAborted();
        await device.input(action.args);
        if (
            bottomTask &&
            nodes[0]?.package &&
            ((plan.action === 'scroll' && plan.direction === 'down') ||
                (plan.action === 'swipe' && plan.direction === 'up'))
        ) {
            lastScroll = { app: nodes[0].package, state, image: frame.image };
        } else {
            stagnantScrolls = 0;
        }
        history.push(plan.message);
        report(plan.message);
        await delay(550, undefined, { signal });
    }
}

module.exports = { parseScreen, runPhoneAgent };
