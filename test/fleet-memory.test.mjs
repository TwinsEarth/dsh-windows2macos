/**
 * Shared memory writes: the CAS is the whole feature, so the tests are about what a stale writer sees and what it must
 * NOT be allowed to do -- silently overwrite a record it never read.
 *
 * Red line (design §3.4): the relay stores digests only. Records arrive as a 64-hex SHA-256 digest
 * string, or as `{ digest, source_bytes?, label? }`; plaintext strings/keys are refused before they
 * enter the in-memory map. These tests pin that contract alongside the CAS behaviour.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createFleetMemory, FLEET_MEMORY_CODE } from '../src/relay/fleet-memory.mjs';

const memory = () => createFleetMemory({ now: () => 1000 });

const DIGEST_A = '0'.repeat(64);
const DIGEST_B = 'a'.repeat(64);
const DIGEST_C = 'b'.repeat(64);

describe('append with compare-and-swap', () => {
  it('appends digest records and bumps the revision', () => {
    const m = memory();
    assert.deepEqual(m.append({ doc: 'd', author_machine_id: 'm-1', records: [DIGEST_A] }), { ok: true, revision: 1, appended: 1 });
    assert.equal(m.get('d').revision, 1);
    const record = m.get('d').records[0];
    assert.equal(record.digest, DIGEST_A);
    assert.equal(record.digest_algorithm, 'sha256');
    for (const forbidden of ['text', 'content', 'body']) {
      assert.equal(Object.prototype.hasOwnProperty.call(record, forbidden), false, `record must not carry ${forbidden}`);
    }
  });

  it('accepts a writer that saw the current revision', () => {
    const m = memory();
    m.append({ doc: 'd', author_machine_id: 'm-1', records: [DIGEST_A] });
    assert.equal(m.append({ doc: 'd', author_machine_id: 'm-2', records: [DIGEST_B], if_revision: 1 }).ok, true);
    assert.equal(m.get('d').records.length, 2);
  });

  it('refuses a stale writer with the revision and the records it has not read', () => {
    const m = memory();
    m.append({ doc: 'd', author_machine_id: 'm-1', records: [DIGEST_A] });
    m.append({ doc: 'd', author_machine_id: 'm-1', records: [DIGEST_B] });
    const refused = m.append({ doc: 'd', author_machine_id: 'm-2', records: [DIGEST_C], if_revision: 1 });
    assert.equal(refused.code, FLEET_MEMORY_CODE.REVISION_CONFLICT);
    assert.equal(refused.detail.revision, 2);
    assert.equal(refused.detail.behind_by, 1);
    assert.equal(refused.detail.unread_records, 1);
    assert.equal(m.get('d').records.length, 2, 'a refused write changes nothing');
    // The conflict sample carries the digest only, never a plaintext fragment.
    assert.equal(refused.detail.sample[0].digest, DIGEST_B);
    assert.equal(Object.prototype.hasOwnProperty.call(refused.detail.sample[0], 'text'), false);
  });

  it('refuses empty or malformed input by name', () => {
    const m = memory();
    assert.equal(m.append({ author_machine_id: 'm-1', records: [DIGEST_A] }).code, FLEET_MEMORY_CODE.BAD_DOC);
    assert.equal(m.append({ doc: 'd', records: [DIGEST_A] }).code, FLEET_MEMORY_CODE.BAD_AUTHOR);
    assert.equal(m.append({ doc: 'd', author_machine_id: 'm-1', records: [] }).code, FLEET_MEMORY_CODE.NO_RECORDS);
    assert.equal(m.append({ doc: 'd', author_machine_id: 'm-1', records: [5] }).code, FLEET_MEMORY_CODE.BAD_RECORD);
  });

  it('refuses a non-digest plaintext string before storing anything', () => {
    const m = memory();
    const refused = m.append({ doc: 'd', author_machine_id: 'm-1', records: ['not-a-digest'] });
    assert.equal(refused.code, FLEET_MEMORY_CODE.BAD_RECORD_DIGEST);
    assert.equal(m.get('d').count, 0);
  });

  it('refuses past the record cap instead of dropping old records', () => {
    const m = createFleetMemory({ now: () => 1, maxRecords: 2 });
    m.append({ doc: 'd', author_machine_id: 'm-1', records: [DIGEST_A, DIGEST_B] });
    assert.equal(m.append({ doc: 'd', author_machine_id: 'm-2', records: [DIGEST_C] }).code, FLEET_MEMORY_CODE.MEMORY_FULL);
    assert.equal(m.get('d').records.length, 2);
  });

  it('keeps documents separate', () => {
    const m = memory();
    m.append({ doc: 'one', author_machine_id: 'm-1', records: [DIGEST_A] });
    assert.equal(m.get('two').revision, 0);
  });
});
