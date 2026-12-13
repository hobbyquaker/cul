import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';

import Cul from '../index.js';

// Long enough for Nagle: back-to-back small writes on a socket wait for the ACK of the first
const settle = (ms = 100) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A CUNO with stacked transceivers, as FHEM's STACKABLE_CC expects one: every level adds one `*` in
 * front of commands and received lines. No capture from a real stack exists - this follows FHEM's
 * 00_CUL.pm / 16_STACKABLE_CC.pm.
 */
async function stackServer(onLine) {
    const received = [];
    const sockets = new Set();
    let connections = 0;
    const server = net.createServer((socket) => {
        connections++;
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.setEncoding('utf8');
        let buffer = '';
        socket.on('data', (chunk) => {
            buffer += chunk;
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop();
            for (const line of lines) {
                received.push(line);
                onLine?.(line, socket);
            }
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    const send = (line) => {
        for (const socket of sockets) {
            socket.write(line + '\r\n');
        }
    };

    const drop = () => {
        for (const socket of sockets) {
            socket.destroy();
        }
    };

    const stop = async (cul) => {
        await cul?.close().catch(() => {});
        drop();
        await new Promise((resolve) => server.close(resolve));
    };

    return {received, send, drop, stop, port: server.address().port, connections: () => connections};
}

const base = (port, options = {}) =>
    new Cul({connectionMode: 'telnet', host: '127.0.0.1', port, initTimeout: 5, reconnect: false, ...options});

test('stacked CULs', async (t) => {
    await t.test('each level runs its own init behind its prefix', async () => {
        const server = await stackServer();
        const cul = base(server.port);
        try {
            const level1 = cul.stack({mode: 'MORITZ'});
            const level2 = level1.stack({rssi: false});
            await Promise.all([cul.open(), level1.open(), level2.open()]);
            await settle();

            assert.deepEqual(server.received, ['X21', '*X21', '*Zr', '**X01']);
            assert.equal(level1.stackLevel, 1);
            assert.equal(level2.stackLevel, 2);
            assert.equal(level2.connected, true);
        } finally {
            await server.stop(cul);
        }
    });

    await t.test('received lines go to their level without the prefix', async () => {
        const server = await stackServer();
        const cul = base(server.port);
        try {
            const level1 = cul.stack({mode: 'MORITZ'});
            const level2 = level1.stack();
            await Promise.all([cul.open(), level1.open(), level2.open()]);

            const got = {0: [], 1: [], 2: []};
            cul.on('data', (raw, message) => got[0].push([raw, message]));
            level1.on('data', (raw, message) => got[1].push([raw, message]));
            level2.on('data', (raw, message) => got[2].push([raw, message]));

            server.send('F6C480011E5');
            server.send('*Z0B0100011234560A1B2C00001E');
            server.send('**K1145525828');
            await settle();

            assert.equal(got[0].length, 1);
            assert.equal(got[0][0][1].protocol, 'FS20');
            assert.equal(got[0][0][1].stackLevel, undefined);

            assert.equal(got[1].length, 1);
            assert.equal(got[1][0][0], 'Z0B0100011234560A1B2C00001E');
            assert.equal(got[1][0][1].protocol, 'MORITZ');
            assert.equal(got[1][0][1].data.msgType, 'PairPong');
            assert.equal(got[1][0][1].stackLevel, 1);

            assert.equal(got[2].length, 1);
            assert.equal(got[2][0][0], 'K1145525828');
            assert.equal(got[2][0][1].device, 'S300TH');
            assert.equal(got[2][0][1].stackLevel, 2);
        } finally {
            await server.stop(cul);
        }
    });

    await t.test('commands, queries and per-level state go through the prefix', async () => {
        // The level 1 transceiver answers its FHT housecode query
        const server = await stackServer((line, socket) => {
            if (line === '*T01') {
                socket.write('*1234\r\n');
            }
        });
        const cul = base(server.port, {queryTimeout: 50});
        try {
            const level1 = cul.stack({queryTimeout: 200});
            await Promise.all([cul.open(), level1.open()]);
            const data = [];
            level1.on('data', (raw) => data.push(raw));

            await level1.cmd('FS20', '6C48', '01', 'on');
            await level1.cmd('FHT', '1234', '0102', 'desired-temp', 21);
            await cul.cmd('FHT', '1234', '0102', 'desired-temp', 21).catch(() => {});
            await settle();

            assert.deepEqual(server.received.slice(2, 5), ['*F6C480111', '*T01', '*T0102412A']);
            // The base has a housecode of its own: it is asked separately
            assert.equal(server.received[5], 'T01');
            assert.deepEqual(data, []);
        } finally {
            await server.stop(cul);
        }
    });

    await t.test('a reconnect re-initialises every level', async () => {
        const server = await stackServer();
        const cul = base(server.port, {reconnect: 20});
        cul.on('error', () => {});
        try {
            const level1 = cul.stack({mode: 'MORITZ'});
            await Promise.all([cul.open(), level1.open()]);
            await settle();

            const closed = new Promise((resolve) => level1.once('close', resolve));
            const readyAgain = new Promise((resolve) => level1.once('ready', resolve));
            server.drop();
            await closed;
            assert.equal(level1.connected, false);
            await readyAgain;
            await settle();

            assert.equal(server.connections(), 2);
            assert.deepEqual(server.received, ['X21', '*X21', '*Zr', 'X21', '*X21', '*Zr']);
            assert.equal(level1.connected, true);
        } finally {
            await server.stop(cul);
        }
    });

    await t.test('closing a level stops it and leaves the connection open', async () => {
        const server = await stackServer();
        const cul = base(server.port);
        try {
            const level1 = cul.stack({mode: 'MORITZ'});
            await Promise.all([cul.open(), level1.open()]);

            const closed = new Promise((resolve) => level1.once('close', resolve));
            await level1.close();
            await closed;
            await settle();

            assert.deepEqual(server.received, ['X21', '*X21', '*Zr', '*Zx']);
            assert.equal(level1.connected, false);
            assert.equal(cul.connected, true);
            await assert.rejects(() => level1.write('V'), /not connected/);

            // Without a stacked instance the base sees the prefixed lines, as before
            const data = [];
            cul.on('data', (raw) => data.push(raw));
            server.send('*V 1.67 CUL868');
            await settle();
            assert.deepEqual(data, ['*V 1.67 CUL868']);

            // A new level can be stacked again
            const again = cul.stack();
            await again.open();
            assert.equal(again.connected, true);
        } finally {
            await server.stop(cul);
        }
    });

    await t.test('closing the base closes the stacked levels', async () => {
        const server = await stackServer();
        const cul = base(server.port);
        try {
            const level1 = cul.stack();
            await Promise.all([cul.open(), level1.open()]);
            const closed = new Promise((resolve) => level1.once('close', resolve));
            await cul.close();
            await closed;
            assert.equal(level1.connected, false);
        } finally {
            await server.stop(cul);
        }
    });

    await t.test('one stacked instance per level', async () => {
        const cul = new Cul({autoOpen: false});
        cul.stack({autoOpen: false});
        assert.throws(() => cul.stack(), /stacked/);
    });

    await t.test('a stacked instance opens once its parent is ready', async () => {
        const server = await stackServer();
        const cul = base(server.port, {autoOpen: false});
        try {
            const level1 = cul.stack();
            const ready = new Promise((resolve) => level1.once('ready', resolve));
            await settle(20);
            assert.equal(level1.connected, false);
            await cul.open();
            await ready;
            assert.equal(level1.connected, true);
        } finally {
            await server.stop(cul);
        }
    });
});
