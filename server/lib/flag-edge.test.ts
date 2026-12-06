import { test } from 'node:test'
import assert from 'node:assert/strict'
import { derivedFlagTarget } from './flag-edge.ts'

test('a flag written without its edge gets one, to its flagged_document', () => {
  assert.equal(derivedFlagTarget('FLAG_RECORD', { flagged_document: '01a24c89-88d9-7d93-bb3a-a46c5cb7b2df' }, []),
    '01a24c89-88d9-7d93-bb3a-a46c5cb7b2df')
  assert.equal(derivedFlagTarget('FLAG_RECORD', { flagged_document: ' CASE-1650 ' }, []), 'CASE-1650')
})

test('a caller that passes its own FLAGGED_FROM gets no second one', () => {
  const edges = [{ type: 'FLAGGED_FROM', target_type: 'CASE_RECORD', target_key: 1650 }]
  assert.equal(derivedFlagTarget('FLAG_RECORD', { flagged_document: 'CASE-1650' }, edges), null)
})

test('other edges do not stop the derived one', () => {
  const edges = [{ type: 'REFERENCES', target_type: 'CASE_RECORD', target_key: 12 }]
  assert.equal(derivedFlagTarget('FLAG_RECORD', { flagged_document: 'CASE-1650' }, edges), 'CASE-1650')
})

test('other types, and a flag naming no document, get none', () => {
  assert.equal(derivedFlagTarget('CASE_RECORD', { flagged_document: 'CASE-1' }, []), null)
  assert.equal(derivedFlagTarget('FLAG_RECORD', {}, []), null)
  assert.equal(derivedFlagTarget('FLAG_RECORD', { flagged_document: '   ' }, []), null)
})
