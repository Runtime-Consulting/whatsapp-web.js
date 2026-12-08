/**
 * inject() sem navegador: o Client é real, mas a página é falsa e as funções
 * que o inject() manda para ela rodam aqui mesmo, contra um `window` simulado
 * (módulos do WA Web com on/off/trigger no estilo Backbone). Roda sem sessão
 * do WhatsApp: `npx mocha tests/inject.js`.
 */
const { expect } = require('chai');
const Client = require('../src/Client');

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
    client.on('qr', (qr) => qrs.push(qr));
    return { client, calls, qrs };
}

describe('Client.inject()', function () {
    afterEach(function () {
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
});
