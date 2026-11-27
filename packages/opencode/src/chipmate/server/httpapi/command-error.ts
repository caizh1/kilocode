import { Schema } from "effect"

export class CommandConflictError extends Schema.TaggedErrorClass<CommandConflictError>()(
  "CommandConflictError",
  {
    code: Schema.Literals(["command_id_conflict", "command_result_unknown"]),
    message: Schema.String,
  },
  { httpApiStatus: 409 },
) {}
