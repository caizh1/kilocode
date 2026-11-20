import { BusEvent } from "@/bus/bus-event"
import { Schema } from "effect"

export const Changed = BusEvent.define(
  "pr_autopilot.changed",
  Schema.Struct({ id: Schema.String, version: Schema.Number }),
)
