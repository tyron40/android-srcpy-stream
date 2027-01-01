const { setTimeout: wait } = require('timers/promises');

const browsers = new Map([
    ['com.android.chrome', ['url_bar']],
    ['org.mozilla.firefox', ['mozac_browser_toolbar_url_view']],
    ['com.microsoft.emmx', ['url_bar']],
    ['com.sec.android.app.sbrowser', ['location_bar_edit_text']],
    ['com.brave.browser', ['url_bar']],
]);
const blocked =
    /^(?:subscribe to (?:continue|read).*|(?:sign|log) in to continue.*|accept (?:all )?cookies|manage (?:consent|cookie preferences)|verify (?:that )?you are human.*|confirm (?:purchase|payment).*|this content is (?:for|exclusive to) subscribers.*)$/i;
const dismiss =
    /^(?:close(?: (?:popup|pop-up|dialog|overlay|interstitial|ad|advertisement|offer))?|dismiss(?: (?:popup|dialog|ad))?|no thanks|not now|skip (?:ad|offer)|[×✕✖]|x)$/i;
const modal = /dialog|alertdialog|popup|modal|interstitial/i;
const pageControl = /^(?:next page|go to next page|continue reading)(?:\s*[›»→])?$/i;
const articleControl = /^(?:next (?:article|story)|go to next (?:article|story))(?:\s*[›»→])?$/i;
const explicitClose = /^(?:close (?:pop-up|popup|overlay|interstitial|ad|advertisement)|skip ad)$/i;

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
            password: attrs.password === 'true',
            bounds,
            parent: stack.at(-1),
        };
        if (bounds && bounds[2] > bounds[0] && bounds[3] > bounds[1]) nodes.push(node);
        if (!match[2]) stack.push(node);
    }
    return nodes;
}

function ancestry(node, predicate) {
    for (let item = node; item; item = item.parent) {
        if (predicate(item)) return item;
    }
    return undefined;
}

function inspect(nodes) {
    const address = nodes.find((node) => browsers.get(node.package)?.some((id) => node.id.endsWith('/' + id)));
    const page = nodes.find((node) => node.package === address?.package && /\bWebView$/i.test(node.type));
    let url;
    try {
        const value = address?.text || '';
        const candidate = /^(https?:\/\/)?[\w-]+(?:\.[\w-]+)+(?:[:/?#]|$)/i.test(value)
            ? new URL(value.includes('://') ? value : 'https://' + value)
            : null;
        if (candidate && !candidate.username && !candidate.password) {
            candidate.hash = '';
            url = candidate;
        }
    } catch {
        /* An incomplete address is common during page transitions. */
    }
    const content = nodes.filter(
        (node) =>
            node.package === address?.package &&
            (ancestry(node, (item) => item === page) ||
                ancestry(node, (item) => modal.test(item.type + ' ' + item.id))),
    );
    const pageNumber = content.map((node) => /^page (\d+) of \d+$/i.exec(node.label)?.[1]).find(Boolean);
    const identity = JSON.stringify([url?.href, pageNumber]);
    const context = [url?.href, content.map((node) => [node.label, node.id, node.bounds])];
    return { address, page, url, identity, pageNumber, content, signature: JSON.stringify(context) };
}

async function navigatePhone(device, { count, kind, reveal, signal, report, vision, delay = wait }) {
    const seen = new Set();
    const tried = new Set();
    const revealed = new Set();
    const visionTried = new Set();
    let visionUnavailable = false;
    let pending;
    let origin;
    const finish = (message) => ({ reached: Math.max(0, seen.size - 1), requested: count, message });
    let misses = 0;
    for (;;) {
        signal?.throwIfAborted();
        const screen = inspect(await device.observe(signal));
        if (!screen.url || !screen.page) {
            if (++misses < 3) {
                await delay(650, undefined, { signal });
                continue;
            }
            break;
        }
        misses = 0;
        origin ??= screen.url.host;
        if (screen.url.host !== origin) return finish('The website changed. Continue on the phone to review it.');
        if (screen.content.some((node) => node.password || blocked.test(node.label))) {
            return finish('A sign-in, consent, verification, or subscription screen needs your attention.');
        }

        const url = screen.url.href;
        if (!seen.size) seen.add(screen.identity);
        const inDialog = (node) => ancestry(node, (item) => modal.test(item.type + ' ' + item.id));
        const close = screen.content.find(
            (node) => node.enabled && (explicitClose.test(node.label) || (dismiss.test(node.label) && inDialog(node))),
        );
        const dialog = Boolean(close) || screen.content.some((node) => modal.test(node.type + ' ' + node.id));
        if (
            pending &&
            !dialog &&
            (url !== pending.url ||
                (screen.pageNumber && pending.pageNumber && screen.pageNumber !== pending.pageNumber))
        ) {
            if (seen.has(screen.identity)) return finish('The browser returned to a page already visited.');
            seen.add(screen.identity);
            pending = undefined;
            report('Verified page ' + (seen.size - 1) + (count ? ' of ' + count : '') + '.');
            if (count && seen.size - 1 >= count) return finish('Reached the requested number of new pages.');
        }
        if (pending && !dialog) {
            if (++pending.misses >= 3) return finish('The Next control did not lead to a verifiable new page.');
            await delay(650, undefined, { signal });
            continue;
        }

        const nextPattern = kind === 'article' ? articleControl : pageControl;
        const next = screen.content.find((node) => node.enabled && nextPattern.test(node.label) && !inDialog(node));
        const actions = close ? [{ node: close, label: 'Dismiss ' + close.label }] : [];
        if (!dialog && next) actions.push({ node: next, label: 'Follow ' + next.label, next: true });

        // A reveal tap must sit on visible article text with no actionable ancestor or overlap.
        // This is opt-in because a site can attach listeners outside its accessibility tree.
        const revealKey = JSON.stringify([url, dialog]);
        if (reveal && !revealed.has(revealKey)) {
            const articleText = screen.content.find(
                (node) =>
                    node.text.length >= 48 &&
                    /TextView$/.test(node.type) &&
                    (!dialog || inDialog(node)) &&
                    !ancestry(node, (item) => item.clickable),
            );
            if (articleText)
                actions.push({ node: articleText, label: 'Tap article text to reveal controls', reveal: true });
        }
        const scrollArea = dialog ? screen.content.find((node) => node.scrollable && inDialog(node)) : screen.page;
        if (scrollArea) actions.push({ node: scrollArea, label: 'Scroll to find more controls', scroll: true });
        const action = actions.find(({ label }) => !tried.has(JSON.stringify([screen.signature, label])));
        if (vision && !visionUnavailable && (!action || action.scroll) && !visionTried.has(screen.signature)) {
            visionTried.add(screen.signature);
            const frame = await device.frame(signal);
            const checked = inspect(await device.observe(signal));
            if (checked.signature !== screen.signature || checked.address?.package !== screen.address.package) continue;
            report('Checking the screenshot for a navigation control.');
            const point = await vision.locate(frame, kind, signal).catch((error) => {
                signal?.throwIfAborted();
                visionUnavailable = true;
                report(error.message);
                return null;
            });
            if (point) {
                const x = Math.floor((point.x * frame.width) / 1000);
                const y = Math.floor((point.y * frame.height) / 1000);
                const [left, top, right, bottom] = screen.page.bounds;
                if (x >= left && x < right && y >= top && y < bottom) {
                    const decision = await vision.approve(frame, point, signal);
                    if (decision === 'close' || decision === 'advance') {
                        const latest = inspect(await device.observe(signal));
                        if (
                            latest.signature !== screen.signature ||
                            latest.address?.package !== screen.address.package ||
                            (await device.frame(signal)).image !== frame.image
                        ) {
                            report('The screen changed before approval. No tap was sent.');
                            continue;
                        }
                        await device.input(['tap', x, y], signal);
                        report(
                            decision === 'advance'
                                ? 'Tapped the approved Next control.'
                                : 'Tapped the approved close control.',
                        );
                        if (decision === 'advance') pending = { url, pageNumber: screen.pageNumber, misses: 0 };
                        await delay(500, undefined, { signal });
                        continue;
                    }
                    if (decision === 'timeout') return finish('The visual tap was not approved before it expired.');
                }
            }
        }
        if (!action)
            return finish(
                dialog ? 'A pop-up is open without a usable close control.' : 'No new navigation controls appeared.',
            );
        tried.add(JSON.stringify([screen.signature, action.label]));

        const [left, top, right, bottom] = action.node.bounds;
        const x = Math.floor((left + right) / 2);
        const y = Math.floor((top + bottom) / 2);
        if (
            action.reveal &&
            screen.content.some(
                (node) =>
                    node.clickable &&
                    node.bounds[0] <= x &&
                    node.bounds[2] > x &&
                    node.bounds[1] <= y &&
                    node.bounds[3] > y,
            )
        )
            continue;

        // Recheck the current screen before acting. A late dialog can cover the previous target.
        const latest = inspect(await device.observe(signal));
        if (latest.signature !== screen.signature || latest.address?.package !== screen.address.package) continue;
        if (action.reveal) revealed.add(revealKey);
        report(action.label + '.');
        if (action.scroll) {
            await device.input(
                ['swipe', x, Math.floor(top + (bottom - top) * 0.78), x, Math.floor(top + (bottom - top) * 0.3), 450],
                signal,
            );
        } else {
            await device.input(['tap', x, y], signal);
        }
        if (action.next) pending = { url, pageNumber: screen.pageNumber, misses: 0 };
        await delay(500, undefined, { signal });
    }
    return finish('The browser no longer exposes a page address. Keep a supported browser open on this phone.');
}

module.exports = { parseScreen, navigatePhone };
