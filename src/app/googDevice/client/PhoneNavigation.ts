type DeviceStatus = { serial: string; running: boolean; review: boolean; reached: number; message: string };
type Proposal = { id: string; image: string; x: number; y: number };
type Status = { devices: DeviceStatus[]; proposal?: Proposal };

async function request<T>(action: string, data: object): Promise<T> {
    const response = await fetch('/phone-navigation/' + action, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Phone-Navigation': 'local' },
        body: JSON.stringify(data),
    });
    const result = await response.json();
    if (!response.ok) throw Error(result.error || 'Phone navigation is unavailable.');
    return result;
}

let savedPanel: HTMLDialogElement | undefined;

export function phoneNavigationButton(selected: () => string[]): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Phone navigation';
    button.onclick = () => showNavigation(selected());
    return button;
}

function showNavigation(targets: string[]): void {
    savedPanel?.close();
    const panel = document.createElement('dialog');
    savedPanel = panel;
    panel.setAttribute('aria-label', 'Phone navigation');
    panel.style.cssText = 'width:min(36rem,90vw);max-height:86vh;overflow:auto;padding:1.25rem;border-radius:8px;';
    panel.innerHTML = `
        <h2>Phone navigation</h2>
        <p>Open the starting web page on each phone.</p>
        <p data-role="selection"></p>
        <p><label>Find the next <select data-role="kind"><option value="page">Page</option><option value="article">Article</option></select></label></p>
        <p><label>Pages or articles to open <input data-role="count" type="number" min="1" placeholder="Until no next control"> </label></p>
        <p><label><input data-role="vision" type="checkbox"> Send screenshots to hosted Featherless to find missing controls</label></p>
        <p><label><input data-role="reveal" type="checkbox"> Tap visible text to reveal hidden controls</label></p>
        <p><button data-role="start" type="button">Start on selected phones</button>
            <button data-role="all" type="button">Start on all connected phones</button>
            <button data-role="stop-all" type="button">Stop all runs</button></p>
        <p data-role="message" role="status"></p>
        <ul data-role="devices" aria-label="Navigation results"></ul>
        <section data-role="review" hidden>
            <h3 data-role="review-title">Review the suggested tap</h3>
            <canvas data-role="frame" style="max-width:100%;max-height:45vh;width:auto;height:auto;" aria-label="Phone screenshot with the proposed tap marked"></canvas>
            <p><button type="button" data-decision="advance">Approve Next</button>
                <button type="button" data-decision="close">Approve Close</button>
                <button type="button" data-decision="skip">Skip this tap</button></p>
        </section>
        <button data-role="close" type="button">Close</button>
    `;
    const get = <T extends HTMLElement>(role: string): T => panel.querySelector('[data-role="' + role + '"]') as T;
    const field = get<HTMLInputElement>('count');
    const message = get('message');
    const frame = get<HTMLCanvasElement>('frame');
    const review = get('review');
    let serial = targets[0] || '';
    let current: Proposal | undefined;
    let version = 0;
    let polling = 0;
    let lastDevices = '';
    let starting = false;

    get('selection').textContent = targets.length
        ? 'Selected: ' + targets.join(', ')
        : 'No devices selected in the list.';
    get<HTMLButtonElement>('start').disabled = !targets.length;
    get<HTMLButtonElement>('close').onclick = () => panel.close();

    function report(error: unknown): void {
        message.textContent = error instanceof Error ? error.message : String(error);
    }

    function draw(proposal?: Proposal): void {
        current = proposal;
        frame.width = 0;
        review.hidden = true;
        if (!proposal) return;
        const phone = serial;
        const image = new Image();
        image.onload = () => {
            if (!panel.open || current !== proposal || serial !== phone) return;
            const ctx = frame.getContext('2d');
            if (!ctx) return;
            frame.width = image.width;
            frame.height = image.height;
            ctx.drawImage(image, 0, 0);
            ctx.beginPath();
            ctx.arc(
                (proposal.x * image.width) / 1000,
                (proposal.y * image.height) / 1000,
                Math.max(12, image.width / 30),
                0,
                2 * Math.PI,
            );
            ctx.strokeStyle = '#ff9300';
            ctx.lineWidth = Math.max(4, image.width / 100);
            ctx.stroke();
            get('review-title').textContent = 'Review the suggested tap on ' + phone;
            review.hidden = false;
        };
        image.src = proposal.image;
    }

    async function poll(): Promise<void> {
        const observed = ++version;
        window.clearTimeout(polling);
        if (!panel.open) return;
        try {
            const state = await request<Status>('status', { serial, known: current?.id });
            if (observed !== version || !panel.open) return;
            const devices = state.devices;
            const selected = devices.find((device) => device.serial === serial);
            if (state.proposal) draw(state.proposal);
            else if (!selected?.review && current) draw();
            const digest = JSON.stringify([serial, devices]);
            if (lastDevices !== digest) {
                lastDevices = digest;
                const list = get('devices');
                list.textContent = '';
                devices.forEach((device) => {
                    const row = document.createElement('li');
                    const focus = document.createElement('button');
                    focus.type = 'button';
                    focus.textContent = device.serial + (device.review ? ' · Tap needs review' : '');
                    focus.setAttribute('aria-pressed', String(device.serial === serial));
                    focus.onclick = () => {
                        serial = device.serial;
                        draw();
                        void poll();
                    };
                    const stop = document.createElement('button');
                    stop.type = 'button';
                    stop.textContent = 'Stop';
                    stop.disabled = !device.running;
                    stop.onclick = () => {
                        void request('stop', { serial: device.serial }).then(poll).catch(report);
                    };
                    row.append(
                        focus,
                        document.createTextNode(' ' + device.reached + ' verified · ' + device.message + ' '),
                        stop,
                    );
                    list.append(row);
                });
            }
            polling = window.setTimeout(() => void poll(), 900);
        } catch (error: unknown) {
            if (observed === version && panel.open) report(error);
        }
    }

    async function start(all: boolean): Promise<void> {
        if (starting || !field.reportValidity()) return;
        starting = true;
        try {
            const result = await request<{ started: string[] }>('start', {
                targets,
                all,
                count: field.value ? field.valueAsNumber : null,
                kind: get<HTMLSelectElement>('kind').value,
                reveal: get<HTMLInputElement>('reveal').checked,
                vision: get<HTMLInputElement>('vision').checked,
            });
            serial = result.started[0] || serial;
            draw();
            message.textContent = 'Started on ' + result.started.length + ' phone(s).';
            await poll();
        } catch (error: unknown) {
            report(error);
        } finally {
            starting = false;
        }
    }

    get('start').onclick = () => void start(false);
    get('all').onclick = () => void start(true);
    get('stop-all').onclick = () => void request('stop', { all: true }).then(poll).catch(report);
    panel.querySelectorAll<HTMLButtonElement>('button[data-decision]').forEach((button) => {
        button.onclick = () => {
            const proposal = current;
            if (!proposal) return;
            void request('decide', { serial, id: proposal.id, decision: button.dataset.decision })
                .then(poll)
                .catch(report);
        };
    });
    panel.addEventListener(
        'close',
        () => {
            version++;
            window.clearTimeout(polling);
            panel.remove();
            if (savedPanel === panel) savedPanel = undefined;
        },
        { once: true },
    );
    document.body.append(panel);
    panel.showModal();
    void poll();
}
