type DeviceStatus = {
    serial: string;
    status: string;
    review: boolean;
    goal: string;
    notes: string[];
    history: string[];
    message: string;
};
type Proposal = { id: string; image: string; label: string; point?: { x: number; y: number } };
type Status = { devices: DeviceStatus[]; proposal?: Proposal };
type VisionStatus = {
    reachable: boolean;
    models: string[];
    setup: string;
    setupRunning: boolean;
    phase: string;
    automatic: boolean;
};

async function request<T>(action: string, data: object): Promise<T> {
    const response = await fetch('/phone-navigation/' + action, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Phone-Navigation': 'local' },
        body: JSON.stringify(data),
    });
    const result = await response.json();
    if (!response.ok) throw Error(result.error || 'Phone Agent is unavailable.');
    return result;
}

let savedPanel: HTMLDialogElement | undefined;

export function phoneNavigationButton(selected: () => string[]): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Phone Agent';
    button.onclick = () => showAgent(selected());
    return button;
}

function showAgent(targets: string[]): void {
    savedPanel?.close();
    const panel = document.createElement('dialog');
    savedPanel = panel;
    panel.setAttribute('aria-label', 'Phone Agent');
    panel.style.cssText =
        'width:min(92rem,94vw);max-height:90vh;overflow:auto;padding:1.25rem;border-radius:8px;color:#eef4ff;background:#101a2d;';
    panel.innerHTML = `
        <h2>Phone Agent</h2>
        <div style="display:flex;gap:.6rem;flex-wrap:wrap;align-items:center">
          <label>Send to <select data-role="scope"><option value="one">Active phone</option><option value="selected">Selected phones</option><option value="all">All connected phones</option></select></label>
          <label>Active phone <select data-role="device" aria-label="Active phone"></select></label>
          <button data-role="refresh" type="button">Refresh phones</button>
          <button data-role="stop" type="button">Stop active</button>
          <button data-role="stop-all" type="button">Stop all</button>
          <button data-role="close" type="button">Close</button>
        </div>
        <div style="display:flex;align-items:flex-start;gap:1rem;flex-wrap:wrap;margin-top:1rem">
          <div data-role="screens" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,16rem),1fr));gap:.65rem;flex:2 1 32rem" aria-label="Interactive phone mirrors"></div>
          <section style="flex:1 1 21rem;min-width:0;">
            <h3 data-role="title">Chat</h3>
            <ol data-role="chat" role="log" aria-live="polite" style="max-height:24rem;overflow:auto;padding-left:1.5rem"></ol>
            <section data-role="review" hidden>
                <h4 data-role="review-title">Review the suggested action</h4>
                <canvas data-role="frame" style="max-width:100%;max-height:45vh;width:auto;height:auto;" aria-label="Phone screenshot for review"></canvas>
                <p><button data-role="approve" type="button">Approve</button> <button data-role="skip" type="button">Skip</button></p>
            </section>
            <label>Vision <select data-role="provider">
                <option value="local">Local Ollama</option><option value="hosted">Hosted Featherless</option>
            </select></label>
            <div data-role="local-options">
                <label>Local model <select data-role="model">
                    <option value="qwen2.5vl:3b">Qwen2.5-VL 3B</option><option value="qwen2.5vl:7b">Qwen2.5-VL 7B</option>
                </select></label>
                <button data-role="setup" type="button" hidden>Retry setup</button>
                <button data-role="cancel-queued" type="button" hidden>Cancel queued request</button>
                <p data-role="vision-status" role="status"></p>
            </div>
            <form data-role="form">
                <label for="phone-agent-message">Message</label>
                <textarea data-role="message" id="phone-agent-message" required maxlength="1500" rows="3"
                    placeholder="What would you like the phone to do?" style="display:block;width:100%;box-sizing:border-box"></textarea>
                <label data-role="hosted-share" hidden><input data-role="share" type="checkbox"> Send phone screenshots to Featherless for this task</label>
                <p><button type="submit" data-role="send">Send</button> <button type="button" data-role="follow">Continue with follow-up</button></p>
            </form>
            <p data-role="status" role="status"></p>
          </section>
        </div>
    `;
    const get = <T extends HTMLElement>(role: string): T => panel.querySelector('[data-role="' + role + '"]') as T;
    const picker = get<HTMLSelectElement>('device');
    const scope = get<HTMLSelectElement>('scope');
    const field = get<HTMLTextAreaElement>('message');
    const share = get<HTMLInputElement>('share');
    const provider = get<HTMLSelectElement>('provider');
    const model = get<HTMLSelectElement>('model');
    const setupButton = get<HTMLButtonElement>('setup');
    let setupTimer = 0;
    let visionReady = false;
    let setupPending = false;
    let autoAttempted = false;
    let setupStartedAt = 0;
    type PendingTask = {
        targets: string[];
        all: boolean;
        message: string;
        share: boolean;
        provider: string;
        model: string;
        followUp: boolean;
    };
    let queued: PendingTask | undefined;
    try {
        if (localStorage.getItem('phone-agent-vision') === 'hosted') provider.value = 'hosted';
        if (localStorage.getItem('phone-agent-model') === 'qwen2.5vl:7b') model.value = 'qwen2.5vl:7b';
    } catch {
        /* Keep local defaults. */
    }
    const canvas = get<HTMLCanvasElement>('frame');
    const status = get('status');
    const chat = get('chat');
    const review = get('review');
    const tiles = new Map<string, HTMLElement>();
    let connected: string[] = [];
    let serial = targets[0] || '';
    let current: Proposal | undefined;
    let version = 0;
    let polling = 0;
    let snapshot = '';
    let sending = false;
    scope.value = targets.length > 1 ? 'selected' : 'one';

    function report(error: unknown): void {
        status.textContent = error instanceof Error ? error.message : String(error);
    }

    function draw(proposal?: Proposal): void {
        current = proposal;
        canvas.width = 0;
        review.hidden = true;
        if (!proposal) return;
        const phone = serial;
        const image = new Image();
        image.onload = () => {
            if (!panel.open || current !== proposal || phone !== serial) return;
            const context = canvas.getContext('2d');
            if (!context) return;
            canvas.width = image.width;
            canvas.height = image.height;
            context.drawImage(image, 0, 0);
            if (proposal.point) {
                context.beginPath();
                context.arc(proposal.point.x, proposal.point.y, Math.max(12, image.width / 30), 0, 2 * Math.PI);
                context.strokeStyle = '#ff9300';
                context.lineWidth = Math.max(4, image.width / 100);
                context.stroke();
            }
            get('review-title').textContent = proposal.label + ' · ' + phone;
            review.hidden = false;
        };
        image.src = proposal.image;
    }

    function selectDevice(id: string): void {
        serial = id;
        picker.value = id;
        draw();
        snapshot = '';
        void poll();
    }

    async function refresh(): Promise<void> {
        try {
            const response = await fetch('/devices', { cache: 'no-store' });
            const data = await response.json();
            if (!response.ok || !Array.isArray(data.devices)) throw Error('Cannot list authorized Android devices.');
            if (!panel.open) return;
            connected = data.devices;
            if (!connected.includes(serial)) serial = connected[0] || '';
            picker.textContent = '';
            for (const id of connected) picker.add(new Option(id, id));
            picker.value = serial;
            for (const [id, tile] of tiles) {
                if (!connected.includes(id)) {
                    tile.remove();
                    tiles.delete(id);
                }
            }
            for (const id of connected) {
                if (tiles.has(id)) continue;
                const card = document.createElement('section');
                card.style.cssText =
                    'padding:.4rem;background:#17253b;border:1px solid #354963;border-radius:8px;min-width:0';
                const title = document.createElement('button');
                title.type = 'button';
                title.textContent = id;
                title.onclick = () => selectDevice(id);
                const frame = document.createElement('iframe');
                frame.title = 'Interactive phone screen for ' + id;
                frame.src = '/legacy/view/' + encodeURIComponent(id) + '?embedded=1';
                frame.style.cssText = 'display:block;border:0;width:100%;height:29rem';
                card.append(title, frame);
                tiles.set(id, card);
                get('screens').append(card);
            }
            if (!connected.length) status.textContent = 'Connect and authorize Android devices in ADB first.';
            await poll();
        } catch (error: unknown) {
            report(error);
        }
    }

    async function poll(): Promise<void> {
        const seen = ++version;
        window.clearTimeout(polling);
        if (!panel.open) return;
        try {
            const data = await request<Status>('status', { serial, known: current?.id });
            if (!panel.open || seen !== version) return;
            const active = data.devices.find((d) => d.serial === serial);
            if (data.proposal) draw(data.proposal);
            else if (current && !active?.review) draw();
            const stamp = JSON.stringify([serial, data.devices]);
            if (stamp !== snapshot) {
                snapshot = stamp;
                for (const [id, card] of tiles) {
                    const entry = data.devices.find((d) => d.serial === id);
                    card.querySelector('button')!.textContent =
                        id + (entry?.review ? ' · Review' : entry ? ' · ' + entry.status : '');
                    card.style.borderColor = id === serial ? '#8ec6ff' : '#354963';
                }
                get('title').textContent = serial ? 'Chat · ' + serial : 'Chat';
                chat.textContent = '';
                if (active) {
                    const messages = [
                        'You: ' + active.goal,
                        ...active.notes.map((note) => 'You: ' + note),
                        ...active.history.map((line) => 'Agent: ' + line),
                        'Agent: ' + active.message,
                    ];
                    for (const line of [...new Set(messages)]) {
                        const item = document.createElement('li');
                        item.textContent = line;
                        chat.append(item);
                    }
                    chat.scrollTop = chat.scrollHeight;
                }
            }
            polling = window.setTimeout(() => void poll(), 1100);
        } catch (error: unknown) {
            if (panel.open && seen === version) report(error);
        }
    }

    function visibility(): void {
        const hosted = provider.value === 'hosted';
        get('local-options').hidden = hosted;
        get('hosted-share').hidden = !hosted;
        share.checked = false;
        try {
            localStorage.setItem('phone-agent-vision', provider.value);
            localStorage.setItem('phone-agent-model', model.value);
        } catch {
            /* Session only. */
        }
    }

    async function startSetup(): Promise<void> {
        if (setupPending) return;
        autoAttempted = true;
        setupPending = true;
        setupStartedAt = Date.now();
        setupButton.hidden = true;
        get('vision-status').textContent = 'Starting automatic local setup…';
        try {
            await request('vision/setup', { model: model.value });
            setupTimer = window.setTimeout(() => void checkVision(), 1000);
        } catch (error: unknown) {
            setupPending = false;
            setupButton.hidden = false;
            report(error);
        }
    }

    async function checkVision(): Promise<void> {
        window.clearTimeout(setupTimer);
        if (!panel.open || provider.value !== 'local') return;
        const requestedModel = model.value;
        try {
            const result = await request<VisionStatus>('vision/status', {});
            if (!panel.open || provider.value !== 'local' || model.value !== requestedModel) return;
            visionReady = result.models.includes(requestedModel);
            const grace = setupPending && Date.now() - setupStartedAt < 8000;
            if (visionReady || (!result.setupRunning && !grace)) setupPending = false;
            setupButton.hidden = visionReady || result.setupRunning || setupPending || !result.automatic;
            get('vision-status').textContent = visionReady
                ? requestedModel + ' is ready. Screenshots stay on this PC.'
                : result.setup || (result.automatic ? 'Preparing local vision…' : 'Local Ollama is unavailable.');
            if (visionReady) {
                if (queued?.model === requestedModel) {
                    const task = queued;
                    clearQueued();
                    await submit(task);
                }
            } else if (result.setupRunning || setupPending) {
                setupTimer = window.setTimeout(() => void checkVision(), 3000);
            } else if (result.automatic && !autoAttempted && result.phase !== 'failed') {
                await startSetup();
            } else if (queued) {
                status.textContent = 'Your request is queued. Retry setup to run it, or cancel it.';
            }
        } catch (error: unknown) {
            report(error);
        }
    }

    function clearQueued(): void {
        queued = undefined;
        get('cancel-queued').hidden = true;
        provider.disabled = false;
        model.disabled = false;
    }

    provider.onchange = model.onchange = () => {
        visionReady = false;
        autoAttempted = false;
        visibility();
        void checkVision();
    };
    setupButton.onclick = () => void startSetup();
    get('cancel-queued').onclick = () => {
        clearQueued();
        status.textContent = 'Queued request canceled.';
    };
    visibility();

    async function submit(task: PendingTask): Promise<void> {
        if (sending) return;
        sending = true;
        try {
            const result = await request<{ started: string[] }>('start', task);
            serial = result.started.includes(serial) ? serial : result.started[0];
            picker.value = serial;
            draw();
            if (field.value === task.message) field.value = '';
            status.textContent = 'Sent to ' + result.started.length + ' phone(s).';
            await poll();
        } catch (error: unknown) {
            report(error);
        } finally {
            sending = false;
        }
    }

    async function send(followUp: boolean): Promise<void> {
        if (sending || !field.reportValidity()) return;
        if (provider.value === 'hosted' && !share.checked) {
            report('Enable screenshot sharing before sending the task.');
            return;
        }
        const all = scope.value === 'all';
        const requested = scope.value === 'selected' ? targets : serial ? [serial] : [];
        if (!all && !requested.length) {
            report('Choose at least one phone.');
            return;
        }
        const task = {
            targets: requested,
            all,
            message: field.value,
            share: share.checked,
            provider: provider.value,
            model: model.value,
            followUp,
        };
        if (task.provider === 'local' && !visionReady) {
            queued = task;
            provider.disabled = true;
            model.disabled = true;
            get('cancel-queued').hidden = false;
            status.textContent = 'Request queued. It will run when your local model is ready.';
            await checkVision();
            return;
        }
        await submit(task);
    }

    function decide(decision: boolean): void {
        if (current) void request('decide', { serial, id: current.id, decision }).then(poll).catch(report);
    }
    get<HTMLFormElement>('form').onsubmit = (event) => {
        event.preventDefault();
        void send(false);
    };
    get('follow').onclick = () => void send(true);
    get('approve').onclick = () => decide(true);
    get('skip').onclick = () => decide(false);
    get('close').onclick = () => panel.close();
    get('refresh').onclick = () => void refresh();
    get('stop').onclick = () => void request('stop', { serial }).then(poll).catch(report);
    get('stop-all').onclick = () => void request('stop', { all: true }).then(poll).catch(report);
    picker.onchange = () => selectDevice(picker.value);
    scope.options[1].disabled = !targets.length;
    panel.addEventListener(
        'close',
        () => {
            version++;
            window.clearTimeout(polling);
            window.clearTimeout(setupTimer);
            panel.remove();
            if (savedPanel === panel) savedPanel = undefined;
        },
        { once: true },
    );
    document.body.append(panel);
    panel.showModal();
    void checkVision();
    void refresh();
}
