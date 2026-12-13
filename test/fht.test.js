import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';

import Cul from '../index.js';
import * as fht from '../lib/fht.js';

// Long enough for Nagle: back-to-back small writes on a socket wait for the ACK of the first
const settle = (ms = 100) => new Promise((resolve) => setTimeout(resolve, ms));

test('fht.cmd() encodes values', async (t) => {
    await t.test('a temperature command always takes a temperature', () => {
        // 21 °C is 42 half degrees = 0x2a, not the raw byte 0x21 (16.5 °C)
        assert.equal(fht.cmd('1234', '0102', 'desired-temp', '21'), 'T0102412A');
        assert.equal(fht.cmd('1234', '0102', 'desired-temp', 21), 'T0102412A');
        assert.equal(fht.cmd('1234', '0102', 'desired-temp', '10'), 'T01024114');
        assert.equal(fht.cmd('1234', '0102', 'desired-temp', '30'), 'T0102413C');
        assert.equal(fht.cmd('1234', '0102', 'desired-temp', '21.5'), 'T0102412B');
        assert.equal(fht.cmd('1234', '0102', 'day-temp', '21'), 'T0102822A');
        assert.equal(fht.cmd('1234', '0102', 'night-temp', 17), 'T01028422');
        assert.equal(fht.cmd('1234', '0102', 'windowopen-temp', '12'), 'T01028A18');
    });

    await t.test('a raw byte is written as 0x..', () => {
        assert.equal(fht.cmd('1234', '0102', 'desired-temp', '0x21'), 'T01024121');
        assert.equal(fht.cmd('1234', '0102', 'mode', '0x00'), 'T01023E00');
        assert.equal(fht.cmd('1234', '0102', '0x41', '0x2a'), 'T0102412A');
    });

    await t.test('bare hex is no longer a raw byte', () => {
        assert.equal(fht.cmd('1234', '0102', 'desired-temp', '2A'), false);
        assert.equal(fht.cmd('1234', '0102', 'mode', '00'), false);
        assert.equal(fht.cmd('1234', '0102', 'mon-from1', '24'), false);
        assert.equal(fht.cmd('1234', '0102', 'desired-temp', '21abc'), false);
        assert.equal(fht.cmd('1234', '0102', 'desired-temp', ''), false);
        assert.equal(fht.cmd('1234', '0102', 'desired-temp', '200'), false);
    });

    await t.test('the command may be given as its code', () => {
        assert.equal(fht.cmd('1234', '0102', '41', '21'), 'T0102412A');
    });

    await t.test('lowtemp-offset takes whole degrees, 1 ... 5', () => {
        assert.equal(fht.cmd('1234', '0102', 'lowtemp-offset', '3'), 'T01028503');
        assert.equal(fht.cmd('1234', '0102', 'lowtemp-offset', '6'), false);
        assert.equal(fht.cmd('1234', '0102', 'lowtemp-offset', '2.5'), false);
        assert.equal(fht.parse('T0102856903').data.value, 3);
    });

    await t.test('mode and week program', () => {
        assert.equal(fht.cmd('1234', '0102', 'mode', 'MANU'), 'T01023E01');
        assert.equal(fht.cmd('1234', '0102', 'mon-from1', '06:00'), 'T01021424');
    });

    await t.test('the frame is returned alone, the housecode has its own builder', () => {
        assert.equal(typeof fht.cmd('1234', '0102', 'desired-temp', 21), 'string');
        assert.equal(fht.housecode('12ab'), 'T0112AB');
        assert.equal(fht.housecode('12'), false);
        assert.equal(fht.cmd('12', '0102', 'desired-temp', 21), false);
    });
});

/**
 * A CUNO that answers `T01` with its stored housecode and stores what `T01xxxx` sets.
 *
 * @param {object} [options]
 * @param {string} [options.housecode] the code stored in the fake EEPROM
 * @param {boolean} [options.answer] false: ignore the query, like a firmware without FHT support
 */
async function fakeCul({housecode = '0000', answer = true} = {}) {
    const received = [];
    const sockets = new Set();
    const state = {housecode, connections: 0};
    const server = net.createServer((socket) => {
        state.connections++;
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
                if (line === 'T01' && answer) {
                    socket.write(state.housecode + '\r\n');
                } else if (/^T01[\dA-F]{4}$/.test(line)) {
                    state.housecode = line.slice(3);
                }
            }
        });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    const stop = async (cul) => {
        await cul?.close().catch(() => {});
        for (const socket of sockets) {
            socket.destroy();
        }

        await new Promise((resolve) => server.close(resolve));
    };

    const open = async (options = {}) => {
        const cul = new Cul({
            connectionMode: 'telnet',
            host: '127.0.0.1',
            port: server.address().port,
            initTimeout: 5,
            queryTimeout: 50,
            reconnect: false,
            ...options,
        });
        await cul.open();
        return cul;
    };

    return {received, state, sockets, stop, open};
}

test('Cul#cmd(FHT) sets the housecode once per connection', async (t) => {
    await t.test('two commands send T01xxxx once', async () => {
        const fake = await fakeCul({housecode: '0000'});
        let cul;
        try {
            cul = await fake.open();
            const data = [];
            cul.on('data', (raw) => data.push(raw));

            assert.equal(await cul.cmd('FHT', '1234', '0102', 'desired-temp', 21), 'T0102412A');
            await cul.cmd('FHT', '1234', '0102', 'desired-temp', 22);
            await settle();

            assert.deepEqual(fake.received, ['X21', 'T01', 'T011234', 'T0102412A', 'T0102412C']);
            // The answer to the query is consumed, not emitted
            assert.deepEqual(data, []);
        } finally {
            await fake.stop(cul);
        }
    });

    await t.test('a housecode that is already set is not written again', async () => {
        const fake = await fakeCul({housecode: '1234'});
        let cul;
        try {
            cul = await fake.open();
            await cul.cmd('FHT', '1234', '0102', 'desired-temp', 21);
            await cul.cmd('FHT', '1234', '0203', 'night-temp', 17);
            await settle();

            assert.deepEqual(fake.received, ['X21', 'T01', 'T0102412A', 'T02038422']);
        } finally {
            await fake.stop(cul);
        }
    });

    await t.test('commands issued together share one query', async () => {
        const fake = await fakeCul({housecode: '0000'});
        let cul;
        try {
            cul = await fake.open();
            await Promise.all([
                cul.cmd('FHT', '1234', '0102', 'desired-temp', 21),
                cul.cmd('FHT', '1234', '0203', 'desired-temp', 19),
            ]);
            await settle();

            assert.deepEqual(
                fake.received.filter((line) => /^T01([\dA-F]{4})?$/.test(line)),
                ['T01', 'T011234'],
            );
            assert.ok(fake.received.includes('T0102412A'));
            assert.ok(fake.received.includes('T02034126'));
        } finally {
            await fake.stop(cul);
        }
    });

    await t.test('without an answer the housecode is set, once', async () => {
        const fake = await fakeCul({housecode: '1234', answer: false});
        let cul;
        try {
            cul = await fake.open();
            await cul.cmd('FHT', '1234', '0102', 'desired-temp', 21);
            await cul.cmd('FHT', '1234', '0102', 'desired-temp', 22);
            await settle();

            assert.deepEqual(fake.received, ['X21', 'T01', 'T011234', 'T0102412A', 'T0102412C']);
        } finally {
            await fake.stop(cul);
        }
    });

    await t.test('another housecode is set when asked for', async () => {
        const fake = await fakeCul({housecode: '1234'});
        let cul;
        try {
            cul = await fake.open();
            await cul.cmd('FHT', '1234', '0102', 'desired-temp', 21);
            await cul.cmd('FHT', '5678', '0102', 'desired-temp', 21);
            await settle();

            assert.deepEqual(fake.received, ['X21', 'T01', 'T0102412A', 'T01', 'T015678', 'T0102412A']);
        } finally {
            await fake.stop(cul);
        }
    });

    await t.test('a reconnect checks the housecode again', async () => {
        const fake = await fakeCul({housecode: '0000'});
        let cul;
        try {
            cul = await fake.open({reconnect: 20});
            cul.on('error', () => {});
            await cul.cmd('FHT', '1234', '0102', 'desired-temp', 21);
            await settle();

            // The stick was swapped for one with another code while the connection was down
            const readyAgain = new Promise((resolve) => cul.once('ready', resolve));
            fake.state.housecode = '0000';
            for (const socket of fake.sockets) {
                socket.destroy();
            }

            await readyAgain;
            await cul.cmd('FHT', '1234', '0102', 'desired-temp', 22);
            await settle();

            assert.deepEqual(fake.received, [
                'X21',
                'T01',
                'T011234',
                'T0102412A',
                'X21',
                'T01',
                'T011234',
                'T0102412C',
            ]);
        } finally {
            await fake.stop(cul);
        }
    });
});
