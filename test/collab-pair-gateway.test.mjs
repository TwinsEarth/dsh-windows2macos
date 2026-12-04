/**
 * Gateway discovery suite (`src/p2p/gateway-discovery.mjs`).
 *
 * Two layers, mirroring the STUN suite's split:
 *
 *   * **Hermetic.** A fake IGD over loopback HTTP serves the device description, the
 *     SCPD and the SOAP control endpoint; fake UDP servers answer STUN, NAT-PMP and PCP.
 *     The full discover → describe → capability → map → verify → delete path runs
 *     against them, plus every exception branch the report distinguishes.
 *   * The real-machine probe is exercised separately through the CLI; this suite never
 *     touches the physical gateway, opens a persistent listener, or changes a firewall.
 *
 * The acceptance point this suite guards: a mapping that SOAP accepted but the outside
 * cannot confirm is `mapped_unverified`, and whatever was added is deleted in `finally`
 * (a failed delete is reported `mapping_left_behind`, never hidden).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import dgram from 'node:dgram';

import {
  discoverGateway,
  extractScpdActions,
  parseSsdpLocation,
  parseUpnpErrorCode,
} from '../src/p2p/gateway-discovery.mjs';

// ---------------------------------------------------------------------------------------------
// Fake IGD over HTTP
// ---------------------------------------------------------------------------------------------

const DESCRIPTION_XML = `<?xml version="1.0"?>
<root xmlns="urn:schemas-upnp-org:device-1-0">
  <device>
    <deviceType>urn:schemas-upnp-org:device:InternetGatewayDevice:1</deviceType>
    <friendlyName>W2M Fake IGD</friendlyName>
    <serviceList>
      <service>
        <serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType>
        <controlURL>/ctl</controlURL>
        <SCPDURL>/scpd.xml</SCPDURL>
      </service>
    </serviceList>
  </device>
</root>`;

function scpdXmlFor(actions) {
  const actionXml = actions.map((name) => `    <action><name>${name}</name></action>`).join('\n');
  return `<?xml version="1.0"?>
<scpd xmlns="urn:schemas-upnp-org:service-1-0">
  <actionList>
${actionXml}
  </actionList>
</scpd>`;
}

function soapOk(action) {
  return `<?xml version="1.0"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/">
  <s:Body>
    <u:${action}Response xmlns:u="urn:schemas-upnp-org:service:WANIPConnection:1"/>
  </s:Body>
</s:Envelope>`;
}

function soapFault(errorCode) {
  return `<?xml version="1.0"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/">
  <s:Body>
    <s:Fault>
      <detail>
        <UPnPError><errorCode>${errorCode}</errorCode></UPnPError>
      </detail>
    </s:Fault>
  </s:Body>
</s:Envelope>`;
}

/**
 * @param {object} config
 * @param {string[]} [config.scpdActions]
 * @param {'success'|'refuse'|'error'} [config.addBehavior]
 * @param {number} [config.refuseCode]
 * @param {'success'|'fail'} [config.deleteBehavior]
 */
function startFakeIgd({ scpdActions, addBehavior = 'success', refuseCode = 718, deleteBehavior = 'success' } = {}) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (req.method === 'GET' && req.url === '/description.xml') {
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        res.end(DESCRIPTION_XML);
        return;
      }
      if (req.method === 'GET' && req.url === '/scpd.xml') {
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        res.end(scpdXmlFor(scpdActions ?? ['AddPortMapping', 'DeletePortMapping', 'GetStatusInfo']));
        return;
      }
      if (req.method === 'POST' && req.url === '/ctl') {
        const actionMatch = /<u:(\w+)[\s/>]/u.exec(body);
        const action = actionMatch?.[1] ?? 'unknown';
        const args = {};
        for (const match of body.matchAll(/<(\w+)>([\s\S]*?)<\/\1>/gu)) args[match[1]] = match[2];
        calls.push({ action, args });

        if (action === 'AddPortMapping') {
          if (addBehavior === 'refuse') {
            res.writeHead(500, { 'Content-Type': 'text/xml' });
            res.end(soapFault(refuseCode));
            return;
          }
          if (addBehavior === 'error') {
            res.writeHead(502);
            res.end('bad gateway');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/xml' });
          res.end(soapOk(action));
          return;
        }
        if (action === 'DeletePortMapping') {
          if (deleteBehavior === 'fail') {
            res.writeHead(500, { 'Content-Type': 'text/xml' });
            res.end(soapFault(715));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/xml' });
          res.end(soapOk(action));
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${server.address().port}`;
      resolve({
        base,
        calls,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

// ---------------------------------------------------------------------------------------------
// Fake UDP responders (STUN / NAT-PMP / PCP), written independently of the probe
// ---------------------------------------------------------------------------------------------

const STUN_MAGIC_COOKIE = 0x2112a442;

function encodeXorMappedAddress(address, port) {
  const value = Buffer.alloc(8);
  value.writeUInt8(0x00, 0);
  value.writeUInt8(0x01, 1);
  value.writeUInt16BE(port ^ (STUN_MAGIC_COOKIE >>> 16), 2);
  const octets = address.split('.').map(Number);
  const mask = Buffer.alloc(4);
  mask.writeUInt32BE(STUN_MAGIC_COOKIE, 0);
  for (let i = 0; i < 4; i += 1) value.writeUInt8(octets[i] ^ mask[i], 4 + i);
  return value;
}

/** UDP STUN responder that reports a fixed reflexive (address, port). */
function startFakeStun({ address, port }) {
  const socket = dgram.createSocket('udp4');
  socket.on('message', (msg, rinfo) => {
    const transactionId = msg.subarray(8, 20);
    const attr = encodeXorMappedAddress(address, port);
    const header = Buffer.alloc(20);
    header.writeUInt16BE(0x0101, 0); // Binding success
    header.writeUInt16BE(attr.length + 4, 2);
    header.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
    transactionId.copy(header, 8);
    const attrHeader = Buffer.alloc(4);
    attrHeader.writeUInt16BE(0x0020, 0);
    attrHeader.writeUInt16BE(attr.length, 2);
    socket.send(Buffer.concat([header, attrHeader, attr]), rinfo.port, rinfo.address);
  });
  return new Promise((resolve) => {
    socket.bind(0, '127.0.0.1', () => {
      resolve({
        spec: `127.0.0.1:${socket.address().port}`,
        close: () => socket.close(),
      });
    });
  });
}

/** UDP responder for NAT-PMP (op 0) or PCP (MAP), driven by a reply builder. */
function startUdpResponder(buildReply) {
  const socket = dgram.createSocket('udp4');
  socket.on('message', (msg, rinfo) => {
    const reply = buildReply(msg, rinfo);
    if (reply) socket.send(reply, rinfo.port, rinfo.address);
  });
  return new Promise((resolve) => {
    socket.bind(0, '127.0.0.1', () => {
      resolve({
        port: socket.address().port,
        close: () => socket.close(),
      });
    });
  });
}

// ---------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------

describe('gateway discovery', () => {
  it('full path: maps, verifies against STUN, deletes in finally', async () => {
    const igd = await startFakeIgd();
    const stun = await startFakeStun({ address: '203.0.113.20', port: 41234 });
    const pmp = await startUdpResponder(() => {
      // NAT-PMP external-address reply: version 0, op 128, result 0, epoch 0, IP.
      const reply = Buffer.alloc(12);
      reply.writeUInt8(0, 0);
      reply.writeUInt8(128, 1);
      reply.writeUInt16BE(0, 2);
      reply[8] = 203; reply[9] = 0; reply[10] = 113; reply[11] = 9;
      return reply;
    });
    const pcp = await startUdpResponder(() => {
      // PCP MAP reply: version 2, opcode 129, result 0, lifetime, ports, assigned IP.
      const reply = Buffer.alloc(48);
      reply.writeUInt8(2, 0);
      reply.writeUInt8(129, 1);
      reply.writeUInt16BE(0, 2);
      reply.writeUInt32BE(120, 4);
      reply.writeUInt16BE(0, 24);
      reply.writeUInt16BE(41234, 26);
      const ipStart = reply.length - 4;
      reply[ipStart] = 203; reply[ipStart + 1] = 0; reply[ipStart + 2] = 113; reply[ipStart + 3] = 10;
      return reply;
    });

    try {
      const report = await discoverGateway({
        locations: [`${igd.base}/description.xml`],
        gateway: '127.0.0.1',
        stunServers: [stun.spec],
        stunTimeoutMs: 300,
        timeoutMs: 1000,
        externalPort: 41234,
        natpmpPort: pmp.port,
        pcpPort: pcp.port,
        protocolTimeoutMs: 300,
      });

      assert.equal(report.igd_found, true);
      assert.ok(report.igd_location?.endsWith('/description.xml'));
      assert.equal(report.igd_device_type, 'urn:schemas-upnp-org:device:InternetGatewayDevice:1');
      assert.equal(report.supports_add_port_mapping, true);

      assert.equal(report.mapping_attempted, true);
      assert.equal(report.mapping_result, 'mapped_verified');
      assert.equal(report.external_port_verified, true);
      assert.equal(report.observed_external_port, 41234);
      assert.equal(report.mapping_left_behind, false);

      // The finally block must have issued DeletePortMapping after the add.
      const actions = igd.calls.map((entry) => entry.action);
      assert.deepEqual(actions, ['AddPortMapping', 'DeletePortMapping']);
      const [added, deleted] = igd.calls;
      assert.equal(added.args.NewExternalPort, '41234');
      assert.equal(deleted.args.NewExternalPort, '41234');
      assert.equal(deleted.args.NewProtocol, 'UDP');

      assert.equal(report.natpmp.responded, true);
      assert.equal(report.natpmp.external_ip, '203.0.113.9');
      assert.equal(report.natpmp.result_code, 0);
      assert.equal(report.pcp.responded, true);
      assert.equal(report.pcp.external_ip, '203.0.113.10');
      assert.equal(report.pcp.result_code, 0);
    } finally {
      await igd.close();
      stun.close();
      pmp.close();
      pcp.close();
    }
  });

  it('SCPD without AddPortMapping reports capability false and skips mapping', async () => {
    const igd = await startFakeIgd({ scpdActions: ['GetStatusInfo'] });
    try {
      const report = await discoverGateway({
        locations: [`${igd.base}/description.xml`],
        gateway: '127.0.0.1',
        timeoutMs: 1000,
        protocolTimeoutMs: 200,
      });
      assert.equal(report.igd_found, true);
      assert.equal(report.supports_add_port_mapping, false);
      assert.equal(report.mapping_attempted, false);
      assert.equal(report.mapping_result, 'skipped');
      assert.equal(igd.calls.length, 0);
    } finally {
      await igd.close();
    }
  });

  it('SOAP UPnP error maps to refused with the errorCode', async () => {
    const igd = await startFakeIgd({ addBehavior: 'refuse', refuseCode: 718 });
    try {
      const report = await discoverGateway({
        locations: [`${igd.base}/description.xml`],
        gateway: '127.0.0.1',
        timeoutMs: 1000,
        protocolTimeoutMs: 200,
      });
      assert.equal(report.mapping_attempted, true);
      assert.equal(report.mapping_result, 'refused');
      assert.equal(report.mapping_refused_code, 718);
      // Nothing was added, so no delete should be sent.
      assert.equal(igd.calls.filter((entry) => entry.action === 'DeletePortMapping').length, 0);
    } finally {
      await igd.close();
    }
  });

  it('SOAP accepted but STUN sees a different port: mapped_unverified, delete still issued', async () => {
    const igd = await startFakeIgd();
    const stun = await startFakeStun({ address: '203.0.113.21', port: 41999 });
    try {
      const report = await discoverGateway({
        locations: [`${igd.base}/description.xml`],
        gateway: '127.0.0.1',
        stunServers: [stun.spec],
        stunTimeoutMs: 300,
        timeoutMs: 1000,
        externalPort: 41234,
        protocolTimeoutMs: 200,
      });
      assert.equal(report.mapping_result, 'mapped_unverified');
      assert.equal(report.external_port_verified, false);
      assert.equal(report.observed_external_port, 41999);
      assert.deepEqual(igd.calls.map((entry) => entry.action), ['AddPortMapping', 'DeletePortMapping']);
    } finally {
      await igd.close();
      stun.close();
    }
  });

  it('a failed delete is reported as mapping_left_behind instead of hidden', async () => {
    const igd = await startFakeIgd({ deleteBehavior: 'fail' });
    const stun = await startFakeStun({ address: '203.0.113.22', port: 41234 });
    try {
      const report = await discoverGateway({
        locations: [`${igd.base}/description.xml`],
        gateway: '127.0.0.1',
        stunServers: [stun.spec],
        stunTimeoutMs: 300,
        timeoutMs: 1000,
        externalPort: 41234,
        protocolTimeoutMs: 200,
      });
      assert.equal(report.mapping_result, 'mapped_verified');
      assert.equal(report.mapping_left_behind, true);
    } finally {
      await igd.close();
      stun.close();
    }
  });

  it('no IGD (empty discovery) returns igd_found:false without crashing', async () => {
    const report = await discoverGateway({
      locations: [],
      gateway: '127.0.0.1',
      protocolTimeoutMs: 200,
    });
    assert.equal(report.igd_found, false);
    assert.equal(report.mapping_result, 'skipped');
    assert.equal(report.failure_code, 'NO_IGD');
  });

  it('NAT-PMP and PCP timeouts are reported as no response', async () => {
    const report = await discoverGateway({
      locations: [],
      gateway: '127.0.0.1',
      natpmpPort: 1,
      pcpPort: 1,
      protocolTimeoutMs: 150,
    });
    assert.equal(report.natpmp.responded, false);
    assert.equal(report.natpmp.external_ip, null);
    assert.equal(report.natpmp.result_code, null);
    assert.equal(report.pcp.responded, false);
    assert.equal(report.pcp.external_ip, null);
    assert.equal(report.pcp.result_code, null);
  });

  it('an unreachable description degrades gracefully to igd_found:false', async () => {
    const report = await discoverGateway({
      locations: ['http://127.0.0.1:1/nope.xml'],
      gateway: '127.0.0.1',
      timeoutMs: 500,
      protocolTimeoutMs: 150,
    });
    assert.equal(report.igd_found, false);
    assert.equal(report.failure_code, 'DESCRIPTION_UNREACHABLE');
  });

  it('parsers: SSDP LOCATION, SCPD action names, UPnP error code', () => {
    const ssdp = [
      'HTTP/1.1 200 OK',
      'CACHE-CONTROL: max-age=1800',
      'LOCATION: http://192.168.1.1:80/desc.xml',
      'SERVER: Linux/2.6 UPnP/1.0',
    ].join('\r\n');
    assert.equal(parseSsdpLocation(ssdp), 'http://192.168.1.1:80/desc.xml');
    assert.equal(parseSsdpLocation('HTTP/1.1 200 OK\r\nST: urn:upnp\r\n'), null);

    const scpd = scpdXmlFor(['AddPortMapping', 'DeletePortMapping']);
    assert.deepEqual(extractScpdActions(scpd), ['AddPortMapping', 'DeletePortMapping']);

    assert.equal(parseUpnpErrorCode('<UPnPError><errorCode>718</errorCode></UPnPError>'), 718);
    assert.equal(parseUpnpErrorCode('<body/>'), null);
  });
});
