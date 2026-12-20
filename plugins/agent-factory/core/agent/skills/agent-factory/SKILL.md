---
name: agent-factory
description: Plan a repeatable service or a multi-stage workflow with independent checks in Agent Factory. Inspect progress by run ID. Skip ordinary one-step tasks.
---

# Agent Factory

Check the current tool list, workspace, permissions and model budget. Use a single worker when that covers the request. A recurring service needs inputs, outputs, failure handling, duplicate prevention, test cases and a separate verification step. Preserve the user's original scope, exclusions, output format, provider and effort preferences. Keep derived steps separate. Never send secrets.

In a root session use factory_inspect with target "catalog" or "blueprints" if needed. For an authorized plan call factory_orchestrate with objective, criteria and approvalMode "review". Honor explicit session settings and the user's limits. In a Dot, check bot_runtime_status for an available planner. If permitted use swarm_dispatch with pattern "plan_handoff", botId, mission.objective and mission.criteria. Supply mission.sourceMessageId when available to preserve the original request. A proposal awaits the owner's click.

Report a submission only with a real run ID. For status, read factory_inspect with target "run" and that runId in its owning session, or use the originating Dot's status query. Distinguish planning, waiting for approval, running, failed and verified output. After an ambiguous response inspect existing runs before retrying. Do not equate an approved plan with a scheduled service. Schedule or publish only with authorization and verify separately.
