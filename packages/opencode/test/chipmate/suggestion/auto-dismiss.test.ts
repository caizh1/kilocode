import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { ChipMateSessionPromptQueue } from "../../../src/chipmate/session/prompt-queue"
import { Suggestion } from "../../../src/chipmate/suggestion"
import { provideTestInstance } from "../../fixture/fixture"
import { MessageID, SessionID } from "../../../src/session/schema"
import { tmpdir } from "../../fixture/fixture"

describe("排队时保留当前任务的交互", () => {
  test("未声明是否阻塞的旧版建议仍等待用户处理", async () => {
    await using tmp = await tmpdir({ git: true })
    await provideTestInstance({
      directory: tmp.path,
      fn: async () => {
        const sessionID = SessionID.make("ses_auto_show")
        const started = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()

        // Slot 1 stays running so activeSince is pinned to its seq.
        const first = Effect.runPromise(
          ChipMateSessionPromptQueue.enqueue(
            sessionID,
            MessageID.make("msg_show_1"),
            Effect.gen(function* () {
              started.resolve()
              yield* Effect.promise(() => release.promise)
              return "first" as const
            }),
            Effect.succeed("first-cancelled" as const),
          ),
        )
        await started.promise

        // Slot 2 arrives while slot 1 is active — latest > activeSince.
        const second = Effect.runPromise(
          ChipMateSessionPromptQueue.enqueue(
            sessionID,
            MessageID.make("msg_show_2"),
            Effect.succeed("second" as const),
            Effect.succeed("second-cancelled" as const),
          ),
        )
        await Bun.sleep(10)
        expect(ChipMateSessionPromptQueue.hasFollowup(sessionID)).toBe(true)

        const answer = Suggestion.show({
          sessionID,
          text: "是否继续当前任务？",
          actions: [{ label: "继续", prompt: "继续当前任务" }],
        })
        const pending = await Suggestion.list()
        expect(pending).toHaveLength(1)
        await Suggestion.accept({ requestID: pending[0]!.id, index: 0 })
        expect((await answer).prompt).toBe("继续当前任务")
        expect(await Suggestion.list()).toEqual([])

        release.resolve()
        expect(await first).toBe("first")
        expect(await second).toBe("second")
      },
    })
  })
})
