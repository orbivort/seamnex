import { CREDENTIAL_GRANULARITIES, type CredentialGranularity, type WriteMode } from './enums';

/**
 * Credential granularity (FR-2.14) and what it permits.
 *
 * C-11 says the platform's guarantee covers brokered credentials bounded to an **operation**. A
 * product's granularity is a fact about what the product issues; it is not, on its own, the write
 * verdict (ADR-BE-45):
 *
 *   - `scoped` — W1, the product bounds the credential itself. No grant is needed.
 *   - `account` — W2, allowed for a write **only** where the domain owner has granted the specific
 *     operation; the platform then bounds the request (declared fields, natural key, budget, audit).
 *   - `none` — W3, no API credential at all, so not even a read scope can be brokered.
 *
 * `isWriteEligible` therefore keeps its narrow meaning: "the product's own credential is scoped".
 * `writeMode` is the verdict that includes a grant, and every gate that shows or refuses a write
 * calls it with the grant state it just read.
 *
 * Everything that needs a verdict calls these functions: the registry projection, the mock
 * simulator, the console and the credential broker. Four independent `!== 'none'` expressions used
 * to disagree with each other and with the requirement, which is exactly the class of bug a single
 * predicate prevents.
 */
export const WRITE_ELIGIBLE_GRANULARITIES: readonly CredentialGranularity[] = ['scoped'];

/** W1 / W2 / W3 — re-exported so a module that only imports the policy file still sees the type. */
export type { WriteMode };

/**
 * The write verdict for one operation.
 *
 * `granted` means "a live grant exists for **this** operation on **this** deployment" — not "the
 * product has a grant somewhere". Callers pass the answer for the operation they are about to bind,
 * which is what keeps a grant from leaking to a sibling operation.
 */
export function writeMode(granularity: CredentialGranularity, granted: boolean): WriteMode {
  if (granularity === 'scoped') return 'scoped';
  if (granularity === 'account' && granted) return 'bounded';
  return 'none';
}

/** Whether any write may use this deployment for this operation. */
export function isOperationWritable(granularity: CredentialGranularity, granted: boolean): boolean {
  return writeMode(granularity, granted) !== 'none';
}

export const WORKFLOW_ELIGIBLE_GRANULARITIES: readonly CredentialGranularity[] = [
  'scoped',
  'account',
];

export function isCredentialGranularity(value: unknown): value is CredentialGranularity {
  return (
    typeof value === 'string' && (CREDENTIAL_GRANULARITIES as readonly string[]).includes(value)
  );
}

/** C-11 / FR-5.3: whether the product's own credential is bounded to an operation (W1). */
export function isWriteEligible(granularity: CredentialGranularity): boolean {
  return WRITE_ELIGIBLE_GRANULARITIES.includes(granularity);
}

/** A workflow may only *use* a product it can obtain a credential for; `none` means none at all. */
export function isWorkflowEligible(granularity: CredentialGranularity): boolean {
  return WORKFLOW_ELIGIBLE_GRANULARITIES.includes(granularity);
}

/**
 * The one sentence each surface shows for a refused write. `none` and an ungranted `account` are
 * refused for different reasons, and telling an operator to "request a scope" for a product with no
 * API at all is what made the old error misleading.
 *
 * `granted` defaults to `false` so a caller that has not read a grant keeps today's stricter answer
 * rather than accidentally admitting an account-wide write.
 */
export function writeIneligibilityReason(
  granularity: CredentialGranularity,
  granted = false,
): string | null {
  const mode = writeMode(granularity, granted);
  if (mode !== 'none') return null;
  if (granularity === 'none') {
    return 'The product exposes no API credential at all, so no workflow may write to it (C-11).';
  }
  if (granularity === 'account') {
    // Reached only when no grant made the mode `bounded`; a granted account operation has already
    // returned above, so this always describes the ungranted case.
    return 'The product issues only account-wide credentials, so a write must be granted per operation before a workflow may use it (C-11, ADR-BE-45).';
  }
  return 'The product declares no credential granularity, so no write may target it (C-11).';
}

/** The complement for reads: `none` has nothing to broker, so it is refused too. */
export function workflowIneligibilityReason(granularity: CredentialGranularity): string | null {
  if (isWorkflowEligible(granularity)) return null;
  return 'The product exposes no API credential, so the platform cannot broker any workflow access to it.';
}

/** What a node is going to do with the credential. */
export type EgressMode = 'read' | 'write';

/** One deployment of a product, ranked by the credential it can issue. */
export type EgressCandidate = {
  readonly instanceId: string;
  /** `seamnex_effective_granularity` for that instance; null when nothing records one. */
  readonly granularity: string | null;
};

/**
 * Whether a deployment can carry a brokered call at all.
 *
 * Both modes need the same thing: a credential the platform can present. Which *operations* may be
 * written is a separate question, answered per operation by `writeMode` with the grant, so selection
 * does not read grants and does not take a mode. That is deliberate — it is what keeps the
 * authorization gate on exactly the deployment the compiler picked.
 */
function usable(granularity: string | null): boolean {
  const known: CredentialGranularity = isCredentialGranularity(granularity) ? granularity : 'none';
  return isWorkflowEligible(known);
}

/**
 * Which deployment of a product a node addresses; `undefined` when none can be used.
 *
 * The IR stores an entry key, not an instance id, and one entry can be deployed more than once. The
 * scoped instance wins and the caller's order (`i.id`) breaks the tie, so two activations of one
 * definition cannot mint against different tenants.
 *
 * It lives in the domain package because **two gates** must answer it identically: compilation
 * ("which instance will this run write to") and authorization ("which instance is the caller
 * authorised against", FR-5.9). Two implementations would let a caller be authorised against one
 * product and read — or write — another.
 *
 * The scoped-first preference predates bounded writes and is kept: a product whose own credential is
 * narrowed is a better target than one the platform has to bound, and a grant on the other deployment
 * does not move the choice (documented as a v1 limitation in ADR-BE-45).
 */
export function selectEgressInstance<T extends EgressCandidate>(
  candidates: readonly T[],
): T | undefined {
  return (
    candidates.find((candidate) => candidate.granularity === 'scoped' && usable('scoped')) ??
    candidates.find((candidate) => usable(candidate.granularity))
  );
}
