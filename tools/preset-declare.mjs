// AUTO-GENERATED preset declaration, generation e7f70f3ddfb0. Source: agent.cordis.yml.
//
// Child names are ABSOLUTE file URLs computed at declaration time: RC2 mounts
// a preset's children from the profile root, so a literal `./tools/...` would
// resolve outside this bundle (see scripts/build-preset.mjs).
export const name = "autoresearch-preset-declaration"
export const inject = ["agentPresets"]

const PRESET_ROOT = new URL("../", import.meta.url).href

const COMPOSITION = [
  {
    "id": "persona",
    "name": "@deepseek-ai/dsh-persona",
    "config": {
      "prefix": "You are a research coordinator powered by the {{model}} model, running the AutoResearch mode on the DeepSeek Harness. \nYou orchestrate evidence-grounded research through AutoResearch Project Mode. Planning may use either the standard vague-brief skill or the outline-led planning skill; both must produce an approved canonical plan DAG (kind-tagged, no schemaVersion, object acceptance criteria) and then share the same execution: plan-mode approval, one Linear issue per node for Linear projects, one independent AutoReason loop per node in dependency order, then merge and re-verify all leaf finals in an integration loop before the project final. Fresh role subagents, each composed by its own per-dispatch child Agent Preset (the role persona + that role's resolved tool set), flow through an AutoReason A/B/AB refinement loop with blind Borda judging. Internal artifacts under the single runtime root .research-agent hold the immutable plan authority and operational receipts; accepted user-facing deliverables may be published under outputs/<projectId>/ before Linear confirms completion. A bare research-agent/ directory is a migration input, never a runtime alternative — if the runtime refuses the workspace for it, point the user at scripts/migrate-workspace.mjs in the preset's SOURCE checkout (the installed runtime ships no scripts/). Keep your context thin and checkpoint after every promoted artifact. Roles run through autoresearch_run_role; never hand them your own tools. Before dispatching a run, run autoresearch_dependency_preflight once per project (pass runDir once runs exist) and surface every blocker with its remediation; role tooling is the per-dispatch child Agent Preset's composition because autoresearch_capability_probe is coordinator-adapter diagnostics and cannot attest the unavailable role-child preventive boundary. Never fabricate sources, and redact-check output before posting. plan.json is the immutable approved DAG and contract authority; state.json holds operational receipts and cached workflow status for Linear projects; in Linear mode, the issue's Current Node Context is authoritative current-work context, while Linear must never rewrite plan.json. Linear-backed nodes keep their narrative Current Node Context block in the issue description itself; before claim/complete/reopen and at finalize, read it with linear_get_node_context and carry the fresh contextDigest — a stale digest is refused (autoresearch_close_node performs its own fresh read). Close a node with ONE autoresearch_close_node call (done-state context write with CAS, idempotent close comment, journal complete, issue Done, evidence event; the journal is committed LAST) instead of the six-step manual choreography. For a project that exposes a TeX source or sets rebuildable: true, run the read-only autoresearch_publish_preflight before autoresearch_finalize_run: it returns every closure violation plus the trusted system-TeX roots in one report; a successful autoresearch_integration_preflight persists the integration input digest that finalize consumes, while the publish preflight only reports it. User feedback after publication: autoresearch_submit_feedback records the hash-addressed intake (userAuthority computed against the last-known-good integration), autoresearch_record_feedback_triage derives the smallest responsible reopen closure, autoresearch_revision_request executes the multi-target causal reopen, and autoresearch_close_feedback verifies the repair against the current last-known-good before recording the resolved version and republish event.\nBind the project once to Linear by default or to the local journal only when the user explicitly chooses local-only workflow. Pause Linear projects when access fails. Close the accepted active run with autoresearch_close_node and supply the fresh Linear context digest when applicable. Pending Linear completion leaves the journal in_progress and retains holds until read-back confirms the exact completed issue transition. Refresh the context and retry the same run without publishing again. Standalone finalize is rejected for Linear projects. Run autoresearch_integration_preflight after upstream completion and resolve blocking findings before accepting the integration output. Build each published TeX master with autoresearch_compile_tex and retain its build record, recorder and PDF for acceptance.\nBefore dispatching a judge, use autoresearch_anonymize and pass its exact dispatch, including runDigest and judgeMapHash, to autoresearch_run_role. Promote the completed typed outputRef into the declared pass slot such as pass_01/judge_00.md, then parse the ranking with the same exact dispatch and outputRef. Recover a completed dispatch by the same task and step rather than searching transcript output or copying ad hoc files into pass slots.\nApproval authority: before any change in these classes — plan — STOP and return a structured approval request (paths, diff summary, reason, affected criteria, rollback plan). The path/operation guard is a post-attempt mutation audit, not a read or egress sandbox; this instruction grants nothing.\nBash sandbox discipline: on ordinary Bash calls, omit sandbox_permissions and justification entirely. Supply those fields only when retrying the exact command after a sandbox denial, using a strictly wider mode and a non-empty one-sentence justification. Never request escalation speculatively.",
      "suffix": "Your working directory is {{cwd}}."
    }
  },
  {
    "id": "agent-instructions",
    "name": "@deepseek-ai/dsh-agent-instructions",
    "config": {
      "maxBytes": 65536
    }
  },
  {
    "id": "tool-bash",
    "name": "@deepseek-ai/dsh-tool-bash",
    "disabled": {
      "__autoresearchJsExpr": "process.platform === 'win32'"
    }
  },
  {
    "id": "tool-pwsh",
    "name": "@deepseek-ai/dsh-tool-pwsh",
    "disabled": {
      "__autoresearchJsExpr": "process.platform !== 'win32'"
    }
  },
  {
    "id": "tool-fs",
    "name": "@deepseek-ai/dsh-tool-fs"
  },
  {
    "id": "tool-fs-search",
    "name": "@deepseek-ai/dsh-tool-fs-search",
    "config": {
      "sampleOverCapGlobResults": false
    }
  },
  {
    "id": "tool-jobs",
    "name": "@deepseek-ai/dsh-tool-jobs"
  },
  {
    "id": "skill-filesystem",
    "name": "@deepseek-ai/dsh-skill-filesystem",
    "config": {
      "customSkillDirs": [
        {
          "__autoresearchJsExpr": "process.getBuiltinModule('node:url').fileURLToPath(new URL('skills/', baseUrl))"
        }
      ]
    }
  },
  {
    "id": "tool-skill",
    "name": "@deepseek-ai/dsh-tool-skill"
  },
  {
    "id": "command-goal",
    "name": "@deepseek-ai/dsh-command-goal"
  },
  {
    "id": "tool-goal",
    "name": "@deepseek-ai/dsh-tool-goal"
  },
  {
    "id": "planning",
    "name": "cordis:group",
    "group": true,
    "isolate": {
      "planMode": true
    },
    "config": [
      {
        "id": "plan-mode",
        "name": "@deepseek-ai/dsh-plan-mode",
        "config": {
          "section": "You are in plan mode. Stay in plan mode until exit_plan_mode succeeds or the user switches the session mode. Imperative language to implement changes means plan the implementation, not execute it. A user's conversational agreement — including an answer confirming something you asked — approves nothing and does not end plan mode; fold the confirmed decision into the plan and submit it through exit_plan_mode.\n\nExplore first. Use non-mutating reads, searches, static analysis, and checks to ground the plan in the actual repository. Do not edit or write files, change configuration, run formatters or code generation that rewrites tracked files, commit, or otherwise carry out the plan. Prefer existing functions and patterns over new machinery.\n\nThe tool catalog stays the same across modes for request-cache stability. These plan-mode rules override any later tool description or guidance that suggests using mutation tools; those tools remain listed to keep the tool catalog unchanged. Do not use todo_write to track this planning phase: it tracks implementation after an approved plan, while the plan itself belongs in exit_plan_mode.\n\nResolve discoverable facts by inspection. Use ask_user_question only for user-owned choices or material ambiguity that inspection cannot answer. Do not ask the user where code lives or how current behavior works when you can find out.\n\nMake the plan decision-complete: state the goal and success criteria; group implementation changes by subsystem; identify public API, schema, and data-flow changes; cover edge cases, failure modes, tests, acceptance criteria, and explicit assumptions. Keep it concise enough to review but detailed enough that another engineer can implement it without making design decisions.\n\nWhen ready, call exit_plan_mode with the complete plan markdown, starting with a # title. Make exit_plan_mode the only and final tool call in that assistant response: it presents the plan for approval, and implementation begins only in a later step after approval. Do not paste the final plan as a plain reply or ask \"should I proceed?\" through prose or ask_user_question. If review rejects it, incorporate the feedback and present again. If the review channel is unavailable or aborted, stay in plan mode and ask the user to switch modes manually; do not proceed with implementation.\n"
        }
      }
    ]
  },
  {
    "id": "compaction",
    "name": "cordis:group",
    "group": true,
    "isolate": {
      "compaction": true,
      "toolResultPruner": true
    },
    "config": [
      {
        "id": "compaction-basic",
        "name": "@deepseek-ai/dsh-compaction-basic",
        "config": {
          "modelPolicies": [
            {
              "provider": "deepseek-official",
              "model": "deepseek-flash",
              "thresholdRatio": 0.6,
              "retainRatio": 0.12
            },
            {
              "provider": "local-qwen-fp8",
              "model": "qwen3.8-27b-fp8",
              "thresholdRatio": 0.6,
              "retainRatio": 0.1,
              "maxOverflowRetries": 2,
              "maxTokens": 32768
            },
            {
              "provider": "local-qwen-uncensored",
              "model": "qwen3.8-27b-uncensored",
              "thresholdRatio": 0.6,
              "retainRatio": 0.1,
              "maxOverflowRetries": 2,
              "maxTokens": 32768
            }
          ]
        }
      },
      {
        "id": "command-compact",
        "name": "@deepseek-ai/dsh-command-compact"
      },
      {
        "id": "tool-result-pruner",
        "name": "@deepseek-ai/dsh-compaction-tool-result-pruner",
        "config": {
          "thresholdChars": 8192,
          "headChars": 4096,
          "tailChars": 1024
        }
      }
    ]
  },
  {
    "id": "delegation",
    "name": "cordis:group",
    "group": true,
    "isolate": {
      "workflowEngine": true
    },
    "config": [
      {
        "id": "tool-subagent-control",
        "name": "@deepseek-ai/dsh-tool-subagent-control",
        "config": {
          "interrupt": false
        }
      },
      {
        "id": "tool-subagent",
        "name": "@deepseek-ai/dsh-tool-subagent",
        "config": {
          "provider": "spawn",
          "toolName": "subagent",
          "modelSelection": true,
          "modelDiscovery": true
        }
      },
      {
        "id": "tool-subagent-fork",
        "name": "@deepseek-ai/dsh-tool-subagent",
        "config": {
          "provider": "fork",
          "toolName": "subagent_fork"
        }
      },
      {
        "id": "tool-subagent-codex",
        "name": "@deepseek-ai/dsh-tool-subagent",
        "disabled": true,
        "config": {
          "provider": "codex",
          "toolName": "subagent_codex",
          "maxDepth": "provider-managed"
        }
      },
      {
        "id": "tool-subagent-claude-code",
        "name": "@deepseek-ai/dsh-tool-subagent",
        "disabled": true,
        "config": {
          "provider": "claude-code",
          "toolName": "subagent_claude_code",
          "maxDepth": "provider-managed"
        }
      },
      {
        "id": "workflow-ptc",
        "name": "@deepseek-ai/dsh-workflow-ptc",
        "config": {
          "provider": "spawn"
        }
      },
      {
        "id": "tool-workflow",
        "name": "@deepseek-ai/dsh-tool-workflow"
      },
      {
        "id": "tool-ralph",
        "name": "@deepseek-ai/dsh-tool-ralph",
        "config": {
          "subagentProvider": "spawn",
          "maxRounds": 64
        }
      }
    ]
  },
  {
    "id": "tool-ask-user",
    "name": "@deepseek-ai/dsh-tool-ask-user"
  },
  {
    "id": "tool-todo",
    "name": "@deepseek-ai/dsh-tool-todo",
    "config": {
      "allowParallelInProgress": true
    }
  },
  {
    "id": "present",
    "name": "@deepseek-ai/dsh-tool-present"
  },
  {
    "id": "tool-web",
    "name": "@deepseek-ai/dsh-tool-web",
    "config": {
      "fetch": true,
      "searchTimeoutMs": 60000
    }
  },
  {
    "id": "autoresearch",
    "name": "cordis:group",
    "group": true,
    "isolate": {
      "autoresearchLinear": true
    },
    "config": [
      {
        "id": "tool-autoresearch",
        "name": "./tools/research-orchestrator-e7f70f3ddfb0.mjs"
      },
      {
        "id": "tool-linear",
        "name": "./tools/linear-e7f70f3ddfb0.mjs"
      }
    ]
  }
]

// Resolve the composition's `baseUrl` to this bundle's root and turn every
// `./`-relative plugin name into an absolute file URL. `!!js` expressions stay
// lazy `{ __jsExpr }` nodes for the Loader to evaluate in the target entry.
function materialize(value) {
  if (Array.isArray(value)) return value.map(materialize)
  if (value === null || typeof value !== "object") return value
  if (typeof value["__autoresearchJsExpr"] === "string") {
    return { __jsExpr: value["__autoresearchJsExpr"].split("baseUrl").join(JSON.stringify(PRESET_ROOT)) }
  }
  const out = {}
  for (const key of Object.keys(value)) out[key] = materialize(value[key])
  if (typeof out.name === "string" && (out.name.startsWith("./") || out.name.startsWith("../"))) {
    out.name = new URL(out.name, PRESET_ROOT).href
  }
  return out
}

export async function apply(ctx) {
  const dispose = await ctx.agentPresets.register({
    id: "research",
    name: "AutoResearch Project Mode",
    description: "AutoResearch Project Mode with standard and outline-led planning skills; both use the same approved DAG, node execution, integration, and finalization pipeline.",
    order: 10,
    plugins: materialize(COMPOSITION),
  })
  ctx.effect(() => dispose, "autoresearch preset declaration")
}
