/**
 * Which written document gets a derived FLAGGED_FROM edge, and to what.
 *
 * A flag is a FLAG_RECORD plus one FLAGGED_FROM edge (flag → flagged document).
 * The doc page builds its Flags line from those edges, so a flag without one is
 * invisible on the document it flags and cannot be withdrawn there. The UI writes
 * both straight to WIP; a writer going through the gateway's create path (the
 * served client) gets only the edges it asks for, and on canonical every flag
 * written that way had none (CASE-1654). The gateway therefore adds the edge
 * itself, from the record's own `flagged_document`, unless the writer asked for
 * one. Pure, so the decision is testable without a server.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObj = Record<string, any>

export const FLAG_TYPE = 'FLAG_RECORD'
export const FLAG_EDGE = 'FLAGGED_FROM'

/**
 * The handle (a document ID or a `CASE-<n>`-style synonym) the derived edge points
 * at, or null when this write gets none: another type, no flagged_document, or a
 * caller that passed its own FLAGGED_FROM intent.
 */
export function derivedFlagTarget(type: string, data: AnyObj, edges: AnyObj[]): string | null {
  if (type !== FLAG_TYPE) return null
  if (edges.some((e) => String(e?.type) === FLAG_EDGE)) return null
  const target = typeof data?.flagged_document === 'string' ? data.flagged_document.trim() : ''
  return target || null
}
