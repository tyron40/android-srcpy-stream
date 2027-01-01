const adMarker =
    /^(?:advertisement|sponsored|ad|ad choices|adchoices|reward(?: granted| in \d+.*)?|skip ad|close ad|ad (?:ends|closes|will close|will end).*|\d+\s*(?:s|seconds?)\s*(?:remaining|until.*))$/i;
const closeLabel =
    /^(?:×|✕|✖|x|close(?: (?:ad|advertisement|popup|pop-up|dialog|overlay|interstitial|offer))?|dismiss(?: (?:ad|popup|dialog))?|skip ad|not now|no thanks)$/i;
const adCta =
    /^(?:open (?:in )?(?:google )?play( store)?|(?:google )?play store|install(?: now)?|download(?: now)?|get(?: the)? app|learn more)$/i;
const promoSurface = /^(?:Ad|Advertisement|Sponsored|Ad overlay|Advertisement overlay)$/i;
const storePackage = /^(?:com\.android\.vending|com\.sec\.android\.app\.samsungapps|com\.huawei\.appmarket)$/;
const explicitStoreGoal =
    /\b(?:open|launch|go to|search (?:the )?)(?: (?:the|my))? (?:google play|play store|galaxy store|appgallery)\b/i;
const browserPackage = /(?:chrome|firefox|browser|emmx|opera|brave)/i;
const dismissKey = ({ node, label }) => node.id || label.toLowerCase();
const isLauncher = (pkg) => /launcher|nexuslauncher|quickstep|systemui/i.test(pkg || '');

function inside(bounds, x, y) {
    return bounds && x >= bounds[0] && x < bounds[2] && y >= bounds[1] && y < bounds[3];
}

function displayedUrl(nodes, app) {
    if (!browserPackage.test(app || '')) return '';
    const address = nodes.find(
        (node) => node.package === app && /(?:url_bar|toolbar_url|location_bar|url_field)/i.test(node.id),
    );
    const value = address?.text || '';
    if (!/^(?:https?:\/\/)?[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?(?:[/?#]|$)/i.test(value)) return '';
    try {
        const url = new URL(/^https?:/i.test(value) ? value : 'https://' + value);
        url.hash = '';
        return url.href;
    } catch {
        return '';
    }
}

function advertisement(nodes, items) {
    const explicit = items.some(({ label }) => adMarker.test(label) && !promoSurface.test(label));
    const promo =
        items.some(({ label }) => promoSurface.test(label)) &&
        items.some(({ label }) => adCta.test(label) || closeLabel.test(label));
    return (
        explicit ||
        promo ||
        nodes.some(({ id }) =>
            /(?:^|[/:_])(?:adchoices|ad_countdown|rewarded_ad|interstitial_ad|mraid_close)(?:$|[/:_])/i.test(id),
        )
    );
}

function hasActionableAncestor(node) {
    for (let ancestor = node; ancestor; ancestor = ancestor.parent) {
        if (ancestor.clickable || ancestor.focused || ancestor.password) return true;
    }
    return false;
}

function emptyPoint(nodes, width, height) {
    for (const node of nodes) {
        if (!promoSurface.test(node.label) || hasActionableAncestor(node) || !node.bounds) continue;
        const [left, top, right, bottom] = node.bounds;
        if (right - left < width * 0.45 || bottom - top < height * 0.28) continue;
        const candidates = [
            [0.12, 0.82],
            [0.88, 0.82],
            [0.12, 0.2],
            [0.88, 0.2],
        ];
        for (const [horizontal, vertical] of candidates) {
            const x = Math.floor(left + (right - left) * horizontal);
            const y = Math.floor(top + (bottom - top) * vertical);
            if (
                x >= 0 &&
                x < width &&
                y >= 0 &&
                y < height &&
                !nodes.some(
                    (other) =>
                        other !== node &&
                        inside(other.bounds, x, y) &&
                        (other.clickable ||
                            other.focused ||
                            other.password ||
                            other.text ||
                            (other.label && other.bounds !== node.bounds)),
                )
            ) {
                return { x, y };
            }
        }
    }
    return null;
}

function createRecovery(goal, learned = new Map()) {
    let checkpoint;
    let recovery;
    let pendingClose;
    function start() {
        recovery ||= {
            waits: 0,
            backs: 0,
            detourBacks: 0,
            reopened: false,
            restoredUrl: false,
            probed: false,
            ignored: new Set(),
            episode: new Set(),
        };
        return recovery;
    }

    function step(nodes, items, frame, visual) {
        const app = nodes[0]?.package;
        const url = displayedUrl(nodes, app);
        const ad = advertisement(nodes, items) || visual;
        const externalStore = storePackage.test(app || '') && !explicitStoreGoal.test(goal);
        // Even when Android reuses Chrome, a page opened during an ad interruption is a detour.
        const external =
            checkpoint &&
            app &&
            (app !== checkpoint.app ||
                (recovery && checkpoint.url && url && new URL(url).origin !== new URL(checkpoint.url).origin));
        if (externalStore || (recovery && external && !ad)) {
            const state = start();
            if (state.detourBacks++ < 2)
                return { action: 'back', message: 'Ad opened a different app or site. Returning to the task.' };
            if (checkpoint?.app && !state.reopened) {
                state.reopened = true;
                return {
                    action: 'launch',
                    app: checkpoint.app,
                    message: 'Reopening the app where the task was interrupted.',
                };
            }
            if (checkpoint?.url && !state.restoredUrl) {
                state.restoredUrl = true;
                return {
                    action: 'restore',
                    app: checkpoint.app,
                    url: checkpoint.url,
                    message: 'Reopening the webpage from before the interruption.',
                };
            }
            return {
                action: 'ask',
                message: 'The ad redirected this phone repeatedly. Return to the original app to continue.',
            };
        }
        if (!ad) {
            // If accessibility does not describe a detected ad, confirm the visible screen before ending its recovery.
            if (recovery?.visual && !visual) {
                if (recovery.visualFrame === frame.image) return step(nodes, items, frame, recovery.visualPlan);
                if (recovery.visualPolls++ < 2)
                    return { action: 'wait', message: 'Checking whether the ad exit has appeared.' };
                recovery.visualPolls = 0;
                return null;
            }
            if (pendingClose && recovery) learned.set(pendingClose.app, pendingClose.key);
            pendingClose = undefined;
            recovery = undefined;
            if (app && !isLauncher(app)) checkpoint = { app, url };
            return null;
        }
        const state = start();
        if (visual) {
            state.visual = true;
            state.visualFrame = frame.image;
            state.visualPlan = visual;
            state.visualPolls = 0;
        }
        const close = items.filter(
            (item) => item.target && closeLabel.test(item.label) && !state.ignored.has(dismissKey(item)),
        );
        const preferred = close.find((item) => learned.get(app) === dismissKey(item)) || close[0];
        if (preferred) {
            const [left, top, right, bottom] = preferred.target.bounds;
            const x = Math.floor((left + right) / 2),
                y = Math.floor((top + bottom) / 2);
            if (
                x >= 0 &&
                x < frame.width &&
                y >= 0 &&
                y < frame.height &&
                !items.some(
                    (entry) => entry !== preferred && adCta.test(entry.label) && inside(entry.node.bounds, x, y),
                )
            ) {
                return {
                    action: 'tap',
                    args: ['tap', x, y],
                    marker: dismissKey(preferred),
                    message: 'Closing the advertisement with “' + preferred.label + '”.',
                };
            }
            state.ignored.add(dismissKey(preferred));
        }
        // A screenshot-only close must be an explicit visible control near the edge.
        if (
            visual &&
            [visual.x, visual.y].every((n) => Number.isInteger(n) && n >= 0 && n < 1000) &&
            (visual.x < 200 || visual.x > 800) &&
            visual.y < 290
        ) {
            const x = Math.floor((visual.x * frame.width) / 1000),
                y = Math.floor((visual.y * frame.height) / 1000);
            const marker = 'visual:' + Math.round(visual.x / 50) + ':' + Math.round(visual.y / 50);
            const blocked = items.some(
                (item) =>
                    !closeLabel.test(item.label) &&
                    (item.target || adCta.test(item.label)) &&
                    inside(item.node.bounds, x, y),
            );
            if (!blocked && !state.ignored.has(marker)) {
                return {
                    action: 'tap',
                    args: ['tap', x, y],
                    marker,
                    frame: frame.image,
                    message: 'Trying the visible close icon in the advertisement.',
                };
            }
        }
        if (state.waits++ < 8)
            return {
                action: 'wait',
                inspect: state.waits === 2 || state.waits === 5,
                message: 'Waiting for the advertisement’s close button.',
            };
        if (!state.probed) {
            const point = emptyPoint(nodes, frame.width, frame.height);
            state.probed = true;
            if (point)
                return {
                    action: 'tap',
                    args: ['tap', point.x, point.y],
                    message: 'Tapping a clear area of the ad to reveal its controls.',
                };
        }
        if (state.backs++ < 2)
            return {
                action: 'back',
                message: 'No exit is visible. Trying Android Back and checking the screen again.',
            };
        if (checkpoint?.app && !state.reopened) {
            state.reopened = true;
            return {
                action: 'launch',
                app: checkpoint.app,
                message: 'Returning to the app to continue the original task.',
            };
        }
        return {
            action: 'ask',
            message: 'The advertisement still has no usable exit. Close it manually, then continue this task.',
        };
    }

    function mark(action, nodes, stateKey, applied = true) {
        if (!recovery) return;
        if (applied && recovery.visual) {
            recovery.visualFrame = undefined;
            recovery.visualPolls = 2;
        }
        if (!action.marker) return;
        const key = JSON.stringify([stateKey, action.marker]);
        if (recovery.episode.has(key)) recovery.ignored.add(action.marker);
        recovery.episode.add(key);
        if (applied) pendingClose = { app: nodes[0]?.package, key: action.marker };
    }

    function resume(nodes) {
        if (!recovery?.visual) return;
        recovery.visual = false;
        if (nodes.length && pendingClose) learned.set(pendingClose.app, pendingClose.key);
    }

    return { step, mark, resume, context: () => ({ checkpoint, recovering: Boolean(recovery) }) };
}

module.exports = { createRecovery, adCta };
