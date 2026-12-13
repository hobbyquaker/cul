/**
 *      CUL/COC/SCC/CUNO / culfw Node.js module
 *      https://github.com/hobbyquaker/cul
 *
 *      Licensed under GPL v2
 *      Copyright (c) 2014-2026 hobbyquaker <hq@ccu.io> and contributors
 */

import {EventEmitter} from 'node:events';
import net from 'node:net';
import {SerialPort, ReadlineParser} from 'serialport';

import {commands, protocol, parseMessage, resolveProtocol, rssiPattern} from './lib/parse.js';
import {housecode as fhtHousecode} from './lib/fht.js';
import {deviceTypes as moritzDeviceTypes} from './lib/moritz.js';

const modes = {
    slowrf: {},
    moritz: {start: 'Zr', stop: 'Zx'},
    asksin: {start: 'Ar', stop: 'Ax'},
};

const defaultOptions = {
    connectionMode: 'serial',
    mode: 'SlowRF',
    init: true,
    parse: true,
    coc: false,
    scc: false,
    rssi: true,
    debug: false,
    repeat: false,
    networkTimeout: true,
    // Time the CUL gets to wake up before the init command is written, see
    // https://github.com/hobbyquaker/cul/pull/35
    initTimeout: 2000,
    // Reconnect delay in ms, false or 0 disables reconnecting
    reconnect: 10_000,
    // Open the connection from the constructor. false means open() has to be called
    autoOpen: true,
    // How long to wait for culfw to answer a query such as `T01` (the FHT housecode)
    queryTimeout: 1000,
};

// The options key that hands the parent to a stacked instance, see Cul#stack()
const PARENT = Symbol('parent');

class Cul extends EventEmitter {
    constructor(options = {}) {
        super();

        const parent = options[PARENT] || null;
        const config = {...defaultOptions, ...options};
        delete config[PARENT];
        if (parent) {
            // A stacked transceiver talks through its parent: no connection, no reconnect of its own,
            // and the stick is awake already
            config.connectionMode = parent.options.connectionMode;
            config.host = parent.options.host;
            config.reconnect = false;
            config.initTimeout = options.initTimeout ?? 0;
            config.logger = options.logger || parent.options.logger;
        }

        config.logger = config.logger || console.log;

        if (!modes[String(config.mode).toLowerCase()]) {
            throw new Error(
                'mode "' +
                    config.mode +
                    '" is unknown, use one of ' +
                    Object.keys(modes)
                        .map((m) => '"' + m + '"')
                        .join(', '),
            );
        }

        if (config.connectionMode !== 'serial' && config.connectionMode !== 'telnet') {
            throw new Error('connection mode "' + config.connectionMode + '" is unknown, use "serial" or "telnet"');
        }

        if (config.connectionMode === 'telnet' && !config.host) {
            throw new Error('no host defined');
        }

        if (config.maxAddress !== undefined) {
            if (!/^[\dA-Fa-f]{6}$/.test(String(config.maxAddress))) {
                throw new Error('maxAddress "' + config.maxAddress + '" is not 6 hex digits');
            }

            config.maxAddress = String(config.maxAddress).toLowerCase();
        }

        if (config.coc) {
            config.baudrate = config.baudrate || 38_400;
            config.serialport = config.serialport || '/dev/ttyACM0';
        } else if (config.scc) {
            config.baudrate = config.baudrate || 38_400;
            config.serialport = config.serialport || '/dev/ttyAMA0';
        } else {
            config.baudrate = config.baudrate || 9600;
            config.serialport = config.serialport || '/dev/ttyAMA0';
        }

        let initCmd = 0x01;
        if (config.rssi) {
            initCmd |= 0x20;
        }

        if (config.repeat) {
            initCmd |= 0x02;
        }

        config.initCmd = 'X' + initCmd.toString(16).padStart(2, '0');

        const mode = modes[String(config.mode).toLowerCase()];
        this.modeCmd = mode.start;
        this.stopCmd = mode.stop;

        this.options = config;
        this.connected = false;

        // Stacked transceivers (STACKABLE_CC): every level adds one `*` to what it writes, and
        // receives the lines that carry it
        this.parent = parent;
        this.stackLevel = parent ? parent.stackLevel + 1 : 0;
        this.child = null;

        this.transport = null;
        this.reconnectTimer = null;
        this.initTimer = null;
        this.watchdogTimer = null;
        this.closing = false;

        // The FHT housecode set on this connection: {code, done: Promise}, see fhtSetup()
        this.fht = null;
        // A pending query that waits for culfw's answer line: {match: RegExp, resolve}
        this.query = null;
        // MAX!: the message counter of frames we send, and the pairing window, see maxPair()
        this.maxCount = 0;
        this.maxPairing = null;

        if (config.signal) {
            if (config.signal.aborted) {
                this.closing = true;
            } else {
                config.signal.addEventListener('abort', () => this.close(), {once: true});
            }
        }

        if (config.autoOpen && !this.closing) {
            // Give the caller a chance to attach listeners before anything can be emitted
            queueMicrotask(() => {
                if (!this.closing) {
                    this.open().catch((error) => this.emit('error', error));
                }
            });
        }
    }

    /**
     * Open the connection. Resolves on `ready`, i.e. after culfw has acknowledged data reporting.
     *
     * @returns {Promise<void>}
     */
    open() {
        if (this.parent) {
            if (this.connected) {
                return Promise.resolve();
            }

            this.closing = false;
            const ready = this.once_('ready');
            if (this.parent.connected) {
                this.attach();
            }

            return ready;
        }

        if (this.transport) {
            return this.connected ? Promise.resolve() : this.once_('ready');
        }

        this.closing = false;
        const ready = this.once_('ready');
        this.connect();
        return ready;
    }

    /** @returns {Promise<void>} resolves when the named event fires, rejects on `error` */
    once_(event) {
        return new Promise((resolve, reject) => {
            const onEvent = () => {
                this.off('error', onError);
                resolve();
            };

            const onError = (error) => {
                this.off(event, onEvent);
                reject(error);
            };

            this.once(event, onEvent);
            this.once('error', onError);
        });
    }

    connect() {
        if (this.options.connectionMode === 'serial') {
            this.connectSerial();
        } else {
            this.connectTelnet();
        }
    }

    connectSerial() {
        const {options} = this;
        const parser = new ReadlineParser({delimiter: '\r\n'});
        const port = new SerialPort(
            {
                path: options.serialport,
                baudRate: options.baudrate,
                ...(options.binding ? {binding: options.binding} : {}),
            },
            (error) => {
                if (error) {
                    this.handleError(error);
                }
            },
        );

        this.transport = port;
        port.pipe(parser);
        parser.on('data', (data) => this.parse(data));

        port.on('open', () => {
            this.initialise();
        });

        port.on('close', () => this.handleClose());
        port.on('error', (error) => this.handleError(error));
    }

    connectTelnet() {
        const {options} = this;
        const socket = net.createConnection(Number.parseInt(options.port || 2323, 10), options.host);
        this.transport = socket;

        let buffer = '';
        socket.setEncoding('utf8');

        socket.on('connect', () => {
            this.patWatchdog();
            if (options.networkTimeout) {
                this.startWatchdog();
            }

            this.initialise();
        });

        socket.on('data', (chunk) => {
            buffer += chunk;
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop();
            for (const line of lines) {
                this.parse(line);
            }

            this.patWatchdog();
        });

        socket.on('close', () => this.handleClose());
        socket.on('error', (error) => this.handleError(error));
    }

    /** Send the init command (and the mode command) and emit `ready` */
    initialise() {
        const {options} = this;

        if (!options.init) {
            this.ready();
            return;
        }

        // Give the CUL enough time to wake up
        this.initTimer = setTimeout(async () => {
            this.initTimer = null;
            try {
                await this.write(options.initCmd);
                if (this.modeCmd) {
                    await this.write(this.modeCmd);
                }

                // MAX!: let culfw acknowledge the frames sent to our base address (culfw >= 1.52)
                if (this.modeCmd === modes.moritz.start && options.maxAddress) {
                    await this.write('Za' + options.maxAddress);
                }

                this.ready();
            } catch (error) {
                this.handleError(error);
            }
        }, options.initTimeout);
    }

    ready() {
        this.connected = true;
        this.emit('ready');
        this.child?.attach();
    }

    /**
     * Add a transceiver stacked on this one (a MAX!Cube or mapleCUN with several transceivers, FHEM's
     * STACKABLE_CC). It shares this instance's connection: what it writes gets one more `*` in front,
     * and the lines that start with `*` are handed to it without the prefix. It runs its own init
     * whenever this instance becomes ready, and closes with it. One stacked instance per level.
     *
     * @param {object} [options] the options of the stacked transceiver (`mode`, `init`, `rssi`,
     *     `parse`, `maxAddress`, ...); the connection options are taken from this instance
     * @returns {Cul}
     */
    stack(options = {}) {
        if (this.child) {
            throw new Error('there is a stacked CUL on this one already');
        }

        const child = new Cul({...options, autoOpen: false, [PARENT]: this});
        this.child = child;
        if (options.autoOpen ?? true) {
            queueMicrotask(() => {
                if (!child.closing && !child.connected) {
                    child.open().catch((error) => child.emit('error', error));
                }
            });
        }

        return child;
    }

    /** A stacked instance: the parent is ready, run our own init */
    attach() {
        if (this.closing || this.transport) {
            return;
        }

        this.transport = this.parent;
        this.initialise();
    }

    /** A stacked instance: the parent's connection is gone */
    detach() {
        if (!this.transport) {
            return;
        }

        this.reset();
        this.emit('close');
    }

    startWatchdog() {
        this.stopWatchdog();
        this.watchdogTimer = setInterval(() => {
            if (Date.now() - this.watchdog <= 5000) {
                return;
            }

            if (this.watchdogSecondTry) {
                // The answer to the command we wrote has not arrived
                this.handleError(new Error('Connection Timeout!'));
                this.reset();
                this.scheduleReconnect();
            } else {
                // First time: write a simple command and wait for an answer
                this.watchdogSecondTry = true;
                this.watchdog = Date.now();
                this.write('V').catch(() => {});
            }
        }, 2500);
        this.watchdogTimer.unref?.();
    }

    stopWatchdog() {
        if (this.watchdogTimer) {
            clearInterval(this.watchdogTimer);
            this.watchdogTimer = null;
        }
    }

    patWatchdog() {
        this.watchdog = Date.now();
        this.watchdogSecondTry = false;
    }

    handleError(error) {
        this.emit('error', error);

        // A transport that never opened does not always emit 'close' afterwards
        if (!this.connected && this.transport && !this.transport.isOpen && !(this.transport instanceof net.Socket)) {
            this.handleClose();
        }
    }

    handleClose() {
        if (!this.transport) {
            // Already handled - a transport can report both 'error' and 'close'
            return;
        }

        this.reset();
        this.emit('close');
        this.scheduleReconnect();
    }

    reset() {
        this.child?.detach();
        this.connected = false;
        // The next connection may be a different stick, or the housecode was changed meanwhile
        this.fht = null;
        if (this.query) {
            this.query.resolve(null);
            this.query = null;
        }

        this.stopWatchdog();
        if (this.initTimer) {
            clearTimeout(this.initTimer);
            this.initTimer = null;
        }

        this.transport = null;
    }

    scheduleReconnect() {
        if (this.closing || !this.options.reconnect || this.reconnectTimer) {
            return;
        }

        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (!this.closing) {
                this.connect();
            }
        }, this.options.reconnect);
        this.reconnectTimer.unref?.();
    }

    /**
     * Close the connection and stop reconnecting.
     *
     * @param {Function} [callback] optional, called when the connection is closed
     * @returns {Promise<void>}
     */
    close(callback) {
        const promise = (async () => {
            this.closing = true;
            this.maxPairStop();

            if (this.parent) {
                if (this.options.init && this.stopCmd && this.connected) {
                    await this.write(this.stopCmd).catch(() => {});
                }

                this.detach();
                if (this.parent.child === this) {
                    this.parent.child = null;
                }

                return;
            }

            if (this.reconnectTimer) {
                clearTimeout(this.reconnectTimer);
                this.reconnectTimer = null;
            }

            const transport = this.transport;
            if (!transport) {
                this.reset();
                return;
            }

            if (this.options.init && this.stopCmd && this.connected) {
                await this.write(this.stopCmd).catch(() => {});
            }

            // Wait for the transport's own 'close' - that is what drives handleClose(), which
            // resets the state and emits our 'close' event
            await new Promise((resolve) => {
                let done = false;
                const finish = () => {
                    if (!done) {
                        done = true;
                        resolve();
                    }
                };

                transport.once('close', finish);

                if (transport instanceof net.Socket) {
                    transport.end();
                } else if (transport.isOpen) {
                    transport.close(() => {});
                } else {
                    finish();
                }

                // Never hang on a transport that refuses to close
                setTimeout(finish, 2000).unref?.();
            });

            this.reset();
        })();

        return withCallback(promise, callback);
    }

    /**
     * Write a raw message to the CUL.
     *
     * @param {string} data the message, without the trailing CRLF
     * @param {Function} [callback] optional
     * @returns {Promise<void>}
     */
    write(data, callback) {
        const promise = new Promise((resolve, reject) => {
            const transport = this.transport;
            if (!transport) {
                reject(new Error('not connected'));
                return;
            }

            if (this.parent) {
                // The parent adds its own prefix and writes
                this.parent.write('*' + data).then(resolve, reject);
                return;
            }

            if (this.options.debug) {
                this.options.logger('->', data);
            }

            if (transport instanceof net.Socket) {
                transport.write(data + '\r\n', (error) => (error ? reject(error) : resolve()));
                return;
            }

            transport.write(data + '\r\n', (error) => {
                if (error) {
                    reject(error);
                    return;
                }

                transport.drain((drainError) => (drainError ? reject(drainError) : resolve()));
            });
        });

        return withCallback(promise, callback);
    }

    /**
     * Build a command with one of the protocol modules and send it.
     *
     * @param {string} name protocol name or culfw prefix, e.g. 'FS20', 'it', 'somfy'
     * @param {...any} args protocol arguments, an optional callback last
     * @returns {Promise<string|string[]>} the raw message(s) that were written
     */
    cmd(name, ...args) {
        let callback;
        if (typeof args[args.length - 1] === 'function') {
            callback = args.pop();
        }

        const promise = (async () => {
            let key = String(name).toLowerCase();
            if (commands[String(name)]) {
                key = commands[String(name)].toLowerCase();
            }

            const module = protocol[key];
            if (!module || typeof module.cmd !== 'function') {
                throw new Error('cmd ' + key + ' not implemented');
            }

            if (key === 'moritz') {
                // Sent from our base address, with our message counter, unless given
                args[1] = {src: this.options.maxAddress, msgcnt: this.nextMaxCount(), ...args[1]};
            }

            const message = module.cmd(...args);
            if (!message) {
                throw new Error('cmd ' + key + ' ' + JSON.stringify(args) + ' failed');
            }

            if (key === 'fht') {
                await this.fhtSetup(args[0]);
            }

            for (const line of Array.isArray(message) ? message : [message]) {
                await this.write(line);
            }

            return message;
        })();

        return withCallback(promise, callback);
    }

    /** @returns {number} the next MAX! message counter, 0 ... 255 */
    nextMaxCount() {
        this.maxCount = (this.maxCount + 1) & 0xff;
        return this.maxCount;
    }

    /**
     * Open a MAX! pairing window: a device in pairing mode that sends a `PairPing` to anyone is
     * answered with a `PairPong` from `maxAddress` and becomes paired to it. Needs `maxAddress`.
     * Calling it again while a window is open restarts the timeout.
     *
     * @param {object} [options]
     * @param {number} [options.timeout] ms the window stays open, default 60000
     * @returns {Promise<object[]>} resolves when the window closes, with the devices paired in it
     */
    maxPair({timeout = 60_000} = {}) {
        if (!this.options.maxAddress) {
            return Promise.reject(new Error('MAX! pairing needs the maxAddress option'));
        }

        if (this.maxPairing) {
            clearTimeout(this.maxPairing.timer);
        } else {
            let resolve;
            const done = new Promise((r) => {
                resolve = r;
            });
            this.maxPairing = {devices: [], resolve, done};
        }

        // Not unref'd: whoever awaits the window should not see the process exit under them
        this.maxPairing.timer = setTimeout(() => this.maxPairStop(), timeout);
        return this.maxPairing.done;
    }

    /** Close the MAX! pairing window early */
    maxPairStop() {
        const pairing = this.maxPairing;
        if (!pairing) {
            return;
        }

        clearTimeout(pairing.timer);
        this.maxPairing = null;
        pairing.resolve(pairing.devices);
    }

    /**
     * Answer a MAX! `PairPing` the way FHEM's CUL_MAX does. The destination tells the two variants
     * apart: `000000` is a device that can be paired to anyone - answered only while the pairing
     * window is open; our own address is one of ours that lost its pairing state (battery change) -
     * always answered. A device that pings another base is left alone.
     *
     * @param {object} message the parsed PairPing
     */
    maxPairPing(message) {
        const base = this.options.maxAddress;
        const {data} = message;
        const repair = data.dst === base;
        if (!base || (data.dst !== '000000' && !repair) || (!repair && !this.maxPairing)) {
            return;
        }

        const device = {
            address: message.address,
            device: moritzDeviceTypes[data.type] ?? data.type,
            // The serial is ASCII, culfw sends it as hex
            serial: Buffer.from(data.serial || '', 'hex').toString('latin1'),
            firmware: data.firmware === null ? '' : Math.floor(data.firmware / 16) + '.' + (data.firmware % 16),
            testresult: data.testresult,
            repair,
            base,
        };

        this.cmd('MORITZ', 'PairPong', {dst: message.address}).then(
            () => {
                const pairing = this.maxPairing;
                if (pairing) {
                    // The device repeats its PairPing until it hears the PairPong, report it once
                    if (pairing.devices.some((known) => known.address === device.address)) {
                        return;
                    }

                    pairing.devices.push(device);
                }

                this.emit('maxPair', device);
            },
            (error) => this.emit('error', error),
        );
    }

    /**
     * Make sure culfw uses the given FHT housecode, once per connection.
     *
     * Writing `T01<code>` stores the code in culfw's EEPROM and clears its FHT send buffer, which
     * drops every FHT command still waiting there for its thermostat. So the code is read with `T01`
     * first and only written when it differs, and not again until the connection is re-established
     * or another code is asked for.
     *
     * @param {string} code 4 hex digits
     * @returns {Promise<void>}
     */
    fhtSetup(code) {
        const wanted = String(code).toUpperCase();
        if (this.fht?.code === wanted) {
            return this.fht.done;
        }

        const state = {code: wanted};
        state.done = (async () => {
            const current = await this.query_('T01', /^[\dA-Fa-f]{4}$/);
            if (current?.toUpperCase() !== wanted) {
                await this.write(fhtHousecode(wanted));
            }
        })();
        // A failed attempt is retried with the next command
        state.done.catch(() => {
            if (this.fht === state) {
                this.fht = null;
            }
        });
        this.fht = state;
        return state.done;
    }

    /**
     * Write a command and wait for the answer line matching `match`. The answer is not emitted as
     * `data`. Resolves with the line, or with null when nothing arrives within `queryTimeout`.
     *
     * @param {string} data the command
     * @param {RegExp} match
     * @returns {Promise<string|null>}
     */
    async query_(data, match) {
        // One query at a time, culfw answers in order
        while (this.query) {
            await this.query.done;
        }

        let resolve;
        const done = new Promise((r) => {
            resolve = r;
        });
        const timer = setTimeout(() => finish(null), this.options.queryTimeout);
        timer.unref?.();
        const finish = (line) => {
            clearTimeout(timer);
            if (this.query === query) {
                this.query = null;
            }

            resolve(line);
        };

        const query = {match, resolve: finish, done};
        this.query = query;

        try {
            await this.write(data);
        } catch (error) {
            finish(null);
            throw error;
        }

        return done;
    }

    /**
     * Parse a message and emit `data`. Normally called internally.
     *
     * @param {string} data the line received from culfw
     */
    parse(data) {
        if (!data) {
            return;
        }

        data = data.toString().trim();
        if (!data) {
            return;
        }

        if (this.child && data.startsWith('*')) {
            this.child.parse(data.slice(1));
            return;
        }

        if (this.query?.match.test(data)) {
            this.query.resolve(data);
            return;
        }

        const message = this.options.parse ? parseMessage(data, this.options.rssi) : {};
        if (this.stackLevel > 0) {
            message.stackLevel = this.stackLevel;
        }

        this.emit('data', data, message);

        if (message.protocol === 'MORITZ' && message.data?.msgType === 'PairPing') {
            this.maxPairPing(message);
        }
    }
}

/** Bridge a promise to an optional node style callback without swallowing rejections */
function withCallback(promise, callback) {
    if (typeof callback !== 'function') {
        return promise;
    }

    promise.then(
        (result) => callback(null, result),
        (error) => callback(error),
    );
    return promise.catch(() => {});
}

export default Cul;
export {Cul, commands, protocol, parseMessage, resolveProtocol, rssiPattern, Cul as 'module.exports'};
