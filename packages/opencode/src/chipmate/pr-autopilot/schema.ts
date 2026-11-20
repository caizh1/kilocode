import { z } from "zod"

export const policy = z
  .object({
    mode: z.enum(["observe", "candidate", "auto"]),
    reviewers: z.array(z.string().regex(/^[\w.-]+$/)).max(100),
    paths: z
      .array(
        z
          .string()
          .max(200)
          .refine(
            (value) =>
              value === "*" ||
              (!!value &&
                value.split("/").every((part) => part && ![".", "..", ".git"].includes(part.toLowerCase())) &&
                !/[\\:\0]/.test(value)),
          ),
      )
      .max(100),
    checks: z.array(z.array(z.string().min(1).max(400)).min(1).max(30)).max(12),
    merge: z.boolean(),
    rerun: z.boolean(),
    daily: z.number().int().min(1).max(8),
    minutes: z.number().int().min(1).max(60),
  })
  .refine(
    (value) => value.mode === "observe" || value.paths.length > 0,
    "修复模式必须配置文件范围",
  )

export const request = z.object({
  op: z.enum([
    "list",
    "connection-check",
    "connection",
    "export",
    "diff",
    "tick",
    "disconnect",
    "preview",
    "bind",
    "create",
    "pause",
    "resume",
    "end",
    "sync",
    "stop",
    "policy",
    "approve",
    "answer",
    "tool-approve",
    "tool-reject",
    "manual",
  ]),
  autonomous: z.boolean().optional(),
  connection: z.string().uuid().optional(),
  client: z.string().uuid(),
  device: z.string().uuid(),
  profile: z.string().regex(/^[a-f0-9]{64}$/),
  key: z.string().uuid().optional(),
  id: z.string().uuid().optional(),
  version: z.number().int().optional(),
  url: z.string().max(2000).optional(),
  token: z
    .string()
    .min(1)
    .max(2000)
    .regex(/^[!-~]+$/)
    .optional(),
  tokens: z
    .record(
      z.string(),
      z
        .string()
        .min(1)
        .max(2000)
        .regex(/^[!-~]+$/),
    )
    .optional(),
  policy: policy.optional(),
  run: z.string().uuid().optional(),
  answer: z.string().max(2000).optional(),
  offset: z.number().int().nonnegative().optional(),
  source: z.object({ session: z.string().max(200), message: z.string().max(200) }).optional(),
  create: z
    .object({ head: z.string().min(1).max(250), base: z.string().min(1).max(250), title: z.string().min(1).max(250) })
    .optional(),
})
export type Request = z.infer<typeof request>
