import { Schema } from "effect"

const status = Schema.Literals(["ready", "missing", "error"])

export const SkillItem = Schema.Struct({
  name: Schema.String,
  status,
  reason: Schema.optional(Schema.Literals(["updating", "incomplete", "unavailable", "recovery"])),
  message: Schema.optional(Schema.String),
})

export const MCPItem = Schema.Struct({
  name: Schema.String,
  status,
  message: Schema.optional(Schema.String),
})

export const FailureFields = {
  message: Schema.String,
  agent: Schema.String,
  directory: Schema.String,
  state: Schema.Literals(["blocked", "error"]),
  skills: Schema.mutable(Schema.Array(SkillItem)),
  mcps: Schema.mutable(Schema.Array(MCPItem)),
  vscode_extensions: Schema.mutable(Schema.Array(Schema.Struct({ name: Schema.String, id: Schema.String }))),
}

export const Failure = Schema.Struct({
  name: Schema.Literal("AgentRequirementError"),
  data: Schema.Struct(FailureFields),
}).annotate({ identifier: "AgentRequirementError" })
