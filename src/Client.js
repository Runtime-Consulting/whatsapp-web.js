'use strict';

const EventEmitter = require('events');
const puppeteer = require('puppeteer');

const Util = require('./util/Util');
const InterfaceController = require('./util/InterfaceController');
const {
    WhatsWebURL,
    DefaultOptions,
    Events,
    WAState,
    MessageTypes,
} = require('./util/Constants');
const { LoadUtils } = require('./util/Injected/Utils');

const ChatFactory = require('./factories/ChatFactory');
const ContactFactory = require('./factories/ContactFactory');
const WebCacheFactory = require('./webCache/WebCacheFactory');
const {
    ClientInfo,
    Message,
    MessageMedia,
    Contact,
    Location,
    Poll,
    PollVote,
    GroupNotification,
    Label,
    Call,
    Buttons,
    List,
    Reaction,
    Broadcast,
    ScheduledEvent,
} = require('./structures');
const NoAuth = require('./authStrategies/NoAuth');
const { exposeFunctionIfAbsent } = require('./util/Puppeteer');

// Intervalo (ms) das esperas do inject(). O padrão do Puppeteer (raf) só
// reavalia a condição no requestAnimationFrame, que para (0 fps) com a aba em
// segundo plano: o Chrome do perfil reaberto restaura as abas da sessão
// anterior e a pages()[0] fica hidden. Com raf a espera só resolve se a
// condição já for verdadeira na 1ª avaliação, e o boot cai em "auth timeout"
// sem QR. setInterval continua rodando com a aba hidden.
const INJECT_POLLING_MS = 500;

/**
 * Starting point for interacting with the WhatsApp Web API
 * @extends {EventEmitter}
 * @param {object} options - Client options
 * @param {AuthStrategy} options.authStrategy - Determines how to save and restore sessions. If not set, NoAuth will be used.
 * @param {string} options.webVersion - The version of WhatsApp Web to use. Use options.webVersionCache to configure how the version is retrieved.
 * @param {object} options.webVersionCache - Determines how to retrieve the WhatsApp Web version. Defaults to a local cache (LocalWebCache) that falls back to latest if the requested version is not found.
 * @param {number} options.authTimeoutMs - Timeout for authentication selector in puppeteer
 * @param {function} options.evalOnNewDoc - function to eval on new doc
 * @param {object} options.puppeteer - Puppeteer launch options. View docs here: https://github.com/puppeteer/puppeteer/
 * @param {number} options.qrMaxRetries - How many times should the qrcode be refreshed before giving up
 * @param {number} options.takeoverOnConflict - If another whatsapp web session is detected (another browser), take over the session in the current browser
 * @param {number} options.takeoverTimeoutMs - How much time to wait before taking over the session
 * @param {string} options.userAgent - User agent to use in puppeteer
 * @param {string} options.ffmpegPath - Ffmpeg path to use when formatting videos to webp while sending stickers
 * @param {boolean} options.bypassCSP - Sets bypassing of page's Content-Security-Policy.
 * @param {string} options.deviceName - Sets the device name of a current linked device., i.e.: 'TEST'.
 * @param {string} options.browserName - Sets the browser name of a current linked device, i.e.: 'Firefox'.
 * @param {object} options.proxyAuthentication - Proxy Authentication object.
 *
 * @fires Client#qr
 * @fires Client#authenticated
 * @fires Client#auth_failure
 * @fires Client#inject_failure
 * @fires Client#ready
 * @fires Client#message
 * @fires Client#message_ack
 * @fires Client#message_create
 * @fires Client#message_revoke_me
 * @fires Client#message_revoke_everyone
 * @fires Client#message_ciphertext
 * @fires Client#message_edit
 * @fires Client#media_uploaded
 * @fires Client#group_join
 * @fires Client#group_leave
 * @fires Client#group_update
 * @fires Client#disconnected
 * @fires Client#change_state
 * @fires Client#contact_changed
 * @fires Client#group_admin_changed
 * @fires Client#group_membership_request
 * @fires Client#vote_update
 */
class Client extends EventEmitter {
    constructor(options = {}) {
        super();

        this.options = Util.mergeDefault(DefaultOptions, options);

        if (!this.options.authStrategy) {
            this.authStrategy = new NoAuth();
        } else {
            this.authStrategy = this.options.authStrategy;
        }

        this.authStrategy.setup(this);

        /**
         * @type {puppeteer.Browser}
         */
        this.pupBrowser = null;
        /**
         * @type {puppeteer.Page}
         */
        this.pupPage = null;

        this.currentIndexHtml = null;
        this.lastLoggedOut = false;

        Util.setFfmpegPath(this.options.ffmpegPath);
    }

    /**
     * Injection logic
     * Private function
     */
    async inject() {
        // Cancel any previous inject still running
        if (this._injectAbort) this._injectAbort.abort();
        const abort = new AbortController();
        this._injectAbort = abort;
        // Um inject mais novo (framenavigated) assume a página: este para no
        // passo seguinte (o catch devolve em silêncio) em vez de registrar QR
        // e listeners em paralelo com ele.
        const stopIfSuperseded = () => {
            if (abort.signal.aborted) throw abort.signal.reason;
        };

        try {
            const authTimeout = this.options.authTimeoutMs || 30000;
            await this.pupPage
                .waitForFunction('window.Debug?.VERSION != undefined', {
                    timeout: authTimeout,
                    polling: INJECT_POLLING_MS,
                    signal: abort.signal,
                })
                .catch((err) => {
                    if (abort.signal.aborted) throw err;
                    throw 'auth timeout';
                });
            if (abort.signal.aborted) return;
            await this.setDeviceName(
                this.options.deviceName,
                this.options.browserName,
            );
            const pairWithPhoneNumber = this.options.pairWithPhoneNumber;
            const version = await this.getWWebVersion();
            stopIfSuperseded();

            const needAuthHandle = await this.pupPage.waitForFunction(
                () => {
                    // Perfil sem sessão pode cair em /login/ (302 do servidor,
                    // sorteado e fixado pelo cookie wa_ul). Essa rota é um app
                    // de login à parte: nunca inicializa o WAWebSocketModel,
                    // mas tem o Conn.ref e as mesmas chaves do QR da raiz.
                    // Com sessão registrada a própria página volta para /, e
                    // o framenavigated reinjeta lá.
                    if (window.location.pathname.startsWith('/login')) {
                        if (!window.require?.('WAWebConnModel')?.Conn?.ref) {
                            return false;
                        }
                        return {
                            need: true,
                            state: 'LOGIN_PAGE',
                            loginPage: true,
                        };
                    }
                    const state =
                        window.require?.('WAWebSocketModel')?.Socket?.state;
                    if (
                        !state ||
                        state === 'OPENING' ||
                        state === 'UNLAUNCHED' ||
                        state === 'PAIRING'
                    ) {
                        return false;
                    }
                    return {
                        need: state === 'UNPAIRED' || state === 'UNPAIRED_IDLE',
                        state,
                    };
                },
                // signal: um inject novo (framenavigated) cancela esta espera
                // em vez de deixar duas correndo na página nova.
                {
                    timeout: authTimeout,
                    polling: INJECT_POLLING_MS,
                    signal: abort.signal,
                },
            );
            const needAuthentication = await needAuthHandle.jsonValue();
            stopIfSuperseded();
            const loginPage = needAuthentication.loginPage === true;

            if (needAuthentication.need) {
                const { failed, failureEventPayload, restart } =
                    await this.authStrategy.onAuthenticationNeeded();
                stopIfSuperseded();

                if (failed) {
                    /**
                     * Emitted when there has been an error while trying to restore an existing session
                     * @event Client#auth_failure
                     * @param {string} message
                     */
                    this.emit(
                        Events.AUTHENTICATION_FAILURE,
                        failureEventPayload,
                    );
                    await this.destroy();
                    if (restart) {
                        // session restore failed so try again but without session to force new authentication
                        return this.initialize();
                    }
                    return;
                }

                // Register qr/code events
                if (pairWithPhoneNumber.phoneNumber) {
                    this.requestPairingCode(
                        pairWithPhoneNumber.phoneNumber,
                        pairWithPhoneNumber.showNotification,
                        pairWithPhoneNumber.intervalMs,
                    );
                } else {
                    let qrRetries = 0;

                    this.on(Events.LOADING_SCREEN, () => {
                        qrRetries = 0;
                    });

                    await exposeFunctionIfAbsent(
                        this.pupPage,
                        'onQRChangedEvent',
                        async (qr, info) => {
                            /**
                             * Emitted when a QR code is received
                             * @event Client#qr
                             * @param {string} qr QR Code
                             * @param {object} info where the QR came from
                             * @param {boolean} info.loginPage true when WA Web
                             * served the separate /login/ page instead of the
                             * root. There a QR does not prove that the profile
                             * was never paired.
                             */
                            this.emit(Events.QR_RECEIVED, qr, {
                                loginPage: info?.loginPage === true,
                            });
                            if (this.options.qrMaxRetries > 0) {
                                qrRetries++;
                                if (qrRetries > this.options.qrMaxRetries) {
                                    this.emit(
                                        Events.DISCONNECTED,
                                        'Max qrcode retries reached',
                                    );
                                    await this.destroy();
                                }
                            }
                        },
                    );

                    stopIfSuperseded();

                    const qrSetup = await this.pupPage.evaluate(
                        async (loginPage) => {
                            const Conn = window.require('WAWebConnModel').Conn;
                            const registrationInfo = await window
                                .require('WAWebSignalStoreApi')
                                .waSignalStore.getRegistrationInfo();
                            const noiseKeyPair = await window
                                .require('WAWebUserPrefsInfoStore')
                                .waNoiseInfo.get();
                            const staticKeyB64 = window
                                .require('WABase64')
                                .encodeB64(noiseKeyPair.staticKeyPair.pubKey);
                            const identityKeyB64 = window
                                .require('WABase64')
                                .encodeB64(
                                    registrationInfo.identityKeyPair.pubKey,
                                );
                            const advSecretKey = await window
                                .require('WAWebUserPrefsMultiDevice')
                                .getADVSecretKey();
                            const platform = window.require(
                                'WAWebCompanionRegClientUtils',
                            ).DEVICE_PLATFORM;
                            const getQR = (ref) =>
                                ref +
                                ',' +
                                staticKeyB64 +
                                ',' +
                                identityKeyB64 +
                                ',' +
                                advSecretKey +
                                ',' +
                                platform;

                            // Um conjunto de listeners de QR por documento.
                            // O framenavigated dispara também em navegação
                            // dentro do documento (replaceState do WA Web na
                            // fase de QR) e o inject() roda de novo na mesma
                            // página: sem isto cada re-inject somava um
                            // change:ref (QR emitido em dobro) e, na /login/,
                            // um onSetSocketState (refresh do QR em dobro).
                            const prev = window.__wwebjsQrListeners;
                            if (prev) {
                                Conn.off('change:ref', prev.onRefChange);
                                if (prev.Socket) {
                                    prev.Socket.off(
                                        'change:hasSynced',
                                        prev.onHasSynced,
                                    );
                                }
                            }

                            // O re-inject não reemite o QR que já saiu: quem
                            // escuta 'qr' receberia o mesmo QR de novo (e ele
                            // contaria no qrMaxRetries).
                            const emitQR = (ref) => {
                                if (ref == null) return;
                                const qr = getQR(ref);
                                if (window.__wwebjsLastQR === qr) return;
                                window.__wwebjsLastQR = qr;
                                // A rota vai junto: na /login/ o QR não prova
                                // que o perfil nunca pareou (perfil pareado
                                // que caia lá e não consiga voltar para / pode
                                // mostrar QR; não testado com celular).
                                window.onQRChangedEvent(qr, {
                                    loginPage:
                                        window.location.pathname.startsWith(
                                            '/login',
                                        ),
                                });
                            };
                            const onRefChange = (_, ref) => emitQR(ref);
                            const listeners = {
                                onRefChange,
                                Socket: null,
                                onHasSynced: null,
                            };
                            window.__wwebjsQrListeners = listeners;

                            emitQR(Conn.ref); // initial qr
                            // future QR changes
                            Conn.on('change:ref', onRefChange);

                            if (loginPage) {
                                // /login/ não tem Socket nem Cmd.refreshQR: o
                                // estado do socket chega pelo BackendEventBus,
                                // com os mesmos nomes da raiz. Em UNPAIRED_IDLE
                                // o QR expirou e a página só mostra "recarregar
                                // QR"; refaz como o botão faz. Depois do
                                // pareamento a página navega para / e o
                                // listener morre junto. Liga uma vez por
                                // documento (o callback não depende do inject).
                                // Sem o módulo ou os métodos segue sem o
                                // refresh, em vez de derrubar o inject depois de
                                // já ter emitido o 1º QR.
                                if (window.__wwebjsLoginRefreshHooked) {
                                    return { refreshHook: true };
                                }
                                let BackendEventBus = null;
                                try {
                                    BackendEventBus = window.require?.(
                                        'WAWebBackendEventBus',
                                    )?.BackendEventBus;
                                } catch (ignoredError) {
                                    BackendEventBus = null;
                                }
                                if (
                                    typeof BackendEventBus?.onSetSocketState !==
                                        'function' ||
                                    typeof BackendEventBus?.triggerRefreshQR !==
                                        'function'
                                ) {
                                    return { refreshHook: false };
                                }
                                BackendEventBus.onSetSocketState((state) => {
                                    if (state === 'UNPAIRED_IDLE') {
                                        BackendEventBus.triggerRefreshQR?.();
                                    }
                                });
                                window.__wwebjsLoginRefreshHooked = true;
                                return { refreshHook: true };
                            }

                            // Remove QR listener once authentication succeeds
                            const Socket =
                                window.require('WAWebSocketModel').Socket;
                            const onHasSynced = () => {
                                Conn.off('change:ref', onRefChange);
                            };
                            Socket.on('change:hasSynced', onHasSynced);
                            listeners.Socket = Socket;
                            listeners.onHasSynced = onHasSynced;
                            return { refreshHook: true };
                        },
                        loginPage,
                    );
                    if (qrSetup && qrSetup.refreshHook === false) {
                        console.warn(
                            '[wwebjs] login page without BackendEventBus.onSetSocketState/triggerRefreshQR: the QR will not be refreshed after it expires',
                        );
                    }
                    stopIfSuperseded();
                }
            }

            await exposeFunctionIfAbsent(
                this.pupPage,
                'onAuthAppStateChangedEvent',
                async (state) => {
                    if (
                        state == 'UNPAIRED_IDLE' &&
                        !pairWithPhoneNumber.phoneNumber
                    ) {
                        // refresh qr code
                        const refreshed = await this.pupPage.evaluate(() => {
                            // Cmd.refreshQR sumiu do WA Web (2.3000.10549x);
                            // fica para versão antiga pinada. O botão
                            // "recarregar QR" da página usa o BackendEventBus.
                            const Cmd = window.require('WAWebCmd')?.Cmd;
                            if (typeof Cmd?.refreshQR === 'function') {
                                Cmd.refreshQR();
                                return true;
                            }
                            const BackendEventBus = window.require(
                                'WAWebBackendEventBus',
                            )?.BackendEventBus;
                            if (
                                typeof BackendEventBus?.triggerRefreshQR ===
                                'function'
                            ) {
                                BackendEventBus.triggerRefreshQR();
                                return true;
                            }
                            return false;
                        });
                        if (!refreshed) {
                            console.warn(
                                '[wwebjs] QR expired and neither Cmd.refreshQR nor BackendEventBus.triggerRefreshQR exists: the QR will not be refreshed',
                            );
                        }
                    }
                },
            );

            await exposeFunctionIfAbsent(
                this.pupPage,
                'onAppStateHasSyncedEvent',
                async () => {
                    await this._onAppStateHasSynced(version);
                },
            );
            let lastPercent = null;
            await exposeFunctionIfAbsent(
                this.pupPage,
                'onOfflineProgressUpdateEvent',
                async (percent) => {
                    if (lastPercent !== percent) {
                        lastPercent = percent;
                        this.emit(Events.LOADING_SCREEN, percent, 'WhatsApp'); // Message is hardcoded as "WhatsApp" for now
                    }
                },
            );
            await exposeFunctionIfAbsent(
                this.pupPage,
                'onLogoutEvent',
                async () => {
                    this.lastLoggedOut = true;
                    await this.pupPage
                        .waitForNavigation({ waitUntil: 'load', timeout: 5000 })
                        .catch((_) => _);
                },
            );
            stopIfSuperseded();
            await this.pupPage.evaluate(() => {
                // null em /login/: lá só valem os listeners do Cmd
                const Socket = window.require('WAWebSocketModel')?.Socket;
                const Cmd = window.require('WAWebCmd').Cmd;

                const socketListeners = !Socket
                    ? []
                    : [
                          [
                              Socket,
                              'change:state',
                              (_AppState, state) => {
                                  window.onAuthAppStateChangedEvent(state);
                              },
                          ],
                          [
                              Socket,
                              'change:hasSynced',
                              () => {
                                  window.onAppStateHasSyncedEvent();
                              },
                          ],
                      ];
                const listeners = [
                    ...socketListeners,
                    [
                        Cmd,
                        'offline_progress_update_from_bridge',
                        () => {
                            window.onOfflineProgressUpdateEvent(
                                window
                                    .require('WAWebOfflineHandler')
                                    .OfflineMessageHandler.getOfflineDeliveryProgress(),
                            );
                        },
                    ],
                    [
                        Cmd,
                        'logout',
                        async () => {
                            await window.onLogoutEvent();
                        },
                    ],
                    [
                        Cmd,
                        'logout_from_bridge',
                        async () => {
                            await window.onLogoutEvent();
                        },
                    ],
                ];

                // Clean up old listeners to prevent accumulation on re-inject
                if (window._wwjsListeners) {
                    for (const [obj, event, handler] of window._wwjsListeners) {
                        obj.off(event, handler);
                    }
                }

                for (const [obj, event, handler] of listeners) {
                    obj.on(event, handler);
                }
                window._wwjsListeners = listeners;

                // Atomic hasSynced check in the same synchronous block as listener registration.
                // If hasSynced is already true, Backbone won't fire change:hasSynced (no transition).
                // If hasSynced is false, the listener above will catch the future transition.
                const storeInjected = window.__wwebjsAttached === true;
                if (Socket?.hasSynced === true && !storeInjected) {
                    window.onAppStateHasSyncedEvent();
                }
            });
        } catch (err) {
            if (abort.signal.aborted) return; // superseded by newer inject
            throw err;
        } finally {
            if (this._injectAbort === abort) {
                this._injectAbort = null;
            }
        }
    }

    /**
     * Sets up events and requirements, kicks off authentication request
     */
    async initialize() {
        let /**
             * @type {puppeteer.Browser}
             */
            browser,
            /**
             * @type {puppeteer.Page}
             */
            page;

        browser = null;
        page = null;

        await this.authStrategy.beforeBrowserInitialized();

        const puppeteerOpts = this.options.puppeteer;
        if (
            puppeteerOpts &&
            (puppeteerOpts.browserWSEndpoint || puppeteerOpts.browserURL)
        ) {
            browser = await puppeteer.connect(puppeteerOpts);
            page = await browser.newPage();
        } else {
            const browserArgs = [...(puppeteerOpts.args || [])];
            if (
                this.options.userAgent !== false &&
                !browserArgs.find((arg) => arg.includes('--user-agent'))
            ) {
                browserArgs.push(`--user-agent=${this.options.userAgent}`);
            }
            // navigator.webdriver fix
            browserArgs.push('--disable-blink-features=AutomationControlled');

            browser = await puppeteer.launch({
                ...puppeteerOpts,
                args: browserArgs,
            });
            page = (await browser.pages())[0];
        }

        if (this.options.proxyAuthentication !== undefined) {
            await page.authenticate(this.options.proxyAuthentication);
        }
        if (this.options.userAgent !== false) {
            await page.setUserAgent(this.options.userAgent);
        }
        if (this.options.bypassCSP) await page.setBypassCSP(true);

        this.pupBrowser = browser;
        this.pupPage = page;

        await this.authStrategy.afterBrowserInitialized();
        await this.initWebVersionCache();

        if (this.options.evalOnNewDoc !== undefined) {
            await page.evaluateOnNewDocument(this.options.evalOnNewDoc);
        }

        await page.goto(WhatsWebURL, {
            waitUntil: 'load',
            timeout: 0,
            referer: 'https://whatsapp.com/',
        });

        // Register framenavigated BEFORE inject so that if navigation
        // interrupts inject, the handler triggers a fresh inject.
        this._registerFramenavigatedHandler();

        await this.inject();
    }

    _registerFramenavigatedHandler() {
        if (this._framenavigatedRegistered) return;
        this._framenavigatedRegistered = true;

        this.pupPage.on('framenavigated', async (frame) => {
            if (frame.parentFrame() !== null) return;
            // Cada navegação do frame principal invalida a falha pendente das
            // anteriores: o handler da mais nova é que reinjeta.
            const navSeq = (this._framenavigatedSeq =
                (this._framenavigatedSeq || 0) + 1);

            try {
                const isLogout =
                    frame.url().includes('post_logout=1') || this.lastLoggedOut;

                if (isLogout) {
                    this.emit(Events.DISCONNECTED, 'LOGOUT');
                    await this.authStrategy.logout();
                    await this.authStrategy.beforeBrowserInitialized();
                    await this.authStrategy.afterBrowserInitialized();
                    this.lastLoggedOut = false;
                }

                const storeAvailable = await this.pupPage.evaluate(() => {
                    return typeof window.WWebJS !== 'undefined';
                });

                if (!isLogout && storeAvailable) return;

                await this.inject();
            } catch (err) {
                // Listener de evento: a rejeição daqui vira unhandledRejection.
                // Com listener de inject_failure a falha vai para ele; sem
                // listener relança o erro original, como antes deste evento
                // existir: é o sinal que quem usa a lib trata hoje (o
                // whatsapp/ reinicia em READY e falha o init antes dele).
                if (await this._reportInjectFailure(err, navSeq)) throw err;
            }
        });
    }

    /**
     * Falha do inject() disparado pelo framenavigated (ou do caminho até
     * ele). Pode vir antes do ready (Invicta, 08/12/26: o inject novo abortou
     * o do initialize(), que resolveu sem QR, e o "auth timeout" 120 s depois
     * virou unhandledRejection com o processo mudo) ou depois dele (o WA Web
     * recarrega uma sessão no ar e o documento novo fica sem o wwebjs: sem
     * eventos de mensagem nem de desconexão). Nos dois casos a página atual
     * ficou sem o tratamento da lib; quem decide a reação é quem a usa.
     *
     * Com listener de inject_failure: emite o evento com um Error. Sem
     * listener: devolve true e o handler relança o erro original (vira
     * unhandledRejection, como antes deste evento existir), para não tirar
     * de quem ainda não assina o evento o único sinal que ele tinha.
     *
     * Navegação seguida: o erro de contexto destruído chega antes do
     * framenavigated da navegação que o causou. Por isso espera um pouco
     * (injectFailureGraceMs, padrão 1 s) e descarta a falha se veio
     * navegação mais nova (o handler dela assume o inject) ou se o client
     * foi destruído.
     *
     * @param {*} err erro do inject() ("auth timeout" vem como string)
     * @param {number} navSeq navegação que disparou este inject
     * @returns {Promise<boolean>} true = ninguém assina inject_failure: o
     * chamador relança err
     * @private
     */
    async _reportInjectFailure(err, navSeq) {
        const graceMs =
            this.options.injectFailureGraceMs >= 0
                ? this.options.injectFailureGraceMs
                : 1000;
        await new Promise((resolve) => setTimeout(resolve, graceMs));
        if (navSeq !== this._framenavigatedSeq) return false;

        let error;
        try {
            error =
                err instanceof Error
                    ? err
                    : new Error(String((err && err.message) || err));
        } catch (ignoredError) {
            error = new Error('inject failed');
        }
        const unclaimed = this.listenerCount(Events.INJECT_FAILURE) === 0;
        console.warn(
            `[wwebjs] ${Events.INJECT_FAILURE}: inject after page navigation failed: ${error.message}${unclaimed ? ' (no listener: rethrown as unhandled rejection)' : ''}`,
        );
        if (unclaimed) return true;

        /**
         * Emitted when the inject() started by a page navigation
         * (framenavigated) fails and no newer navigation took over. It can
         * come before ready (boot stuck waiting for WA Web or the QR) or after
         * it (WA Web reloaded a live session). Either way the current page is
         * left without the library's QR/auth/ready handling and stops
         * delivering events until the client is restarted. The inject()
         * awaited by initialize() does not emit this event: its failure still
         * rejects initialize(). Without any listener for this event the error
         * is rethrown from the navigation handler (an unhandled rejection), as
         * before this event existed.
         * @event Client#inject_failure
         * @param {Error} error the inject error ("auth timeout" when
         * window.Debug.VERSION never showed up)
         */
        this.emit(Events.INJECT_FAILURE, error);
        return false;
    }

    /**
     * Request authentication via pairing code instead of QR code
     * @param {string} phoneNumber - Phone number in international, symbol-free format (e.g. 12025550108 for US, 551155501234 for Brazil)
     * @param {boolean} [showNotification = true] - Show notification to pair on phone number
     * @param {number} [intervalMs = 180000] - The interval in milliseconds on how frequent to generate pairing code (WhatsApp default to 3 minutes)
     * @returns {Promise<string>} - Returns a pairing code in format "ABCDEFGH"
     */
    async requestPairingCode(
        phoneNumber,
        showNotification = true,
        intervalMs = 180000,
    ) {
        await exposeFunctionIfAbsent(
            this.pupPage,
            'onCodeReceivedEvent',
            async (code) => {
                this.emit(Events.CODE_RECEIVED, code);
                return code;
            },
        );
        return await this.pupPage.evaluate(
            async (phoneNumber, showNotification, intervalMs) => {
                const getCode = async () => {
                    window
                        .require('WAWebAltDeviceLinkingApi')
                        .setPairingType('ALT_DEVICE_LINKING');
                    await window
                        .require('WAWebAltDeviceLinkingApi')
                        .initializeAltDeviceLinking();
                    return window
                        .require('WAWebAltDeviceLinkingApi')
                        .startAltLinkingFlow(phoneNumber, showNotification);
                };
                if (window.codeInterval) {
                    clearInterval(window.codeInterval); // remove existing interval
                }
                window.codeInterval = setInterval(async () => {
                    const state =
                        window.require('WAWebSocketModel').Socket.state;
                    if (state != 'UNPAIRED' && state != 'UNPAIRED_IDLE') {
                        clearInterval(window.codeInterval);
                        return;
                    }
                    window.onCodeReceivedEvent(await getCode());
                }, intervalMs);
                return window.onCodeReceivedEvent(await getCode());
            },
            phoneNumber,
            showNotification,
            intervalMs,
        );
    }

    /**
     * Cancels an active pairing code session and returns to QR code mode
     */
    async cancelPairingCode() {
        await this.pupPage.evaluate(async () => {
            if (window.codeInterval) {
                clearInterval(window.codeInterval);
                window.codeInterval = undefined;
            }
            window.require('WAWebLaunchSocketUtils').refreshQR();
            await window
                .require('WAWebAltDeviceLinkingApi')
                .initializeQRLinking();
        });
    }

    /**
     * Chamado pela página a cada mudança de Socket.hasSynced (um listener
     * Backbone, sem await do lado da página). Antes, qualquer erro aqui morria
     * dentro da página: sem log, sem nova tentativa, e o READY nunca chegava.
     *
     * Uma execução por vez: uma chamada que chega durante outra fica pendente
     * e roda no fim (o Backbone só dispara em mudança de valor; descartar
     * perderia o evento).
     *
     * @param {string} version versão do WA Web (para o cache local)
     * @private
     */
    async _onAppStateHasSynced(version) {
        if (this._readyInFlight) {
            this._readyPending = true;
            return;
        }
        this._readyInFlight = true;
        try {
            const authEventPayload =
                await this.authStrategy.getAuthEventPayload();
            /**
             * Emitted when authentication is successful
             * @event Client#authenticated
             */
            this.emit(Events.AUTHENTICATED, authEventPayload);

            await this._injectUtilsAndEmitReady(version);
        } catch (err) {
            const info =
                err && err.readyInfo
                    ? err.readyInfo
                    : {
                          step: 'authenticated',
                          attempt: 1,
                          attempts: 1,
                          error: String((err && err.message) || err),
                      };
            this._reportReady(Events.READY_FAILED, info);
        } finally {
            this._readyInFlight = false;
            if (this._readyPending) {
                this._readyPending = false;
                if (!this._pageGone()) {
                    setTimeout(() => {
                        this._onAppStateHasSynced(version).catch(() => {});
                    }, 0);
                }
            }
        }
    }

    /**
     * Injeta os utilitários do wwebjs na página e emite READY, com novas
     * tentativas para os passos que podem ser repetidos com segurança.
     *
     * Medido em produção (nov/2026): de vez em quando o boot autentica e o
     * READY nunca chega, sem nenhum erro no log; a tentativa seguinte, num
     * processo novo, sobe em segundos. Agora cada passo tem prazo, o passo
     * que falhou é reportado (`ready_retry` / `ready_failed` + console.warn)
     * e é repetido na mesma página antes de desistir.
     *
     * - "Montado" = `window.__wwebjsAttached` (listeners ligados), não só
     *   `window.WWebJS`: depois de uma falha, a página não é tratada como
     *   pronta pela metade.
     * - `attachEventListeners` pode ser repetido: o registro das funções
     *   ignora as que já existem (e refaz a que ficou pela metade no
     *   Puppeteer) e o bloco que liga os listeners na página só roda uma vez
     *   por documento (`__wwebjsListenersRegistered`).
     * - Se a página recarregar no meio, a execução é abandonada: o
     *   framenavigated → inject() cuida do documento novo.
     *
     * @param {string} version versão do WA Web (para o cache local)
     * @returns {Promise<boolean>} true se emitiu READY, false se abandonou
     * @private
     */
    async _injectUtilsAndEmitReady(version) {
        const opt = this.options;
        const attempts =
            Number.isInteger(opt.readyInjectAttempts) &&
            opt.readyInjectAttempts > 0
                ? opt.readyInjectAttempts
                : 4;
        const delays =
            Array.isArray(opt.readyRetryDelaysMs) &&
            opt.readyRetryDelaysMs.length > 0
                ? opt.readyRetryDelaysMs
                : [2000, 5000, 10000];
        const stepTimeout =
            opt.readyStepTimeoutMs > 0 ? opt.readyStepTimeoutMs : 20000;

        let docId = null;
        let persisted = false;
        let utilsLoaded = false;
        let infoLoaded = false;

        for (let attempt = 1; ; attempt++) {
            let step = 'check_injected';
            try {
                const state = await this._withStepTimeout(
                    step,
                    this.pupPage.evaluate(() => ({
                        doc: performance.timeOrigin,
                        attached: window.__wwebjsAttached === true,
                        utils: typeof window.WWebJS !== 'undefined',
                    })),
                    stepTimeout,
                );
                if (docId === null) {
                    docId = state.doc;
                } else if (state.doc !== docId) {
                    console.warn(
                        '[wwebjs] ready: a página recarregou no meio; o inject() da página nova assume',
                    );
                    return false;
                }

                if (!state.attached) {
                    if (
                        !persisted &&
                        opt.webVersionCache &&
                        opt.webVersionCache.type === 'local' &&
                        this.currentIndexHtml
                    ) {
                        // O cache é opcional: falha aqui (disco cheio,
                        // permissão) não pode impedir o READY.
                        persisted = true;
                        try {
                            const { type: webCacheType, ...webCacheOptions } =
                                opt.webVersionCache;
                            const webCache = WebCacheFactory.createWebCache(
                                webCacheType,
                                webCacheOptions,
                            );
                            await webCache.persist(
                                this.currentIndexHtml,
                                version,
                            );
                        } catch (cacheErr) {
                            console.warn(
                                `[wwebjs] ready: falha ao gravar o cache da versão (segue sem): ${(cacheErr && cacheErr.message) || cacheErr}`,
                            );
                        }
                    }

                    if (!utilsLoaded || !state.utils) {
                        // Load util functions (serializers, helper functions)
                        step = 'load_utils';
                        await this._withStepTimeout(
                            step,
                            this.pupPage.evaluate(LoadUtils),
                            stepTimeout,
                        );
                        step = 'wait_utils';
                        await this.pupPage.waitForFunction(
                            'typeof window.WWebJS !== "undefined"',
                            { timeout: stepTimeout },
                        );
                        utilsLoaded = true;
                    }

                    if (!infoLoaded) {
                        step = 'client_info';
                        const rawInfo = await this._withStepTimeout(
                            step,
                            this.pupPage.evaluate(() => {
                                return {
                                    ...window
                                        .require('WAWebConnModel')
                                        .Conn.serialize(),
                                    wid:
                                        window
                                            .require('WAWebUserPrefsMeUser')
                                            .getMaybeMePnUser() ||
                                        window
                                            .require('WAWebUserPrefsMeUser')
                                            .getMaybeMeLidUser(),
                                };
                            }),
                            stepTimeout,
                        );
                        /**
                         * Current connection information
                         * @type {ClientInfo}
                         */
                        this.info = new ClientInfo(this, rawInfo);
                        this.interface = new InterfaceController(this);
                        infoLoaded = true;
                    }

                    // Repetível: ver attachEventListeners e exposeFunctionIfAbsent.
                    step = 'attach_listeners';
                    await this._withStepTimeout(
                        step,
                        this.attachEventListeners(),
                        stepTimeout * 2,
                    );
                    await this._withStepTimeout(
                        step,
                        this.pupPage.evaluate(() => {
                            window.__wwebjsAttached = true;
                        }),
                        stepTimeout,
                    );
                }
                break;
            } catch (err) {
                const info = {
                    step,
                    attempt,
                    attempts,
                    error: String((err && err.message) || err),
                };
                // "Target closed" no Runtime.addBinding vem de um frame
                // secundário que sumiu enquanto o Puppeteer registrava a
                // função em todos os frames (Tecelar, 23/11): a página
                // principal segue igual e a tentativa seguinte resolve. Se a
                // página principal foi trocada de verdade, a checagem de
                // documento da próxima tentativa abandona.
                if (
                    (err && err.readyFinal) ||
                    attempt >= attempts ||
                    this._pageGone()
                ) {
                    const final =
                        err instanceof Error ? err : new Error(info.error);
                    final.readyInfo = info;
                    throw final;
                }
                this._reportReady(Events.READY_RETRY, info);
                const delay = delays[Math.min(attempt - 1, delays.length - 1)];
                await new Promise((resolve) => setTimeout(resolve, delay));
                if (this._pageGone()) return false;
            }
        }

        // Fora do loop: um listener de 'ready' que lance erro não pode virar
        // nova tentativa nem ready_failed.
        try {
            /**
             * Emitted when the client has initialized and is ready to receive messages.
             * @event Client#ready
             */
            this.emit(Events.READY);
        } catch (listenerErr) {
            console.warn(
                `[wwebjs] um listener de 'ready' lançou erro: ${(listenerErr && listenerErr.message) || listenerErr}`,
            );
        }
        this.authStrategy.afterAuthReady();
        return true;
    }

    /**
     * Espera uma promise por no máximo `ms`; estoura com o nome do passo. A
     * promise original fica com catch (pode rejeitar depois do prazo, no
     * protocolTimeout do Puppeteer) para não virar unhandled rejection.
     * @private
     */
    _withStepTimeout(step, promise, ms) {
        const guarded = Promise.resolve(promise);
        guarded.catch(() => {});
        let timer;
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(
                () => reject(new Error(`passo ${step} passou de ${ms} ms`)),
                ms,
            );
        });
        return Promise.race([guarded, timeout]).finally(() =>
            clearTimeout(timer),
        );
    }

    /**
     * Página fechada ou browser desconectado.
     * @private
     */
    _pageGone() {
        const page = this.pupPage;
        if (!page) return true;
        if (typeof page.isClosed === 'function' && page.isClosed()) return true;
        const browser = this.pupBrowser;
        if (
            browser &&
            typeof browser.isConnected === 'function' &&
            !browser.isConnected()
        ) {
            return true;
        }
        return false;
    }

    /**
     * Reporta problema no caminho até o READY: evento para quem usa a lib e
     * console.warn para ficar no log do processo mesmo sem listener.
     * @private
     */
    _reportReady(event, info) {
        try {
            console.warn(
                `[wwebjs] ${event}: passo=${info.step} tentativa=${info.attempt}/${info.attempts || 1} erro=${info.error}`,
            );
            this.emit(event, info);
        } catch (ignoredError) {
            // reportar nunca pode derrubar o boot
        }
    }

    /**
     * Attach event listeners to WA Web
     * Private function
     * @property {boolean} reinject is this a reinject?
     */
    async attachEventListeners() {
        await exposeFunctionIfAbsent(
            this.pupPage,
            'onAddMessageEvent',
            (msg) => {
                if (msg.type === 'gp2') {
                    const notification = new GroupNotification(this, msg);
                    if (
                        ['add', 'invite', 'linked_group_join'].includes(
                            msg.subtype,
                        )
                    ) {
                        /**
                         * Emitted when a user joins the chat via invite link or is added by an admin.
                         * @event Client#group_join
                         * @param {GroupNotification} notification GroupNotification with more information about the action
                         */
                        this.emit(Events.GROUP_JOIN, notification);
                    } else if (
                        msg.subtype === 'remove' ||
                        msg.subtype === 'leave'
                    ) {
                        /**
                         * Emitted when a user leaves the chat or is removed by an admin.
                         * @event Client#group_leave
                         * @param {GroupNotification} notification GroupNotification with more information about the action
                         */
                        this.emit(Events.GROUP_LEAVE, notification);
                    } else if (
                        msg.subtype === 'promote' ||
                        msg.subtype === 'demote'
                    ) {
                        /**
                         * Emitted when a current user is promoted to an admin or demoted to a regular user.
                         * @event Client#group_admin_changed
                         * @param {GroupNotification} notification GroupNotification with more information about the action
                         */
                        this.emit(Events.GROUP_ADMIN_CHANGED, notification);
                    } else if (msg.subtype === 'membership_approval_request') {
                        /**
                         * Emitted when some user requested to join the group
                         * that has the membership approval mode turned on
                         * @event Client#group_membership_request
                         * @param {GroupNotification} notification GroupNotification with more information about the action
                         * @param {string} notification.chatId The group ID the request was made for
                         * @param {string} notification.author The user ID that made a request
                         * @param {number} notification.timestamp The timestamp the request was made at
                         */
                        this.emit(
                            Events.GROUP_MEMBERSHIP_REQUEST,
                            notification,
                        );
                    } else {
                        /**
                         * Emitted when group settings are updated, such as subject, description or picture.
                         * @event Client#group_update
                         * @param {GroupNotification} notification GroupNotification with more information about the action
                         */
                        this.emit(Events.GROUP_UPDATE, notification);
                    }
                    return;
                }

                const message = new Message(this, msg);

                /**
                 * Emitted when a new message is created, which may include the current user's own messages.
                 * @event Client#message_create
                 * @param {Message} message The message that was created
                 */
                this.emit(Events.MESSAGE_CREATE, message);

                if (msg.id.fromMe) return;

                /**
                 * Emitted when a new message is received.
                 * @event Client#message
                 * @param {Message} message The message that was received
                 */
                this.emit(Events.MESSAGE_RECEIVED, message);
            },
        );

        let last_message;

        await exposeFunctionIfAbsent(
            this.pupPage,
            'onChangeMessageTypeEvent',
            (msg) => {
                if (msg.type === 'revoked') {
                    const message = new Message(this, msg);
                    let revoked_msg;
                    if (last_message && msg.id.id === last_message.id.id) {
                        revoked_msg = new Message(this, last_message);

                        if (message.protocolMessageKey)
                            revoked_msg.id = { ...message.protocolMessageKey };
                    }

                    /**
                     * Emitted when a message is deleted for everyone in the chat.
                     * @event Client#message_revoke_everyone
                     * @param {Message} message The message that was revoked, in its current state. It will not contain the original message's data.
                     * @param {?Message} revoked_msg The message that was revoked, before it was revoked. It will contain the message's original data.
                     * Note that due to the way this data is captured, it may be possible that this param will be undefined.
                     */
                    this.emit(
                        Events.MESSAGE_REVOKED_EVERYONE,
                        message,
                        revoked_msg,
                    );
                }
            },
        );

        await exposeFunctionIfAbsent(
            this.pupPage,
            'onChangeMessageEvent',
            (msg) => {
                if (msg.type !== 'revoked') {
                    last_message = msg;
                }

                /**
                 * The event notification that is received when one of
                 * the group participants changes their phone number.
                 */
                const isParticipant =
                    msg.type === 'gp2' && msg.subtype === 'modify';

                /**
                 * The event notification that is received when one of
                 * the contacts changes their phone number.
                 */
                const isContact =
                    msg.type === 'notification_template' &&
                    msg.subtype === 'change_number';

                if (isParticipant || isContact) {
                    /** @type {GroupNotification} object does not provide enough information about this event, so a @type {Message} object is used. */
                    const message = new Message(this, msg);

                    const newId = isParticipant ? msg.recipients[0] : msg.to;
                    const oldId = isParticipant
                        ? msg.author
                        : msg.templateParams.find((id) => id !== newId);

                    /**
                     * Emitted when a contact or a group participant changes their phone number.
                     * @event Client#contact_changed
                     * @param {Message} message Message with more information about the event.
                     * @param {String} oldId The user's id (an old one) who changed their phone number
                     * and who triggered the notification.
                     * @param {String} newId The user's new id after the change.
                     * @param {Boolean} isContact Indicates if a contact or a group participant changed their phone number.
                     */
                    this.emit(
                        Events.CONTACT_CHANGED,
                        message,
                        oldId,
                        newId,
                        isContact,
                    );
                }
            },
        );

        await exposeFunctionIfAbsent(
            this.pupPage,
            'onRemoveMessageEvent',
            (msg) => {
                if (!msg.isNewMsg) return;

                const message = new Message(this, msg);

                /**
                 * Emitted when a message is deleted by the current user.
                 * @event Client#message_revoke_me
                 * @param {Message} message The message that was revoked
                 */
                this.emit(Events.MESSAGE_REVOKED_ME, message);
            },
        );

        await exposeFunctionIfAbsent(
            this.pupPage,
            'onMessageAckEvent',
            (msg, ack) => {
                const message = new Message(this, msg);

                /**
                 * Emitted when an ack event occurrs on message type.
                 * @event Client#message_ack
                 * @param {Message} message The message that was affected
                 * @param {MessageAck} ack The new ACK value
                 */
                this.emit(Events.MESSAGE_ACK, message, ack);
            },
        );

        await exposeFunctionIfAbsent(
            this.pupPage,
            'onChatUnreadCountEvent',
            async (data) => {
                const chat = await this.getChatById(data.id);

                /**
                 * Emitted when the chat unread count changes
                 */
                this.emit(Events.UNREAD_COUNT, chat);
            },
        );

        await exposeFunctionIfAbsent(
            this.pupPage,
            'onMessageMediaUploadedEvent',
            (msg) => {
                const message = new Message(this, msg);

                /**
                 * Emitted when media has been uploaded for a message sent by the client.
                 * @event Client#media_uploaded
                 * @param {Message} message The message with media that was uploaded
                 */
                this.emit(Events.MEDIA_UPLOADED, message);
            },
        );

        await exposeFunctionIfAbsent(
            this.pupPage,
            'onAppStateChangedEvent',
            async (state) => {
                /**
                 * Emitted when the connection state changes
                 * @event Client#change_state
                 * @param {WAState} state the new connection state
                 */
                this.emit(Events.STATE_CHANGED, state);

                const ACCEPTED_STATES = [
                    WAState.CONNECTED,
                    WAState.OPENING,
                    WAState.PAIRING,
                    WAState.TIMEOUT,
                ];

                if (this.options.takeoverOnConflict) {
                    ACCEPTED_STATES.push(WAState.CONFLICT);

                    if (state === WAState.CONFLICT) {
                        setTimeout(() => {
                            this.pupPage.evaluate(() =>
                                window
                                    .require('WAWebSocketModel')
                                    .Socket.takeover(),
                            );
                        }, this.options.takeoverTimeoutMs);
                    }
                }

                if (!ACCEPTED_STATES.includes(state)) {
                    /**
                     * Emitted when the client has been disconnected
                     * @event Client#disconnected
                     * @param {WAState|"LOGOUT"} reason reason that caused the disconnect
                     */
                    await this.authStrategy.disconnect();
                    this.emit(Events.DISCONNECTED, state);
                    this.destroy();
                }
            },
        );

        await exposeFunctionIfAbsent(
            this.pupPage,
            'onBatteryStateChangedEvent',
            (state) => {
                const { battery, plugged } = state;

                if (battery === undefined) return;

                /**
                 * Emitted when the battery percentage for the attached device changes. Will not be sent if using multi-device.
                 * @event Client#change_battery
                 * @param {object} batteryInfo
                 * @param {number} batteryInfo.battery - The current battery percentage
                 * @param {boolean} batteryInfo.plugged - Indicates if the phone is plugged in (true) or not (false)
                 * @deprecated
                 */
                this.emit(Events.BATTERY_CHANGED, { battery, plugged });
            },
        );

        await exposeFunctionIfAbsent(this.pupPage, 'onIncomingCall', (call) => {
            /**
             * Emitted when a call is received
             * @event Client#incoming_call
             * @param {object} call
             * @param {number} call.id - Call id
             * @param {string} call.peerJid - Who called
             * @param {boolean} call.isVideo - if is video
             * @param {boolean} call.isGroup - if is group
             * @param {boolean} call.canHandleLocally - if we can handle in waweb
             * @param {boolean} call.outgoing - if is outgoing
             * @param {boolean} call.webClientShouldHandle - If Waweb should handle
             * @param {object} call.participants - Participants
             */
            const cll = new Call(this, call);
            this.emit(Events.INCOMING_CALL, cll);
        });

        await exposeFunctionIfAbsent(
            this.pupPage,
            'onReaction',
            (reactions) => {
                for (const reaction of reactions) {
                    /**
                     * Emitted when a reaction is sent, received, updated or removed
                     * @event Client#message_reaction
                     * @param {object} reaction
                     * @param {object} reaction.id - Reaction id
                     * @param {number} reaction.orphan - Orphan
                     * @param {?string} reaction.orphanReason - Orphan reason
                     * @param {number} reaction.timestamp - Timestamp
                     * @param {string} reaction.reaction - Reaction
                     * @param {boolean} reaction.read - Read
                     * @param {object} reaction.msgId - Parent message id
                     * @param {string} reaction.senderId - Sender id
                     * @param {?number} reaction.ack - Ack
                     */

                    this.emit(
                        Events.MESSAGE_REACTION,
                        new Reaction(this, reaction),
                    );
                }
            },
        );

        await exposeFunctionIfAbsent(
            this.pupPage,
            'onRemoveChatEvent',
            async (chat) => {
                const _chat = await this.getChatById(chat.id);

                /**
                 * Emitted when a chat is removed
                 * @event Client#chat_removed
                 * @param {Chat} chat
                 */
                this.emit(Events.CHAT_REMOVED, _chat);
            },
        );

        await exposeFunctionIfAbsent(
            this.pupPage,
            'onArchiveChatEvent',
            async (chat, currState, prevState) => {
                const _chat = await this.getChatById(chat.id);

                /**
                 * Emitted when a chat is archived/unarchived
                 * @event Client#chat_archived
                 * @param {Chat} chat
                 * @param {boolean} currState
                 * @param {boolean} prevState
                 */
                this.emit(Events.CHAT_ARCHIVED, _chat, currState, prevState);
            },
        );

        await exposeFunctionIfAbsent(
            this.pupPage,
            'onEditMessageEvent',
            (msg, newBody, prevBody) => {
                if (msg.type === 'revoked') {
                    return;
                }
                /**
                 * Emitted when messages are edited
                 * @event Client#message_edit
                 * @param {Message} message
                 * @param {string} newBody
                 * @param {string} prevBody
                 */
                this.emit(
                    Events.MESSAGE_EDIT,
                    new Message(this, msg),
                    newBody,
                    prevBody,
                );
            },
        );

        await exposeFunctionIfAbsent(
            this.pupPage,
            'onAddMessageCiphertextEvent',
            (msg) => {
                /**
                 * Emitted when a message is received as ciphertext (not yet decrypted)
                 * @event Client#message_ciphertext
                 * @param {Message} message
                 */
                this.emit(Events.MESSAGE_CIPHERTEXT, new Message(this, msg));
            },
        );

        await exposeFunctionIfAbsent(
            this.pupPage,
            'onCiphertextFailedEvent',
            (msg) => {
                /**
                 * Emitted when a ciphertext message failed to decrypt after recovery attempt
                 * @event Client#message_ciphertext_failed
                 * @param {Message} message
                 */
                this.emit(
                    Events.MESSAGE_CIPHERTEXT_FAILED,
                    new Message(this, msg),
                );
            },
        );

        await exposeFunctionIfAbsent(
            this.pupPage,
            'onPollVoteEvent',
            (votes) => {
                for (const vote of votes) {
                    /**
                     * Emitted when some poll option is selected or deselected,
                     * shows a user's current selected option(s) on the poll
                     * @event Client#vote_update
                     */
                    this.emit(Events.VOTE_UPDATE, new PollVote(this, vote));
                }
            },
        );

        await this.pupPage.evaluate(() => {
            // Uma vez por documento: o attachEventListeners pode ser repetido
            // (registro de função que falhou no meio), e religar os Msg.on /
            // injectToFunction duplicaria eventos.
            if (window.__wwebjsListenersRegistered) return;
            window.__wwebjsListenersRegistered = true;

            const { Msg, Chat } = window.require('WAWebCollections');
            const AppState = window.require('WAWebSocketModel').Socket;

            // Enable placeholder message resend (recovery for ciphertext messages)
            const gatingUtils = window.require('WAWebSyncGatingUtils');
            gatingUtils.isPlaceholderMessageResendEnabled = () => true;

            Msg.on('change', (msg) => {
                window.onChangeMessageEvent(window.WWebJS.getMessageModel(msg));
            });
            Msg.on('change:type', (msg) => {
                window.onChangeMessageTypeEvent(
                    window.WWebJS.getMessageModel(msg),
                );
            });
            Msg.on('change:ack', (msg, ack) => {
                window.onMessageAckEvent(
                    window.WWebJS.getMessageModel(msg),
                    ack,
                );
            });
            Msg.on('change:isUnsentMedia', (msg, unsent) => {
                if (msg.id.fromMe && !unsent)
                    window.onMessageMediaUploadedEvent(
                        window.WWebJS.getMessageModel(msg),
                    );
            });
            Msg.on('remove', (msg) => {
                if (msg.isNewMsg)
                    window.onRemoveMessageEvent(
                        window.WWebJS.getMessageModel(msg),
                    );
            });
            Msg.on('change:body change:caption', (msg, newBody, prevBody) => {
                window.onEditMessageEvent(
                    window.WWebJS.getMessageModel(msg),
                    newBody,
                    prevBody,
                );
            });
            AppState.on('change:state', (_AppState, state) => {
                window.onAppStateChangedEvent(state);
            });
            window
                .require('WAWebConnModel')
                .Conn.on('change:battery', (state) => {
                    window.onBatteryStateChangedEvent(state);
                });
            const WAWebCallCollection = window.require('WAWebCallCollection');
            if (
                WAWebCallCollection &&
                typeof WAWebCallCollection.on === 'function'
            ) {
                const mapKey = Object.keys(WAWebCallCollection).find(
                    (k) => WAWebCallCollection[k] instanceof Map,
                );
                const internalCallMap = WAWebCallCollection[mapKey];
                const originalMapSet =
                    internalCallMap.set.bind(internalCallMap);

                internalCallMap.set = function (key, value) {
                    window.onIncomingCall({
                        id: value.id,
                        peerJid: value.peerJid,
                        isVideo: value.isVideo,
                        isGroup: value.isGroup,
                        canHandleLocally: value.canHandleLocally,
                        outgoing: value.outgoing,
                        webClientShouldHandle: value.webClientShouldHandle,
                        participants: value.participants,
                    });
                    return originalMapSet(key, value);
                };
            }
            Chat.on('remove', async (chat) => {
                window.onRemoveChatEvent(
                    await window.WWebJS.getChatModel(chat),
                );
            });
            Chat.on('change:archive', async (chat, currState, prevState) => {
                window.onArchiveChatEvent(
                    await window.WWebJS.getChatModel(chat),
                    currState,
                    prevState,
                );
            });
            const pendingResend = new Set();
            let resendFlush = null;

            function requestResend(msg) {
                pendingResend.add(msg);
                if (resendFlush) return;
                resendFlush = setTimeout(() => {
                    resendFlush = null;
                    const msgs = [...pendingResend];
                    pendingResend.clear();
                    if (msgs.length === 0) return;
                    window
                        .require(
                            'WAWebNonMessageDataRequestPlaceholderMessageResendUtils',
                        )
                        .handlePlaceholderMsgsSeen(msgs, true);
                }, 5000);
            }

            Msg.on('add', (msg) => {
                if (!msg.isNewMsg) return;

                if (msg.type !== 'ciphertext') {
                    window.onAddMessageEvent(
                        window.WWebJS.getMessageModel(msg),
                    );
                    return;
                }

                window.onAddMessageCiphertextEvent(
                    window.WWebJS.getMessageModel(msg),
                );

                if (msg.subtype && msg.subtype.endsWith('_unavailable_fanout'))
                    return;

                requestResend(msg);

                const failTimer = setTimeout(() => {
                    if (msg.type !== 'ciphertext') return;
                    window.onCiphertextFailedEvent(
                        window.WWebJS.getMessageModel(msg),
                    );
                }, 15000);

                msg.once('change:type', (_msg) => {
                    clearTimeout(failTimer);
                    pendingResend.delete(_msg);
                    if (_msg.type === 'revoked') return;
                    window.onAddMessageEvent(
                        window.WWebJS.getMessageModel(_msg),
                    );
                });
            });
            Chat.on('change:unreadCount', (chat) => {
                window.onChatUnreadCountEvent(chat);
            });

            window.WWebJS.injectToFunction(
                {
                    module: 'WAWebAddonReactionTableMode',
                    function: 'reactionTableMode.bulkUpsert',
                },
                (module, origFunction, ...args) => {
                    window.onReaction(
                        args[0].map((reaction) => {
                            const msgKey = reaction.id;
                            const parentMsgKey = reaction.reactionParentKey;
                            const timestamp = reaction.reactionTimestamp / 1000;
                            const sender = reaction.author ?? reaction.from;
                            const senderUserJid =
                                sender._serialized || sender.$1;

                            return {
                                ...reaction,
                                msgKey,
                                parentMsgKey,
                                senderUserJid,
                                timestamp,
                            };
                        }),
                    );

                    return origFunction.apply(module, args);
                },
            );

            window.WWebJS.injectToFunction(
                {
                    module: 'WAWebAddonPollVoteTableMode',
                    function: 'pollVoteTableMode.bulkUpsert',
                },
                async (module, origFunction, ...args) => {
                    const votes = await Promise.all(
                        args[0].map(async (vote) => {
                            const msgKey = vote.id;
                            const parentMsgKey = vote.pollUpdateParentKey;
                            const timestamp = vote.t / 1000;
                            const sender = vote.author ?? vote.from;
                            const senderUserJid =
                                sender._serialized || sender.$1;

                            let parentMessage = Msg.get(
                                parentMsgKey._serialized || parentMsgKey.$1,
                            );
                            if (!parentMessage) {
                                const fetched = await Msg.getMessagesById([
                                    parentMsgKey._serialized || parentMsgKey.$1,
                                ]);
                                parentMessage = fetched?.messages?.[0] || null;
                            }

                            return {
                                ...vote,
                                msgKey,
                                sender,
                                parentMsgKey,
                                senderUserJid,
                                timestamp,
                                parentMessage,
                            };
                        }),
                    );

                    window.onPollVoteEvent(votes);

                    return origFunction.apply(module, args);
                },
            );
        });
    }

    async initWebVersionCache() {
        const { type: webCacheType, ...webCacheOptions } =
            this.options.webVersionCache;
        const webCache = WebCacheFactory.createWebCache(
            webCacheType,
            webCacheOptions,
        );

        const requestedVersion = this.options.webVersion;
        const versionContent = await webCache.resolve(requestedVersion);

        if (versionContent) {
            await this.pupPage.setRequestInterception(true);
            this.pupPage.on('request', async (req) => {
                if (req.url() === WhatsWebURL) {
                    req.respond({
                        status: 200,
                        contentType: 'text/html',
                        body: versionContent,
                    });
                } else {
                    req.continue();
                }
            });
        } else {
            this.pupPage.on('response', async (res) => {
                if (res.ok() && res.url() === WhatsWebURL) {
                    const indexHtml = await res.text();
                    this.currentIndexHtml = indexHtml;
                }
            });
        }
    }

    /**
     * Closes the client
     */
    async destroy() {
        if (this._injectAbort) this._injectAbort.abort();
        this._framenavigatedRegistered = false;
        // Falha pendente do framenavigated deixa de valer (_reportInjectFailure).
        this._framenavigatedSeq = (this._framenavigatedSeq || 0) + 1;

        const browser = this.pupBrowser;
        const isConnected = browser?.isConnected?.();
        if (isConnected) {
            await browser.close();
        }
        await this.authStrategy.destroy();
    }

    /**
     * Logs out the client, closing the current session
     */
    async logout() {
        await this.pupPage.evaluate(() => {
            return window.require('WAWebSocketModel').Socket.logout();
        });
        await this.pupBrowser.close();

        let maxDelay = 0;
        while (this.pupBrowser.isConnected() && maxDelay < 10) {
            // waits a maximum of 1 second before calling the AuthStrategy
            await new Promise((resolve) => setTimeout(resolve, 100));
            maxDelay++;
        }

        await this.authStrategy.logout();
    }

    /**
     * Returns the version of WhatsApp Web currently being run
     * @returns {Promise<string>}
     */
    async getWWebVersion() {
        return await this.pupPage.evaluate(() => {
            return window.Debug.VERSION;
        });
    }

    async setDeviceName(deviceName, browserName) {
        (deviceName || browserName) &&
            (await this.pupPage.evaluate(
                (deviceName, browserName) => {
                    const func = window.require('WAWebMiscBrowserUtils').info;
                    window.require('WAWebMiscBrowserUtils').info = () => {
                        return {
                            ...func(),
                            ...(deviceName ? { os: deviceName } : {}),
                            ...(browserName ? { name: browserName } : {}),
                        };
                    };
                },
                deviceName,
                browserName,
            ));
    }

    /**
     * Mark as seen for the Chat
     *  @param {string} chatId
     *  @returns {Promise<boolean>} result
     *
     */
    async sendSeen(chatId) {
        return await this.pupPage.evaluate(async (chatId) => {
            return window.WWebJS.sendSeen(chatId);
        }, chatId);
    }

    /**
     * An object representing mentions of groups
     * @typedef {Object} GroupMention
     * @property {string} subject - The name of a group to mention (can be custom)
     * @property {string} id - The group ID, e.g.: 'XXXXXXXXXX@g.us'
     */

    /**
     * Message options.
     * @typedef {Object} MessageSendOptions
     * @property {boolean} [linkPreview=true] - Show links preview. Has no effect on multi-device accounts.
     * @property {boolean} [sendAudioAsVoice=false] - Send audio as voice message with a generated waveform
     * @property {boolean} [sendVideoAsGif=false] - Send video as gif
     * @property {boolean} [sendMediaAsSticker=false] - Send media as a sticker
     * @property {boolean} [sendMediaAsDocument=false] - Send media as a document
     * @property {boolean} [sendMediaAsHd=false] - Send image as quality HD
     * @property {boolean} [isViewOnce=false] - Send photo/video as a view once message
     * @property {boolean} [parseVCards=true] - Automatically parse vCards and send them as contacts
     * @property {string} [caption] - Image or video caption
     * @property {string} [quotedMessageId] - Id of the message that is being quoted (or replied to)
     * @property {GroupMention[]} [groupMentions] - An array of object that handle group mentions
     * @property {string[]} [mentions] - User IDs to mention in the message
     * @property {boolean} [sendSeen=true] - Mark the conversation as seen after sending the message
     * @property {string} [invokedBotWid=undefined] - Bot Wid when doing a bot mention like @Meta AI
     * @property {string} [stickerAuthor=undefined] - Sets the author of the sticker, (if sendMediaAsSticker is true).
     * @property {string} [stickerName=undefined] - Sets the name of the sticker, (if sendMediaAsSticker is true).
     * @property {string[]} [stickerCategories=undefined] - Sets the categories of the sticker, (if sendMediaAsSticker is true). Provide emoji char array, can be null.
     * @property {boolean} [ignoreQuoteErrors = true] - Should the bot send a quoted message without the quoted message if it fails to get the quote?
     * @property {boolean} [waitUntilMsgSent = false] - Should the bot wait for the message send result?
     * @property {MessageMedia} [media] - Media to be sent
     * @property {any} [extra] - Extra options
     */

    /**
     * Envia um arquivo do DISCO local como mídia, sem base64 pelo CDP.
     *
     * Caminho: injeta um <input type=file> escondido, usa uploadFile do
     * Puppeteer (o protocolo passa só o CAMINHO — o próprio Chrome lê o
     * arquivo do disco), estaciona o File nativo em WWebJS._mediaStash e
     * envia via sendMessage com um MessageMedia "oco" que carrega apenas o
     * stashId (mediaInfoToFile resolve o File do stash na página).
     *
     * Motivação: serializar mídia como base64 num único Runtime.callFunctionOn
     * estourava protocolTimeout em arquivos pesados/patológicos (fila presa
     * por 10min por arquivo — incidentes Central/Serra 05-06/08/2026).
     *
     * @param {string} chatId
     * @param {string} filePath - caminho absoluto do arquivo no disco
     * @param {MessageSendOptions & {filename?: string, mimetype?: string}} [options]
     * @returns {Promise<Message>}
     */
    async sendFileFromDisk(chatId, filePath, options = {}) {
        const path = require('path');
        const filename = options.filename || path.basename(filePath);
        const mimetype = options.mimetype || 'application/octet-stream';

        await this.pupPage.evaluate(() => {
            let el = document.getElementById('wwebjs-disk-upload');
            if (!el) {
                el = document.createElement('input');
                el.type = 'file';
                el.id = 'wwebjs-disk-upload';
                el.style.display = 'none';
                document.body.appendChild(el);
            }
            el.value = '';
        });

        const inputHandle = await this.pupPage.$('#wwebjs-disk-upload');
        if (!inputHandle) {
            throw new Error('sendFileFromDisk: input de upload não encontrado');
        }
        await inputHandle.uploadFile(filePath);

        const stashId = await this.pupPage.evaluate(() => {
            const el = document.getElementById('wwebjs-disk-upload');
            const f = el && el.files && el.files[0];
            if (!f) {
                throw new Error(
                    'sendFileFromDisk: uploadFile não populou o input',
                );
            }
            if (!window.WWebJS._mediaStash) {
                window.WWebJS._mediaStash = new Map();
            }
            const id =
                'stash_' +
                Date.now() +
                '_' +
                Math.random().toString(36).slice(2);
            window.WWebJS._mediaStash.set(id, f);
            el.value = '';
            return id;
        });

        const media = new MessageMedia(mimetype, null, filename, null);
        media.stashId = stashId;

        const sendOptions = { ...options };
        delete sendOptions.filename;
        delete sendOptions.mimetype;

        try {
            return await this.sendMessage(chatId, media, sendOptions);
        } catch (err) {
            // Falhou antes de consumir o stash? Limpa pra não vazar o File
            await this.pupPage
                .evaluate((id) => {
                    if (window.WWebJS._mediaStash) {
                        window.WWebJS._mediaStash.delete(id);
                    }
                }, stashId)
                .catch(() => {});
            throw err;
        }
    }

    /**
     * Send a message to a specific chatId
     * @param {string} chatId
     * @param {string|MessageMedia|Location|Poll|Contact|Array<Contact>|Buttons|List} content
     * @param {MessageSendOptions} [options] - Options used when sending the message
     *
     * @returns {Promise<Message>} Message that was just sent
     */
    async sendMessage(chatId, content, options = {}) {
        const isChannel = /@\w*newsletter\b/.test(chatId);
        const isStatus = /@\w*broadcast\b/.test(chatId);

        if (
            isChannel &&
            [
                options.sendMediaAsDocument,
                options.quotedMessageId,
                options.parseVCards,
                options.isViewOnce,
                content instanceof Location,
                content instanceof Contact,
                content instanceof Buttons,
                content instanceof List,
                Array.isArray(content) &&
                    content.length > 0 &&
                    content[0] instanceof Contact,
            ].includes(true)
        ) {
            console.warn(
                'The message type is currently not supported for sending in channels,\nthe supported message types are: text, image, sticker, gif, video, voice and poll.',
            );
            return null;
        } else if (
            isStatus &&
            [
                options.sendMediaAsDocument,
                options.quotedMessageId,
                options.parseVCards,
                options.isViewOnce,
                options.sendMediaAsSticker,
                content instanceof Location,
                content instanceof Contact,
                content instanceof Poll,
                content instanceof Buttons,
                content instanceof List,
                Array.isArray(content) &&
                    content.length > 0 &&
                    content[0] instanceof Contact,
            ].includes(true)
        ) {
            console.warn(
                'The message type is currently not supported for sending in status broadcast,\nthe supported message types are: text, image, gif, audio and video.',
            );
            return null;
        }

        if (options.mentions) {
            !Array.isArray(options.mentions) &&
                (options.mentions = [options.mentions]);
            if (
                options.mentions.some(
                    (possiblyContact) => possiblyContact instanceof Contact,
                )
            ) {
                console.warn(
                    'Mentions with an array of Contact are now deprecated. See more at https://github.com/wwebjssapp-web.js/pull/2166.',
                );
                options.mentions = options.mentions.map(
                    (a) => a.id._serialized,
                );
            }
        }

        options.groupMentions &&
            !Array.isArray(options.groupMentions) &&
            (options.groupMentions = [options.groupMentions]);

        let internalOptions = {
            linkPreview: options.linkPreview === false ? undefined : true,
            sendAudioAsVoice: options.sendAudioAsVoice,
            sendVideoAsGif: options.sendVideoAsGif,
            sendMediaAsSticker: options.sendMediaAsSticker,
            sendMediaAsDocument: options.sendMediaAsDocument,
            sendMediaAsHd: options.sendMediaAsHd,
            caption: options.caption,
            isCaptionByUser: options.caption ? true : false,
            quotedMessageId: options.quotedMessageId,
            parseVCards: options.parseVCards !== false,
            mentionedJidList: options.mentions || [],
            groupMentions: options.groupMentions,
            invokedBotWid: options.invokedBotWid,
            ignoreQuoteErrors: options.ignoreQuoteErrors !== false,
            waitUntilMsgSent: options.waitUntilMsgSent || false,
            extraOptions: options.extra,
        };

        const sendSeen = options.sendSeen !== false;

        if (content instanceof MessageMedia) {
            internalOptions.media = content;
            ((internalOptions.isViewOnce = options.isViewOnce), (content = ''));
        } else if (options.media instanceof MessageMedia) {
            internalOptions.media = options.media;
            internalOptions.caption = content;
            ((internalOptions.isViewOnce = options.isViewOnce), (content = ''));
        } else if (content instanceof Location) {
            internalOptions.location = content;
            content = '';
        } else if (content instanceof Poll) {
            internalOptions.poll = content;
            content = '';
        } else if (content instanceof ScheduledEvent) {
            internalOptions.event = content;
            content = '';
        } else if (content instanceof Contact) {
            internalOptions.contactCard = content.id._serialized;
            content = '';
        } else if (
            Array.isArray(content) &&
            content.length > 0 &&
            content[0] instanceof Contact
        ) {
            internalOptions.contactCardList = content.map(
                (contact) => contact.id._serialized,
            );
            content = '';
        } else if (content instanceof Buttons) {
            console.warn(
                'Buttons are now deprecated. See more at https://www.youtube.com/watch?v=hv1R1rLeVVE.',
            );
            if (content.type !== 'chat') {
                internalOptions.attachment = content.body;
            }
            internalOptions.buttons = content;
            content = '';
        } else if (content instanceof List) {
            console.warn(
                'Lists are now deprecated. See more at https://www.youtube.com/watch?v=hv1R1rLeVVE.',
            );
            internalOptions.list = content;
            content = '';
        }

        if (internalOptions.sendMediaAsSticker && internalOptions.media) {
            internalOptions.media = await Util.formatToWebpSticker(
                internalOptions.media,
                {
                    name: options.stickerName,
                    author: options.stickerAuthor,
                    categories: options.stickerCategories,
                },
                this.pupPage,
            );
        }

        const sentMsg = await this.pupPage.evaluate(
            async (chatId, content, options, sendSeen) => {
                const chat = await window.WWebJS.getChat(chatId, {
                    getAsModel: false,
                });

                if (!chat) return null;

                if (sendSeen) {
                    await window.WWebJS.sendSeen(chatId);
                }

                const msg = await window.WWebJS.sendMessage(
                    chat,
                    content,
                    options,
                );
                return msg ? window.WWebJS.getMessageModel(msg) : undefined;
            },
            chatId,
            content,
            internalOptions,
            sendSeen,
        );

        return sentMsg ? new Message(this, sentMsg) : undefined;
    }

    /**
     * Send an emoji reaction to a specific message
     * @param {string} messageId - Id of the message to add the reaction.
     * @param {string} reaction  - Emoji to react with. Send an empty string to remove the reaction.
     * @return {Promise}
     */
    async sendReaction(messageId, reaction) {
        await this.pupPage.evaluate(
            async (messageId, reaction) => {
                if (!messageId) return null;
                const msg =
                    window.require('WAWebCollections').Msg.get(messageId) ||
                    (
                        await window
                            .require('WAWebCollections')
                            .Msg.getMessagesById([messageId])
                    )?.messages?.[0];
                if (!msg) return null;
                await window
                    .require('WAWebSendReactionMsgAction')
                    .sendReactionToMsg(msg, reaction);
            },
            messageId,
            reaction,
        );
    }

    /**
     * @typedef {Object} SendChannelAdminInviteOptions
     * @property {?string} comment The comment to be added to an invitation
     */

    /**
     * Sends a channel admin invitation to a user, allowing them to become an admin of the channel
     * @param {string} chatId The ID of a user to send the channel admin invitation to
     * @param {string} channelId The ID of a channel for which the invitation is being sent
     * @param {SendChannelAdminInviteOptions} options
     * @returns {Promise<boolean>} Returns true if an invitation was sent successfully, false otherwise
     */
    async sendChannelAdminInvite(chatId, channelId, options = {}) {
        const response = await this.pupPage.evaluate(
            async (chatId, channelId, options) => {
                const { createWid } = window.require('WAWebWidFactory');
                const channelWid = createWid(channelId);
                const chatWid = createWid(chatId);
                const chat =
                    window.require('WAWebCollections').Chat.get(chatWid) ||
                    (await window
                        .require('WAWebCollections')
                        .Chat.find(chatWid));

                if (!chatWid.isUser()) {
                    return false;
                }

                return await window
                    .require('WAWebNewsletterSendMsgAction')
                    .sendNewsletterAdminInviteMessage(chat, {
                        newsletterWid: channelWid,
                        invitee: chatWid,
                        inviteMessage: options.comment,
                        base64Thumb:
                            await window.WWebJS.getProfilePicThumbToBase64(
                                channelWid,
                            ),
                    });
            },
            chatId,
            channelId,
            options,
        );

        return response.messageSendResult === 'OK';
    }

    /**
     * Searches for messages
     * @param {string} query
     * @param {Object} [options]
     * @param {number} [options.page]
     * @param {number} [options.limit]
     * @param {string} [options.chatId]
     * @returns {Promise<Message[]>}
     */
    async searchMessages(query, options = {}) {
        const messages = await this.pupPage.evaluate(
            async (query, page, count, remote) => {
                const { messages } = await window
                    .require('WAWebCollections')
                    .Msg.search(query, page, count, remote);
                return messages.map((msg) =>
                    window.WWebJS.getMessageModel(msg),
                );
            },
            query,
            options.page,
            options.limit,
            options.chatId,
        );

        return messages.map((msg) => new Message(this, msg));
    }

    /**
     * Get all current chat instances
     * @returns {Promise<Array<Chat>>}
     */
    async getChats() {
        const chats = await this.pupPage.evaluate(async () => {
            return await window.WWebJS.getChats();
        });

        return chats.map((chat) => ChatFactory.create(this, chat));
    }

    /**
     * Gets all cached {@link Channel} instance
     * @returns {Promise<Array<Channel>>}
     */
    async getChannels() {
        const channels = await this.pupPage.evaluate(async () => {
            return await window.WWebJS.getChannels();
        });

        return channels.map((channel) => ChatFactory.create(this, channel));
    }

    /**
     * Gets chat or channel instance by ID
     * @param {string} chatId
     * @returns {Promise<Chat|Channel>}
     */
    async getChatById(chatId) {
        const chat = await this.pupPage.evaluate(async (chatId) => {
            return await window.WWebJS.getChat(chatId);
        }, chatId);
        return chat ? ChatFactory.create(this, chat) : undefined;
    }

    /**
     * Gets a {@link Channel} instance by invite code
     * @param {string} inviteCode The code that comes after the 'https://whatsapp.com/channel/'
     * @returns {Promise<Channel>}
     */
    async getChannelByInviteCode(inviteCode) {
        const channel = await this.pupPage.evaluate(async (inviteCode) => {
            let channelMetadata;
            try {
                channelMetadata =
                    await window.WWebJS.getChannelMetadata(inviteCode);
            } catch (err) {
                if (err.name === 'ServerStatusCodeError') return null;
                throw err;
            }
            return await window.WWebJS.getChat(channelMetadata.id);
        }, inviteCode);

        return channel ? ChatFactory.create(this, channel) : undefined;
    }

    /**
     * Get all current contact instances
     * @returns {Promise<Array<Contact>>}
     */
    async getContacts() {
        let contacts = await this.pupPage.evaluate(() => {
            return window.WWebJS.getContacts();
        });

        return contacts.map((contact) => ContactFactory.create(this, contact));
    }

    /**
     * Get contact instance by ID
     * @param {string} contactId
     * @returns {Promise<Contact>}
     */
    async getContactById(contactId) {
        let contact = await this.pupPage.evaluate((contactId) => {
            return window.WWebJS.getContact(contactId);
        }, contactId);

        return ContactFactory.create(this, contact);
    }

    /**
     * Get message by ID
     * @param {string} messageId
     * @returns {Promise<Message>}
     */
    async getMessageById(messageId) {
        const msg = await this.pupPage.evaluate(async (messageId) => {
            let msg = window.require('WAWebCollections').Msg.get(messageId);
            if (msg) return window.WWebJS.getMessageModel(msg);

            const params = messageId.split('_');
            if (params.length !== 3 && params.length !== 4)
                throw new Error('Invalid serialized message id specified');

            let messagesObject = await window
                .require('WAWebCollections')
                .Msg.getMessagesById([messageId]);
            if (messagesObject && messagesObject.messages.length)
                msg = messagesObject.messages[0];

            if (msg) return window.WWebJS.getMessageModel(msg);
        }, messageId);

        if (msg) return new Message(this, msg);
        return null;
    }

    /**
     * Gets instances of all pinned messages in a chat
     * @param {string} chatId The chat ID
     * @returns {Promise<Array<Message>>}
     */
    async getPinnedMessages(chatId) {
        const pinnedMsgs = await this.pupPage.evaluate(async (chatId) => {
            const chatWid = window.require('WAWebWidFactory').createWid(chatId);
            const chat =
                window.require('WAWebCollections').Chat.get(chatWid) ??
                (await window.require('WAWebCollections').Chat.find(chatWid));
            if (!chat) return [];

            const msgs = await window
                .require('WAWebPinInChatSchema')
                .getTable()
                .equals(['chatId'], chatWid.toString());

            const pinnedMsgs = (
                await Promise.all(
                    msgs
                        .filter((msg) => msg.pinType == 1)
                        .map(async (msg) => {
                            const res = await window
                                .require('WAWebCollections')
                                .Msg.getMessagesById([msg.parentMsgKey]);
                            return res?.messages?.[0];
                        }),
                )
            ).filter(Boolean);

            return !pinnedMsgs.length
                ? []
                : await Promise.all(
                      pinnedMsgs.map((msg) =>
                          window.WWebJS.getMessageModel(msg),
                      ),
                  );
        }, chatId);

        return pinnedMsgs.map((msg) => new Message(this, msg));
    }

    /**
     * Returns an object with information about the invite code's group
     * @param {string} inviteCode
     * @returns {Promise<object>} Invite information
     */
    async getInviteInfo(inviteCode) {
        return await this.pupPage.evaluate((inviteCode) => {
            return window
                .require('WAWebGroupQueryJob')
                .queryGroupInvite(inviteCode);
        }, inviteCode);
    }

    /**
     * Accepts an invitation to join a group
     * @param {string} inviteCode Invitation code
     * @returns {Promise<string>} Id of the joined Chat
     */
    async acceptInvite(inviteCode) {
        const res = await this.pupPage.evaluate(async (inviteCode) => {
            return await window
                .require('WAWebGroupInviteJob')
                .joinGroupViaInvite(inviteCode);
        }, inviteCode);

        return res.gid._serialized || res.gid.$1;
    }

    /**
     * Accepts a channel admin invitation and promotes the current user to a channel admin
     * @param {string} channelId The channel ID to accept the admin invitation from
     * @returns {Promise<boolean>} Returns true if the operation completed successfully, false otherwise
     */
    async acceptChannelAdminInvite(channelId) {
        return await this.pupPage.evaluate(async (channelId) => {
            try {
                await window
                    .require('WAWebMexAcceptNewsletterAdminInviteJob')
                    .acceptNewsletterAdminInvite(channelId);
                return true;
            } catch (err) {
                if (err.name === 'ServerStatusCodeError') return false;
                throw err;
            }
        }, channelId);
    }

    /**
     * Revokes a channel admin invitation sent to a user by a channel owner
     * @param {string} channelId The channel ID an invitation belongs to
     * @param {string} userId The user ID the invitation was sent to
     * @returns {Promise<boolean>} Returns true if the operation completed successfully, false otherwise
     */
    async revokeChannelAdminInvite(channelId, userId) {
        return await this.pupPage.evaluate(
            async (channelId, userId) => {
                try {
                    const userWid = window
                        .require('WAWebWidFactory')
                        .createWid(userId);
                    await window
                        .require('WAWebMexRevokeNewsletterAdminInviteJob')
                        .revokeNewsletterAdminInvite(channelId, userWid);
                    return true;
                } catch (err) {
                    if (err.name === 'ServerStatusCodeError') return false;
                    throw err;
                }
            },
            channelId,
            userId,
        );
    }

    /**
     * Demotes a channel admin to a regular subscriber (can be used also for self-demotion)
     * @param {string} channelId The channel ID to demote an admin in
     * @param {string} userId The user ID to demote
     * @returns {Promise<boolean>} Returns true if the operation completed successfully, false otherwise
     */
    async demoteChannelAdmin(channelId, userId) {
        return await this.pupPage.evaluate(
            async (channelId, userId) => {
                try {
                    const userWid = window
                        .require('WAWebWidFactory')
                        .createWid(userId);
                    await window
                        .require('WAWebDemoteNewsletterAdminAction')
                        .demoteNewsletterAdmin(channelId, userWid);
                    return true;
                } catch (err) {
                    if (err.name === 'ServerStatusCodeError') return false;
                    throw err;
                }
            },
            channelId,
            userId,
        );
    }

    /**
     * Accepts a private invitation to join a group
     * @param {object} inviteInfo Invite V4 Info
     * @returns {Promise<Object>}
     */
    async acceptGroupV4Invite(inviteInfo) {
        if (!inviteInfo.inviteCode)
            throw 'Invalid invite code, try passing the message.inviteV4 object';
        if (inviteInfo.inviteCodeExp == 0) throw 'Expired invite code';
        return this.pupPage.evaluate(async (inviteInfo) => {
            let { groupId, fromId, inviteCode, inviteCodeExp } = inviteInfo;
            let userWid = window.require('WAWebWidFactory').createWid(fromId);
            return await window
                .require('WAWebGroupInviteV4Job')
                .joinGroupViaInviteV4(
                    inviteCode,
                    String(inviteCodeExp),
                    groupId,
                    userWid,
                );
        }, inviteInfo);
    }

    /**
     * Sets the current user's status message
     * @param {string} status New status message
     */
    async setStatus(status) {
        await this.pupPage.evaluate(async (status) => {
            return await window
                .require('WAWebContactStatusBridge')
                .setMyStatus(status);
        }, status);
    }

    /**
     * Sets the current user's display name.
     * This is the name shown to WhatsApp users that have not added you as a contact beside your number in groups and in your profile.
     * @param {string} displayName New display name
     * @returns {Promise<Boolean>}
     */
    async setDisplayName(displayName) {
        const couldSet = await this.pupPage.evaluate(async (displayName) => {
            if (!window.require('WAWebConnModel').Conn.canSetMyPushname())
                return false;
            await window
                .require('WAWebSetPushnameConnAction')
                .setPushname(displayName);
            return true;
        }, displayName);

        return couldSet;
    }

    /**
     * Gets the current connection state for the client
     * @returns {WAState}
     */
    async getState() {
        return await this.pupPage.evaluate(() => {
            // /login/ não inicializa o WAWebSocketModel (require dá null)
            return window.require('WAWebSocketModel')?.Socket?.state ?? null;
        });
    }

    /**
     * Marks the client as online
     */
    async sendPresenceAvailable() {
        return await this.pupPage.evaluate(() => {
            return window
                .require('WAWebPresenceChatAction')
                .sendPresenceAvailable();
        });
    }

    /**
     * Marks the client as unavailable
     */
    async sendPresenceUnavailable() {
        return await this.pupPage.evaluate(() => {
            return window
                .require('WAWebPresenceChatAction')
                .sendPresenceUnavailable();
        });
    }

    /**
     * Enables and returns the archive state of the Chat
     * @returns {boolean}
     */
    async archiveChat(chatId) {
        return await this.pupPage.evaluate(async (chatId) => {
            let chat = await window.WWebJS.getChat(chatId, {
                getAsModel: false,
            });
            await window.require('WAWebCmd').Cmd.archiveChat(chat, true);
            return true;
        }, chatId);
    }

    /**
     * Changes and returns the archive state of the Chat
     * @returns {boolean}
     */
    async unarchiveChat(chatId) {
        return await this.pupPage.evaluate(async (chatId) => {
            let chat = await window.WWebJS.getChat(chatId, {
                getAsModel: false,
            });
            await window.require('WAWebCmd').Cmd.archiveChat(chat, false);
            return false;
        }, chatId);
    }

    /**
     * Pins the Chat
     * @returns {Promise<boolean>} New pin state. Could be false if the max number of pinned chats was reached.
     */
    async pinChat(chatId) {
        return this.pupPage.evaluate(async (chatId) => {
            let chat = await window.WWebJS.getChat(chatId, {
                getAsModel: false,
            });
            if (chat.pin) {
                return true;
            }
            const MAX_PIN_COUNT = 3;
            const chatModels = window
                .require('WAWebCollections')
                .Chat.getModelsArray();
            if (chatModels.length > MAX_PIN_COUNT) {
                let maxPinned = chatModels[MAX_PIN_COUNT - 1].pin;
                if (maxPinned) {
                    return false;
                }
            }
            await window.require('WAWebCmd').Cmd.pinChat(chat, true);
            return true;
        }, chatId);
    }

    /**
     * Unpins the Chat
     * @returns {Promise<boolean>} New pin state
     */
    async unpinChat(chatId) {
        return this.pupPage.evaluate(async (chatId) => {
            let chat = await window.WWebJS.getChat(chatId, {
                getAsModel: false,
            });
            if (!chat.pin) {
                return false;
            }
            await window.require('WAWebCmd').Cmd.pinChat(chat, false);
            return false;
        }, chatId);
    }

    /**
     * Mutes this chat forever, unless a date is specified
     * @param {string} chatId ID of the chat that will be muted
     * @param {?Date} unmuteDate Date when the chat will be unmuted, don't provide a value to mute forever
     * @returns {Promise<{isMuted: boolean, muteExpiration: number}>}
     */
    async muteChat(chatId, unmuteDate) {
        unmuteDate = unmuteDate ? Math.floor(unmuteDate.getTime() / 1000) : -1;
        return this._muteUnmuteChat(chatId, 'MUTE', unmuteDate);
    }

    /**
     * Unmutes the Chat
     * @param {string} chatId ID of the chat that will be unmuted
     * @returns {Promise<{isMuted: boolean, muteExpiration: number}>}
     */
    async unmuteChat(chatId) {
        return this._muteUnmuteChat(chatId, 'UNMUTE');
    }

    /**
     * Internal method to mute or unmute the chat
     * @param {string} chatId ID of the chat that will be muted/unmuted
     * @param {string} action The action: 'MUTE' or 'UNMUTE'
     * @param {number} unmuteDateTs Timestamp at which the chat will be unmuted
     * @returns {Promise<{isMuted: boolean, muteExpiration: number}>}
     */
    async _muteUnmuteChat(chatId, action, unmuteDateTs) {
        return this.pupPage.evaluate(
            async (chatId, action, unmuteDateTs) => {
                const chat =
                    window.require('WAWebCollections').Chat.get(chatId) ??
                    (await window
                        .require('WAWebCollections')
                        .Chat.find(chatId));
                action === 'MUTE'
                    ? await chat.mute.mute({
                          expiration: unmuteDateTs,
                          sendDevice: true,
                      })
                    : await chat.mute.unmute({ sendDevice: true });
                return {
                    isMuted: chat.mute.expiration !== 0,
                    muteExpiration: chat.mute.expiration,
                };
            },
            chatId,
            action,
            unmuteDateTs || -1,
        );
    }

    /**
     * Mark the Chat as unread
     * @param {string} chatId ID of the chat that will be marked as unread
     */
    async markChatUnread(chatId) {
        await this.pupPage.evaluate(async (chatId) => {
            let chat = await window.WWebJS.getChat(chatId, {
                getAsModel: false,
            });
            await window.require('WAWebCmd').Cmd.markChatUnread(chat, true);
        }, chatId);
    }

    /**
     * Returns the contact ID's profile picture URL, if privacy settings allow it
     * @param {string} contactId the whatsapp user's ID
     * @returns {Promise<string>}
     */
    async getProfilePicUrl(contactId) {
        const profilePic = await this.pupPage.evaluate(async (contactId) => {
            try {
                const chat = await window.WWebJS.getChat(contactId);
                return await window
                    .require('WAWebContactProfilePicThumbBridge')
                    .requestProfilePicFromServer(chat);
            } catch (err) {
                if (err.name === 'ServerStatusCodeError') return undefined;
                throw err;
            }
        }, contactId);

        return profilePic ? profilePic.eurl : undefined;
    }

    /**
     * Gets the Contact's common groups with you. Returns empty array if you don't have any common group.
     * @param {string} contactId the whatsapp user's ID (_serialized format)
     * @returns {Promise<WAWebJS.ChatId[]>}
     */
    async getCommonGroups(contactId) {
        const commonGroups = await this.pupPage.evaluate(async (contactId) => {
            let contact = window
                .require('WAWebCollections')
                .Contact.get(contactId);
            if (!contact) {
                const wid = window
                    .require('WAWebWidFactory')
                    .createWid(contactId);
                const chatConstructor = window
                    .require('WAWebCollections')
                    .Contact.getModelsArray()
                    .find((c) => !c.isGroup).constructor;
                contact = new chatConstructor({ id: wid });
            }

            if (contact.commonGroups) {
                return contact.commonGroups.serialize();
            }
            const status = await window
                .require('WAWebFindCommonGroupsContactAction')
                .findCommonGroups(contact);
            if (status) {
                return contact.commonGroups.serialize();
            }
            return [];
        }, contactId);
        const chats = [];
        for (const group of commonGroups) {
            chats.push(group.id);
        }
        return chats;
    }

    /**
     * Force reset of connection state for the client
     */
    async resetState() {
        await this.pupPage.evaluate(() => {
            window.require('WAWebSocketModel').Socket.reconnect();
        });
    }

    /**
     * Check if a given ID is registered in whatsapp
     * @param {string} id the whatsapp user's ID
     * @returns {Promise<Boolean>}
     */
    async isRegisteredUser(id) {
        return Boolean(await this.getNumberId(id));
    }

    /**
     * Get the registered WhatsApp ID for a number.
     * Will return null if the number is not registered on WhatsApp.
     * @param {string} number Number or ID ("@c.us" will be automatically appended if not specified)
     * @returns {Promise<Object|null>}
     */
    async getNumberId(number) {
        if (!number.endsWith('@c.us')) {
            number += '@c.us';
        }

        return await this.pupPage.evaluate(async (number) => {
            const wid = window.require('WAWebWidFactory').createWid(number);
            const result = await window
                .require('WAWebQueryExistsJob')
                .queryWidExists(wid);
            if (!result || result.wid === undefined) return null;
            return result.wid;
        }, number);
    }

    /**
     * Get the formatted number of a WhatsApp ID.
     * @param {string} number Number or ID
     * @returns {Promise<string>}
     */
    async getFormattedNumber(number) {
        if (!number.endsWith('@s.whatsapp.net'))
            number = number.replace('c.us', 's.whatsapp.net');
        if (!number.includes('@s.whatsapp.net'))
            number = `${number}@s.whatsapp.net`;

        return await this.pupPage.evaluate(async (numberId) => {
            return window
                .require('WAWebPhoneUtils')
                .formattedPhoneNumber(numberId);
        }, number);
    }

    /**
     * Get the country code of a WhatsApp ID.
     * @param {string} number Number or ID
     * @returns {Promise<string>}
     */
    async getCountryCode(number) {
        number = number.replace(' ', '').replace('+', '').replace('@c.us', '');

        return await this.pupPage.evaluate(async (numberId) => {
            return window.require('WAPhoneFindCC').findCC(numberId);
        }, number);
    }

    /**
     * An object that represents the result for a participant added to a group
     * @typedef {Object} ParticipantResult
     * @property {number} statusCode The status code of the result
     * @property {string} message The result message
     * @property {boolean} isGroupCreator Indicates if the participant is a group creator
     * @property {boolean} isInviteV4Sent Indicates if the inviteV4 was sent to the participant
     */

    /**
     * An object that handles the result for {@link createGroup} method
     * @typedef {Object} CreateGroupResult
     * @property {string} title A group title
     * @property {Object} gid An object that handles the newly created group ID
     * @property {string} gid.server
     * @property {string} gid.user
     * @property {string} gid._serialized
     * @property {Object.<string, ParticipantResult>} participants An object that handles the result value for each added to the group participant
     */

    /**
     * An object that handles options for group creation
     * @typedef {Object} CreateGroupOptions
     * @property {number} [messageTimer = 0] The number of seconds for the messages to disappear in the group (0 by default, won't take an effect if the group is been creating with myself only)
     * @property {string|undefined} parentGroupId The ID of a parent community group to link the newly created group with (won't take an effect if the group is been creating with myself only)
     * @property {boolean} [autoSendInviteV4 = true] If true, the inviteV4 will be sent to those participants who have restricted others from being automatically added to groups, otherwise the inviteV4 won't be sent (true by default)
     * @property {string} [comment = ''] The comment to be added to an inviteV4 (empty string by default)
     * @property {boolean} [memberAddMode = false] If true, only admins can add members to the group (false by default)
     * @property {boolean} [membershipApprovalMode = false] If true, group admins will be required to approve anyone who wishes to join the group (false by default)
     * @property {boolean} [isRestrict = true] If true, only admins can change group group info (true by default)
     * @property {boolean} [isAnnounce = false] If true, only admins can send messages (false by default)
     */

    /**
     * Creates a new group
     * @param {string} title Group title
     * @param {string|Contact|Array<Contact|string>|undefined} participants A single Contact object or an ID as a string or an array of Contact objects or contact IDs to add to the group
     * @param {CreateGroupOptions} options An object that handles options for group creation
     * @returns {Promise<CreateGroupResult|string>} Object with resulting data or an error message as a string
     */
    async createGroup(title, participants = [], options = {}) {
        !Array.isArray(participants) && (participants = [participants]);
        participants.map((p) => (p instanceof Contact ? p.id._serialized : p));

        return await this.pupPage.evaluate(
            async (title, participants, options) => {
                const {
                    messageTimer = 0,
                    parentGroupId,
                    autoSendInviteV4 = true,
                    comment = '',
                } = options;
                const participantData = {},
                    participantWids = [],
                    failedParticipants = [];
                let createGroupResult, parentGroupWid;

                const addParticipantResultCodes = {
                    default:
                        'An unknown error occupied while adding a participant',
                    200: 'The participant was added successfully',
                    403: 'The participant can be added by sending private invitation only',
                    404: 'The phone number is not registered on WhatsApp',
                };

                for (const participant of participants) {
                    const pWid = window
                        .require('WAWebWidFactory')
                        .createWid(participant);
                    if (
                        (
                            await window
                                .require('WAWebQueryExistsJob')
                                .queryWidExists(pWid)
                        )?.wid
                    ) {
                        participantWids.push({ phoneNumber: pWid });
                    } else failedParticipants.push(participant);
                }

                parentGroupId &&
                    (parentGroupWid = window
                        .require('WAWebWidFactory')
                        .createWid(parentGroupId));

                try {
                    createGroupResult = await window
                        .require('WAWebGroupCreateJob')
                        .createGroup(
                            {
                                addressingModeOverride: 'lid',
                                memberAddMode: options.memberAddMode ?? false,
                                membershipApprovalMode:
                                    options.membershipApprovalMode ?? false,
                                announce: options.announce ?? false,
                                restrict:
                                    options.isRestrict !== undefined
                                        ? !options.isRestrict
                                        : false,
                                ephemeralDuration: messageTimer,
                                parentGroupId: parentGroupWid,
                                title: title,
                            },
                            participantWids,
                        );
                } catch (ignoredError) {
                    return 'CreateGroupError: An unknown error occupied while creating a group';
                }

                for (const participant of createGroupResult.participants) {
                    let isInviteV4Sent = false;
                    participant.wid.server == 'lid' &&
                        (participant.wid = window
                            .require('WAWebApiContact')
                            .getPhoneNumber(participant.wid));
                    const participantId =
                        participant.wid._serialized || participant.wid.$1;
                    const statusCode = participant.error || 200;

                    if (autoSendInviteV4 && statusCode === 403) {
                        window
                            .require('WAWebCollections')
                            .Contact.gadd(participant.wid, { silent: true });
                        const addParticipantResult = await window
                            .require('WAWebChatSendMessages')
                            .sendGroupInviteMessage(
                                window
                                    .require('WAWebCollections')
                                    .Chat.get(participant.wid) ||
                                    (await window
                                        .require('WAWebCollections')
                                        .Chat.find(participant.wid)),
                                createGroupResult.wid._serialized ||
                                    createGroupResult.wid.$1,
                                createGroupResult.subject,
                                participant.invite_code,
                                participant.invite_code_exp,
                                comment,
                                await window.WWebJS.getProfilePicThumbToBase64(
                                    createGroupResult.wid,
                                ),
                            );
                        isInviteV4Sent =
                            addParticipantResult.messageSendResult === 'OK';
                    }

                    participantData[participantId] = {
                        statusCode: statusCode,
                        message:
                            addParticipantResultCodes[statusCode] ||
                            addParticipantResultCodes.default,
                        isGroupCreator: participant.type === 'superadmin',
                        isInviteV4Sent: isInviteV4Sent,
                    };
                }

                for (const f of failedParticipants) {
                    participantData[f] = {
                        statusCode: 404,
                        message: addParticipantResultCodes[404],
                        isGroupCreator: false,
                        isInviteV4Sent: false,
                    };
                }

                return {
                    title: title,
                    gid: createGroupResult.wid,
                    participants: participantData,
                };
            },
            title,
            participants,
            options,
        );
    }

    /**
     * An object that handles the result for {@link createChannel} method
     * @typedef {Object} CreateChannelResult
     * @property {string} title A channel title
     * @property {ChatId} nid An object that handels the newly created channel ID
     * @property {string} nid.server 'newsletter'
     * @property {string} nid.user 'XXXXXXXXXX'
     * @property {string} nid._serialized 'XXXXXXXXXX@newsletter'
     * @property {string} inviteLink The channel invite link, starts with 'https://whatsapp.com/channel/'
     * @property {number} createdAtTs The timestamp the channel was created at
     */

    /**
     * Options for the channel creation
     * @typedef {Object} CreateChannelOptions
     * @property {?string} description The channel description
     * @property {?MessageMedia} picture The channel profile picture
     */

    /**
     * Creates a new channel
     * @param {string} title The channel name
     * @param {CreateChannelOptions} options
     * @returns {Promise<CreateChannelResult|string>} Returns an object that handles the result for the channel creation or an error message as a string
     */
    async createChannel(title, options = {}) {
        return await this.pupPage.evaluate(
            async (title, options) => {
                let response,
                    { description = null, picture = null } = options;

                if (
                    !window
                        .require('WAWebNewsletterGatingUtils')
                        .isNewsletterCreationEnabled()
                ) {
                    return 'CreateChannelError: A channel creation is not enabled';
                }

                if (picture) {
                    picture = await window.WWebJS.cropAndResizeImage(picture, {
                        asDataUrl: true,
                        mimetype: 'image/jpeg',
                        size: 640,
                        quality: 1,
                    });
                }

                try {
                    response = await window
                        .require('WAWebNewsletterCreateQueryJob')
                        .createNewsletterQuery({
                            name: title,
                            description: description,
                            picture: picture,
                        });
                } catch (err) {
                    if (err.name === 'ServerStatusCodeError') {
                        return 'CreateChannelError: An error occupied while creating a channel';
                    }
                    throw err;
                }

                return {
                    title: title,
                    nid: window
                        .require('WAWebJidToWid')
                        .newsletterJidToWid(response.idJid),
                    inviteLink: `https://whatsapp.com/channel/${response.newsletterInviteLinkMetadataMixin.inviteCode}`,
                    createdAtTs:
                        response.newsletterCreationTimeMetadataMixin
                            .creationTimeValue,
                };
            },
            title,
            options,
        );
    }

    /**
     * Subscribe to channel
     * @param {string} channelId The channel ID
     * @returns {Promise<boolean>} Returns true if the operation completed successfully, false otherwise
     */
    async subscribeToChannel(channelId) {
        return await this.pupPage.evaluate(async (channelId) => {
            return await window.WWebJS.subscribeToUnsubscribeFromChannel(
                channelId,
                'Subscribe',
            );
        }, channelId);
    }

    /**
     * Options for unsubscribe from a channel
     * @typedef {Object} UnsubscribeOptions
     * @property {boolean} [deleteLocalModels = false] If true, after an unsubscription, it will completely remove a channel from the channel collection making it seem like the current user have never interacted with it. Otherwise it will only remove a channel from the list of channels the current user is subscribed to and will set the membership type for that channel to GUEST
     */

    /**
     * Unsubscribe from channel
     * @param {string} channelId The channel ID
     * @param {UnsubscribeOptions} options
     * @returns {Promise<boolean>} Returns true if the operation completed successfully, false otherwise
     */
    async unsubscribeFromChannel(channelId, options) {
        return await this.pupPage.evaluate(
            async (channelId, options) => {
                return await window.WWebJS.subscribeToUnsubscribeFromChannel(
                    channelId,
                    'Unsubscribe',
                    options,
                );
            },
            channelId,
            options,
        );
    }

    /**
     * Options for transferring a channel ownership to another user
     * @typedef {Object} TransferChannelOwnershipOptions
     * @property {boolean} [shouldDismissSelfAsAdmin = false] If true, after the channel ownership is being transferred to another user, the current user will be dismissed as a channel admin and will become to a channel subscriber.
     */

    /**
     * Transfers a channel ownership to another user.
     * Note: the user you are transferring the channel ownership to must be a channel admin.
     * @param {string} channelId
     * @param {string} newOwnerId
     * @param {TransferChannelOwnershipOptions} options
     * @returns {Promise<boolean>} Returns true if the operation completed successfully, false otherwise
     */
    async transferChannelOwnership(channelId, newOwnerId, options = {}) {
        return await this.pupPage.evaluate(
            async (channelId, newOwnerId, options) => {
                const channel = await window.WWebJS.getChat(channelId, {
                    getAsModel: false,
                });
                const newOwner =
                    window
                        .require('WAWebCollections')
                        .Contact.get(newOwnerId) ||
                    (await window
                        .require('WAWebCollections')
                        .Contact.find(newOwnerId));
                if (!channel.newsletterMetadata) {
                    await window
                        .require('WAWebCollections')
                        .NewsletterMetadataCollection.update(channel.id);
                }

                try {
                    await window
                        .require('WAWebChangeNewsletterOwnerAction')
                        .changeNewsletterOwnerAction(channel, newOwner);

                    if (options.shouldDismissSelfAsAdmin) {
                        const meContact = window
                            .require('WAWebContactCollection')
                            .getMeContact();
                        meContact &&
                            (await window
                                .require('WAWebNewsletterDemoteAdminJob')
                                .demoteNewsletterAdminAction(
                                    channel,
                                    meContact,
                                ));
                    }
                } catch (ignoredError) {
                    return false;
                }

                return true;
            },
            channelId,
            newOwnerId,
            options,
        );
    }

    /**
     * Searches for channels based on search criteria, there are some notes:
     * 1. The method finds only channels you are not subscribed to currently
     * 2. If you have never been subscribed to a found channel
     * or you have unsubscribed from it with {@link UnsubscribeOptions.deleteLocalModels} set to 'true',
     * the lastMessage property of a found channel will be 'null'
     *
     * @param {Object} searchOptions Search options
     * @param {string} [searchOptions.searchText = ''] Text to search
     * @param {Array<string>} [searchOptions.countryCodes = [your local region]] Array of country codes in 'ISO 3166-1 alpha-2' standart (@see https://en.wikipedia.org/wiki/ISO_3166-1_alpha-2) to search for channels created in these countries
     * @param {boolean} [searchOptions.skipSubscribedNewsletters = false] If true, channels that user is subscribed to won't appear in found channels
     * @param {number} [searchOptions.view = 0] View type, makes sense only when the searchText is empty. Valid values to provide are:
     * 0 for RECOMMENDED channels
     * 1 for TRENDING channels
     * 2 for POPULAR channels
     * 3 for NEW channels
     * @param {number} [searchOptions.limit = 50] The limit of found channels to be appear in the returnig result
     * @returns {Promise<Array<Channel>>} Returns an array of Channel objects or an empty array if no channels were found
     */
    async searchChannels(searchOptions = {}) {
        return await this.pupPage.evaluate(
            async ({
                searchText = '',
                countryCodes = [],
                skipSubscribedNewsletters = false,
                view = 0,
                limit = 50,
            }) => {
                searchText = searchText.trim();
                const currentRegion = window.require('WAWebL10N').getRegion();
                if (countryCodes.length === 0) countryCodes[0] = currentRegion;
                if (![0, 1, 2, 3].includes(view)) view = 0;

                const { countryCodesIso } = window.require(
                    'WAWebCountriesNativeCountryNames',
                );

                countryCodes =
                    countryCodes.length === 1 &&
                    countryCodes[0] === currentRegion
                        ? countryCodes
                        : countryCodes.filter((code) =>
                              Object.keys(countryCodesIso).includes(code),
                          );

                const viewTypeMapping = {
                    0: 'RECOMMENDED',
                    1: 'TRENDING',
                    2: 'POPULAR',
                    3: 'NEW',
                };

                searchOptions = {
                    searchText: searchText,
                    countryCodes: countryCodes,
                    skipSubscribedNewsletters: skipSubscribedNewsletters,
                    view: viewTypeMapping[view],
                    categories: [],
                    cursorToken: '',
                };

                const originalFunction = window.require(
                    'WAWebNewsletterGatingUtils',
                ).getNewsletterDirectoryPageSize;
                limit !== 50 &&
                    (window.require(
                        'WAWebNewsletterGatingUtils',
                    ).getNewsletterDirectoryPageSize = () => limit);

                const channels = (
                    await window
                        .require('WAWebNewsletterDirectorySearchAction')
                        .fetchNewsletterDirectories(searchOptions)
                ).newsletters;

                limit !== 50 &&
                    (window.require(
                        'WAWebNewsletterGatingUtils',
                    ).getNewsletterDirectoryPageSize = originalFunction);

                return channels
                    ? await Promise.all(
                          channels.map((channel) =>
                              window.WWebJS.getChatModel(channel, {
                                  isChannel: true,
                              }),
                          ),
                      )
                    : [];
            },
            searchOptions,
        );
    }

    /**
     * Deletes the channel you created
     * @param {string} channelId The ID of a channel to delete
     * @returns {Promise<boolean>} Returns true if the operation completed successfully, false otherwise
     */
    async deleteChannel(channelId) {
        return await this.pupPage.evaluate(async (channelId) => {
            const channel = await window.WWebJS.getChat(channelId, {
                getAsModel: false,
            });
            if (!channel) return false;
            try {
                await window
                    .require('WAWebNewsletterDeleteAction')
                    .deleteNewsletterAction(channel);
                return true;
            } catch (err) {
                if (err.name === 'ServerStatusCodeError') return false;
                throw err;
            }
        }, channelId);
    }

    /**
     * Get all current Labels
     * @returns {Promise<Array<Label>>}
     */
    async getLabels() {
        const labels = await this.pupPage.evaluate(async () => {
            return window.WWebJS.getLabels();
        });

        return labels.map((data) => new Label(this, data));
    }

    /**
     * Get all current Broadcast
     * @returns {Promise<Array<Broadcast>>}
     */
    async getBroadcasts() {
        const broadcasts = await this.pupPage.evaluate(async () => {
            return window.WWebJS.getAllStatuses();
        });
        return broadcasts.map((data) => new Broadcast(this, data));
    }

    /**
     * Get broadcast instance by current user ID
     * @param {string} contactId
     * @returns {Promise<Broadcast>}
     */
    async getBroadcastById(contactId) {
        const broadcast = await this.pupPage.evaluate(async (userId) => {
            let status;
            try {
                status = window.require('WAWebCollections').Status.get(userId);
                if (!status) {
                    status = await window
                        .require('WAWebCollections')
                        .Status.find(userId);
                }
            } catch {
                status = null;
            }

            if (status) return window.WWebJS.getStatusModel(status);
        }, contactId);
        return new Broadcast(this, broadcast);
    }

    /**
     * Revoke current own status messages
     * @param {string} messageId
     * @returns {Promise<void>}
     */
    async revokeStatusMessage(messageId) {
        return await this.pupPage.evaluate(async (msgId) => {
            const status = window
                .require('WAWebCollections')
                .Status.getMyStatus();
            if (!status) return;

            const msg =
                window.require('WAWebCollections').Msg.get(msgId) ||
                (
                    await window
                        .require('WAWebCollections')
                        .Msg.getMessagesById([msgId])
                )?.messages?.[0];
            if (!msg) return;

            if (!msg.id.fromMe || !msg.id.remote.isStatus())
                throw 'Invalid usage! Can only revoke the message its from own status broadcast';

            return await window
                .require('WAWebRevokeStatusAction')
                .sendStatusRevokeMsgAction(status, msg);
        }, messageId);
    }

    /**
     * Get Label instance by ID
     * @param {string} labelId
     * @returns {Promise<Label>}
     */
    async getLabelById(labelId) {
        const label = await this.pupPage.evaluate(async (labelId) => {
            return window.WWebJS.getLabel(labelId);
        }, labelId);

        return new Label(this, label);
    }

    /**
     * Get all Labels assigned to a chat
     * @param {string} chatId
     * @returns {Promise<Array<Label>>}
     */
    async getChatLabels(chatId) {
        const labels = await this.pupPage.evaluate(async (chatId) => {
            return window.WWebJS.getChatLabels(chatId);
        }, chatId);

        return labels.map((data) => new Label(this, data));
    }

    /**
     * Get all Chats for a specific Label
     * @param {string} labelId
     * @returns {Promise<Array<Chat>>}
     */
    async getChatsByLabelId(labelId) {
        const chatIds = await this.pupPage.evaluate(async (labelId) => {
            const label = window.require('WAWebCollections').Label.get(labelId);
            const labelItems = label.labelItemCollection.getModelsArray();
            return labelItems.reduce((result, item) => {
                if (item.parentType === 'Chat') {
                    result.push(item.parentId);
                }
                return result;
            }, []);
        }, labelId);

        return Promise.all(chatIds.map((id) => this.getChatById(id)));
    }

    /**
     * Gets all blocked contacts by host account
     * @returns {Promise<Array<Contact>>}
     */
    async getBlockedContacts() {
        const blockedContacts = await this.pupPage.evaluate(() => {
            let chatIds = window
                .require('WAWebCollections')
                .Blocklist.getModelsArray()
                .map((a) => a.id._serialized || a.id.$1);
            return Promise.all(
                chatIds.map((id) => window.WWebJS.getContact(id)),
            );
        });

        return blockedContacts.map((contact) =>
            ContactFactory.create(this.client, contact),
        );
    }

    /**
     * Sets the current user's profile picture.
     * @param {MessageMedia} media
     * @returns {Promise<boolean>} Returns true if the picture was properly updated.
     */
    async setProfilePicture(media) {
        const success = await this.pupPage.evaluate(
            (chatid, media) => {
                return window.WWebJS.setPicture(chatid, media);
            },
            this.info.wid._serialized,
            media,
        );

        return success;
    }

    /**
     * Deletes the current user's profile picture.
     * @returns {Promise<boolean>} Returns true if the picture was properly deleted.
     */
    async deleteProfilePicture() {
        const success = await this.pupPage.evaluate((chatid) => {
            return window.WWebJS.deletePicture(chatid);
        }, this.info.wid._serialized);

        return success;
    }

    /**
     * Change labels in chats
     * @param {Array<number|string>} labelIds
     * @param {Array<string>} chatIds
     * @returns {Promise<void>}
     */
    async addOrRemoveLabels(labelIds, chatIds) {
        return this.pupPage.evaluate(
            async (labelIds, chatIds) => {
                if (
                    ['smba', 'smbi'].indexOf(
                        window.require('WAWebConnModel').Conn.platform,
                    ) === -1
                ) {
                    throw '[LT01] Only Whatsapp business';
                }
                const labels = window.WWebJS.getLabels().filter(
                    (e) => labelIds.find((l) => l == e.id) !== undefined,
                );
                const chats = window
                    .require('WAWebCollections')
                    .Chat.filter((e) =>
                        chatIds.includes(e.id._serialized || e.id.$1),
                    );

                let actions = labels.map((label) => ({
                    id: label.id,
                    type: 'add',
                }));

                chats.forEach((chat) => {
                    (chat.labels || []).forEach((n) => {
                        if (!actions.find((e) => e.id == n)) {
                            actions.push({ id: n, type: 'remove' });
                        }
                    });
                });

                return await window
                    .require('WAWebCollections')
                    .Label.addOrRemoveLabels(actions, chats);
            },
            labelIds,
            chatIds,
        );
    }

    /**
     * An object that handles the information about the group membership request
     * @typedef {Object} GroupMembershipRequest
     * @property {Object} id The wid of a user who requests to enter the group
     * @property {Object} addedBy The wid of a user who created that request
     * @property {Object|null} parentGroupId The wid of a community parent group to which the current group is linked
     * @property {string} requestMethod The method used to create the request: NonAdminAdd/InviteLink/LinkedGroupJoin
     * @property {number} t The timestamp the request was created at
     */

    /**
     * Gets an array of membership requests
     * @param {string} groupId The ID of a group to get membership requests for
     * @returns {Promise<Array<GroupMembershipRequest>>} An array of membership requests
     */
    async getGroupMembershipRequests(groupId) {
        return await this.pupPage.evaluate(async (groupId) => {
            const groupWid = window
                .require('WAWebWidFactory')
                .createWid(groupId);
            return await window
                .require('WAWebApiMembershipApprovalRequestStore')
                .getMembershipApprovalRequests(groupWid);
        }, groupId);
    }

    /**
     * An object that handles the result for membership request action
     * @typedef {Object} MembershipRequestActionResult
     * @property {string} requesterId User ID whos membership request was approved/rejected
     * @property {number|undefined} error An error code that occurred during the operation for the participant
     * @property {string} message A message with a result of membership request action
     */

    /**
     * An object that handles options for {@link approveGroupMembershipRequests} and {@link rejectGroupMembershipRequests} methods
     * @typedef {Object} MembershipRequestActionOptions
     * @property {Array<string>|string|null} requesterIds User ID/s who requested to join the group, if no value is provided, the method will search for all membership requests for that group
     * @property {Array<number>|number|null} sleep The number of milliseconds to wait before performing an operation for the next requester. If it is an array, a random sleep time between the sleep[0] and sleep[1] values will be added (the difference must be >=100 ms, otherwise, a random sleep time between sleep[1] and sleep[1] + 100 will be added). If sleep is a number, a sleep time equal to its value will be added. By default, sleep is an array with a value of [250, 500]
     */

    /**
     * Approves membership requests if any
     * @param {string} groupId The group ID to get the membership request for
     * @param {MembershipRequestActionOptions} options Options for performing a membership request action
     * @returns {Promise<Array<MembershipRequestActionResult>>} Returns an array of requester IDs whose membership requests were approved and an error for each requester, if any occurred during the operation. If there are no requests, an empty array will be returned
     */
    async approveGroupMembershipRequests(groupId, options = {}) {
        return await this.pupPage.evaluate(
            async (groupId, options) => {
                const { requesterIds = null, sleep = [250, 500] } = options;
                return await window.WWebJS.membershipRequestAction(
                    groupId,
                    'Approve',
                    requesterIds,
                    sleep,
                );
            },
            groupId,
            options,
        );
    }

    /**
     * Rejects membership requests if any
     * @param {string} groupId The group ID to get the membership request for
     * @param {MembershipRequestActionOptions} options Options for performing a membership request action
     * @returns {Promise<Array<MembershipRequestActionResult>>} Returns an array of requester IDs whose membership requests were rejected and an error for each requester, if any occurred during the operation. If there are no requests, an empty array will be returned
     */
    async rejectGroupMembershipRequests(groupId, options = {}) {
        return await this.pupPage.evaluate(
            async (groupId, options) => {
                const { requesterIds = null, sleep = [250, 500] } = options;
                return await window.WWebJS.membershipRequestAction(
                    groupId,
                    'Reject',
                    requesterIds,
                    sleep,
                );
            },
            groupId,
            options,
        );
    }

    /**
     * Setting  autoload download audio
     * @param {boolean} flag true/false
     */
    async setAutoDownloadAudio(flag) {
        await this.pupPage.evaluate(async (flag) => {
            const autoDownload = window
                .require('WAWebUserPrefsGeneral')
                .getAutoDownloadAudio();
            if (autoDownload === flag) {
                return flag;
            }
            await window
                .require('WAWebUserPrefsGeneral')
                .setAutoDownloadAudio(flag);
            return flag;
        }, flag);
    }

    /**
     * Setting  autoload download documents
     * @param {boolean} flag true/false
     */
    async setAutoDownloadDocuments(flag) {
        await this.pupPage.evaluate(async (flag) => {
            const autoDownload = window
                .require('WAWebUserPrefsGeneral')
                .getAutoDownloadDocuments();
            if (autoDownload === flag) {
                return flag;
            }
            await window
                .require('WAWebUserPrefsGeneral')
                .setAutoDownloadDocuments(flag);
            return flag;
        }, flag);
    }

    /**
     * Setting  autoload download photos
     * @param {boolean} flag true/false
     */
    async setAutoDownloadPhotos(flag) {
        await this.pupPage.evaluate(async (flag) => {
            const autoDownload = window
                .require('WAWebUserPrefsGeneral')
                .getAutoDownloadPhotos();
            if (autoDownload === flag) {
                return flag;
            }
            await window
                .require('WAWebUserPrefsGeneral')
                .setAutoDownloadPhotos(flag);
            return flag;
        }, flag);
    }

    /**
     * Setting  autoload download videos
     * @param {boolean} flag true/false
     */
    async setAutoDownloadVideos(flag) {
        await this.pupPage.evaluate(async (flag) => {
            const autoDownload = window
                .require('WAWebUserPrefsGeneral')
                .getAutoDownloadVideos();
            if (autoDownload === flag) {
                return flag;
            }
            await window
                .require('WAWebUserPrefsGeneral')
                .setAutoDownloadVideos(flag);
            return flag;
        }, flag);
    }

    /**
     * Setting background synchronization.
     * NOTE: this action will take effect after you restart the client.
     * @param {boolean} flag true/false
     * @returns {Promise<boolean>}
     */
    async setBackgroundSync(flag) {
        return await this.pupPage.evaluate(async (flag) => {
            const backSync = window
                .require('WAWebUserPrefsNotifications')
                .getGlobalOfflineNotifications();
            if (backSync === flag) {
                return flag;
            }
            await window
                .require('WAWebUserPrefsNotifications')
                .setGlobalOfflineNotifications(flag);
            return flag;
        }, flag);
    }

    /**
     * Get user device count by ID
     * Each WaWeb Connection counts as one device, and the phone (if exists) counts as one
     * So for a non-enterprise user with one WaWeb connection it should return "2"
     * @param {string} userId
     * @returns {Promise<number>}
     */
    async getContactDeviceCount(userId) {
        return await this.pupPage.evaluate(async (userId) => {
            const devices = await window
                .require('WAWebApiDeviceList')
                .getDeviceIds([
                    window.require('WAWebWidFactory').createWid(userId),
                ]);
            if (
                devices &&
                devices.length &&
                devices[0] != null &&
                typeof devices[0].devices == 'object'
            ) {
                return devices[0].devices.length;
            }
            return 0;
        }, userId);
    }

    /**
     * Sync chat history conversation
     * @param {string} chatId
     * @return {Promise<boolean>} True if operation completed successfully, false otherwise.
     */
    async syncHistory(chatId) {
        return await this.pupPage.evaluate(async (chatId) => {
            const chatWid = window.require('WAWebWidFactory').createWid(chatId);
            const chat =
                window.require('WAWebCollections').Chat.get(chatWid) ??
                (await window.require('WAWebCollections').Chat.find(chatWid));
            if (chat?.endOfHistoryTransferType === 0) {
                await window
                    .require('WAWebSendNonMessageDataRequest')
                    .sendPeerDataOperationRequest(3, {
                        chatId: chat.id,
                    });
                return true;
            }
            return false;
        }, chatId);
    }

    /**
     * Generates a WhatsApp call link (video call or voice call)
     * @param {Date} startTime The start time of the call
     * @param {string} callType The type of a WhatsApp call link to generate, valid values are: `video` | `voice`
     * @returns {Promise<string>} The WhatsApp call link (https://call.whatsapp.com/video/XxXxXxXxXxXxXx) or an empty string if a generation failed.
     */
    async createCallLink(startTime, callType) {
        if (!['video', 'voice'].includes(callType)) {
            throw new (class CreateCallLinkError extends Error {
                constructor(m) {
                    super(m);
                }
            })(
                "Invalid 'callType' parameter value is provided. Valid values are: 'voice' | 'video'.",
            );
        }

        startTime = Math.floor(startTime.getTime() / 1000);

        return await this.pupPage.evaluate(
            async (startTimeTs, callType) => {
                const response = await window
                    .require('WAWebGenerateEventCallLink')
                    .createEventCallLink(startTimeTs, callType);
                return response ?? '';
            },
            startTime,
            callType,
        );
    }

    /**
     * Sends a response to the scheduled event message, indicating whether a user is going to attend the event or not
     * @param {number} response The response code to the scheduled event message. Valid values are: `0` for NONE response (removes a previous response) | `1` for GOING | `2` for NOT GOING | `3` for MAYBE going
     * @param {string} eventMessageId The scheduled event message ID
     * @returns {Promise<boolean>}
     */
    async sendResponseToScheduledEvent(response, eventMessageId) {
        if (![0, 1, 2, 3].includes(response)) return false;

        return await this.pupPage.evaluate(
            async (response, msgId) => {
                const eventMsg =
                    window.require('WAWebCollections').Msg.get(msgId) ||
                    (
                        await window
                            .require('WAWebCollections')
                            .Msg.getMessagesById([msgId])
                    )?.messages?.[0];
                if (!eventMsg) return false;

                await window
                    .require('WAWebSendEventResponseMsgAction')
                    .sendEventResponseMsg(response, eventMsg);
                return true;
            },
            response,
            eventMessageId,
        );
    }

    /**
     * Save new contact to user's addressbook or edit the existing one
     * @param {string} phoneNumber The contact's phone number in a format "17182222222", where "1" is a country code
     * @param {string} firstName
     * @param {string} lastName
     * @param {boolean} [syncToAddressbook = false] If set to true, the contact will also be saved to the user's address book on their phone. False by default
     * @returns {Promise<void>}
     */
    async saveOrEditAddressbookContact(
        phoneNumber,
        firstName,
        lastName,
        syncToAddressbook = false,
    ) {
        return await this.pupPage.evaluate(
            async (phoneNumber, firstName, lastName, syncToAddressbook) => {
                return await window
                    .require('WAWebSaveContactAction')
                    .saveContactAction({
                        firstName: firstName,
                        lastName: lastName,
                        phoneNumber: phoneNumber,
                        prevPhoneNumber: phoneNumber,
                        syncToAddressbook: syncToAddressbook,
                        username: undefined,
                    });
            },
            phoneNumber,
            firstName,
            lastName,
            syncToAddressbook,
        );
    }

    /**
     * Deletes the contact from user's addressbook
     * @param {string} phoneNumber The contact's phone number in a format "17182222222", where "1" is a country code
     * @returns {Promise<void>}
     */
    async deleteAddressbookContact(phoneNumber) {
        return await this.pupPage.evaluate(async (phoneNumber) => {
            const wid = window
                .require('WAWebWidFactory')
                .createWid(phoneNumber);
            return await window
                .require('WAWebDeleteContactAction')
                .deleteContactAction({ phoneNumber: wid });
        }, phoneNumber);
    }

    /**
     * Get lid and phone number for multiple users
     * @param {string[]} userIds - Array of user IDs
     * @returns {Promise<Array<{ lid: string, pn: string }>>}
     */
    async getContactLidAndPhone(userIds) {
        return await this.pupPage.evaluate(async (userIds) => {
            if (!Array.isArray(userIds)) userIds = [userIds];

            return await Promise.all(
                userIds.map(async (userId) => {
                    const { lid, phone } =
                        await window.WWebJS.enforceLidAndPnRetrieval(userId);

                    return {
                        lid: lid?._serialized || lid?.$1,
                        pn: phone?._serialized || phone?.$1,
                    };
                }),
            );
        }, userIds);
    }

    /**
     * Add or edit a customer note
     * @see https://faq.whatsapp.com/1433099287594476
     * @param {string} userId The ID of a customer to add a note to
     * @param {string} note The note to add
     * @returns {Promise<void>}
     */
    async addOrEditCustomerNote(userId, note) {
        return await this.pupPage.evaluate(
            async (userId, note) => {
                if (!window.require('WAWebBizGatingUtils').smbNotesV1Enabled())
                    return;

                return window
                    .require('WAWebNoteAction')
                    .noteAddAction(
                        'unstructured',
                        window
                            .require('WAWebWidToJid')
                            .widToUserJid(
                                window
                                    .require('WAWebWidFactory')
                                    .createWid(userId),
                            ),
                        note,
                    );
            },
            userId,
            note,
        );
    }

    /**
     * Get a customer note
     * @see https://faq.whatsapp.com/1433099287594476
     * @param {string} userId The ID of a customer to get a note from
     * @returns {Promise<{
     *    chatId: string,
     *    content: string,
     *    createdAt: number,
     *    id: string,
     *    modifiedAt: number,
     *    type: string
     * }>}
     */
    async getCustomerNote(userId) {
        return await this.pupPage.evaluate(async (userId) => {
            if (!window.require('WAWebBizGatingUtils').smbNotesV1Enabled())
                return null;

            const note = await window
                .require('WAWebNoteAction')
                .retrieveOnlyNoteForChatJid(
                    window
                        .require('WAWebWidToJid')
                        .widToUserJid(
                            window.require('WAWebWidFactory').createWid(userId),
                        ),
                );

            let serialized = note?.serialize();

            if (!serialized) return null;

            serialized.chatId = (() => {
                const _w = window
                    .require('WAWebJidToWid')
                    .userJidToUserWid(serialized.chatJid);
                return _w._serialized || _w.$1;
            })();
            delete serialized.chatJid;

            return serialized;
        }, userId);
    }

    /**
     * Get Poll Votes
     * @param {string} messageId
     * @return {Promise<Array<PollVote>>}
     */
    async getPollVotes(messageId) {
        const msg = await this.getMessageById(messageId);
        if (!msg) return [];
        if (msg.type != MessageTypes.POLL_CREATION)
            throw 'Invalid usage! Can only be used with a pollCreation message';

        const pollVotes = await this.pupPage.evaluate(async (msg) => {
            const msgKey = window
                .require('WAWebMsgKey')
                .fromString(msg.id._serialized);
            let pollVotes = await window
                .require('WAWebPollsVotesSchema')
                .getTable()
                .equals(['parentMsgKey'], msgKey.toString());

            return pollVotes.map((item) => {
                const typedArray = new Uint8Array(item.selectedOptionLocalIds);
                return {
                    ...item,
                    selectedOptionLocalIds: Array.from(typedArray),
                };
            });
        }, msg);

        return pollVotes.map(
            (pollVote) =>
                new PollVote(this.client, { ...pollVote, parentMessage: msg }),
        );
    }
}

module.exports = Client;
