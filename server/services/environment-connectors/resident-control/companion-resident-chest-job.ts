import { createHash } from "node:crypto";
import type { CompanionResidentChestPlan } from "@shared/helix-setup-contract-intent";
import type { CompanionResidentChestTurn } from "@shared/helix-companion-resident-provider-request";
import { z } from "zod";
import { ResidentEffectObservationPending, type CompanionResidentEffectDispatcher } from
  "./companion-resident-effect-dispatcher";
import type { CompanionResidentEffectLedger } from "./companion-resident-effect-ledger";
import { readResidentChestLegEvidence } from "./companion-resident-native-mailbox";
import type { CompanionResidentSession, CompanionResidentTaskToken } from "./companion-resident-session";

const steps = (plan: CompanionResidentChestPlan) => [
  { key: "approach_source", effect: { kind: "navigate", target: plan.source.approach } },
  { key: "withdraw", effect: { kind: "chest_transfer", leg: "withdraw" } },
  { key: "approach_destination", effect: { kind: "navigate", target: plan.destination.approach } },
  { key: "deposit", effect: { kind: "chest_transfer", leg: "deposit" } },
] as const;

type ChestStep = ReturnType<typeof steps>[number];
type JournalEntry = ReturnType<CompanionResidentEffectLedger["inspect"]>;

const journalKey = (stage: string) => `chest:${stage}`;
const interruptedNavigation = (row: JournalEntry) =>
  row?.intent.capability === "navigate" && row.result?.outcome === "measured_rejection" &&
  /^native:movement:\d+:-?\d+:-?\d+:-?\d+:resident_actor_status_unavailable$/u
    .test(row.result.evidence_ref ?? "");
const currentStepKey = (step: ChestStep, ledger: CompanionResidentEffectLedger) => {
  const key = journalKey(step.key);
  // A measured interruption permits one revalidated walk to the same waypoint.
  return step.effect.kind === "navigate" && interruptedNavigation(ledger.inspect(key))
    ? key + ":retry" : key;
};
const measured = (row: JournalEntry) =>
  row?.result?.outcome === "measured_success" || row?.result?.outcome === "reconciled_success"
    ? row.result.evidence_ref : null;
const confirmed = (plan: CompanionResidentChestPlan, effect: ChestStep["effect"],
  evidence: string | null) => effect.kind === "navigate"
    ? evidence?.startsWith("native:movement:") && evidence.endsWith(":completed")
    : Boolean(readResidentChestLegEvidence(plan, effect.leg, evidence));

export function residentChestJobProgress(plan: CompanionResidentChestPlan, ledger: CompanionResidentEffectLedger) {
  return steps(plan).map(step => {
    const entry = ledger.inspect(currentStepKey(step, ledger));
    const leg = step.key === "approach_source" ? "withdraw" : "deposit";
    const skipped = !entry && plan.decision_driver === "responses" &&
      step.effect.kind === "navigate" &&
      Boolean(readResidentChestLegEvidence(plan, leg, measured(ledger.inspect(journalKey(leg)))));
    const state = confirmed(plan, step.effect, measured(entry)) ? "confirmed"
      : entry?.result ? "unconfirmed" : entry ? "in_progress" : skipped ? "skipped" : "pending";
    return { step: step.key, state } as const;
  });
}

export function residentChestJobProof(plan: CompanionResidentChestPlan, ledger: CompanionResidentEffectLedger) {
  if (plan.decision_driver !== "responses" &&
      !residentChestJobProgress(plan, ledger).every(step => step.state === "confirmed"))
    return null;
  const pickup = ledger.inspect(journalKey("withdraw"));
  const delivery = ledger.inspect(journalKey("deposit"));
  const withdrawn = readResidentChestLegEvidence(plan, "withdraw", measured(pickup));
  const deposited = readResidentChestLegEvidence(plan, "deposit", measured(delivery));
  if (!withdrawn || !deposited || withdrawn.actorAfter !== deposited.actorBefore ||
      withdrawn.actorBefore !== deposited.actorAfter || !pickup || !delivery) return null;
  const evidenceRef = `resident:chest:${pickup.intent.effect_id}:${delivery.intent.effect_id}`;
  return { evidenceRef, item: plan.item, count: plan.count,
    sourceBefore: withdrawn.sourceBefore, sourceAfter: withdrawn.sourceAfter,
    destinationBefore: deposited.destinationBefore, destinationAfter: deposited.destinationAfter };
}

const actorObservation = z.object({ actor: z.object({
  x: z.number().finite(), y: z.number().finite(), z: z.number().finite(),
}), observed_at_ms: z.number().int().nonnegative() });

export function readResidentChestTurn(plan: CompanionResidentChestPlan,
  ledger: CompanionResidentEffectLedger, observation: unknown): CompanionResidentChestTurn {
  const { actor, observed_at_ms } = actorObservation.parse(observation);
  const lastMove = ledger.latestMovementEffect();
  if (lastMove?.outcome === "measured_success" && observed_at_ms < Date.parse(lastMove.observed_at))
    throw new ResidentEffectObservationPending("resident_chest_position_pending");
  const near = (target: CompanionResidentChestPlan["source"]) =>
    Math.hypot(Math.floor(actor.x) - target.approach.x,
      Math.floor(actor.y) - target.approach.y,
      Math.floor(actor.z) - target.approach.z) <= 1.5;
  const source = near(plan.source);
  const destination = near(plan.destination);
  const pickup = readResidentChestLegEvidence(plan, "withdraw", measured(ledger.inspect(journalKey("withdraw"))));
  const available: CompanionResidentChestTurn["available_actions"] = ["pause"];
  const [approachA, , approachB] = steps(plan);
  const approach = pickup ? approachB : approachA;
  if (!ledger.inspect(currentStepKey(approach, ledger))) available.unshift(approach.key);
  if ((pickup ? destination : source) && !ledger.inspect(journalKey(pickup ? "deposit" : "withdraw")))
    available.unshift(pickup ? "deposit" : "withdraw");
  return { item: plan.item, count: plan.count, reviewed_source_count: plan.source_before,
    reviewed_destination_count: plan.destination_before,
    measured_source_count: pickup?.sourceAfter ?? null,
    measured_destination_count: pickup?.destinationAfter ?? null,
    carried_for_job: pickup ? pickup.actorAfter - pickup.actorBefore : 0,
    at_source_approach: source, at_destination_approach: destination,
    available_actions: available };
}

export function latestResidentChestChoice(plan: CompanionResidentChestPlan,
  ledger: CompanionResidentEffectLedger) {
  let sequence = 0;
  let choice: ChestStep["key"] | undefined;
  for (const step of steps(plan)) {
    const entry = ledger.inspect(currentStepKey(step, ledger)) ?? ledger.inspect(journalKey(step.key));
    if (entry && entry.intent.sequence > sequence) {
      sequence = entry.intent.sequence;
      choice = step.key;
    }
  }
  return choice;
}

/** Serial, bounded execution under the existing resident effect arbiter.
 * Missing settlement stops at the journaled step rather than repeating it. */
export function createResidentChestJob(input: {
  plan: CompanionResidentChestPlan;
  session: CompanionResidentSession;
  ledger: CompanionResidentEffectLedger;
  dispatcher: CompanionResidentEffectDispatcher;
  execute: (effectId: string, effect: ChestStep["effect"],
    signal: AbortSignal) => Promise<{ outcome: "measured_success" | "measured_rejection" | "uncertain";
      evidenceRef: string | null }>;
  complete: () => Promise<string>;
  now: () => Date;
  selectAction?: (token: CompanionResidentTaskToken) => Promise<
    { action: CompanionResidentChestTurn["available_actions"][number] } |
    { reason: string; retryObservation?: true }>;
  readRecoveredChest?: (effectId: string) => string | null;
}) {
  return { async runLocalStep() {
    const remaining = steps(input.plan).filter(step =>
      !confirmed(input.plan, step.effect, measured(input.ledger.inspect(currentStepKey(step, input.ledger)))));
    const token = input.session.captureTaskToken(input.now());
    if (input.plan.decision_driver === "responses") {
      // Once an effect is offered, its original receipt must settle before
      // another paid turn can put an action into the mailbox.
      const unresolved = remaining.find(step => input.ledger.inspect(currentStepKey(step, input.ledger)));
      if (unresolved) {
        const key = currentStepKey(unresolved, input.ledger);
        const entry = input.ledger.inspect(key);
        if (unresolved.effect.kind === "chest_transfer" && entry &&
            entry.result?.outcome === "uncertain" && input.readRecoveredChest) {
          const evidenceRef = input.readRecoveredChest(entry.intent.effect_id);
          if (!evidenceRef) return { status: "held", reason: "resident_chest_receipt_pending", retryObservation: true };
          if (readResidentChestLegEvidence(input.plan, unresolved.effect.leg, evidenceRef)) {
            await input.dispatcher.reconcile({ token, effectKey: key, measure: async () =>
              ({ present: true, evidenceRef }) });
            return { status: "advanced" };
          }
        }
        return { status: "held", reason: "resident_chest_effect_unconfirmed" };
      }
      if (!residentChestJobProof(input.plan, input.ledger)) {
        if (!input.selectAction) return { status: "held", reason: "resident_responses_broker_unavailable" };
        const selected = await input.selectAction(token);
        if (!input.session.isCurrentTaskToken(token, input.now()))
          return { status: "held", reason: "program_superseded" };
        if ("reason" in selected) return { status: "held", ...selected };
        if (selected.action === "pause") return { status: "held", reason: "resident_chest_model_paused" };
        const step = remaining.find(candidate => candidate.key === selected.action);
        if (!step) return { status: "held", reason: "resident_chest_model_action_invalid" };
        return executeStep(step, token);
      }
    } else if (remaining[0]) return executeStep(remaining[0], token);
    if (!residentChestJobProof(input.plan, input.ledger))
      return { status: "held", reason: "chest_job_totals_unverified" };
    await input.complete();
    return { status: "completed" };
  } };

  async function executeStep(step: ChestStep, token: CompanionResidentTaskToken) {
    const { key, effect } = step;
    const effectKey = currentStepKey(step, input.ledger);
    const payload = effect.kind === "navigate" ? effect : { ...effect, plan: input.plan };
    const result = await input.dispatcher.dispatch({
      token, effectKey,
      capability: effect.kind, effect: effect.kind === "navigate" ? effect : undefined,
      payloadHash: `sha256:${createHash("sha256").update(JSON.stringify(payload)).digest("hex")}`,
      execute: (id, signal) => input.execute(id, effect, signal),
    }).catch((error: unknown) => {
      if (!(error instanceof ResidentEffectObservationPending)) throw error;
      return error;
    });
    if (result instanceof ResidentEffectObservationPending)
      return { status: "held", reason: result.message, retryObservation: true };
    if (result.stale) return { status: "held", reason: "chest_job_superseded" };
    const evidence = measured(result.entry);
    if (confirmed(input.plan, effect, evidence) ||
        (effect.kind === "navigate" && effectKey === journalKey(key) &&
          interruptedNavigation(result.entry)))
      return { status: "advanced" };
    if (input.plan.decision_driver === "responses" && input.readRecoveredChest &&
        effect.kind === "chest_transfer" && result.entry.result?.outcome === "uncertain")
      return { status: "held", reason: "resident_chest_receipt_pending", retryObservation: true };
    const rejection = result.entry.result?.outcome === "measured_rejection"
      ? result.entry.result.evidence_ref?.match(/:([a-z0-9_]+)$/u)?.[1] : null;
    return { status: "held", reason: `chest_${key}_${rejection ?? "unconfirmed"}` };
  }
}
