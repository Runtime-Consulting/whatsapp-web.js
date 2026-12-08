/**
 * inject() e o re-inject do framenavigated, sem navegador: o Client é real,
 * mas a página é falsa e as funções que o inject() manda para ela rodam aqui
 * mesmo, contra um `window` simulado (módulos do WA Web com on/off/trigger no
 * estilo Backbone). Roda sem sessão do WhatsApp: `npx mocha tests/inject.js`.
 */
const { expect } = require('chai');
const Client = require('../src/Client');
const { Events } = require('../src/util/Constants');

class FakeEmitter {
    constructor(props = {}) {
        Object.assign(this, props);
        this.handlers = {};
    }
    on(event, fn) {
        (this.handlers[event] = this.handlers[event] || []).push(fn);
    }
    off(event, fn) {
        this.handlers[event] = (this.handlers[event] || []).filter(
            (h) => h !== fn,
        );
    }
    trigger(event, ...args) {
        for (const h of [...(this.handlers[event] || [])]) h(this, ...args);
    }
    count(event) {
        return (this.handlers[event] || []).length;
    }
}

/**
 * `window` da página. path '/login/' imita o app de login: sem Socket
 * (require devolve null) e com o estado do socket pelo BackendEventBus.
 */
function fakeWindow({
    path = '/',
    socketState = 'UNPAIRED',
    ref = 'ref-1',
    backendEventBus = true,
} = {}) {
    const loginPage = path.startsWith('/login');
    const Conn = new FakeEmitter({ ref });
    const Socket = loginPage
        ? null
        : new FakeEmitter({ state: socketState, hasSynced: false });
    const Cmd = new FakeEmitter();
    const bus = { hooks: [], refreshes: 0 };
    const BackendEventBus = {
        onSetSocketState: (fn) => {
            bus.hooks.push(fn);
        },
        triggerRefreshQR: () => {
            bus.refreshes += 1;
        },
    };
    const modules = {
        WAWebConnModel: { Conn },
        WAWebSocketModel: Socket ? { Socket } : null,
        WAWebCmd: { Cmd },
        WAWebBackendEventBus: backendEventBus ? { BackendEventBus } : null,
        WAWebSignalStoreApi: {
            waSignalStore: {
                getRegistrationInfo: async () => ({
                    identityKeyPair: { pubKey: 'identity' },
                }),
            },
        },
        WAWebUserPrefsInfoStore: {
            waNoiseInfo: {
                get: async () => ({ staticKeyPair: { pubKey: 'noise' } }),
            },
        },
        WABase64: { encodeB64: (v) => `b64(${v})` },
        WAWebUserPrefsMultiDevice: { getADVSecretKey: async () => 'adv' },
        WAWebCompanionRegClientUtils: { DEVICE_PLATFORM: 'Chrome' },
    };
    const win = {
        Debug: { VERSION: '2.3000.1' },
        location: { pathname: path },
        require: (name) => (name in modules ? modules[name] : null),
    };
    return { win, Conn, Socket, Cmd, bus };
}

/**
 * Página falsa: evaluate/waitForFunction executam a função recebida contra o
 * `window` global (instalado pelo teste). Uma espera cuja condição dá falso
 * lança na hora (a real ficaria esperando).
 */
function fakePage(win) {
    const calls = { waits: [], exposed: [] };
    const run = (fn, args) =>
        typeof fn === 'string'
            ? new Function(`return (${fn});`)()
            : fn(...args);
    const page = {
        evaluate: async (fn, ...args) => run(fn, args),
        waitForFunction: async (fn, opts, ...args) => {
            calls.waits.push(opts);
            if (opts && opts.signal && opts.signal.aborted) {
                throw opts.signal.reason;
            }
            const value = await run(fn, args);
            if (!value) {
                throw new Error('espera falsa: condição não satisfeita');
            }
            return { jsonValue: async () => value };
        },
        exposeFunction: async (name, fn) => {
            calls.exposed.push(name);
            win[name] = (...a) => fn(...a);
        },
    };
    return { page, calls };
}

function setup(fake) {
    globalThis.window = fake.win;
    const { page, calls } = fakePage(fake.win);
    const client = new Client({ authTimeoutMs: 1000 });
    client.pupPage = page;
    client.authStrategy = {
        onAuthenticationNeeded: async () => ({ failed: false }),
    };
    const qrs = [];
    const qrInfos = [];
    client.on('qr', (qr, info) => {
        qrs.push(qr);
        qrInfos.push(info);
    });
    return { client, calls, qrs, qrInfos };
}

/**
 * Client com o handler de framenavigated registrado na página falsa;
 * navigate() chama o handler como o Puppeteer faria numa navegação do frame
 * principal e devolve a promise dele (rejeitada = unhandledRejection lá).
 * listen=false: ninguém assina inject_failure (o whatsapp/ de hoje).
 */
function setupNavigation(fake, { graceMs = 0, listen = true } = {}) {
    const ctx = setup(fake);
    const { client } = ctx;
    client.options.injectFailureGraceMs = graceMs;
    client.pupBrowser = { isConnected: () => false };
    client.authStrategy.destroy = async () => {};
    const handlers = {};
    client.pupPage.on = (event, fn) => {
        handlers[event] = fn;
    };
    client._registerFramenavigatedHandler();
    const failures = [];
    if (listen) client.on(Events.INJECT_FAILURE, (err) => failures.push(err));
    const navigate = () =>
        handlers.framenavigated({
            parentFrame: () => null,
            url: () => 'https://web.whatsapp.com/',
        });
    return { ...ctx, failures, navigate };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('Client.inject() e o re-inject do framenavigated', function () {
    let warn;
    let warnings;

    beforeEach(function () {
        warn = console.warn;
        warnings = [];
        console.warn = (...a) => warnings.push(a.join(' '));
    });

    afterEach(function () {
        console.warn = warn;
        delete globalThis.window;
    });

    it('as duas esperas usam polling por intervalo, não raf (aba hidden não trava)', async function () {
        const { client, calls } = setup(
            fakeWindow({ socketState: 'CONNECTED' }),
        );
        await client.inject();
        expect(calls.waits).to.have.length(2);
        for (const opts of calls.waits) {
            expect(opts.polling).to.be.a('number');
            expect(opts.polling).to.be.within(100, 1000);
            expect(opts.signal).to.be.an.instanceOf(AbortSignal);
        }
    });

    it('raiz: não acumula change:ref nem reemite o mesmo QR', async function () {
        const fake = fakeWindow();
        const { client, qrs } = setup(fake);
        await client.inject();
        const hasSynced = fake.Socket.count('change:hasSynced');
        await client.inject();
        await client.inject();

        expect(fake.Conn.count('change:ref')).to.equal(1);
        expect(fake.Socket.count('change:hasSynced')).to.equal(hasSynced);
        expect(qrs).to.have.length(1);
        expect(qrs[0]).to.equal('ref-1,b64(noise),b64(identity),adv,Chrome');

        fake.Conn.trigger('change:ref', 'ref-2');
        expect(qrs).to.have.length(2);
        expect(qrs[1].split(',')[0]).to.equal('ref-2');

        // autenticou: o listener de QR sai
        fake.Socket.trigger('change:hasSynced');
        expect(fake.Conn.count('change:ref')).to.equal(0);
    });

    it('/login/: um onSetSocketState por documento, refresh do QR uma vez', async function () {
        const fake = fakeWindow({ path: '/login/' });
        const { client, qrs } = setup(fake);
        await client.inject();
        await client.inject();

        expect(fake.bus.hooks).to.have.length(1);
        expect(fake.Conn.count('change:ref')).to.equal(1);
        expect(qrs).to.have.length(1);

        fake.bus.hooks.forEach((fn) => fn('UNPAIRED_IDLE'));
        expect(fake.bus.refreshes).to.equal(1);
        fake.Conn.trigger('change:ref', 'ref-2');
        expect(qrs).to.have.length(2);
        expect(warnings).to.deep.equal([]);
    });

    it('evento qr diz se veio da /login/ (lá o QR não prova perfil sem pareamento)', async function () {
        const root = setup(fakeWindow());
        await root.client.inject();
        expect(root.qrInfos).to.deep.equal([{ loginPage: false }]);

        const login = setup(fakeWindow({ path: '/login/' }));
        await login.client.inject();
        expect(login.qrInfos).to.deep.equal([{ loginPage: true }]);
    });

    it('/login/ sem BackendEventBus: emite o QR, avisa e não derruba o inject', async function () {
        const fake = fakeWindow({ path: '/login/', backendEventBus: false });
        const { client, qrs } = setup(fake);
        await client.inject();

        expect(qrs).to.have.length(1);
        expect(fake.Conn.count('change:ref')).to.equal(1);
        expect(warnings.join('\n')).to.match(/will not be refreshed/);
    });

    it('raiz: QR expirado sem Cmd.refreshQR usa o triggerRefreshQR', async function () {
        const fake = fakeWindow();
        const { client } = setup(fake);
        await client.inject();

        fake.Socket.trigger('change:state', 'UNPAIRED_IDLE');
        await tick();
        expect(fake.bus.refreshes).to.equal(1);

        let cmdRefreshes = 0;
        fake.Cmd.refreshQR = () => {
            cmdRefreshes += 1;
        };
        fake.Socket.trigger('change:state', 'UNPAIRED_IDLE');
        await tick();
        expect(cmdRefreshes).to.equal(1);
        expect(fake.bus.refreshes).to.equal(1);
    });

    it('inject superado por um mais novo para em silêncio, sem registrar em dobro', async function () {
        const fake = fakeWindow();
        const { client, qrs } = setup(fake);
        const first = client.inject();
        const second = client.inject();
        await Promise.all([first, second]);

        expect(fake.Conn.count('change:ref')).to.equal(1);
        expect(qrs).to.have.length(1);
    });

    describe('handler de framenavigated', function () {
        it('com listener: inject que falha vira inject_failure com Error, sem rejeição solta (caso Invicta 08/12)', async function () {
            const fake = fakeWindow();
            delete fake.win.Debug; // window.Debug.VERSION nunca aparece
            const { navigate, failures } = setupNavigation(fake);
            let unhandled = null;
            const onUnhandled = (reason) => {
                unhandled = reason;
            };
            process.on('unhandledRejection', onUnhandled);
            try {
                await navigate();
                await tick();
            } finally {
                process.removeListener('unhandledRejection', onUnhandled);
            }

            expect(unhandled).to.equal(null);
            expect(failures).to.have.length(1);
            expect(failures[0]).to.be.an.instanceOf(Error);
            expect(failures[0].message).to.equal('auth timeout');
            expect(warnings.join(' | ')).to.match(
                /inject_failure: .*auth timeout/,
            );
        });

        it('sem listener de inject_failure: relança o erro original, como antes (whatsapp/ de hoje)', async function () {
            const fake = fakeWindow();
            delete fake.win.Debug;
            const { client, navigate } = setupNavigation(fake, {
                listen: false,
            });
            expect(client.listenerCount(Events.INJECT_FAILURE)).to.equal(0);

            let rejected = null;
            await navigate().catch((reason) => {
                rejected = reason;
            });
            // string, como o waitForFunction do inject() rejeita: o handler
            // de unhandledRejection do whatsapp/ lê reason.message || reason
            expect(rejected).to.equal('auth timeout');
            expect(warnings.join(' | ')).to.match(
                /inject_failure: .*auth timeout \(no listener: rethrown/,
            );
        });

        it('sem listener e com navegação mais nova: a falha superada não relança', async function () {
            const { client, navigate } = setupNavigation(fakeWindow(), {
                graceMs: 30,
                listen: false,
            });
            let injects = 0;
            client.inject = async () => {
                injects += 1;
                if (injects === 1) throw 'auth timeout';
            };
            const results = await Promise.allSettled([navigate(), navigate()]);

            expect(injects).to.equal(2);
            expect(results.map((r) => r.status)).to.deep.equal([
                'fulfilled',
                'fulfilled',
            ]);
            expect(warnings).to.deep.equal([]);
        });

        it('navegação mais nova durante a espera descarta a falha da anterior', async function () {
            const { client, navigate, failures } = setupNavigation(
                fakeWindow(),
                { graceMs: 30 },
            );
            let injects = 0;
            client.inject = async () => {
                injects += 1;
                if (injects === 1) {
                    throw new Error(
                        'Execution context was destroyed, most likely because of a navigation.',
                    );
                }
            };
            await Promise.all([navigate(), navigate()]);

            expect(injects).to.equal(2);
            expect(failures).to.deep.equal([]);
        });

        it('destroy() durante a espera descarta a falha', async function () {
            const { client, navigate, failures } = setupNavigation(
                fakeWindow(),
                { graceMs: 30 },
            );
            client.inject = async () => {
                throw 'auth timeout';
            };
            const pending = navigate();
            await client.destroy();
            await pending;

            expect(failures).to.deep.equal([]);
        });

        it('store já carregado e sem logout: não reinjeta (como antes)', async function () {
            const fake = fakeWindow();
            fake.win.WWebJS = {};
            const { client, navigate, failures } = setupNavigation(fake);
            let injects = 0;
            client.inject = async () => {
                injects += 1;
            };
            await navigate();

            expect(injects).to.equal(0);
            expect(failures).to.deep.equal([]);
        });
    });
});
