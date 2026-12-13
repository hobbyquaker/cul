import test from 'node:test';
import assert from 'node:assert/strict';
import {SerialPortMock} from 'serialport';

import Cul from '../index.js';
import * as moritz from '../lib/moritz.js';
import {parseMessage} from '../lib/parse.js';

const MockBinding = SerialPortMock.binding;
const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

// The expected frames are built by hand the way FHEM's CUL_MAX_Send does it:
//   $packet = $msgcnt . $flags . $msgCmd2Id{$cmd} . $src . $dst . $groupId . $payload;
//   $packet = sprintf("%02x", length($packet)/2) . $packet;   then IOWrite("Zs" . $packet)
// with flags '00' and group id '00', and for associate (10_MAX.pm)
//   $payload = sprintf("%s%02x", $dest, $destType)

test('moritz.cmd() builds frames as FHEM does', async (t) => {
    await t.test('PairPong', () => {
        // CUL_MAX_Send($hash, 'PairPong', '0a1b2c', '00') from base 123456, msgcnt 1
        assert.equal(moritz.cmd('PairPong', {src: '123456', dst: '0a1b2c', msgcnt: 1}), 'Zs0b0100011234560a1b2c0000');
    });

    await t.test('AddLinkPartner and RemoveLinkPartner', () => {
        // set <wall thermostat 0a1b2c> associate <radiator valve 0d0e0f> (type 1, HeatingThermostat)
        assert.equal(
            moritz.cmd('AddLinkPartner', {
                src: '123456',
                dst: '0a1b2c',
                msgcnt: 0x2a,
                partner: '0d0e0f',
                partnerType: 'HeatingThermostat',
            }),
            'Zs0e2a00201234560a1b2c000d0e0f01',
        );
        // and the other direction: the valve gets the wall thermostat (type 3)
        assert.equal(
            moritz.cmd('AddLinkPartner', {
                src: '123456',
                dst: '0d0e0f',
                msgcnt: 0x2b,
                partner: '0a1b2c',
                partnerType: 3,
            }),
            'Zs0e2b00201234560d0e0f000a1b2c03',
        );
        assert.equal(
            moritz.cmd('RemoveLinkPartner', {
                src: '123456',
                dst: '0a1b2c',
                msgcnt: 0xff,
                partner: '0D0E0F',
                partnerType: 1,
            }),
            'Zs0eff00211234560a1b2c000d0e0f01',
        );
    });

    await t.test('the frame parses back', () => {
        const message = parseMessage('Z0e2a00201234560a1b2c000d0e0f01', false);
        assert.equal(message.data.msgType, 'AddLinkPartner');
        assert.equal(message.data.src, '123456');
        assert.equal(message.data.dst, '0a1b2c');
        assert.deepEqual(message.data.linkPartner, {address: '0d0e0f', device: 'HeatingThermostat'});
    });

    await t.test('invalid arguments', () => {
        assert.equal(moritz.cmd('SetTemperature', {src: '123456', dst: '0a1b2c'}), false);
        assert.equal(moritz.cmd('PairPong', {src: '12345', dst: '0a1b2c'}), false);
        assert.equal(moritz.cmd('PairPong', {src: '123456'}), false);
        assert.equal(moritz.cmd('PairPong', {src: '123456', dst: '0a1b2c', msgcnt: 256}), false);
        assert.equal(moritz.cmd('AddLinkPartner', {src: '123456', dst: '0a1b2c', partner: '0d0e0f'}), false);
        assert.equal(
            moritz.cmd('AddLinkPartner', {src: '123456', dst: '0a1b2c', partner: '0d0e0f', partnerType: 'Nope'}),
            false,
        );
        assert.equal(moritz.cmd('PairPong'), false);
    });
});

/** A CUL in MORITZ mode on the serial mock, with the base address 123456 */
async function maxCul(path, options = {}) {
    MockBinding.createPort(path, {echo: false, record: true});
    const cul = new Cul({
        serialport: path,
        binding: MockBinding,
        mode: 'MORITZ',
        rssi: false,
        initTimeout: 5,
        reconnect: false,
        ...options,
    });
    await cul.open();
    const port = cul.transport.port;
    const sent = () => port.recording.toString().split('\r\n').filter(Boolean);
    const receive = (line) => port.emitData(Buffer.from(line + '\r\n'));
    return {cul, sent, receive};
}

// PairPing from 0a1b2c: firmware 0x10, type 1 (HeatingThermostat), testresult 0, serial "KEQ0123456"
const serialHex = Buffer.from('KEQ0123456').toString('hex');
const pairPing = (dst) => {
    const packet = '00' + '04' + '00' + '0a1b2c' + dst + '00' + '10' + '01' + '00' + serialHex;
    return 'Z' + (packet.length / 2).toString(16).padStart(2, '0').toUpperCase() + packet.toUpperCase();
};

test('MAX! pairing', async (t) => {
    t.afterEach(() => MockBinding.reset());

    await t.test('maxAddress is validated and set with Za at init', async () => {
        assert.throws(() => new Cul({maxAddress: '12345', autoOpen: false}), /maxAddress/);
        const {cul, sent} = await maxCul('/dev/max0', {maxAddress: '12ABCD'});
        assert.deepEqual(sent(), ['X01', 'Zr', 'Za12abcd']);
        await cul.close();
    });

    await t.test('a PairPing to anyone is answered only while the window is open', async () => {
        const {cul, sent, receive} = await maxCul('/dev/max1', {maxAddress: '123456'});
        const paired = [];
        cul.on('maxPair', (device) => paired.push(device));

        receive(pairPing('000000'));
        await settle();
        assert.deepEqual(sent(), ['X01', 'Zr', 'Za123456']);

        const window = cul.maxPair({timeout: 1000});
        receive(pairPing('000000'));
        await settle();
        // the device repeats its ping until it hears us: answered again, reported once
        receive(pairPing('000000'));
        await settle();
        cul.maxPairStop();
        const devices = await window;

        assert.deepEqual(sent().slice(3), ['Zs0b0100011234560a1b2c0000', 'Zs0b0200011234560a1b2c0000']);
        assert.equal(paired.length, 1);
        assert.deepEqual(devices, paired);
        assert.deepEqual(paired[0], {
            address: '0a1b2c',
            device: 'HeatingThermostat',
            serial: 'KEQ0123456',
            firmware: '1.0',
            testresult: 0,
            repair: false,
            base: '123456',
        });
        await cul.close();
    });

    await t.test('a re-pair to our base is answered without a window, one to another base is not', async () => {
        const {cul, sent, receive} = await maxCul('/dev/max2', {maxAddress: '123456'});
        const paired = [];
        cul.on('maxPair', (device) => paired.push(device));

        receive(pairPing('654321'));
        await settle();
        receive(pairPing('123456'));
        await settle();

        assert.deepEqual(sent().slice(3), ['Zs0b0100011234560a1b2c0000']);
        assert.equal(paired.length, 1);
        assert.equal(paired[0].repair, true);
        await cul.close();
    });

    await t.test('a truncated PairPing is answered without throwing', async () => {
        const {cul, sent, receive} = await maxCul('/dev/max6', {maxAddress: '123456'});
        const paired = [];
        cul.on('maxPair', (device) => paired.push(device));
        receive('Z0A0004000A1B2C12345600');
        await settle();
        assert.deepEqual(sent().slice(3), ['Zs0b0100011234560a1b2c0000']);
        assert.equal(paired[0].serial, '');
        assert.equal(paired[0].firmware, '');
        await cul.close();
    });

    await t.test('without maxAddress nothing is answered and maxPair() rejects', async () => {
        const {cul, sent, receive} = await maxCul('/dev/max3');
        await assert.rejects(() => cul.maxPair(), /maxAddress/);
        receive(pairPing('000000'));
        await settle();
        assert.deepEqual(sent(), ['X01', 'Zr']);
        await cul.close();
    });

    await t.test('the window closes after its timeout and on close()', async () => {
        const {cul} = await maxCul('/dev/max4', {maxAddress: '123456'});
        assert.deepEqual(await cul.maxPair({timeout: 20}), []);
        const window = cul.maxPair({timeout: 10_000});
        await cul.close();
        assert.deepEqual(await window, []);
    });
});

test('MAX! link partners through Cul#cmd', async () => {
    const {cul, sent} = await maxCul('/dev/max5', {maxAddress: '123456'});
    try {
        const frame = await cul.cmd('MORITZ', 'AddLinkPartner', {
            dst: '0a1b2c',
            partner: '0d0e0f',
            partnerType: 'HeatingThermostat',
        });
        await cul.cmd('MORITZ', 'AddLinkPartner', {
            dst: '0d0e0f',
            partner: '0a1b2c',
            partnerType: 'WallMountedThermostat',
        });
        await cul.cmd('MORITZ', 'RemoveLinkPartner', {dst: '0a1b2c', partner: '0d0e0f', partnerType: 1});

        assert.equal(frame, 'Zs0e0100201234560a1b2c000d0e0f01');
        assert.deepEqual(sent().slice(3), [
            'Zs0e0100201234560a1b2c000d0e0f01',
            'Zs0e0200201234560d0e0f000a1b2c03',
            'Zs0e0300211234560a1b2c000d0e0f01',
        ]);
        await assert.rejects(
            () => new Cul({autoOpen: false}).cmd('MORITZ', 'AddLinkPartner', {dst: '0a1b2c'}),
            /failed/,
        );
    } finally {
        await cul.close();
        MockBinding.reset();
    }
});
