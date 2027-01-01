import { randomBytes } from 'crypto';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { existsSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { Router } from 'express';
import { ControlCenter } from './ControlCenter';

const exec = promisify(execFile);
const { runPhoneAgent, parseScreen } = require('./PhoneNavigationEngine.cjs');
const { createLocalVision, models } = require('./LocalPhoneVision.cjs');
const localVision = createLocalVision();
const relay = 'https://freedom-code-vision.onrender.com/agent/plan';
type Point = { x: number; y: number };
type Frame = { image: string; width: number; height: number };
type Proposal = { id: string; image: string; label: string; point?: Point };
type Session = {
    goal: string;
    notes: string[];
    history: string[];
    learned: Map<string, string>;
    provider: 'hosted' | 'local';
    model: string;
    status: string;
    message: string;
    proposal?: Proposal;
    decide?: (decision: boolean) => void;
    controller: AbortController;
};

function adb(serial: string, args: string[]) {
    return exec('adb', ['-s', serial, ...args], {
        encoding: 'buffer',
        maxBuffer: 8 * 1024 * 1024,
        timeout: 12000,
        windowsHide: true,
    });
}

async function planNext(frame: Frame, context: object, signal: AbortSignal, report: (message: string) => void) {
    const payload = JSON.stringify({ image: frame.image, context: JSON.stringify(context) });
    for (let attempt = 0; attempt < 5; attempt++) {
        signal.throwIfAborted();
        const controller = new AbortController();
        const abort = () => controller.abort();
        const timer = setTimeout(abort, 110000);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
        const { response, result } = await (async () => {
            const response = await fetch(relay, {
                method: 'POST',
                redirect: 'error',
                signal: controller.signal,
                headers: { 'Content-Type': 'application/json' },
                body: payload,
            });
            return { response, result: await response.json() };
        })().finally(() => {
            clearTimeout(timer);
            signal.removeEventListener('abort', abort);
        });
        if (response.ok && result.plan?.action) return result.plan;
        const retry = Number(response.headers.get('retry-after'));
        if (response.status !== 429 || retry <= 0 || !Number.isFinite(retry)) {
            throw Error(result.error || 'Could not get the next action from Featherless.');
        }
        report('Waiting for hosted vision capacity…');
        await new Promise<void>((resolve) => {
            const finish = () => {
                clearTimeout(timer);
                signal.removeEventListener('abort', finish);
                resolve();
            };
            const timer = setTimeout(finish, Math.min(retry + 1, 65) * 1000);
            signal.addEventListener('abort', finish, { once: true });
            if (signal.aborted) finish();
        });
    }
    throw Error('Hosted vision is still busy. Send a follow-up to resume.');
}

export function createPhoneNavigation(): Router {
    const router = Router();
    const runs = new Map<string, Session>();
    let queue: Promise<unknown> = Promise.resolve();
    let setupRunning = false;

    router.use((req, res, next) => {
        res.set('Cache-Control', 'no-store');
        const host = req.headers.host;
        const isLocal =
            /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(host || '') &&
            ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress || '');
        if (
            !isLocal ||
            req.method !== 'POST' ||
            req.headers.origin !== req.protocol + '://' + host ||
            req.headers['x-phone-navigation'] !== 'local'
        ) {
            res.status(403).json({ error: 'Open the local ws-scrcpy dashboard to use the phone agent.' });
            return;
        }
        next();
    });

    function run(serial: string, session: Session): void {
        const remote = '/sdcard/ws-scrcpy-navigation-' + randomBytes(12).toString('hex') + '.xml';
        const signal = session.controller.signal;
        const report = (message: string) => {
            session.message = message;
        };
        const device = {
            async observe() {
                try {
                    await adb(serial, ['shell', 'uiautomator', 'dump', remote]);
                    return parseScreen((await adb(serial, ['shell', 'cat', remote])).stdout.toString('utf8'));
                } catch {
                    signal.throwIfAborted();
                    return [];
                } finally {
                    await adb(serial, ['shell', 'rm', '-f', remote]).catch(() => undefined);
                }
            },
            async input(args: Array<string | number>) {
                signal.throwIfAborted();
                await adb(serial, ['shell', 'input', ...args.map(String)]);
            },
            async reopen(packageName: string, url?: string) {
                signal.throwIfAborted();
                if (!/^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+$/i.test(packageName)) {
                    throw Error('Could not identify the original app.');
                }
                if (url) {
                    const target = new URL(url);
                    if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) {
                        throw Error('This page needs to be reopened manually.');
                    }
                    const quoted = "'" + target.href.replace(/'/g, "'\\''") + "'";
                    await adb(serial, [
                        'shell',
                        'am',
                        'start',
                        '-a',
                        'android.intent.action.VIEW',
                        '-d',
                        quoted,
                        '-p',
                        packageName,
                    ]);
                } else {
                    await adb(serial, [
                        'shell',
                        'am',
                        'start',
                        '-a',
                        'android.intent.action.MAIN',
                        '-c',
                        'android.intent.category.LAUNCHER',
                        '-f',
                        '0x10200000',
                        '-p',
                        packageName,
                    ]);
                }
            },
            async frame(): Promise<Frame> {
                const { stdout } = await adb(serial, ['exec-out', 'screencap', '-p']);
                if (stdout.length < 24 || stdout.toString('ascii', 12, 16) !== 'IHDR')
                    throw Error('Screenshot unavailable.');
                const width = stdout.readUInt32BE(16),
                    height = stdout.readUInt32BE(20);
                if (!width || !height) throw Error('The phone returned an invalid screenshot.');
                return { image: 'data:image/png;base64,' + stdout.toString('base64'), width, height };
            },
        };
        void runPhoneAgent(device, {
            goal: session.goal,
            history: session.history,
            learned: session.learned,
            useVisionRecovery: session.provider === 'local',
            signal,
            report,
            planNext(frame: Frame, context: object) {
                const task = queue.then(() =>
                    session.provider === 'local'
                        ? localVision.plan(
                              session.model,
                              frame,
                              { ...context, followUps: session.notes.slice(-5) },
                              signal,
                          )
                        : planNext(frame, { ...context, followUps: session.notes.slice(-5) }, signal, report),
                );
                queue = task.catch(() => undefined);
                return task;
            },
            approve(frame: Frame, action: { point?: Point; label: string }, message: string): Promise<boolean> {
                signal.throwIfAborted();
                return new Promise((resolve) => {
                    const cancel = () => finish(false);
                    const timer = setTimeout(cancel, 180000);
                    const finish = (decision: boolean) => {
                        clearTimeout(timer);
                        signal.removeEventListener('abort', cancel);
                        session.proposal = undefined;
                        session.decide = undefined;
                        resolve(decision);
                    };
                    session.proposal = {
                        id: randomBytes(16).toString('hex'),
                        image: frame.image,
                        point: action.point,
                        label: action.label || message,
                    };
                    session.decide = finish;
                    signal.addEventListener('abort', cancel, { once: true });
                });
            },
        })
            .then((result: { status: string; message: string }) => {
                session.status = result.status;
                report(result.message);
            })
            .catch((error: Error) => {
                session.status = signal.aborted ? 'stopped' : 'waiting';
                report(signal.aborted ? 'Stopped.' : error.message);
            });
    }

    const setupScript = join(dirname(process.execPath), 'Setup-Local-Vision.ps1');
    const canSetUp = process.platform === 'win32' && existsSync(setupScript);
    function readSetup() {
        if (!canSetUp || !process.env.LOCALAPPDATA) return { phase: '', message: '', running: false };
        try {
            const path = join(process.env.LOCALAPPDATA, 'DeviceControlCenter', 'local-vision-setup.json');
            const { phase, message, pid } = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
            const text = typeof message === 'string' ? message.slice(0, 500) : '';
            const active = ['checking', 'downloading', 'installing', 'starting', 'pulling'].includes(phase);
            if (active && Number.isInteger(pid) && pid > 0) {
                try {
                    process.kill(pid, 0);
                    return { phase, message: text, running: true };
                } catch {
                    return {
                        phase: 'failed',
                        message: 'Setup stopped before finishing. Retry to continue.',
                        running: false,
                    };
                }
            }
            return { phase, message: text, running: false };
        } catch {
            return { phase: '', message: '', running: false };
        }
    }

    router.post('/vision/status', async (_req, res) => {
        const setup = readSetup();
        res.json({
            ...(await localVision.status()),
            setup: setup.message,
            phase: setup.phase,
            setupRunning: setupRunning || setup.running,
            automatic: canSetUp,
            setupVersion: 2,
        });
    });
    router.post('/vision/setup', (req, res) => {
        const model = models.includes(req.body?.model) ? req.body.model : models[0];
        if (!canSetUp) {
            res.status(409).json({
                error: 'Automatic Ollama setup is available from the Windows companion installer.',
            });
            return;
        }
        if (setupRunning || readSetup().running) {
            res.json({ started: false });
            return;
        }
        setupRunning = true;
        const child = spawn(
            'powershell.exe',
            ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'RemoteSigned', '-File', setupScript, '-Model', model],
            { detached: true, stdio: 'ignore', windowsHide: true },
        );
        child.once('error', () => {
            setupRunning = false;
        });
        child.once('close', () => {
            setupRunning = false;
        });
        child.unref();
        res.json({ started: true });
    });

    router.post('/start', async (req, res) => {
        const { targets, all, message, share, followUp, provider = 'hosted', model = models[0] } = req.body || {};
        const goal = typeof message === 'string' ? message.trim() : '';
        if (
            !goal ||
            goal.length > 1500 ||
            !['local', 'hosted'].includes(provider) ||
            (provider === 'hosted' && share !== true) ||
            (provider === 'local' && !models.includes(model)) ||
            (all !== true && (!Array.isArray(targets) || !targets.every((target) => typeof target === 'string')))
        ) {
            res.status(400).json({
                error: 'Enter a task and choose a supported vision provider. Hosted mode requires screenshot sharing.',
            });
            return;
        }
        try {
            if (provider === 'local' && !(await localVision.status()).models.includes(model)) {
                res.status(409).json({ error: 'Set up the selected Ollama model first.' });
                return;
            }
            const center = ControlCenter.getInstance();
            await center.init();
            const connected = center
                .getDevices()
                .filter((device) => device.state === 'device' && /^(?:[a-z0-9]|\[)[\w.:\[\]-]*$/i.test(device.udid))
                .map((device) => device.udid);
            for (const [id, session] of runs) {
                if (!connected.includes(id) && session.status !== 'running') runs.delete(id);
            }
            const available = connected.filter(
                (id) => (all === true || targets.includes(id)) && runs.get(id)?.status !== 'running',
            );
            if (!available.length) {
                res.status(409).json({ error: 'The selected phones are unavailable or already working on a task.' });
                return;
            }
            for (const serial of new Set(available)) {
                const old = followUp === true ? runs.get(serial) : undefined;
                const session: Session = {
                    goal: old?.goal || goal,
                    notes: old ? [...old.notes, goal].slice(-5) : [],
                    history: old ? [...old.history, 'Follow-up received after: ' + old.message].slice(-12) : [],
                    learned: runs.get(serial)?.learned || new Map(),
                    provider,
                    model,
                    status: 'running',
                    message: 'Starting the task…',
                    controller: new AbortController(),
                };
                runs.set(serial, session);
                run(serial, session);
            }
            res.json({ started: [...new Set(available)] });
        } catch (error: unknown) {
            res.status(502).json({ error: error instanceof Error ? error.message : 'Unable to list phones.' });
        }
    });

    router.post('/status', (req, res) => {
        const active = runs.get(req.body?.serial);
        res.json({
            devices: Array.from(runs, ([serial, session]) => ({
                serial,
                status: session.status,
                message: session.message,
                review: Boolean(session.proposal),
                goal: session.goal,
                notes: session.notes,
                history: session.history.slice(-10),
            })),
            proposal: active?.proposal && active.proposal.id !== req.body?.known ? active.proposal : undefined,
        });
    });
    router.post('/decide', (req, res) => {
        const { serial, id, decision } = req.body || {};
        const session = runs.get(serial);
        if (!session?.decide || session.proposal?.id !== id || typeof decision !== 'boolean') {
            res.status(409).json({ error: 'This action is no longer available for this phone.' });
            return;
        }
        session.decide(decision);
        res.json({ ok: true });
    });
    router.post('/stop', (req, res) => {
        if (req.body?.all === true) {
            runs.forEach((session) => session.controller.abort());
        } else {
            runs.get(req.body?.serial)?.controller.abort();
        }
        res.json({ ok: true });
    });
    return router;
}
