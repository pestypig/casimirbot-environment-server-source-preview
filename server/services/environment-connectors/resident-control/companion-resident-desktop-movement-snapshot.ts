import { createHash } from "node:crypto";
import type { CompanionResidentActorPreparation } from
  "./companion-resident-actor-preparation";
import type { CompanionResidentSession } from
  "./companion-resident-session";
import type { CompanionResidentProviderMenu } from "@shared/helix-companion-resident-provider-request";
import type { readCurrentResidentPlayerRelease } from
  "./companion-resident-player-release-reader";

/** Bounded actor and owner evidence for movement and material handoff. The
 * adapter epoch is the dependency revision: ordinary actor motion can
 * continue while a model revision is pending. Every proposed native effect
 * still receives a new position and world check before execution. Terrain,
 * inventory action supplies counted receipts to later steps. Terrain and
 * construction still need separate measured readers. */
export function createCompanionResidentMovementSnapshot(input: {
  session: CompanionResidentSession;
  actor: Pick<CompanionResidentActorPreparation,
    "readMovementForSource">;
  readResponsesRelease: () => ReturnType<typeof readCurrentResidentPlayerRelease>;
  model: string;
  nowMs?: () => number;
}) {
  const nowMs = input.nowMs ?? Date.now;
  return async (expectedStatus: "running" | "paused" = "running") => {
    const release = await input.readResponsesRelease();
    const after = release.source;
    const { facts, positions } = input.actor.readMovementForSource(after);
    const state = input.session.inspect();
    const task = state.active_task;
    const instant = nowMs();
    if (!task || (task.profile !== "movement" && task.profile !== "material_handoff" &&
          !(task.profile === "chest_transfer" && state.chest_transfer?.decision_driver === "responses")) ||
        task.status !== "active" || state.status !== expectedStatus ||
        !input.session.matchesCurrentFacts(facts) ||
        after.worldId !== state.world_id ||
        after.expiresAtMs <= instant ||
        (release.expiresAtMs !== null && release.expiresAtMs <= instant) ||
        positions.observedAtMs > instant ||
        instant - positions.observedAtMs > 2_000 ||
        after.observedAtMs > instant ||
        instant - after.observedAtMs > 15_000)
      throw new Error("resident_movement_snapshot_not_current");
    const observation = { schema: "resident_movement_observation.v1",
      actor: positions.actor, owner: positions.owner,
      observed_at_ms: positions.observedAtMs,
      source_epoch_ref: after.producerEpochRef,
      source_admission_ref: after.sourceAdmissionRef };
    const dependencyRevision = Number.parseInt(createHash("sha256")
      .update(JSON.stringify([after.bindingId, after.sourceId,
        after.producerEpochRef, after.sourceAdmissionRef]))
      .digest("hex").slice(0, 12), 16);
    const allowed = task.profile === "chest_transfer" ? ["navigate", "chest_transfer"]
      : task.profile === "material_handoff"
      ? ["follow", "navigate", "inventory", "receive_items",
        "return_items"] : ["follow", "navigate", "inventory"];
    return { facts, observation, events: [],
      dependencyRevision,
      responsesReleaseCurrent: release.available,
      menu: { model: input.model, session_id: state.session_id,
        task_id: task.id, task_generation: task.generation,
        task_revision: task.revision, world_id: state.world_id,
        profile: task.profile,
        capabilities: state.capabilities.filter((value): value is CompanionResidentProviderMenu["capabilities"][number] =>
          allowed.includes(value)),
        objective: task.objective,
        observation_summary: JSON.stringify(observation),
        event_summaries: [], checkpoint_summary: "",
        clarifications: task.clarification_history } };
  };
}
