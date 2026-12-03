// Framework dependency slice; preserves legacy persisted shapes during adoption.
import { z } from 'zod';

/**
 * Change management contract.
 *
 * Event owns the *process* of a change: why it was proposed, what differs,
 * who decided, what actually took effect, and what replaced or reverted it.
 * The source domain owns the *content* of every version and which version is
 * in force. Event never stores domain content, only version references.
 *
 * Two routes are legal, and they share one record model, one recovery and one
 * revert:
 *  - coordinated: the change needs a decision. Event drives decide -> apply ->
 *    check -> recover; the domain commits atomically and checks the base itself.
 *  - direct: an authorised edit the domain commits itself, then records under a
 *    stable `changeId`. Event never widens authorisation.
 *
 * A missed record is repaired by the domain listing what it has committed
 * (`listCommitted`) and Event recording it again; nothing relies on the
 * in-process event bus, and repair never replays a business write.
 */

const Id = z.string().min(1).max(200);

export const ChangeDomainSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]*$/)
  .max(60);

/** Points at an immutable revision held by the domain. */
export const VersionRefSchema = z
  .object({
    versionId: Id,
    /** Lowercase hex SHA-256 of the revision content, so a replaced file is detectable. */
    contentHash: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

export type VersionRef = z.infer<typeof VersionRefSchema>;

/* ------------------------------------------------------------ runs and versions */

/** Recorded on a Task or Run for each versioned thing it actually used. */
export const VersionUseSchema = z
  .object({
    domain: ChangeDomainSchema,
    targetId: Id,
    version: VersionRefSchema,
  })
  .strict();

export type VersionUse = z.infer<typeof VersionUseSchema>;

export const VersionUseOwnerSchema = z.object({ kind: z.enum(['task', 'run']), id: Id }).strict();

export type VersionUseOwner = z.infer<typeof VersionUseOwnerSchema>;

/** A version, identified across domains. */
export type VersionUseKey = Pick<VersionUse, 'domain' | 'targetId' | 'version'>;

/**
 * Which versions a Task or Run actually used, so "what was this run based on" can be answered, and
 * so the other way round: "which runs used this version". The owner keeps its own record; this is
 * the shape it exposes. Written when the use happens and never rewritten.
 */
export interface VersionUseLedger {
  record(owner: VersionUseOwner, uses: VersionUse[]): void;
  usedBy(owner: VersionUseOwner): VersionUse[];
  /** Owners that recorded a use of exactly this version. */
  usersOf(key: VersionUseKey): VersionUseOwner[];
}
